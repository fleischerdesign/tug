/** Native-name wrappers for an attached project. Non-attached sessions delegate unchanged. */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import type { AgentClient } from '../protocol/client.js';
import { TugError } from '../errors.js';
import { AgentError } from '../protocol/errors.js';
import { configPaths, loadSessionConfig } from '../config.js';
import type { HostConfig, SearchClause, WorkspaceConfig } from '../config.js';
import {
  attachedRootPath,
  attachedTarget,
  attachWorkspace,
  connectAttached,
  execAttached,
  startAttachedExec,
  readAttached,
  writeAttached,
  type AttachedExecResult,
  type AttachedTarget,
} from '../attached.js';
import { applyEdit, decodeText, encodeText } from '../remote-text.js';
import { renderOutput } from '../protocol/output.js';
import type { PluginContext, StoredJob, ToolContext, ToolResult } from './types.js';
import { NATIVE_TOOL_CONTRACT, nativeContractProblems, type RoutingStatus } from './native-contract.js';
import { surfaceInstruction } from './surface.js';
import { METADATA_EXCEPTIONS, checkMixedCommand, globStaticPrefix, rewriteGlobPattern, routePatch, routePath } from './route.js';

const FILE_CONTENT_LIMIT = 64 * 1024;
const SEARCH_CAP = 100;
const LIST_CAP = 1000;
const SEARCH_TIMEOUT_MS = 60_000;
const SEARCH_BYTE_LIMIT = 16 * 1024 * 1024;
type SearchReason = 'cap' | 'timeout';

interface NativeTool {
  readonly id?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  execute: (input: any, context?: any) => Promise<any>;
}

export interface AttachedBackgroundInput {
  readonly session: AttachedSession;
  readonly context?: ToolContext;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly root?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface AttachedToolRuntime {
  agentPath?: string;
  /** Test seam: replace the attached connection factory. The OpenCode runtime passes no options. */
  connect?: typeof connectAttached;
  /** Start one attached background job through the detached supervisor. */
  startBackground?: (input: AttachedBackgroundInput) => Promise<StoredJob>;
  /** Test seam: shorten the search wall clock. */
  searchTimeoutMs?: number;
  /** Report which native overrides and plugins are missing; the plugin exposes this as routing status. */
  onRouting?: (status: RoutingStatus) => void;
  assertPermission: (
    ctx: PluginContext,
    context: ToolContext | undefined,
    action: string,
    resources: string[],
    metadata: Record<string, unknown>,
    save?: string[],
  ) => Promise<void>;
}

export interface AttachedSession {
  readonly config: WorkspaceConfig;
  readonly host: HostConfig;
  readonly target: AttachedTarget;
  readonly directory: string;
}

/** Classify the project file without validating the host registry. */
function projectSourceKind(directory: string): 'attached' | 'other' | 'unknown' {
  let projectFile: string;
  try {
    projectFile = configPaths(directory).projectFile;
  } catch {
    return 'unknown';
  }
  if (!fs.existsSync(projectFile)) return 'other';
  try {
    const value = JSON.parse(fs.readFileSync(projectFile, 'utf8')) as { source?: { kind?: unknown } };
    return value?.source?.kind === 'attached' ? 'attached' : 'other';
  } catch {
    return 'unknown';
  }
}

async function sessionDirectory(ctx: PluginContext, context?: ToolContext): Promise<string> {
  const sessionID = context?.sessionID;
  if (!sessionID) return ctx.location?.directory ?? process.cwd();
  if (!ctx.session) return ctx.location?.directory ?? process.cwd();
  try {
    const session = await ctx.session.get({ sessionID });
    return session.location?.directory ?? ctx.location?.directory ?? process.cwd();
  } catch (error) {
    const fallback = ctx.location?.directory ?? process.cwd();
    if (projectSourceKind(fallback) === 'other') return fallback;
    throw error;
  }
}

async function attachedSession(ctx: PluginContext, context?: ToolContext): Promise<AttachedSession | null> {
  const directory = await sessionDirectory(ctx, context);
  let config: WorkspaceConfig;
  try {
    config = loadSessionConfig(directory).config;
  } catch (error) {
    if (error instanceof TugError && error.code === 'config-missing') return null;
    if (projectSourceKind(directory) === 'other') return null;
    throw error;
  }
  if (!config.attached) return null;
  const host = config.hosts[config.attached.host];
  if (!host) {
    throw new AgentError('PROJECT_UNAVAILABLE', `the attached host ${config.attached.host} is not configured`);
  }
  return { config, host, target: attachedTarget(host, config.attached.attachment), directory };
}

function tagOf(session: AttachedSession, target: 'attached' | 'local', root?: string): string {
  const suffix = target === 'attached' && root !== undefined ? `@${root}` : '';
  return `[${session.host.alias}:${target}${suffix}] `;
}

function tagged(
  result: ToolResult,
  session: AttachedSession,
  target: 'attached' | 'local',
  extra: Record<string, unknown> = {},
  root?: string,
): ToolResult {
  const tag = tagOf(session, target, root);
  const content = typeof result.content === 'string' ? `${tag}${result.content}` : result.content;
  return {
    ...result,
    content,
    metadata: { host: session.host.alias, target, ...(root === undefined ? {} : { root }), ...(result.metadata ?? {}), ...extra },
  };
}

/** The permission key: primary `tug:<alias>/<attachment>/<rel>`, secondary `...@root/...`. */
function permissionKey(session: AttachedSession, relative: string, root?: string): string {
  const suffix = root === undefined ? '' : `@${root}`;
  return `tug:${session.host.alias}/${session.target.attachment}${suffix}/${relative}`;
}

/**
 * Native tools declare an `output` schema; a result for a tool that does not must omit the field,
 * because the runtime only decodes it when the tool declares one.
 */
function withNativeOutput(native: NativeTool, result: ToolResult, value: unknown): ToolResult {
  return native.output === undefined ? result : { ...result, output: value };
}

/** A remote file is absent both when the leaf is missing and when a parent directory is. */
function absentFile(error: unknown): boolean {
  if (!(error instanceof AgentError)) return false;
  if (error.code === 'NOT_FOUND') return true;
  return error.code === 'PATH_UNSAFE' && error.details.reason === 'missing-parent';
}

const GLOB_LIMIT_DEFAULT = 100;
const GLOB_LIMIT_MAX = 1000;
const GREP_LINE_MAX = 2000;

/** A path rg prints relative to the search cwd as the native tools report it: relative to D. */
function projectRelativePath(root: string, value: string): string {
  if (value.startsWith('./')) return value.slice(2);
  if (value.startsWith('/')) {
    const relative = path.posix.relative(root, value);
    return relative === '' ? '.' : relative;
  }
  return value;
}

/** Native glob reports files, not the search path argument. */
function nativeFileEntries(root: string, values: readonly string[]): Array<{ path: string; type: 'file' }> {
  return values.map((value) => ({ path: projectRelativePath(root, value), type: 'file' as const }));
}

/** Native read's directory branch reports entry names, not paths. */
function nativeDirectoryEntries(values: readonly string[], self: string): string[] {
  const skip = self.replace(/^\.\/|\/+$/g, '');
  const names: string[] = [];
  for (const value of values) {
    const pathValue = value.replace(/^\.\//, '').replace(/\/+$/, '');
    if (pathValue === '' || pathValue === '.' || pathValue === skip) continue;
    const name = path.posix.basename(pathValue);
    if (name !== '' && name !== '.') names.push(name);
  }
  return names;
}

function searchExit(exitCode: number | null, stderrText: string, clause: SearchClause, jobId: string): void {
  if (exitCode === 0) return;
  if (clause.noMatchExit !== undefined && exitCode === clause.noMatchExit) return;
  throw new AgentError('COMMAND_FAILED', stderrText || `search command exited ${exitCode}`, false, {
    exitCode,
    ...(stderrText === '' ? {} : { stderr: stderrText }),
    jobId,
  });
}

function globContent(entries: ReadonlyArray<{ path: string }>, truncated: boolean): string {
  const lines = entries.length === 0 ? ['No files found'] : entries.map((entry) => entry.path);
  if (truncated) {
    lines.push(
      '',
      `(Results are truncated: showing first ${entries.length} results. Consider using a more specific path or pattern.)`,
    );
  }
  return lines.join('\n');
}

interface NativeGrepMatch {
  readonly entry: { path: string; type: 'file' };
  readonly line: number;
  readonly offset: number;
  readonly text: string;
  readonly submatches: readonly unknown[];
}

function grepContent(matches: readonly NativeGrepMatch[], truncated: boolean): string {
  const lines = matches.length === 0 ? ['No matches found'] : [`Found ${matches.length} matches`];
  let current = '';
  for (const match of matches) {
    if (match.entry.path !== current) {
      if (current !== '') lines.push('');
      lines.push(`${match.entry.path}:`);
      current = match.entry.path;
    }
    lines.push(`  Line ${match.line}: ${match.text}`);
  }
  if (truncated) {
    lines.push(
      '',
      `(Results are truncated: showing first ${matches.length} results. Consider using a more specific path or pattern.)`,
    );
  }
  return lines.join('\n');
}

function renderRead(relative: string, text: string, offset: number, limit: number): ToolResult {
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

function editMetadata(relative: string, oldString: string, newString: string): Record<string, unknown> {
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

/** Parse `path\0line:text\n` records as they arrive. */
class GrepStreamReader {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private bytes = 0;
  private stopped = false;

  constructor(
    private readonly emit: (record: { path: string; line: number; text: string }) => void,
    private readonly onStop: (reason: SearchReason) => void,
  ) {}

  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (!this.stopped) {
      this.buffer += this.decoder.write(chunk);
      this.drain();
      if (this.bytes > SEARCH_BYTE_LIMIT) this.onStop('cap');
    }
  }

  stop(): void {
    this.stopped = true;
    this.buffer = '';
  }

  end(): void {
    if (!this.stopped) {
      this.buffer += this.decoder.end();
      this.drain();
    }
  }

  private drain(): void {
    while (!this.stopped) {
      const nul = this.buffer.indexOf('\0');
      if (nul < 0) return;
      const newline = this.buffer.indexOf('\n', nul + 1);
      if (newline < 0) return;
      const file = this.buffer.slice(0, nul);
      const line = this.buffer.slice(nul + 1, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const colon = line.indexOf(':');
      const number = Number.parseInt(colon < 0 ? line : line.slice(0, colon), 10);
      this.emit({
        path: file,
        line: Number.isFinite(number) ? number : 1,
        text: colon < 0 ? '' : line.slice(colon + 1),
      });
    }
  }
}

/** Parse NUL-delimited path records as they arrive. */
class PathStreamReader {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private bytes = 0;
  private stopped = false;

  constructor(
    private readonly emit: (value: string) => void,
    private readonly onStop: (reason: SearchReason) => void,
  ) {}

  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    if (!this.stopped) {
      this.buffer += this.decoder.write(chunk);
      this.drain();
      if (this.bytes > SEARCH_BYTE_LIMIT) this.onStop('cap');
    }
  }

  stop(): void {
    this.stopped = true;
    this.buffer = '';
  }

  end(): void {
    if (!this.stopped) {
      this.buffer += this.decoder.end();
      this.drain();
    }
  }

  private drain(): void {
    while (!this.stopped) {
      const nul = this.buffer.indexOf('\0');
      if (nul < 0) return;
      const value = this.buffer.slice(0, nul).replace(/\n$/, '');
      this.buffer = this.buffer.slice(nul + 1);
      if (value.length > 0) this.emit(value);
    }
  }
}

interface SearchStreamResult {
  readonly records: string[];
  readonly matches: Array<{ path: string; line: number; text: string }>;
  readonly truncated: boolean;
  readonly reason?: SearchReason;
  readonly exitCode?: number | null;
  readonly stderrText: string;
}

/** Stream one attached search, cancelling at cap/timeout but draining to stream.end. */
async function runSearchStream(
  client: AgentClient,
  target: AttachedTarget,
  options: {
    readonly argv: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly cap: number;
    readonly kind: 'grep' | 'path';
    readonly root?: string;
    readonly timeoutMs?: number;
  },
): Promise<SearchStreamResult> {
  const records: string[] = [];
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let reason: SearchReason | undefined;
  let handle: Awaited<ReturnType<typeof startAttachedExec>> | undefined;
  let cancelPending = false;
  let exitCode: number | null | undefined;
  let stderrText = '';
  let reader: GrepStreamReader | PathStreamReader | undefined;

  const stop = (why: SearchReason): void => {
    if (reason !== undefined) return;
    reason = why;
    reader?.stop();
    if (handle !== undefined) void handle.cancel(2000).catch(() => {});
    else cancelPending = true;
  };
  const count = (): void => {
    if (reason !== undefined) return;
    const size = options.kind === 'grep' ? matches.length : records.length;
    if (size > options.cap) stop('cap');
  };
  reader = options.kind === 'grep'
    ? new GrepStreamReader((record) => {
      if (reason !== undefined) return;
      matches.push(record);
      count();
    }, stop)
    : new PathStreamReader((value) => {
      if (reason !== undefined) return;
      records.push(value);
      count();
    }, stop);

  try {
    handle = await startAttachedExec(client, target, {
      argv: options.argv,
      ...(options.root === undefined ? {} : { root: options.root }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onStdout: (chunk) => reader?.push(chunk),
    });
    if (cancelPending) void handle.cancel(2000).catch(() => {});
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs ?? SEARCH_TIMEOUT_MS);
    try {
      const result = await handle.result;
      reader?.end();
      exitCode = result.exitCode;
      stderrText = renderOutput(result.stderr).trim();
    } catch (error) {
      reader?.end();
      if (reason === undefined) throw error;
      if (error instanceof AgentError && error.code !== 'CANCELLED' && error.code !== 'OPERATION_UNKNOWN') {
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
    return {
      records,
      matches,
      truncated: reason !== undefined || records.length > options.cap || matches.length > options.cap,
      ...(reason === undefined ? {} : { reason }),
      ...(exitCode === undefined ? {} : { exitCode }),
      stderrText,
    };
  } catch (error) {
    if (handle !== undefined) await handle.cancel(2000).catch(() => {});
    throw error;
  }
}
function substitute(tokens: readonly string[], values: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    const exact = /^\{(pattern|path|include)\}$/.exec(token);
    if (exact) {
      const value = values[exact[1]!];
      if (value !== undefined) out.push(value);
    } else {
      out.push(token);
    }
  }
  return out;
}

function searchArgv(
  clause: SearchClause,
  values: { pattern?: string; path?: string; include?: string },
  flags: { literal?: boolean; caseInsensitive?: boolean; hidden?: boolean } = {},
): string[] {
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

function requireFlag(clause: SearchClause, name: 'literal' | 'caseInsensitive' | 'hidden', tool: string): void {
  if (clause[name] === undefined) {
    throw new AgentError('ROUTE_UNSUPPORTED', `tug route: declare search.${tool}.${name} to use this option, or use shell`);
  }
}

function notText(pathValue: string): AgentError {
  return new AgentError(
    'NOT_TEXT',
    `not a UTF-8 text file; download it with tug_download target="workspace" remotePath=${JSON.stringify(pathValue)}`,
    false,
    { path: pathValue },
  );
}

function makePatch(relative: string, oldString: string, newString: string): string {
  return `--- ${relative}\n+++ ${relative}\n@@\n-${oldString}\n+${newString}\n`;
}

export async function installAttachedTools(
  ctx: PluginContext,
  runtime: AttachedToolRuntime,
): Promise<() => Promise<void>> {
  const clients = new Map<string, AgentClient>();
  const instructions = new Set<string>();
  const knownDigests = new Map<string, { digest: string; mode?: string }>();
  const missing = new Set<string>();
  const digestKey = (session: AttachedSession, relative: string, root: string | undefined, context?: ToolContext): string =>
    `${context?.sessionID ?? ''}\0${session.target.workspaceId}\0${root ?? ''}\0${relative}`;

  const clientFor = async (session: AttachedSession, context: ToolContext | undefined): Promise<AgentClient> => {
    const key = `${session.host.alias}\0${session.target.attachment}\0${context?.sessionID ?? ''}`;
    const cached = clients.get(key);
    if (cached) return cached;
    const connect = runtime.connect ?? connectAttached;
    const client = await connect(session.target, runtime.agentPath === undefined ? {} : { agentPath: runtime.agentPath });
    await attachWorkspace(client, session.target, { register: false });
    clients.set(key, client);
    return client;
  };

  const closeAll = async (): Promise<void> => {
    for (const client of clients.values()) {
      try { client.close(); } catch { /* already gone */ }
    }
    clients.clear();
  };

  const ensureInstruction = async (session: AttachedSession, context: ToolContext | undefined): Promise<void> => {
    const sessionID = context?.sessionID;
    if (!sessionID || instructions.has(sessionID)) return;
    instructions.add(sessionID);
    const value = surfaceInstruction('attached', {
      host: session.host.alias,
      root: session.target.root,
      directory: session.directory,
      attachment: session.target.attachment,
      shellArgv: session.config.shellArgv ?? [session.config.shell, '-c'],
      roots: Object.entries(session.target.roots)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, root]) => ({ name, root })),
    });
    if (value === null) return;
    try {
      const instructionsApi = (ctx.session as any)?.instructions?.entry;
      if (instructionsApi?.put) await instructionsApi.put({ sessionID, key: 'tug-attached', value });
    } catch {
      // Older OpenCode builds have no instruction entries; routing still works.
    }
  };

  const routeFor = (session: AttachedSession, value: string) => routePath({
    path: value,
    directory: session.directory,
    root: session.target.root,
    roots: session.target.roots,
    metadata: METADATA_EXCEPTIONS,
    realpath: (candidate) => {
      try { return fs.realpathSync(candidate); } catch { return null; }
    },
  });

  const install = async (name: string, wrapper: (native: NativeTool, input: any, context: any) => Promise<any>): Promise<void> => {
    await ctx.tool.transform((tools: any) => {
      const native: NativeTool | undefined = tools.get?.(name);
      if (!native || typeof native.execute !== 'function' || typeof tools.update !== 'function') {
        missing.add(name);
        return;
      }
      for (const problem of nativeContractProblems(name, native.input, true)) missing.add(problem);
      tools.update(name, (tool: NativeTool) => {
        const original = tool.execute.bind(tool);
        tool.execute = async (input: any, context: any) => wrapper({ ...native, execute: (value: any, inner: any) => original(value, inner) }, input, context);
      });
    });
  };

  await Promise.all([
    install('read', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
      await ensureInstruction(session, context);
      const route = routeFor(session, typeof input?.path === 'string' ? input.path : '.');
      if (route.target === 'local') return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
      const askRead = (root: string | undefined, relative: string) =>
        runtime.assertPermission(ctx, context, 'tug.read', [permissionKey(session, relative, root)], {
          host: session.host.alias,
          attachment: session.target.attachment,
          path: relative,
          ...(root === undefined ? {} : { root }),
        });
      await askRead(route.root, route.relative);
      const client = await clientFor(session, context);
      try {
        const file = await readAttached(client, session.target, route.relative, {
          ...(route.root === undefined ? {} : { root: route.root }),
          ...(context?.signal === undefined ? {} : { signal: context.signal }),
          onResolved: askRead,
        });
        const finalRoot = file.rootName ?? route.root;
        const finalRelative = file.path;
        let text;
        try {
          text = decodeText(file.bytes);
        } catch (error) {
          if (error instanceof AgentError && error.code === 'NOT_TEXT') throw notText(finalRelative);
          throw error;
        }
        const offset = typeof input?.offset === 'number' ? input.offset : 1;
        const limit = typeof input?.limit === 'number' ? input.limit : 2000;
        knownDigests.set(digestKey(session, finalRelative, finalRoot, context), { digest: file.digest, ...(file.mode === undefined ? {} : { mode: file.mode }) });
        return tagged(
          renderRead(finalRelative, text.text, offset, limit),
          session,
          'attached',
          { digest: file.digest, mode: file.mode, mtimeMs: file.mtimeMs },
          finalRoot,
        );
      } catch (error) {
        if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && error.details.reason === 'not-regular') {
          const list = session.config.search?.list;
          if (list === undefined) throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: use glob to list a directory');
          const argv = searchArgv(list, { path: route.relative });
          const search = await runSearchStream(client, session.target, {
            argv,
            env: session.config.env,
            ...(context?.signal === undefined ? {} : { signal: context.signal }),
            cap: LIST_CAP,
            kind: 'path',
            ...(runtime.searchTimeoutMs === undefined ? {} : { timeoutMs: runtime.searchTimeoutMs }),
          });
          const names = search.records.slice(0, LIST_CAP);
          const entries = nativeDirectoryEntries(names, route.relative);
          const truncated = search.truncated || search.records.length > names.length;
          return tagged(
            withNativeOutput(
              native,
              { content: names.join('\n'), metadata: { truncated, ...(search.reason === undefined ? {} : { reason: search.reason }) } },
              { type: 'directory', entries, ...(truncated ? { next: names.length + 1 } : {}) },
            ),
            session,
            'attached',
          );
        }
        throw error;
      }
    }),
    install('write', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
      await ensureInstruction(session, context);
      const route = routeFor(session, typeof input?.path === 'string' ? input.path : '');
      if (route.target === 'local') return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
      const content = typeof input?.content === 'string' ? input.content : '';
      const bytes = encodeText(content);
      const askWrite = (root: string | undefined, relative: string) =>
        runtime.assertPermission(ctx, context, 'tug.write', [permissionKey(session, relative, root)], {
          host: session.host.alias,
          attachment: session.target.attachment,
          path: relative,
          ...(root === undefined ? {} : { root }),
        });
      await askWrite(route.root, route.relative);
      const client = await clientFor(session, context);
      let expected: string | undefined;
      let mode: string | undefined;
      let finalRoot = route.root;
      let finalRelative = route.relative;
      const key = digestKey(session, route.relative, route.root, context);
      const cached = knownDigests.get(key);
      try {
        const existing = await readAttached(client, session.target, route.relative, {
          ...(route.root === undefined ? {} : { root: route.root }),
          ...(context?.signal === undefined ? {} : { signal: context.signal }),
          onResolved: askWrite,
        });
        finalRoot = existing.rootName ?? route.root;
        finalRelative = existing.path;
        if (cached !== undefined && cached.digest !== existing.digest) {
          throw new AgentError('CONTENT_CHANGED', 'the attached file changed since it was read', false, {
            path: finalRelative, expected: cached.digest, actual: existing.digest,
          });
        }
        expected = existing.digest;
        mode = existing.mode;
      } catch (error) {
        if (error instanceof AgentError && error.code === 'CONTENT_CHANGED') throw error;
        if (!absentFile(error)) throw error;
        if (cached !== undefined) {
          throw new AgentError('CONTENT_CHANGED', 'the attached file disappeared since it was read', false, {
            path: route.relative, expected: cached.digest,
          });
        }
      }
      const written = await writeAttached(client, session.target, finalRelative, bytes, {
        overwrite: expected !== undefined,
        ...(expected === undefined ? {} : { expectedDigest: expected }),
        ...(mode === undefined ? {} : { mode }),
        createParents: true,
        ...(finalRoot === undefined ? {} : { root: finalRoot }),
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
        onResolved: askWrite,
      });
      const writtenRoot = written.rootName ?? finalRoot;
      const writtenRelative = written.path;
      knownDigests.set(digestKey(session, writtenRelative, writtenRoot, context), { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, ...(mode === undefined ? {} : { mode }) });
      const message = `${expected !== undefined ? 'Wrote' : 'Created'} file successfully: ${writtenRelative}`;
      return tagged(
        withNativeOutput(native, { content: message }, message),
        session,
        'attached',
        { path: writtenRelative },
        writtenRoot,
      );
    }),
    install('edit', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
      await ensureInstruction(session, context);
      const route = routeFor(session, typeof input?.path === 'string' ? input.path : '');
      if (route.target === 'local') return tagged(await native.execute({ ...input, path: route.path }, context), session, 'local', { path: route.path });
      if (input?.replaceAll === true) {
        throw new AgentError('INVALID_REQUEST', 'attached edits replace exactly one literal occurrence; replaceAll is not supported');
      }
      const oldString = typeof input?.oldString === 'string' ? input.oldString : '';
      const newString = typeof input?.newString === 'string' ? input.newString : '';
      const askWrite = (root: string | undefined, relative: string) =>
        runtime.assertPermission(ctx, context, 'tug.write', [permissionKey(session, relative, root)], {
          host: session.host.alias,
          attachment: session.target.attachment,
          path: relative,
          ...(root === undefined ? {} : { root }),
        });
      await askWrite(route.root, route.relative);
      const client = await clientFor(session, context);
      const key = digestKey(session, route.relative, route.root, context);
      const cached = knownDigests.get(key);
      const existing = await readAttached(client, session.target, route.relative, {
        ...(route.root === undefined ? {} : { root: route.root }),
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
        onResolved: askWrite,
      });
      const finalRoot = existing.rootName ?? route.root;
      const finalRelative = existing.path;
      if (cached !== undefined && cached.digest !== existing.digest) {
        throw new AgentError('CONTENT_CHANGED', 'the attached file changed since it was read', false, {
          path: finalRelative, expected: cached.digest, actual: existing.digest,
        });
      }
      const decoded = decodeText(existing.bytes);
      const applied = applyEdit({ ...decoded, size: existing.bytes.length, digest: existing.digest }, oldString, newString);
      const bytes = encodeText(applied.text);
      const written = await writeAttached(client, session.target, finalRelative, bytes, {
        overwrite: true,
        expectedDigest: existing.digest,
        ...(existing.mode === undefined ? {} : { mode: existing.mode }),
        createParents: false,
        ...(finalRoot === undefined ? {} : { root: finalRoot }),
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
        onResolved: askWrite,
      });
      const writtenRoot = written.rootName ?? finalRoot;
      const writtenRelative = written.path;
      knownDigests.set(digestKey(session, writtenRelative, writtenRoot, context), { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, ...(existing.mode === undefined ? {} : { mode: existing.mode }) });
      const metadata = editMetadata(writtenRelative, oldString, newString);
      const message = `Edited ${writtenRelative} (1 replacement)`;
      return tagged(
        withNativeOutput(native, { content: message, metadata: metadata as Record<string, unknown> }, message),
        session,
        'attached',
        { path: writtenRelative },
        writtenRoot,
      );
    }),
    install('glob', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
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
      if (clause === undefined) throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: no search.glob clause; use shell');
      const hidden = input?.hidden === true;
      if (hidden) requireFlag(clause, 'hidden', 'glob');
      const limit = typeof input?.limit === 'number' && Number.isFinite(input.limit)
        ? Math.max(1, Math.min(Math.trunc(input.limit), GLOB_LIMIT_MAX))
        : GLOB_LIMIT_DEFAULT;
      const argv = searchArgv(clause, {
        pattern,
        ...(route.relative === '.' ? {} : { path: route.relative }),
      }, { hidden });
      const client = await clientFor(session, context);
      const search = await runSearchStream(client, session.target, {
        argv,
        ...(route.root === undefined ? {} : { root: route.root }),
        env: session.config.env,
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
        cap: limit,
        kind: 'path',
        ...(runtime.searchTimeoutMs === undefined ? {} : { timeoutMs: runtime.searchTimeoutMs }),
      });
      const all = search.records;
      const files = all.slice(0, limit);
      const entries = nativeFileEntries(attachedRootPath(session.target, route.root), files);
      const truncated = search.truncated || all.length > files.length;
      if (!truncated) searchExit(search.exitCode ?? null, search.stderrText, clause, 'attached');
      return tagged(
        withNativeOutput(
          native,
          { content: globContent(entries, truncated), metadata: { count: entries.length, truncated, ...(search.reason === undefined ? {} : { reason: search.reason }) } },
          entries,
        ),
        session,
        'attached',
        {},
        route.root,
      );
    }),
    install('grep', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
      await ensureInstruction(session, context);
      const pattern = typeof input?.pattern === 'string' ? input.pattern : '';
      const route = routeFor(session, typeof input?.path === 'string' ? input.path : '.');
      if (route.target === 'local') return tagged(await native.execute({ ...input, ...(typeof input?.path === 'string' ? { path: route.path } : {}) }, context), session, 'local');
      const clause = session.config.search?.grep;
      if (clause === undefined) throw new AgentError('ROUTE_UNSUPPORTED', 'tug route: no search.grep clause; use shell');
      const include = typeof input?.include === 'string' ? input.include : undefined;
      const literal = input?.literal === true;
      const caseInsensitive = input?.caseSensitive === false;
      if (literal) requireFlag(clause, 'literal', 'grep');
      if (caseInsensitive) requireFlag(clause, 'caseInsensitive', 'grep');
      const argv = searchArgv(clause, {
        pattern,
        ...(route.relative === '.' ? {} : { path: route.relative }),
        ...(include === undefined ? {} : { include }),
      }, { literal, caseInsensitive });
      const client = await clientFor(session, context);
      const search = await runSearchStream(client, session.target, {
        argv,
        ...(route.root === undefined ? {} : { root: route.root }),
        env: session.config.env,
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
        cap: SEARCH_CAP,
        kind: 'grep',
        ...(runtime.searchTimeoutMs === undefined ? {} : { timeoutMs: runtime.searchTimeoutMs }),
      });
      const parsed = search.matches.filter((entry) => Number.isInteger(entry.line) && entry.line > 0);
      const matches = parsed.slice(0, SEARCH_CAP).map((entry): NativeGrepMatch => ({
        entry: { path: projectRelativePath(attachedRootPath(session.target, route.root), entry.path), type: 'file' },
        line: entry.line,
        offset: 0,
        text: entry.text.length > GREP_LINE_MAX ? `${entry.text.slice(0, GREP_LINE_MAX)}…` : entry.text,
        submatches: [],
      }));
      const truncated = search.truncated || parsed.length > matches.length;
      if (!truncated) searchExit(search.exitCode ?? null, search.stderrText, clause, 'attached');
      return tagged(
        withNativeOutput(
          native,
          { content: grepContent(matches, truncated), metadata: { matches: matches.length, truncated, ...(search.reason === undefined ? {} : { reason: search.reason }) } },
          matches,
        ),
        session,
        'attached',
        {},
        route.root,
      );
    }),
    install('shell', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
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
      const rootPath = attachedRootPath(session.target, route.root);
      const argv = [...(session.config.shellArgv ?? [session.config.shell, '-c']), command];
      const metadata = {
        workspace: session.config.name,
        host: session.host.alias,
        attachment: session.target.attachment,
        ...(route.root === undefined ? {} : { root: route.root }),
        rootPath,
        argv,
        cwd: cwd ?? '.',
      };
      await runtime.assertPermission(ctx, context, 'tug.run', [JSON.stringify(metadata)], metadata, [JSON.stringify(metadata)]);
      await runtime.assertPermission(ctx, context, 'shell', [command], metadata, [command]);
      if (input?.background === true) {
        const sessionID = context?.sessionID;
        if (typeof sessionID !== 'string' || sessionID.length === 0) {
          throw new AgentError('INVALID_REQUEST', 'an attached background shell requires a session id');
        }
        if (runtime.startBackground === undefined) {
          throw new AgentError('SUPERVISOR_UNAVAILABLE', 'the attached background job path is not configured; retry after the plugin reloads', true);
        }
        const start = (root: string | undefined, workdir: string | undefined) => runtime.startBackground!({
          session,
          context,
          argv,
          ...(workdir === undefined ? {} : { cwd: workdir }),
          ...(root === undefined ? {} : { root }),
          env: session.config.env,
          ...(typeof input?.timeout === 'number' ? { timeoutMs: input.timeout } : {}),
        });
        let record;
        try {
          record = await start(route.root, cwd);
        } catch (error) {
          if (!(error instanceof AgentError) || error.code !== 'PATH_UNSAFE' || typeof error.details.resolved !== 'string') {
            throw error;
          }
          // One follow-up for a workdir that resolves into another registered root. The second
          // start has no catch of its own; a second PATH_UNSAFE goes to the job/status.
          const retryRoot = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
          const retryCwd = error.details.resolved;
          const retryMetadata = {
            ...metadata,
            ...(retryRoot === undefined ? { root: undefined } : { root: retryRoot }),
            rootPath: attachedRootPath(session.target, retryRoot),
            cwd: retryCwd,
          };
          await runtime.assertPermission(ctx, context, 'tug.run', [JSON.stringify(retryMetadata)], retryMetadata as Record<string, unknown>, [JSON.stringify(retryMetadata)]);
          await runtime.assertPermission(ctx, context, 'shell', [command], retryMetadata as Record<string, unknown>, [command]);
          record = await start(retryRoot, retryCwd);
        }
        const notice = `Background job ${record.jobId} started; fetch its output with tug_job_status jobId=${record.jobId}`;
        return tagged(
          withNativeOutput(
            native,
            { content: notice, metadata: { jobId: record.jobId, background: true } },
            { output: notice, exitCode: null, wallTimeSeconds: 0 },
          ),
          session,
          'attached',
        );
      }
      const client = await clientFor(session, context);
      const run = (root: string | undefined, workdir: string | undefined) => execAttached(client, session.target, {
        argv,
        ...(workdir === undefined ? {} : { cwd: workdir }),
        ...(root === undefined ? {} : { root }),
        env: session.config.env,
        ...(typeof input?.timeout === 'number' ? { timeoutMs: input.timeout } : {}),
        signal: context?.signal,
      });
      let result;
      let resultRoot = route.root;
      try {
        result = await run(route.root, cwd);
      } catch (error) {
        if (!(error instanceof AgentError) || error.code !== 'PATH_UNSAFE' || typeof error.details.resolved !== 'string') {
          throw error;
        }
        // One follow-up for a workdir that resolves into another registered root. The second
        // attempt has no catch of its own; a second PATH_UNSAFE goes to the model.
        const retryRoot = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
        const retryCwd = error.details.resolved;
        const retryMetadata = {
          ...metadata,
          ...(retryRoot === undefined ? { root: undefined } : { root: retryRoot }),
          rootPath: attachedRootPath(session.target, retryRoot),
          cwd: retryCwd,
        };
        await runtime.assertPermission(ctx, context, 'tug.run', [JSON.stringify(retryMetadata)], retryMetadata as Record<string, unknown>, [JSON.stringify(retryMetadata)]);
        await runtime.assertPermission(ctx, context, 'shell', [command], retryMetadata as Record<string, unknown>, [command]);
        resultRoot = retryRoot;
        result = await run(retryRoot, retryCwd);
      }
      const stdout = renderOutput(result.stdout);
      const stderr = renderOutput(result.stderr);
      const body = stdout + stderr;
      if (result.exitCode !== 0) {
        throw new AgentError('COMMAND_FAILED', body || `command exited ${result.exitCode}`, false, {
          exitCode: result.exitCode,
          jobId: result.jobId,
        });
      }
      return tagged(
        withNativeOutput(native, { content: body, metadata: { exitCode: result.exitCode, jobId: result.jobId } }, { output: body, exitCode: result.exitCode, wallTimeSeconds: 0 }),
        session,
        'attached',
        {},
        resultRoot,
      );
    }),
    install('patch', async (native, input, context) => {
      const session = await attachedSession(ctx, context);
      if (!session) return native.execute(input, context);
      const patch = typeof input?.patchText === 'string' ? input.patchText : '';
      const route = routePatch(patch, {
        directory: session.directory,
        root: session.target.root,
        metadata: METADATA_EXCEPTIONS,
        realpath: (candidate) => {
          try { return fs.realpathSync(candidate); } catch { return null; }
        },
      });
      if (route.target === 'local') {
        if (session.target.root !== session.directory && patch.includes(`${session.target.root}/`)) {
          throw new AgentError('ROUTE_UNSUPPORTED', `tug route: rewrite local patch paths under ${session.directory}; ${session.target.root} is the remote tree`);
        }
        return tagged(await native.execute(input, context), session, 'local');
      }
      if (route.target === 'refused') throw new AgentError(route.code, route.message, false, route.path === undefined ? {} : { path: route.path });
    throw new AgentError('ROUTE_UNSUPPORTED', 'attached patches are not supported');
    }),
  ]);

  const routing: RoutingStatus = missing.size === 0
    ? { state: 'ok', missing: [] }
    : { state: 'degraded', missing: [...missing].sort() };
  runtime.onRouting?.(routing);
  return closeAll;
}
