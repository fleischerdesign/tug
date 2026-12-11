/** Native-name wrappers for an attached project. Non-attached sessions delegate unchanged. */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { TugError } from '../errors.js';
import { AgentError } from '../protocol/errors.js';
import { configPaths, loadSessionConfig } from '../config.js';
import { attachedTarget, attachWorkspace, connectAttached, execAttached, readAttached, writeAttached, } from '../attached.js';
import { applyEdit, decodeText, encodeText } from '../remote-text.js';
import { startAttachedJob } from './attached-jobs.js';
import { METADATA_EXCEPTIONS, checkMixedCommand, globStaticPrefix, rewriteGlobPattern, routePatch, routePath } from './route.js';
const FILE_CONTENT_LIMIT = 64 * 1024;
const SEARCH_CAP = 100;
/** Classify the project file without validating the host registry. */
function projectSourceKind(directory) {
    let projectFile;
    try {
        projectFile = configPaths(directory).projectFile;
    }
    catch {
        return 'unknown';
    }
    if (!fs.existsSync(projectFile))
        return 'other';
    try {
        const value = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
        return value?.source?.kind === 'attached' ? 'attached' : 'other';
    }
    catch {
        return 'unknown';
    }
}
async function sessionDirectory(ctx, context) {
    const sessionID = context?.sessionID;
    if (!sessionID)
        return ctx.location?.directory ?? process.cwd();
    if (!ctx.session)
        return ctx.location?.directory ?? process.cwd();
    try {
        const session = await ctx.session.get({ sessionID });
        return session.location?.directory ?? ctx.location?.directory ?? process.cwd();
    }
    catch (error) {
        const fallback = ctx.location?.directory ?? process.cwd();
        if (projectSourceKind(fallback) === 'other')
            return fallback;
        throw error;
    }
}
async function attachedSession(ctx, context) {
    const directory = await sessionDirectory(ctx, context);
    let config;
    try {
        config = loadSessionConfig(directory).config;
    }
    catch (error) {
        if (error instanceof TugError && error.code === 'config-missing')
            return null;
        if (projectSourceKind(directory) === 'other')
            return null;
        throw error;
    }
    if (!config.attached)
        return null;
    const host = config.hosts[config.attached.host];
    if (!host) {
        throw new AgentError('PROJECT_UNAVAILABLE', `the attached host ${config.attached.host} is not configured`);
    }
    return { config, host, target: attachedTarget(host, config.attached.attachment), directory };
}
function tagOf(session, target) {
    return `[${session.host.alias}:${target}] `;
}
function tagged(result, session, target, extra = {}) {
    const tag = tagOf(session, target);
    const content = typeof result.content === 'string' ? `${tag}${result.content}` : result.content;
    return {
        ...result,
        content,
        metadata: { host: session.host.alias, target, ...(result.metadata ?? {}), ...extra },
    };
}
/**
 * Native tools declare an `output` schema; a result for a tool that does not must omit the field,
 * because the runtime only decodes it when the tool declares one.
 */
function withNativeOutput(native, result, value) {
    return native.output === undefined ? result : { ...result, output: value };
}
/** A remote file is absent both when the leaf is missing and when a parent directory is. */
function absentFile(error) {
    if (!(error instanceof AgentError))
        return false;
    if (error.code === 'NOT_FOUND')
        return true;
    return error.code === 'PATH_UNSAFE' && error.details.reason === 'missing-parent';
}
const GLOB_LIMIT_DEFAULT = 100;
const GLOB_LIMIT_MAX = 1000;
const GREP_LINE_MAX = 2000;
/** A path rg prints relative to the search cwd as the native tools report it: relative to D. */
function projectRelativePath(root, value) {
    if (value.startsWith('./'))
        return value.slice(2);
    if (value.startsWith('/')) {
        const relative = path.posix.relative(root, value);
        return relative === '' ? '.' : relative;
    }
    return value;
}
/** Native glob reports files, not the search path argument. */
function nativeFileEntries(session, values) {
    return values.map((value) => ({ path: projectRelativePath(session.target.root, value), type: 'file' }));
}
/** Native read's directory branch reports entry names, not paths. */
function nativeDirectoryEntries(values, self) {
    const skip = self.replace(/^\.\/|\/+$/g, '');
    const names = [];
    for (const value of values) {
        const pathValue = value.replace(/^\.\//, '').replace(/\/+$/, '');
        if (pathValue === '' || pathValue === '.' || pathValue === skip)
            continue;
        const name = path.posix.basename(pathValue);
        if (name !== '' && name !== '.')
            names.push(name);
    }
    return names;
}
function searchExit(result, clause) {
    if (result.exitCode === 0)
        return;
    if (clause.noMatchExit !== undefined && result.exitCode === clause.noMatchExit)
        return;
    const stderr = result.stderr.toString('utf8').trim();
    throw new AgentError('COMMAND_FAILED', stderr || `search command exited ${result.exitCode}`, false, {
        exitCode: result.exitCode,
        ...(stderr === '' ? {} : { stderr }),
        jobId: result.jobId,
    });
}
function globContent(entries, truncated) {
    const lines = entries.length === 0 ? ['No files found'] : entries.map((entry) => entry.path);
    if (truncated) {
        lines.push('', `(Results are truncated: showing first ${entries.length} results. Consider using a more specific path or pattern.)`);
    }
    return lines.join('\n');
}
function grepContent(matches, truncated) {
    const lines = matches.length === 0 ? ['No matches found'] : [`Found ${matches.length} matches`];
    let current = '';
    for (const match of matches) {
        if (match.entry.path !== current) {
            if (current !== '')
                lines.push('');
            lines.push(`${match.entry.path}:`);
            current = match.entry.path;
        }
        lines.push(`  Line ${match.line}: ${match.text}`);
    }
    if (truncated) {
        lines.push('', `(Results are truncated: showing first ${matches.length} results. Consider using a more specific path or pattern.)`);
    }
    return lines.join('\n');
}
function renderRead(relative, text, offset, limit) {
    const lines = text.split('\n');
    const start = Math.max(0, offset - 1);
    const end = Math.min(lines.length, start + limit);
    const shown = lines.slice(start, end).map((line, index) => `${start + index + 1}: ${line}`).join('\n');
    const limited = shown.length > FILE_CONTENT_LIMIT ? `${shown.slice(0, FILE_CONTENT_LIMIT)}\n…[truncated]` : shown;
    return {
        content: `Read file ${relative}, lines ${start + 1}-${end}\n${limited}`,
        output: { type: 'text', content: text, offset: start + 1, lineCount: end - start },
        metadata: { truncated: shown.length > FILE_CONTENT_LIMIT },
    };
}
function editMetadata(relative, oldString, newString) {
    const before = oldString.split('\n');
    const after = newString.split('\n');
    const patch = `--- ${relative}\n+++ ${relative}\n@@ -1,${before.length} +1,${after.length} @@\n${before.map((line) => `-${line}`).join('\n')}\n${after.map((line) => `+${line}`).join('\n')}\n`;
    return {
        files: [{
                file: relative,
                patch,
                status: 'modified',
                additions: after.length,
                deletions: before.length,
            }],
    };
}
function parseGrepOutput(output) {
    const records = [];
    let offset = 0;
    while (offset < output.length) {
        const nul = output.indexOf('\0', offset);
        if (nul < 0)
            break;
        const file = output.slice(offset, nul);
        const rest = output.slice(nul + 1);
        const newline = rest.indexOf('\n');
        const line = newline < 0 ? rest : rest.slice(0, newline);
        const colon = line.indexOf(':');
        const number = Number.parseInt(colon < 0 ? line : line.slice(0, colon), 10);
        records.push({ path: file, line: Number.isFinite(number) ? number : 1, text: colon < 0 ? '' : line.slice(colon + 1) });
        offset = nul + 1 + (newline < 0 ? rest.length : newline + 1);
    }
    return records;
}
function parsePathOutput(output) {
    return output.split('\0').map((value) => value.replace(/\n$/, '')).filter((value) => value.length > 0);
}
function substitute(tokens, values) {
    const out = [];
    for (const token of tokens) {
        const exact = /^\{(pattern|path|include)\}$/.exec(token);
        if (exact) {
            const value = values[exact[1]];
            if (value !== undefined)
                out.push(value);
        }
        else {
            out.push(token);
        }
    }
    return out;
}
function searchArgv(clause, values, flags = {}) {
    return [
        ...substitute(clause.argv, values),
        ...(clause.pattern === undefined ? [] : substitute(clause.pattern, values)),
        ...(flags.literal === true ? (clause.literal ?? []) : []),
        ...(flags.caseInsensitive === true ? (clause.caseInsensitive ?? []) : []),
        ...(flags.hidden === true ? (clause.hidden ?? []) : []),
        ...(clause.include === undefined || values.include === undefined ? [] : substitute(clause.include, values)),
        ...(clause.path === undefined || values.path === undefined ? [] : substitute(clause.path, values)),
    ];
}
function requireFlag(clause, name, tool) {
    if (clause[name] === undefined) {
        throw new AgentError('ROUTE_UNSUPPORTED', `tug route: declare search.${tool}.${name} to use this option, or use shell`);
    }
}
function notText(pathValue) {
    return new AgentError('NOT_TEXT', `not a UTF-8 text file; download it with tug_download target="workspace" remotePath=${JSON.stringify(pathValue)}`, false, { path: pathValue });
}
function makePatch(relative, oldString, newString) {
    return `--- ${relative}\n+++ ${relative}\n@@\n-${oldString}\n+${newString}\n`;
}
export async function installAttachedTools(ctx, runtime) {
    const clients = new Map();
    const instructions = new Set();
    const knownDigests = new Map();
    const digestKey = (session, relative, context) => `${context?.sessionID ?? ''}\0${session.target.workspaceId}\0${relative}`;
    const clientFor = async (session, context) => {
        const key = `${session.host.alias}\0${session.target.attachment}\0${context?.sessionID ?? ''}`;
        const cached = clients.get(key);
        if (cached)
            return cached;
        const connect = runtime.connect ?? connectAttached;
        const client = await connect(session.target, runtime.agentPath === undefined ? {} : { agentPath: runtime.agentPath });
        await attachWorkspace(client, session.target, { register: false });
        clients.set(key, client);
        return client;
    };
    const closeAll = async () => {
        for (const client of clients.values()) {
            try {
                client.close();
            }
            catch { /* already gone */ }
        }
        clients.clear();
    };
    const ensureInstruction = async (session, context) => {
        const sessionID = context?.sessionID;
        if (!sessionID || instructions.has(sessionID))
            return;
        instructions.add(sessionID);
        const value = `This project is attached: its files live on ${session.host.alias} at ${session.target.root}. Relative paths and paths under ${session.directory} mean that remote tree for read, write, edit, glob, grep and shell, even if a local file exists. Exceptions stay local: .opencode/, opencode.json(c), AGENTS.md and CLAUDE.md in the project root. Any other absolute path is local to the controller host. shell runs remotely in the project; set workdir outside the project to run locally. One command runs on one host: never mix local and project paths in one command; move files with tug_upload/tug_download. Remote shell has only the declared environment. The remote shell has no PATH unless the project declares env.PATH. No LSP; session undo does not restore remote files. Every result starts with its host.`;
        try {
            const instructionsApi = ctx.session?.instructions?.entry;
            if (instructionsApi?.put)
                await instructionsApi.put({ sessionID, key: 'tug-attached', value });
        }
        catch {
            // Older OpenCode builds have no instruction entries; routing still works.
        }
    };
    const routeFor = (session, value) => routePath({
        path: value,
        directory: session.directory,
        root: session.target.root,
        metadata: METADATA_EXCEPTIONS,
        realpath: (candidate) => {
            try {
                return fs.realpathSync(candidate);
            }
            catch {
                return null;
            }
        },
    });
    const install = async (name, wrapper) => {
        await ctx.tool.transform((tools) => {
            const native = tools.get?.(name);
            if (!native || typeof native.execute !== 'function' || typeof tools.update !== 'function')
                return;
            tools.update(name, (tool) => {
                const original = tool.execute.bind(tool);
                tool.execute = async (input, context) => wrapper({ ...native, execute: (value, inner) => original(value, inner) }, input, context);
            });
        });
    };
    await Promise.all([
        install('read', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const route = routeFor(session, typeof input?.path === 'string' ? input.path : '.');
            if (route.target === 'local')
                return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
            await runtime.assertPermission(ctx, context, 'tug.read', [`tug:${session.host.alias}/${session.target.attachment}/${route.relative}`], {
                host: session.host.alias,
                attachment: session.target.attachment,
                path: route.relative,
            });
            const client = await clientFor(session, context);
            try {
                const file = await readAttached(client, session.target, route.relative, context?.signal);
                let text;
                try {
                    text = decodeText(file.bytes);
                }
                catch (error) {
                    if (error instanceof AgentError && error.code === 'NOT_TEXT')
                        throw notText(route.relative);
                    throw error;
                }
                const offset = typeof input?.offset === 'number' ? input.offset : 1;
                const limit = typeof input?.limit === 'number' ? input.limit : 2000;
                knownDigests.set(digestKey(session, route.relative, context), { digest: file.digest, ...(file.mode === undefined ? {} : { mode: file.mode }) });
                return tagged(renderRead(route.relative, text.text, offset, limit), session, 'attached', { digest: file.digest, mode: file.mode, mtimeMs: file.mtimeMs });
            }
            catch (error) {
                if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && error.details.reason === 'not-regular') {
                    const list = session.config.search?.list;
                    if (list === undefined)
                        throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: use glob to list a directory');
                    const argv = searchArgv(list, { path: route.relative });
                    const result = await execAttached(client, session.target, { argv, env: session.config.env, timeoutMs: 60_000, signal: context?.signal });
                    const entries = nativeDirectoryEntries(parsePathOutput(result.stdout.toString('utf8')), route.relative);
                    return tagged(withNativeOutput(native, { content: result.stdout.toString('utf8').split('\0').filter(Boolean).join('\n') }, { type: 'directory', entries }), session, 'attached');
                }
                throw error;
            }
        }),
        install('write', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const route = routeFor(session, typeof input?.path === 'string' ? input.path : '');
            if (route.target === 'local')
                return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
            const content = typeof input?.content === 'string' ? input.content : '';
            const bytes = encodeText(content);
            await runtime.assertPermission(ctx, context, 'tug.write', [`tug:${session.host.alias}/${session.target.attachment}/${route.relative}`], {
                host: session.host.alias,
                attachment: session.target.attachment,
                path: route.relative,
            });
            const client = await clientFor(session, context);
            let expected;
            let mode;
            const key = digestKey(session, route.relative, context);
            const cached = knownDigests.get(key);
            try {
                const existing = await readAttached(client, session.target, route.relative, context?.signal);
                if (cached !== undefined && cached.digest !== existing.digest) {
                    throw new AgentError('CONTENT_CHANGED', 'the attached file changed since it was read', false, {
                        path: route.relative, expected: cached.digest, actual: existing.digest,
                    });
                }
                expected = existing.digest;
                mode = existing.mode;
            }
            catch (error) {
                if (error instanceof AgentError && error.code === 'CONTENT_CHANGED')
                    throw error;
                if (!absentFile(error))
                    throw error;
                if (cached !== undefined) {
                    throw new AgentError('CONTENT_CHANGED', 'the attached file disappeared since it was read', false, {
                        path: route.relative, expected: cached.digest,
                    });
                }
            }
            await writeAttached(client, session.target, route.relative, bytes, {
                overwrite: expected !== undefined,
                ...(expected === undefined ? {} : { expectedDigest: expected }),
                ...(mode === undefined ? {} : { mode }),
                createParents: true,
                signal: context?.signal,
            });
            knownDigests.set(key, { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, ...(mode === undefined ? {} : { mode }) });
            const message = `${expected !== undefined ? 'Wrote' : 'Created'} file successfully: ${route.relative}`;
            return tagged(withNativeOutput(native, { content: message }, message), session, 'attached', { path: route.relative });
        }),
        install('edit', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const route = routeFor(session, typeof input?.path === 'string' ? input.path : '');
            if (route.target === 'local')
                return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
            if (input?.replaceAll === true) {
                throw new AgentError('INVALID_REQUEST', 'attached edits replace exactly one literal occurrence; replaceAll is not supported');
            }
            const oldString = typeof input?.oldString === 'string' ? input.oldString : '';
            const newString = typeof input?.newString === 'string' ? input.newString : '';
            await runtime.assertPermission(ctx, context, 'tug.write', [`tug:${session.host.alias}/${session.target.attachment}/${route.relative}`], {
                host: session.host.alias,
                attachment: session.target.attachment,
                path: route.relative,
            });
            const client = await clientFor(session, context);
            const key = digestKey(session, route.relative, context);
            const cached = knownDigests.get(key);
            const existing = await readAttached(client, session.target, route.relative, context?.signal);
            if (cached !== undefined && cached.digest !== existing.digest) {
                throw new AgentError('CONTENT_CHANGED', 'the attached file changed since it was read', false, {
                    path: route.relative, expected: cached.digest, actual: existing.digest,
                });
            }
            const decoded = decodeText(existing.bytes);
            const applied = applyEdit({ ...decoded, size: existing.bytes.length, digest: existing.digest }, oldString, newString);
            const bytes = encodeText(applied.text);
            await writeAttached(client, session.target, route.relative, bytes, {
                overwrite: true,
                expectedDigest: existing.digest,
                ...(existing.mode === undefined ? {} : { mode: existing.mode }),
                createParents: false,
                signal: context?.signal,
            });
            knownDigests.set(key, { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, ...(existing.mode === undefined ? {} : { mode: existing.mode }) });
            const metadata = editMetadata(route.relative, oldString, newString);
            const message = `Edited ${route.relative} (1 replacement)`;
            return tagged(withNativeOutput(native, { content: message, metadata: metadata }, message), session, 'attached', { path: route.relative });
        }),
        install('glob', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const pattern = typeof input?.pattern === 'string' ? input.pattern : '';
            const staticPrefix = path.isAbsolute(pattern) ? (globStaticPrefix(pattern) || path.dirname(pattern)) : undefined;
            const route = staticPrefix === undefined
                ? routeFor(session, typeof input?.path === 'string' ? input.path : '.')
                : routeFor(session, staticPrefix);
            if (route.target === 'local') {
                const rewritten = staticPrefix === undefined ? undefined : rewriteGlobPattern(pattern, staticPrefix, route.path);
                return tagged(await native.execute({
                    ...input,
                    ...(typeof input?.path === 'string' ? { path: route.path } : {}),
                    ...(rewritten === undefined ? {} : { pattern: rewritten }),
                }, context), session, 'local');
            }
            const clause = session.config.search?.glob;
            if (clause === undefined)
                throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: no search.glob clause; use shell');
            const hidden = input?.hidden === true;
            if (hidden)
                requireFlag(clause, 'hidden', 'glob');
            const limit = typeof input?.limit === 'number' && Number.isFinite(input.limit)
                ? Math.max(1, Math.min(Math.trunc(input.limit), GLOB_LIMIT_MAX))
                : GLOB_LIMIT_DEFAULT;
            const argv = searchArgv(clause, {
                pattern,
                ...(route.relative === '.' ? {} : { path: route.relative }),
            }, { hidden });
            const client = await clientFor(session, context);
            const result = await execAttached(client, session.target, { argv, env: session.config.env, timeoutMs: 60_000, signal: context?.signal });
            searchExit(result, clause);
            const all = parsePathOutput(result.stdout.toString('utf8'));
            const files = all.slice(0, limit);
            const entries = nativeFileEntries(session, files);
            const truncated = all.length > files.length;
            return tagged(withNativeOutput(native, { content: globContent(entries, truncated), metadata: { count: entries.length, truncated } }, entries), session, 'attached');
        }),
        install('grep', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const pattern = typeof input?.pattern === 'string' ? input.pattern : '';
            const route = routeFor(session, typeof input?.path === 'string' ? input.path : '.');
            if (route.target === 'local')
                return tagged(await native.execute({ ...input, ...(typeof input?.path === 'string' ? { path: route.path } : {}) }, context), session, 'local');
            const clause = session.config.search?.grep;
            if (clause === undefined)
                throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: no search.grep clause; use shell');
            const include = typeof input?.include === 'string' ? input.include : undefined;
            const literal = input?.literal === true;
            const caseInsensitive = input?.caseSensitive === false;
            if (literal)
                requireFlag(clause, 'literal', 'grep');
            if (caseInsensitive)
                requireFlag(clause, 'caseInsensitive', 'grep');
            const argv = searchArgv(clause, {
                pattern,
                ...(route.relative === '.' ? {} : { path: route.relative }),
                ...(include === undefined ? {} : { include }),
            }, { literal, caseInsensitive });
            const client = await clientFor(session, context);
            const result = await execAttached(client, session.target, { argv, env: session.config.env, timeoutMs: 60_000, signal: context?.signal });
            searchExit(result, clause);
            const parsed = parseGrepOutput(result.stdout.toString('utf8'))
                .filter((entry) => Number.isInteger(entry.line) && entry.line > 0);
            const matches = parsed.slice(0, SEARCH_CAP).map((entry) => ({
                entry: { path: projectRelativePath(session.target.root, entry.path), type: 'file' },
                line: entry.line,
                offset: 0,
                text: entry.text.length > GREP_LINE_MAX ? `${entry.text.slice(0, GREP_LINE_MAX)}…` : entry.text,
                submatches: [],
            }));
            const truncated = parsed.length > matches.length;
            return tagged(withNativeOutput(native, { content: grepContent(matches, truncated), metadata: { matches: matches.length, truncated } }, matches), session, 'attached');
        }),
        install('shell', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            await ensureInstruction(session, context);
            const workdir = typeof input?.workdir === 'string' ? input.workdir : undefined;
            const route = routeFor(session, workdir ?? session.directory);
            const command = typeof input?.command === 'string' ? input.command : '';
            if (route.target === 'local') {
                const localMixed = checkMixedCommand({ command, directory: session.directory, root: session.target.root, target: 'local' });
                if (localMixed !== null) {
                    throw new AgentError('ROUTE_MIXED', `tug route: the local command names project path ${localMixed}`, false, { path: localMixed, host: `${session.host.alias}:local` });
                }
                return tagged(await native.execute({ ...input, ...(workdir === undefined ? {} : { workdir: route.path }) }, context), session, 'local');
            }
            const mixed = checkMixedCommand({ command, directory: session.directory, root: session.target.root, target: 'remote' });
            if (mixed !== null) {
                throw new AgentError('ROUTE_MIXED', `tug route: the command names local path ${mixed} but runs on ${session.host.alias}`, false, { path: mixed, host: session.host.alias });
            }
            const cwd = route.relative === '.' ? undefined : route.relative;
            const metadata = {
                workspace: session.config.name,
                host: session.host.alias,
                attachment: session.target.attachment,
                argv: [session.config.shell, '-c', command],
                cwd: cwd ?? '.',
            };
            await runtime.assertPermission(ctx, context, 'tug.run', [JSON.stringify(metadata)], metadata, [JSON.stringify(metadata)]);
            await runtime.assertPermission(ctx, context, 'shell', [command], metadata, [command]);
            if (input?.background === true) {
                const sessionID = context?.sessionID;
                if (typeof sessionID !== 'string' || sessionID.length === 0) {
                    throw new AgentError('INVALID_REQUEST', 'an attached background shell requires a session id');
                }
                const connect = runtime.connect ?? connectAttached;
                const client = await connect(session.target, runtime.agentPath === undefined ? {} : { agentPath: runtime.agentPath });
                await attachWorkspace(client, session.target, { register: false });
                const record = await startAttachedJob({
                    client,
                    workspaceId: session.target.workspaceId,
                    workspace: session.config.name,
                    directory: session.directory,
                    host: session.host.alias,
                    sessionID,
                    argv: [session.config.shell, '-c', command],
                    ...(cwd === undefined ? {} : { cwd }),
                    env: session.config.env,
                    ...(typeof input?.timeout === 'number' ? { timeoutMs: input.timeout } : {}),
                });
                const notice = `Background job ${record.jobId} started; fetch its output with tug_job_status jobId=${record.jobId}`;
                return tagged(withNativeOutput(native, { content: notice, metadata: { jobId: record.jobId, background: true } }, { output: notice, exitCode: null, wallTimeSeconds: 0 }), session, 'attached');
            }
            const client = await clientFor(session, context);
            const result = await execAttached(client, session.target, {
                argv: [session.config.shell, '-c', command],
                ...(cwd === undefined ? {} : { cwd }),
                env: session.config.env,
                ...(typeof input?.timeout === 'number' ? { timeoutMs: input.timeout } : {}),
                signal: context?.signal,
            });
            const stdout = result.stdout.toString('utf8');
            const stderr = result.stderr.toString('utf8');
            const body = stdout + stderr;
            if (result.exitCode !== 0) {
                throw new AgentError('COMMAND_FAILED', body || `command exited ${result.exitCode}`, false, {
                    exitCode: result.exitCode,
                    jobId: result.jobId,
                });
            }
            return tagged({ content: body, output: { output: body, exitCode: result.exitCode, wallTimeSeconds: 0 }, metadata: { exitCode: result.exitCode, jobId: result.jobId } }, session, 'attached');
        }),
        install('patch', async (native, input, context) => {
            const session = await attachedSession(ctx, context);
            if (!session)
                return native.execute(input, context);
            const patch = typeof input?.patchText === 'string' ? input.patchText : '';
            const route = routePatch(patch, {
                directory: session.directory,
                root: session.target.root,
                metadata: METADATA_EXCEPTIONS,
                realpath: (candidate) => {
                    try {
                        return fs.realpathSync(candidate);
                    }
                    catch {
                        return null;
                    }
                },
            });
            if (route.target === 'local') {
                if (session.target.root !== session.directory && patch.includes(`${session.target.root}/`)) {
                    throw new AgentError('ROUTE_UNSUPPORTED', `tug route: rewrite local patch paths under ${session.directory}; ${session.target.root} is the remote tree`);
                }
                return tagged(await native.execute(input, context), session, 'local');
            }
            if (route.target === 'refused')
                throw new AgentError(route.code, route.message, false, route.path === undefined ? {} : { path: route.path });
            throw new AgentError('ROUTE_UNSUPPORTED', 'attached patches are not supported');
        }),
    ]);
    return closeAll;
}
//# sourceMappingURL=attached-tools.js.map