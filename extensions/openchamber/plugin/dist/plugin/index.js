/** Official OpenCode V2 plugin surface over tug.agent.v1. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configDirOf, hostAllows, createProjectFromRegistry, loadHostsOnlyConfig, loadSessionConfig, workspaceLabel } from '../config.js';
import { parseDurationMs } from '../duration.js';
import { agentPathOverride, assertNoRemovedEnvironment } from '../env.js';
import { TugError, friendlyErrorMessage } from '../errors.js';
import { HostUnreachableError, hostViews, probeHost, resolveHost, selectHost, withProbes } from '../hosts.js';
import { assertRelativePath } from '../paths.js';
import { inspectProcesses, unavailableProcessReport } from '../processes.js';
import { configuredStateRoot, writeConfigPointer } from '../jobs/paths.js';
import { createFileScanCacheStore } from '../protocol/scan-cache.js';
import { emptyScanStats } from '../protocol/workspace.js';
import { commandLabelOf, exitLabelOf, stateLabelOf, targetLabelOf } from '../labels.js';
import { prepareBackgroundRun, prepareRunSelection, runWorkspace, syncOnlyState } from '../run.js';
import { MODEL_TEXT_MAX_CHARS } from '../remote-text.js';
import { scratchConfig } from '../scratch.js';
import { attachedState, poolSummary, replicaState } from '../status.js';
import { AgentError } from '../protocol/errors.js';
import { PhaseTimings } from '../timing.js';
import { transferSourceIdentity, transferTargetIdentity, compileMatcherDigest, connectHost, downloadFile, DOWNLOAD_IDLE_TIMEOUT_MS, DOWNLOAD_TOTAL_TIMEOUT_MS, getRemoteBytes, openWorkspaceReadOnly, execCommand, recoverWorkspace, poolStatus, putRemoteBytes, status, storeGc, syncWorkspace, uploadFile, } from '../protocol/operations.js';
import { endpointFields, endpointIdentity, connectionOptionsFor } from '../protocol/transport.js';
import { countTextLines, decodeText, encodeText, applyEdit, assertEditableText, editSnippet, EDIT_PREVIEW_CHARS, lineWindow, PERMISSION_PREVIEW_CHARS, REMOTE_READ_DEFAULT_LINES, REMOTE_TEXT_MAX_FILE_BYTES, } from '../remote-text.js';
import { remotePathKey, withRemotePathLock } from './remote-lock.js';
import { BackgroundJobs } from './background.js';
import { installAttachedTools } from './attached-tools.js';
import { ROUTING_OK } from './native-contract.js';
import { evaluateSurface, surfaceStatus, surfaceSummary, } from './surface.js';
import { writeRoutingStatus } from './routing-status.js';
import { attachWorkspace, attachedRootPath, attachedTarget, connectAttached, execAttached, probeAttached, readAttached, writeAttached } from '../attached.js';
import { renderOutput } from '../protocol/output.js';
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const stringArray = { type: 'array', items: string };
const target = { type: 'string', enum: ['workspace', 'scratch'] };
function schema(properties, required = []) {
    return { type: 'object', properties, required, additionalProperties: false };
}
function output(properties, required = []) {
    return schema(properties, required);
}
const PROBED_HOST_FIELDS = {
    reachable: { type: 'boolean' },
    reason: { type: ['string', 'null'] },
    agent: {
        type: ['object', 'null'],
        properties: { version: string, os: string, arch: string },
        required: ['version', 'os', 'arch'],
    },
    state: {
        type: ['object', 'null'],
        properties: { fsType: string, network: { type: 'boolean' } },
        required: ['fsType', 'network'],
    },
    space: {
        type: ['object', 'null'],
        properties: { freeBytes: { type: 'number' }, totalBytes: { type: 'number' } },
        required: ['freeBytes', 'totalBytes'],
    },
};
const PROBED_HOST_REQUIRED = ['reachable', 'reason', 'agent', 'state', 'space'];
function jsonResult(value, metadata) {
    return { content: JSON.stringify(value), output: value, metadata };
}
function attachedOf(config) {
    if (!config.attached)
        return null;
    const host = config.hosts[config.attached.host];
    if (!host) {
        throw new AgentError('PROJECT_UNAVAILABLE', `the attached host ${config.attached.host} is not configured`);
    }
    return { target: attachedTarget(host, config.attached.attachment), host };
}
async function withAttachedClient(target, call, connect = connectAttached) {
    const client = await connect(target, { agentPath: agentPath() });
    try {
        await attachWorkspace(client, target, { register: false });
        return await call(client);
    }
    finally {
        client.close();
    }
}
async function receiveAttachedFile(client, target, relative, destination, overwrite, signal) {
    if (!overwrite && fs.existsSync(destination))
        throw new AgentError('DEST_EXISTS', destination);
    const attempt = async (pathValue) => {
        const reply = (await client.request('transfer.get', {
            workspaceId: target.workspaceId,
            path: pathValue,
        }, DOWNLOAD_TOTAL_TIMEOUT_MS));
        const temporary = path.join(path.dirname(destination), `.tug-download-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        try {
            await client.collectToFile(reply.streamId, temporary, {
                initialCredit: 8 * 1024 * 1024,
                timeoutMs: DOWNLOAD_TOTAL_TIMEOUT_MS,
                idleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
                ...(signal === undefined ? {} : { signal }),
            });
            const hasher = createHash('sha256');
            for await (const chunk of fs.createReadStream(temporary))
                hasher.update(chunk);
            const digest = `sha256:${hasher.digest('hex')}`;
            if (digest !== reply.digest) {
                throw new AgentError('BLOB_CORRUPT', `${relative} digest mismatch`, true);
            }
            const size = fs.statSync(temporary).size;
            if (size !== reply.size) {
                throw new AgentError('BLOB_CORRUPT', `${relative} arrived with ${size} of ${reply.size} bytes`, true);
            }
            fs.renameSync(temporary, destination);
            return { bytes: size, digest, path: reply.path };
        }
        catch (error) {
            try {
                fs.unlinkSync(temporary);
            }
            catch { /* already gone */ }
            throw error;
        }
    };
    try {
        return await attempt(relative);
    }
    catch (error) {
        if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
            return attempt(error.details.resolved);
        }
        throw error;
    }
}
function truncated(value, max = MODEL_TEXT_MAX_CHARS) {
    return value.length <= max ? value : `${value.slice(0, max)}\n…[truncated]`;
}
function shellQuote(value) {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value))
        return value;
    return `'${value.replaceAll("'", `'"'"'`)}'`;
}
function commandText(argv) {
    return argv.map(shellQuote).join(' ');
}
function agentPath() {
    return agentPathOverride() ?? 'tug-agent';
}
/**
 * The adapter policy for the advisory scan cache. This is one of the only two places that read
 * `TUG_SCAN_CACHE`; the scan itself never sees an environment variable.
 *
 * The cache is on by default since 0.16.5: only `off` disables it, `verify` additionally hashes
 * every file, and any other value (unset included) uses the cache.
 */
export function scanCacheOptionsFor(env = process.env) {
    const value = env.TUG_SCAN_CACHE;
    if (value === 'off')
        return {};
    return {
        scanCache: createFileScanCacheStore(path.join(configuredStateRoot(env), 'scan-cache', 'v1')),
        ...(value === 'verify' ? { scanVerify: true } : {}),
    };
}
async function sessionDirectoryOf(ctx, context) {
    const sessionID = context?.sessionID;
    // Without a session there is nothing to resolve: CLI runs and direct tests carry no session.
    if (!sessionID)
        return ctx.location?.directory ?? process.cwd();
    if (!ctx.session) {
        throw new AgentError('SESSION_UNRESOLVED', `cannot resolve the workspace of session ${sessionID}: the plugin context has no session API`);
    }
    let info;
    try {
        info = await ctx.session.get({ sessionID });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new AgentError('SESSION_UNRESOLVED', `cannot resolve the workspace of session ${sessionID}: ${message}`);
    }
    const directory = info?.location?.directory;
    if (typeof directory !== 'string' || !directory.startsWith('/')) {
        throw new AgentError('SESSION_UNRESOLVED', `cannot resolve the workspace of session ${sessionID}: the session has no absolute directory`);
    }
    return directory;
}
function configErrorOf(error) {
    if (error instanceof TugError) {
        return new AgentError(error.code === 'config-missing' ? 'CONFIG_MISSING' : 'CONFIG_INVALID', [
            error.message,
            error.details?.hint,
        ].filter(Boolean).join(' '));
    }
    return error;
}
async function workspaceOf(ctx, context) {
    const directory = await sessionDirectoryOf(ctx, context);
    try {
        return loadSessionConfig(directory).config;
    }
    catch (error) {
        throw configErrorOf(error);
    }
}
/** `tug_hosts` remains useful in a projectless chat without a default workspace. */
async function hostsWorkspaceOf(ctx, context) {
    const directory = await sessionDirectoryOf(ctx, context);
    try {
        return loadSessionConfig(directory).config;
    }
    catch (error) {
        if (error instanceof TugError && error.code === 'config-missing') {
            try {
                return loadHostsOnlyConfig(directory);
            }
            catch {
                // Fall through to the original missing-project message.
            }
        }
        throw configErrorOf(error);
    }
}
function targetOf(input) {
    if (input.target === 'scratch')
        return 'scratch';
    if (input.target === 'workspace')
        return 'workspace';
    return undefined;
}
function assertSurface(tool, context) {
    const result = evaluateSurface(tool, context);
    if (result.verdict === 'refused')
        throw new AgentError(result.code, result.alternative);
}
/** The root a resolved operation touches; the capability itself is checked at the point of use. */
function surfaceRootOf(config, target) {
    if (target === 'scratch')
        return 'scratch';
    return config.attached ? 'attached' : 'managed';
}
function surfaceCapabilityOf(rootKind) {
    return rootKind === 'attached' ? 'present' : '-';
}
function positiveInteger(value, name) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new AgentError('INVALID_REQUEST', `${name} must be a positive integer`);
    }
    return value;
}
/** Resolve the explicit target; absent target means the session's project. */
async function workspaceOfTarget(ctx, context, target, tool) {
    if (target === 'scratch') {
        const directory = await sessionDirectoryOf(ctx, context);
        try {
            return scratchConfig({
                seed: context?.sessionID ?? directory,
                directory,
            });
        }
        catch (error) {
            throw configErrorOf(error);
        }
    }
    try {
        return await workspaceOf(ctx, context);
    }
    catch (error) {
        if (error instanceof AgentError && error.code === 'CONFIG_MISSING' && target === undefined) {
            // The table owns the TARGET_REQUIRED alternative; the CONFIG_MISSING text stays the
            // configuration error so an explicit target keeps its detailed message.
            assertSurface(tool, {
                rootKind: 'projectless',
                target: '-',
                hostAllow: '-',
                capability: '-',
            });
        }
        throw error;
    }
}
function hostOf(config, input, operation, surface) {
    const alias = input.host;
    if (typeof alias !== 'string' || alias.length === 0)
        throw new AgentError('INVALID_REQUEST', 'host is required');
    const host = config.hosts[alias];
    if (!host) {
        throw new AgentError('INVALID_REQUEST', `unknown host ${JSON.stringify(alias)}; known: ${Object.keys(config.hosts).join(', ')}`);
    }
    if (surface !== undefined) {
        const hostAllow = operation === undefined ? '-' : hostAllows(host, operation) ? 'allowed' : 'not-allowed';
        const result = evaluateSurface(surface.tool, {
            rootKind: surface.rootKind,
            target: surface.target,
            hostAllow,
            capability: hostAllow === 'not-allowed' ? '-' : surfaceCapabilityOf(surface.rootKind),
        });
        if (result.verdict === 'refused') {
            // Keep the existing alias-qualified message for the allowlist refusal; the table owns the
            // decision and every other code's alternative text.
            const message = result.code === 'HOST_NOT_ALLOWED'
                ? `host ${JSON.stringify(alias)} is not allowed for ${operation}`
                : result.alternative;
            throw new AgentError(result.code, message);
        }
    }
    else if (operation !== undefined && !hostAllows(host, operation)) {
        throw new AgentError('HOST_NOT_ALLOWED', `host ${JSON.stringify(alias)} is not allowed for ${operation}`);
    }
    return host;
}
function hostPolicy(host) {
    return { maxReplicas: host.maxReplicas, idleMs: host.replicaIdleHours * 3_600_000 };
}
function sessionIDOf(context) {
    if (!context?.sessionID)
        throw new AgentError('INVALID_REQUEST', 'this operation requires an OpenCode session');
    return context.sessionID;
}
/** Stable affinity key for a tool invocation. */
function ownerOf(context) {
    return `session:${sessionIDOf(context)}`;
}
async function assertPermission(ctx, context, action, resources, metadata, save) {
    if (!ctx.permission)
        return;
    const input = {
        sessionID: sessionIDOf(context),
        agent: context?.agent,
        source: { type: 'tool', messageID: context?.messageID, id: context?.id },
        action,
        resources,
        metadata,
    };
    // The permission schema validates a present save field as an array; an
    // explicit undefined is rejected by the runtime.
    if (save !== undefined)
        input.save = save;
    await ctx.permission.assert(input);
}
function progressReporter(context) {
    let last = 0;
    return async (update) => {
        const now = Date.now();
        if (now - last < 200 && update.phase !== 'done')
            return;
        last = now;
        await context?.progress?.(update);
    };
}
async function withClientBase(host, context, run, options = {}) {
    const connect = options.connect ?? connectHost;
    const client = await connect(host, connectionOptionsFor(host.transport, agentPath()));
    if (context?.signal?.aborted) {
        client.close();
        throw new AgentError('CANCELLED', 'operation cancelled');
    }
    const onAbort = () => client.close();
    if (options.closeOnAbort !== false)
        context?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
        return await run(client);
    }
    catch (error) {
        if (error instanceof AgentError) {
            throw new AgentError(error.code, friendlyErrorMessage(error), error.retryable, error.details);
        }
        throw error;
    }
    finally {
        context?.signal?.removeEventListener('abort', onAbort);
        client.close();
    }
}
function syncOutput(config, host, mode, result) {
    const items = result.changes.slice(0, 200);
    return {
        workspace: workspaceLabel(config),
        workspaceId: config.name,
        workspaceSource: config.source ?? 'file',
        host: host.alias,
        mode,
        modeLabel: mode === 'apply' ? 'Applied' : 'Planned',
        planDigest: result.planDigest,
        planToken: result.planToken ?? null,
        generation: result.generation ?? null,
        manifestDigest: result.manifestDigest ?? null,
        changes: result.changes.length,
        changesTruncated: result.changes.length > items.length,
        needed: result.needed.length,
        foreign: result.foreign.length,
        foreignDigest: result.foreignDigest ?? null,
        ownershipRequired: result.ownershipRequired,
        foreignItems: result.foreign.slice(0, 200),
        sweepSkipped: result.sweepSkipped ?? [],
        source: result.source,
        items,
    };
}
function validateExec(config, host, input) {
    if (!Array.isArray(input.argv) || input.argv.length === 0) {
        throw new AgentError('INVALID_REQUEST', 'argv must contain at least one command');
    }
    const argv = input.argv.map(String);
    const timeoutMs = typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds)
        ? input.timeoutSeconds * 1000
        : undefined;
    const inputEnv = input.env && typeof input.env === 'object'
        ? Object.fromEntries(Object.entries(input.env).map(([key, value]) => [key, String(value)]))
        : {};
    const unsafeEnv = Object.keys(inputEnv).filter((key) => /^(PATH|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHONPATH|BASH_ENV|ENV|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|PERL5OPT|RUBYOPT|PYTHONSTARTUP)$/.test(key));
    if (unsafeEnv.length > 0) {
        throw new AgentError('INVALID_REQUEST', `execution-sensitive environment variables must be declared in the project config: ${unsafeEnv.join(', ')}`);
    }
    const env = { ...config.env, ...inputEnv };
    let cwd;
    if (typeof input.cwd === 'string') {
        try {
            cwd = assertRelativePath(input.cwd);
        }
        catch (error) {
            throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
        }
    }
    const command = commandText(argv);
    const envDigest = createHash('sha256').update(JSON.stringify(Object.entries(env).sort(([left], [right]) => left.localeCompare(right)))).digest('hex');
    const descriptor = JSON.stringify({
        workspace: workspaceLabel(config),
        host: host.alias,
        cwd: cwd ?? '.',
        envKeys: Object.keys(env).sort(),
        envDigest,
        argv,
    });
    return {
        argv,
        ...(cwd === undefined ? {} : { cwd }),
        env,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        command,
        descriptor,
        metadata: {
            workspace: workspaceLabel(config),
            host: host.alias,
            argv,
            cwd: cwd ?? '.',
            envKeys: Object.keys(env).sort(),
        },
    };
}
async function assertShellPermission(ctx, context, exec, extra = {}) {
    const metadata = { ...exec.metadata, ...extra };
    await assertPermission(ctx, context, 'shell', [exec.command], metadata, [exec.command]);
}
function syncLabelOf(sync) {
    if (!sync)
        return 'Not synced';
    return sync.changes === 0 ? 'Up to date' : `${sync.changes} change${sync.changes === 1 ? '' : 's'}`;
}
export function runOutput(config, host, argv, background, state, sync, exec, jobId, supervised = false, target = 'workspace', replicaId) {
    const exitCode = exec?.exitCode ?? null;
    const signal = exec?.signal ?? null;
    const nextStep = state === 'sync-required'
        ? 'Review the changes, then run tug_run with sync=apply or tug_sync apply.'
        : state === 'sync-planned'
            ? 'Plan only: no command ran. Apply the sync when you are ready.'
            : background
                ? supervised
                    ? 'The session resumes when the job finishes.'
                    : 'The job is bound to this OpenCode runtime; a restart reports it as interrupted.'
                : state === 'succeeded'
                    ? 'No action needed.'
                    : state === 'cancelled'
                        ? 'The job was cancelled.'
                        : 'Inspect stderr or call tug_job_status for a background job.';
    return {
        workspace: workspaceLabel(config),
        workspaceId: config.name,
        workspaceSource: config.source ?? 'file',
        target,
        targetLabel: targetLabelOf(target),
        host: host.alias,
        argv,
        commandLabel: commandLabelOf(argv),
        background,
        modeLabel: background ? (supervised ? 'Background job · detached' : 'Background job') : 'Foreground',
        state,
        stateLabel: stateLabelOf(state),
        exitCode,
        exitLabel: exitLabelOf(exitCode, signal, state),
        signal,
        jobId,
        supervised,
        replicaId: background
            ? replicaId ?? exec?.replicaId ?? null
            : exec?.replicaId ?? sync?.replicaId ?? null,
        syncLabel: target === 'scratch' || target === 'attached' ? 'Remote-only' : syncLabelOf(sync),
        syncChanges: sync?.changes ?? 0,
        syncGeneration: sync?.generation ?? null,
        syncPlanDigest: sync?.planDigest ?? null,
        syncPlanToken: sync?.planToken ?? null,
        syncItems: sync?.items ?? [],
        syncTruncated: sync?.changesTruncated ?? false,
        stdout: exec ? renderOutput(exec.stdout) : '',
        stderr: exec ? renderOutput(exec.stderr) : '',
        nextStep,
    };
}
export function storedJobOutput(record) {
    return {
        workspace: record.workspace,
        target: record.target ?? 'workspace',
        targetLabel: targetLabelOf(record.target ?? 'workspace'),
        host: record.host,
        jobId: record.jobId,
        argv: record.argv,
        commandLabel: commandLabelOf(record.argv),
        state: record.state,
        stateLabel: stateLabelOf(record.state),
        runLabel: record.supervised === true ? 'Detached supervisor' : 'OpenCode runtime',
        supervised: record.supervised === true,
        replicaId: record.replicaId ?? null,
        generation: record.generation ?? null,
        manifestDigest: record.manifestDigest ?? null,
        exitCode: record.exitCode ?? null,
        exitLabel: exitLabelOf(record.exitCode ?? null, record.signal ?? null, record.state),
        signal: record.signal ?? null,
        startedAt: record.startedAt,
        endedAt: record.endedAt ?? null,
        stdoutBytes: record.stdoutBytes,
        stderrBytes: record.stderrBytes,
        stdoutTail: record.stdoutTail,
        stderrTail: record.stderrTail,
        stdoutLog: record.stdoutLog ?? null,
        stderrLog: record.stderrLog ?? null,
        error: record.error ?? null,
    };
}
export default {
    id: 'tug',
    async setup(ctx, options = {}) {
        assertNoRemovedEnvironment();
        try {
            // The service is started without this process's environment; the pointer keeps both on the
            // directory the plugin actually reads.
            writeConfigPointer(configDirOf());
        }
        catch {
            // The pointer is an optimization; a read-only temp directory must not break the plugin.
        }
        const scanOptions = scanCacheOptionsFor();
        const connect = options.connect ?? connectHost;
        const connectAttachment = options.connectAttached ?? connectAttached;
        const withAttached = (target, run) => withAttachedClient(target, run, connectAttachment);
        const withClient = (host, context, run, clientOptions = {}) => withClientBase(host, context, run, { ...clientOptions, connect });
        const registry = new BackgroundJobs(ctx, agentPath());
        await registry.recoverInterrupted();
        registry.watchSessionDeletion();
        /** One foreground execution body; callers assert permissions. */
        const runForeground = async (context, config, host, exec, selected, options) => {
            const progress = progressReporter(context);
            const timings = new PhaseTimings();
            if (selected === 'scratch') {
                const result = await withClient(host, context, (client) => execCommand(client, {
                    workspaceId: config.name,
                    root: host.root,
                    argv: exec.argv,
                    cwd: exec.cwd,
                    env: exec.env,
                    timeoutMs: exec.timeoutMs,
                    owner: ownerOf(context),
                    ...hostPolicy(host),
                    timings,
                    unmanaged: true,
                    signal: context?.signal,
                    onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                }), { closeOnAbort: false });
                timings.finish();
                return {
                    result: { state: result.state, sync: null, exec: result, scan: emptyScanStats(), timings: timings.snapshot() },
                    timings: timings.snapshot(),
                };
            }
            const result = await withClient(host, context, (client) => runWorkspace(client, config, host, {
                cwd: exec.cwd,
                env: exec.env,
                timeoutMs: exec.timeoutMs,
                sync: options.sync,
                excludes: options.extra,
                owner: ownerOf(context),
                ...hostPolicy(host),
                timings,
                ...scanOptions,
                ...(options.prepared === undefined ? {} : { prepared: options.prepared }),
                signal: context?.signal,
                onSyncProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                argv: exec.argv,
                unmanaged: false,
                onExecProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
            }), { closeOnAbort: false });
            return { result, timings: result.timings };
        };
        /** One background start body; callers assert permissions. */
        const startBackground = async (context, config, host, exec, selected, options) => {
            const progress = progressReporter(context);
            const timings = new PhaseTimings();
            const prepared = selected === 'scratch'
                ? { sync: null, required: false, pin: null, syncPolicy: null, scan: emptyScanStats() }
                : await withClient(host, context, (client) => prepareBackgroundRun(client, config, host, {
                    cwd: exec.cwd,
                    env: exec.env,
                    timeoutMs: exec.timeoutMs,
                    sync: options.sync,
                    excludes: options.extra,
                    owner: ownerOf(context),
                    ...hostPolicy(host),
                    timings,
                    ...scanOptions,
                    ...(options.prepared === undefined ? {} : { prepared: options.prepared }),
                    signal: context?.signal,
                    onSyncProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                    argv: exec.argv,
                }), { closeOnAbort: false });
            timings.finish();
            const syncOnly = syncOnlyState(options.sync, prepared.required);
            if (syncOnly !== null) {
                return {
                    record: null,
                    result: jsonResult(runOutput(config, host, exec.argv, true, syncOnly, prepared.sync, null, '', false, selected), { host: host.alias, target: selected, timings: timings.snapshot(), scan: prepared.scan }),
                };
            }
            const record = await registry.start({
                config,
                host,
                sessionID: sessionIDOf(context),
                argv: exec.argv,
                cwd: exec.cwd,
                env: exec.env,
                timeoutMs: exec.timeoutMs,
                ...(typeof prepared.sync?.generation === 'number' ? { expectedGeneration: prepared.sync.generation } : {}),
                ...(typeof prepared.sync?.manifestDigest === 'string'
                    ? { expectedManifestDigest: prepared.sync.manifestDigest }
                    : {}),
                ...(typeof prepared.sync?.replicaId === 'number' ? { preferReplica: prepared.sync.replicaId } : {}),
                ...(prepared.pin === null ? {} : { pinId: prepared.pin.pinId, pinExpiresAt: prepared.pin.expiresAt }),
                ...(prepared.syncPolicy === null ? {} : { syncPolicy: prepared.syncPolicy }),
                owner: ownerOf(context),
                ...hostPolicy(host),
                target: selected,
                startupSignal: context?.signal,
                ...connectionOptionsFor(host.transport, agentPath()),
            });
            return {
                record,
                result: jsonResult(runOutput(config, host, exec.argv, true, record.state, prepared.sync, null, record.jobId, record.supervised === true, selected, record.replicaId), {
                    host: host.alias,
                    target: selected,
                    jobId: record.jobId,
                    background: true,
                    supervised: record.supervised === true,
                    state: record.state,
                    timings: timings.snapshot(),
                    scan: prepared.scan,
                }),
            };
        };
        /** Filled by installAttachedTools after every native override is registered. */
        let attachedRouting = ROUTING_OK;
        await ctx.tool.transform((tools) => {
            const addTool = (definition) => {
                const name = definition.name;
                tools.add({
                    ...definition,
                    description: `${definition.description} ${surfaceSummary(name)}`,
                });
            };
            addTool({
                name: 'tug_status',
                description: 'Show the effective workspace and whether a host replica is ready, synchronized, or needs recovery. Read-only: it never creates a workspace. Set processes=true to read the host /proc and report processes in replicas without a held claim.',
                options: { codemode: false },
                input: schema({ host: string, target, processes: boolean }, ['host']),
                output: output({
                    workspace: string,
                    workspaceId: string,
                    workspaceSource: string,
                    target: string,
                    host: string,
                    generation: { type: 'number' },
                    manifestDigest: string,
                    recovery: boolean,
                    statusLabel: string,
                    nextStep: string,
                    poolSupported: boolean,
                    maxReplicas: { type: ['number', 'null'] },
                    idleMs: { type: ['number', 'null'] },
                    replicas: { type: 'array', items: schema({
                            replicaId: { type: 'number' },
                            root: string,
                            state: string,
                            generation: { type: 'number' },
                            manifestDigest: string,
                            owner: string,
                            lastOwner: string,
                            lastUsedAt: { type: 'number' },
                            journalPhase: string,
                            entries: { type: 'number' },
                        }, ['replicaId', 'root', 'state', 'generation', 'manifestDigest', 'lastUsedAt', 'entries']) },
                    store: { type: ['object', 'null'], additionalProperties: { type: 'number' } },
                    kind: { type: 'string', enum: ['managed', 'scratch', 'attached'] },
                    routing: {
                        type: 'object',
                        properties: {
                            state: { type: 'string', enum: ['ok', 'degraded'] },
                            missing: stringArray,
                        },
                        required: ['state', 'missing'],
                    },
                    surface: {
                        type: 'array',
                        items: schema({
                            tool: string,
                            rootKind: string,
                            target: string,
                            hostAllow: string,
                            capability: string,
                            verdict: { type: 'string', enum: ['ok', 'refused'] },
                            code: string,
                            alternative: string,
                        }, ['tool', 'rootKind', 'target', 'hostAllow', 'capability', 'verdict']),
                    },
                    root: string,
                    rootIdentity: {
                        type: ['object', 'null'],
                        properties: {
                            dev: { type: 'number' },
                            ino: { type: 'number' },
                            birthNs: { type: ['number', 'null'] },
                        },
                        required: ['dev', 'ino'],
                    },
                    identity: { type: ['string', 'null'], enum: ['same', 'renumbered', 'unverifiable', 'replaced', 'missing', null] },
                    roots: { type: 'array', items: schema({
                            rootName: string,
                            root: string,
                            rootIdentity: { type: ['object', 'null'] },
                            identity: string,
                        }, ['rootName', 'root', 'identity']) },
                    space: {
                        type: ['object', 'null'],
                        properties: { freeBytes: { type: 'number' }, totalBytes: { type: 'number' } },
                        required: ['freeBytes', 'totalBytes'],
                    },
                    processes: {
                        type: ['object', 'null'],
                        properties: {
                            available: boolean,
                            reason: { type: ['string', 'null'] },
                            scanned: { type: 'number' },
                            truncated: boolean,
                            unclaimed: { type: 'array', items: schema({ pid: { type: 'number' }, replicaId: { type: 'number' }, state: string, path: string }, ['pid', 'replicaId', 'state', 'path']) },
                            claimed: { type: 'array', items: schema({ pid: { type: 'number' }, replicaId: { type: 'number' }, state: string, path: string }, ['pid', 'replicaId', 'state', 'path']) },
                            stale: { type: 'array', items: schema({ pid: { type: 'number' }, replicaId: { type: 'number' }, state: string, path: string }, ['pid', 'replicaId', 'state', 'path']) },
                            unknown: { type: 'array', items: schema({ pid: { type: 'number' }, replicaId: { type: ['number', 'null'] }, state: { type: ['string', 'null'] }, path: string }, ['pid', 'replicaId', 'state', 'path']) },
                        },
                        required: ['available', 'reason', 'scanned', 'truncated', 'unclaimed', 'claimed', 'stale', 'unknown'],
                    },
                }, ['workspace', 'target', 'host', 'generation', 'manifestDigest', 'recovery', 'statusLabel', 'nextStep', 'poolSupported', 'maxReplicas', 'idleMs', 'replicas', 'store', 'processes', 'routing', 'surface']),
                async execute(input, context) {
                    const selected = targetOf(input) ?? 'workspace';
                    const config = await workspaceOfTarget(ctx, context, targetOf(input), 'tug_status');
                    const attachment = config.attached !== undefined && selected !== 'scratch' ? attachedOf(config) : null;
                    const host = attachment !== null
                        ? attachment.host
                        : hostOf(config, input, selected === 'scratch' ? 'scratch' : 'workspace', {
                            tool: 'tug_status',
                            rootKind: selected === 'scratch' ? 'scratch' : 'managed',
                            target: selected,
                        });
                    const wantProcesses = input.processes === true;
                    if (input.processes !== undefined && typeof input.processes !== 'boolean') {
                        throw new AgentError('INVALID_REQUEST', 'processes must be a boolean');
                    }
                    if (attachment !== null) {
                        if (typeof input.host === 'string' && input.host !== config.attached.host) {
                            throw new AgentError('INVALID_REQUEST', `the attachment ${config.attached.attachment} belongs to host ${config.attached.host}; tug_status reports that host`);
                        }
                        const attached = attachment.target;
                        const client = await connectAttachment(attached, { agentPath: agentPath() });
                        let probe;
                        try {
                            probe = await probeAttached(client, attached);
                        }
                        finally {
                            client.close();
                        }
                        const state = attachedState(probe.identity);
                        return jsonResult({
                            workspace: workspaceLabel(config),
                            workspaceId: probe.workspaceId,
                            workspaceSource: config.source ?? 'file',
                            target: 'workspace',
                            host: host.alias,
                            generation: probe.generation,
                            manifestDigest: probe.manifestDigest,
                            recovery: probe.recovery === true,
                            statusLabel: state.label,
                            nextStep: state.nextStep,
                            poolSupported: false,
                            maxReplicas: null,
                            idleMs: null,
                            replicas: [],
                            store: null,
                            processes: wantProcesses
                                ? unavailableProcessReport('attached projects have no replica pool')
                                : null,
                            kind: 'attached',
                            root: probe.root,
                            rootIdentity: probe.rootIdentity ?? null,
                            identity: probe.identity ?? null,
                            ...(probe.roots === undefined || probe.roots.length === 0 ? {} : { roots: probe.roots }),
                            routing: attachedRouting,
                            surface: surfaceStatus(),
                            ...(probe.space === undefined ? {} : { space: probe.space }),
                        });
                    }
                    if (wantProcesses) {
                        await assertPermission(ctx, context, 'tug.processes', [`${host.alias}@${endpointIdentity(host.transport)}:${host.root}:processes`], {
                            workspace: workspaceLabel(config),
                            target: selected,
                            host: host.alias,
                        });
                    }
                    const { info, summary, processes } = await withClient(host, context, async (client) => {
                        const info = await status(client, config.name, host.root, context?.signal);
                        let pool = null;
                        let openedRoot;
                        {
                            try {
                                const opened = await openWorkspaceReadOnly(client, config.name, host.root, context?.signal);
                                openedRoot = opened.root;
                            }
                            catch {
                                // An absent or unopened workspace still has a status; only the
                                // pool detail is unavailable.
                            }
                            try {
                                pool = await poolStatus(client, config.name, host.root, context?.signal);
                            }
                            catch {
                                // A replica.list failure must never turn status into an error.
                            }
                        }
                        let processes = null;
                        if (wantProcesses) {
                            if (selected === 'scratch') {
                                processes = unavailableProcessReport('scratch has no replica pool');
                            }
                            else if (openedRoot === undefined) {
                                processes = unavailableProcessReport('the workspace root is not readable');
                            }
                            else {
                                processes = await inspectProcesses(client, {
                                    workspaceId: config.name,
                                    host,
                                    root: openedRoot,
                                    seed: context?.sessionID ?? config.dir,
                                    ...(context?.signal === undefined ? {} : { signal: context.signal }),
                                });
                            }
                        }
                        return { info, summary: poolSummary({ supported: true, pool }), processes };
                    });
                    const state = selected === 'scratch'
                        && info.generation === 0
                        && info.recovery !== true
                        && info.state !== 'UNMANAGED'
                        ? { label: 'Remote-only', nextStep: 'Upload files into scratch or run a command with tug_run target=scratch.' }
                        : replicaState(info);
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        workspaceId: config.name,
                        workspaceSource: config.source ?? 'file',
                        target: selected,
                        host: host.alias,
                        generation: info.generation,
                        manifestDigest: info.manifestDigest,
                        recovery: info.recovery === true,
                        statusLabel: state.label,
                        nextStep: state.nextStep,
                        poolSupported: summary.supported,
                        maxReplicas: summary.maxReplicas,
                        idleMs: summary.idleMs,
                        replicas: summary.replicas,
                        store: summary.store,
                        processes,
                        routing: attachedRouting,
                        surface: surfaceStatus(),
                        kind: selected === 'scratch' ? 'scratch' : 'managed',
                    });
                },
            });
            addTool({
                name: 'tug_init',
                description: 'Create the local project configuration for this session directory from the existing shared host registry. It never writes into the repository, never changes the host registry and never adopts another checkout. It also recovers settings from an equivalent remote spelling or from a previous remote URL / 32-hex project id. A fresh project must name its excludes explicitly. Set subtree to a repository-relative directory to root the project at that subtree; the tool never sets an explicit project id.',
                options: { codemode: false },
                input: schema({
                    requires: stringArray,
                    hosts: stringArray,
                    excludes: stringArray,
                    only: stringArray,
                    from: string,
                    subtree: string,
                }),
                output: output({
                    workspace: string,
                    label: string,
                    workspaceId: string,
                    projectId: string,
                    created: boolean,
                    projectFile: string,
                    source: string,
                    projectSource: string,
                    subtree: string,
                    followsRegistry: boolean,
                    hosts: stringArray,
                    requires: stringArray,
                    excludes: stringArray,
                    only: stringArray,
                    nextStep: string,
                }, ['workspace', 'label', 'workspaceId', 'projectId', 'created', 'projectFile', 'source', 'projectSource', 'subtree', 'followsRegistry', 'hosts', 'requires', 'excludes', 'only', 'nextStep']),
                async execute(input, context) {
                    const directory = await sessionDirectoryOf(ctx, context);
                    const strings = (value, name) => {
                        if (value === undefined)
                            return undefined;
                        if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
                            throw new AgentError('INVALID_REQUEST', `${name} must be an array of non-empty strings`);
                        }
                        return value.map(String);
                    };
                    const requires = strings(input.requires, 'requires');
                    const hosts = strings(input.hosts, 'hosts');
                    const excludes = strings(input.excludes, 'excludes');
                    const only = strings(input.only, 'only');
                    let from;
                    if (input.from !== undefined) {
                        if (typeof input.from !== 'string' || input.from.length === 0) {
                            throw new AgentError('INVALID_REQUEST', 'from must be a previous remote URL or a 32-hex project id');
                        }
                        from = input.from;
                    }
                    let subtree;
                    if (input.subtree !== undefined) {
                        if (typeof input.subtree !== 'string' || input.subtree.length === 0) {
                            throw new AgentError('INVALID_REQUEST', 'subtree must be a repository-relative directory');
                        }
                        subtree = input.subtree;
                    }
                    try {
                        const result = await createProjectFromRegistry(directory, {
                            ...(requires === undefined ? {} : { requires }),
                            ...(hosts === undefined ? {} : { hosts }),
                            ...(excludes === undefined ? {} : { excludes }),
                            ...(only === undefined ? {} : { only }),
                            ...(from === undefined ? {} : { from }),
                            ...(subtree === undefined ? {} : { subtree }),
                            authorize: async (descriptor) => {
                                const text = JSON.stringify(descriptor);
                                await assertPermission(ctx, context, 'tug.init', [text], {
                                    projectId: descriptor.projectId,
                                    workspaceRoot: descriptor.workspaceRoot,
                                    projectFile: descriptor.projectFile,
                                    source: descriptor.source,
                                    projectSource: descriptor.projectSource ?? null,
                                    ...(descriptor.subtree === undefined ? {} : { subtree: descriptor.subtree }),
                                    ...(descriptor.sourceId === undefined ? {} : { sourceId: descriptor.sourceId }),
                                    scope: descriptor.scope,
                                    followsRegistry: descriptor.followsRegistry,
                                    hosts: descriptor.hosts.map((entry) => entry.alias),
                                    requires: descriptor.requires,
                                    excludes: descriptor.excludes,
                                    only: descriptor.only,
                                    envKeys: descriptor.envKeys,
                                    rootBase: descriptor.rootBase,
                                }, [text]);
                            },
                        });
                        const config = result.config;
                        return jsonResult({
                            workspace: workspaceLabel(config),
                            label: workspaceLabel(config),
                            workspaceId: config.name,
                            projectId: result.projectId,
                            created: result.created,
                            projectFile: result.projectFile,
                            source: result.descriptor?.source ?? 'existing',
                            projectSource: result.descriptor?.projectSource?.kind ?? 'root',
                            subtree: result.descriptor?.subtree ?? '',
                            followsRegistry: result.followsRegistry,
                            hosts: result.hosts.map((entry) => entry.alias),
                            requires: [...result.requires],
                            excludes: [...config.excludes],
                            only: [...(config.only ?? [])],
                            nextStep: result.created
                                ? 'Review the project configuration, then run tug_sync with mode=plan.'
                                : 'The project already exists; run tug_sync with mode=plan.',
                        }, { projectId: result.projectId, projectFile: result.projectFile, created: result.created });
                    }
                    catch (error) {
                        throw configErrorOf(error);
                    }
                },
            });
            addTool({
                name: 'tug_sync',
                description: 'Plan or apply workspace replication to a configured Tug host. Use mode=plan before apply when changes need review. grantOwnership consents to the foreign paths the plan lists.',
                options: { codemode: false },
                input: schema({
                    host: string,
                    mode: { type: 'string', enum: ['plan', 'apply'] },
                    excludes: stringArray,
                    planToken: string,
                    grantOwnership: boolean,
                }, ['host', 'mode']),
                output: output({
                    workspace: string,
                    workspaceId: string,
                    workspaceSource: string,
                    host: string,
                    mode: string,
                    modeLabel: string,
                    planDigest: string,
                    planToken: { type: ['string', 'null'] },
                    generation: { type: ['number', 'null'] },
                    manifestDigest: { type: ['string', 'null'] },
                    changes: { type: 'number' },
                    changesTruncated: boolean,
                    needed: { type: 'number' },
                    foreign: { type: 'number' },
                    foreignDigest: { type: ['string', 'null'] },
                    ownershipRequired: boolean,
                    foreignItems: { type: 'array', items: schema({ path: string, type: string, action: string }, ['path', 'type', 'action']) },
                    sweepSkipped: { type: 'array', items: schema({ path: string, reason: string }, ['path', 'reason']) },
                    source: {
                        type: 'object',
                        properties: {
                            entries: { type: 'number' },
                            specialModeBits: {
                                type: 'object',
                                properties: { count: { type: 'number' }, sample: { type: 'array', items: string } },
                                required: ['count', 'sample'],
                            },
                            unrepresentable: {
                                type: 'object',
                                properties: {
                                    count: { type: 'number' },
                                    sample: { type: 'array', items: schema({ path: string, kind: string }, ['path', 'kind']) },
                                },
                                required: ['count', 'sample'],
                            },
                        },
                        required: ['entries', 'specialModeBits', 'unrepresentable'],
                    },
                    items: { type: 'array', items: schema({ action: string, path: string }, ['action', 'path']) },
                }, ['workspace', 'host', 'mode', 'modeLabel', 'planDigest', 'planToken', 'changes', 'needed', 'foreign', 'ownershipRequired', 'foreignItems', 'items']),
                async execute(input, context) {
                    const config = await workspaceOf(ctx, context);
                    if (config.attached) {
                        assertSurface('tug_sync', { rootKind: 'attached', target: '-', hostAllow: '-', capability: '-' });
                    }
                    const host = hostOf(config, input, 'workspace', {
                        tool: 'tug_sync',
                        rootKind: 'managed',
                        target: '-',
                    });
                    if (input.mode !== 'plan' && input.mode !== 'apply') {
                        throw new AgentError('INVALID_REQUEST', 'mode must be plan or apply');
                    }
                    if (input.planToken !== undefined && (typeof input.planToken !== 'string' || input.planToken.length === 0)) {
                        throw new AgentError('INVALID_REQUEST', 'planToken must be a non-empty string');
                    }
                    if (input.grantOwnership !== undefined && typeof input.grantOwnership !== 'boolean') {
                        throw new AgentError('INVALID_REQUEST', 'grantOwnership must be a boolean');
                    }
                    if (input.mode === 'plan' && input.grantOwnership === true) {
                        throw new AgentError('INVALID_REQUEST', 'grantOwnership is only valid with mode=apply');
                    }
                    const mode = input.mode;
                    const extra = Array.isArray(input.excludes) ? input.excludes.map(String) : [];
                    const excludes = [...new Set([...config.excludes, ...extra])];
                    const only = [...(config.only ?? [])];
                    if (mode === 'apply') {
                        const descriptor = JSON.stringify({
                            workspaceId: config.name,
                            host: host.alias,
                            ...endpointFields(host.transport),
                            root: host.root,
                            mode,
                            excludes,
                            only,
                            planToken: typeof input.planToken === 'string' ? input.planToken : null,
                            grantOwnership: input.grantOwnership === true,
                        });
                        await assertPermission(ctx, context, 'tug.sync', [descriptor], {
                            workspace: workspaceLabel(config),
                            host: host.alias,
                            mode,
                            excludes,
                            only,
                        }, [descriptor]);
                    }
                    const progress = progressReporter(context);
                    const requestedPlanToken = typeof input.planToken === 'string' ? input.planToken : undefined;
                    const result = await withClient(host, context, async (client) => {
                        let approvedPlanToken = requestedPlanToken;
                        if (mode === 'apply' && input.grantOwnership === true) {
                            // A grant is its own consent. Preview first so the approval binds the exact matcher,
                            // ownership digest and sample paths, and reuse the preview token for the apply.
                            const preview = await syncWorkspace(client, {
                                workspaceId: config.name,
                                source: config.dir,
                                root: host.root,
                                hostIdentity: endpointIdentity(host.transport),
                                excludes,
                                only,
                                mode: 'plan',
                                owner: ownerOf(context),
                                ...hostPolicy(host),
                                ...scanOptions,
                                signal: context?.signal,
                                onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                            });
                            if (requestedPlanToken !== undefined
                                && preview.planToken !== undefined
                                && requestedPlanToken !== preview.planToken) {
                                throw new AgentError('PLAN_STALE', 'the local source, policy or ownership set changed since it was approved; plan again');
                            }
                            const matcherDigest = await compileMatcherDigest(client, excludes, only);
                            const samplePaths = preview.foreign.slice(0, 20).map((entry) => entry.path);
                            const descriptor = JSON.stringify({
                                workspaceId: config.name,
                                host: host.alias,
                                ...endpointFields(host.transport),
                                endpointIdentity: endpointIdentity(host.transport),
                                root: host.root,
                                ...(preview.replicaId === undefined ? {} : { replicaId: preview.replicaId }),
                                matcherDigest,
                                only,
                                ...(preview.foreignDigest === undefined ? {} : { foreignDigest: preview.foreignDigest }),
                                foreign: preview.foreign.length,
                                paths: samplePaths,
                                planToken: preview.planToken ?? null,
                            });
                            await assertPermission(ctx, context, 'tug.own', [descriptor], {
                                workspace: workspaceLabel(config),
                                host: host.alias,
                                ...(preview.replicaId === undefined ? {} : { replicaId: preview.replicaId }),
                                matcherDigest,
                                only,
                                foreignDigest: preview.foreignDigest ?? null,
                                foreign: preview.foreign.length,
                                paths: samplePaths,
                                planToken: preview.planToken ?? null,
                            }, [descriptor]);
                            approvedPlanToken = preview.planToken ?? requestedPlanToken;
                        }
                        return syncWorkspace(client, {
                            workspaceId: config.name,
                            source: config.dir,
                            root: host.root,
                            hostIdentity: endpointIdentity(host.transport),
                            excludes,
                            only,
                            mode,
                            owner: ownerOf(context),
                            ...hostPolicy(host),
                            ...(approvedPlanToken === undefined ? {} : { planToken: approvedPlanToken }),
                            ...(input.grantOwnership === true ? { grantOwnership: true } : {}),
                            ...scanOptions,
                            signal: context?.signal,
                            onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                        });
                    }, { closeOnAbort: false });
                    return jsonResult(syncOutput(config, host, mode, result), { host: host.alias, mode, planDigest: result.planDigest });
                },
            });
            addTool({
                name: 'tug_run',
                description: 'Run one command against a snapshot of your local checkout on a configured host. It scans the checkout, synchronizes it when it changed, then runs the command there. Edit and explore files locally; every non-excluded change is replicated and an excluded path never leaves your machine. Files persist between calls but shell state does not: put dependent steps in one command. A server or watcher uses background=true, returns a jobId, and resumes this session when it finishes; target="scratch" runs in a private per-session remote space with no sync.',
                options: { codemode: false, permission: 'shell' },
                input: schema({
                    host: string,
                    target,
                    tags: stringArray,
                    argv: { type: 'array', items: string, minItems: 1 },
                    cwd: string,
                    env: { type: 'object', additionalProperties: string },
                    timeoutSeconds: { type: 'number', minimum: 1 },
                    background: boolean,
                    sync: { type: 'string', enum: ['auto', 'never', 'plan', 'apply'] },
                    excludes: stringArray,
                }, ['argv']),
                output: output({
                    workspace: string,
                    workspaceId: string,
                    workspaceSource: string,
                    target: string,
                    targetLabel: string,
                    host: string,
                    argv: stringArray,
                    commandLabel: string,
                    background: boolean,
                    supervised: boolean,
                    modeLabel: string,
                    state: string,
                    stateLabel: string,
                    exitCode: { type: ['number', 'null'] },
                    exitLabel: string,
                    signal: { type: ['number', 'null'] },
                    jobId: string,
                    replicaId: { type: ['number', 'null'] },
                    syncLabel: string,
                    syncChanges: { type: 'number' },
                    syncGeneration: { type: ['number', 'null'] },
                    syncPlanDigest: { type: ['string', 'null'] },
                    syncPlanToken: { type: ['string', 'null'] },
                    syncItems: { type: 'array', items: schema({ action: string, path: string }, ['action', 'path']) },
                    syncTruncated: boolean,
                    stdout: string,
                    stderr: string,
                    nextStep: string,
                }, ['workspace', 'target', 'host', 'argv', 'commandLabel', 'background', 'supervised', 'modeLabel', 'state', 'stateLabel', 'exitCode', 'exitLabel', 'jobId', 'replicaId', 'syncLabel', 'syncChanges', 'syncGeneration', 'syncPlanDigest', 'syncItems', 'syncTruncated', 'stdout', 'stderr', 'nextStep']),
                async execute(input, context) {
                    const selected = targetOf(input) ?? 'workspace';
                    const config = await workspaceOfTarget(ctx, context, targetOf(input), 'tug_run');
                    const runRoot = selected === 'scratch' ? 'scratch' : config.attached ? 'attached' : 'managed';
                    assertSurface('tug_run', {
                        rootKind: runRoot,
                        target: selected,
                        hostAllow: 'allowed',
                        capability: surfaceCapabilityOf(runRoot),
                    });
                    const extra = Array.isArray(input.excludes) ? input.excludes.map(String) : [];
                    const excludes = selected === 'scratch' ? [] : [...new Set([...config.excludes, ...extra])];
                    const only = selected === 'scratch' ? [] : [...(config.only ?? [])];
                    if (input.sync !== undefined && input.sync !== 'auto' && input.sync !== 'never' && input.sync !== 'plan' && input.sync !== 'apply') {
                        throw new AgentError('INVALID_REQUEST', 'sync must be one of auto, never, plan or apply');
                    }
                    const syncMode = input.sync === 'never' || input.sync === 'plan' || input.sync === 'apply'
                        ? input.sync
                        : 'auto';
                    if (selected === 'scratch' && (syncMode === 'plan' || syncMode === 'apply')) {
                        throw new AgentError('INVALID_REQUEST', 'scratch has no source tree; sync=plan/apply requires target="workspace"');
                    }
                    const argvInput = input.argv;
                    if (!Array.isArray(argvInput) || argvInput.length === 0) {
                        throw new AgentError('INVALID_REQUEST', 'argv must contain at least one command');
                    }
                    const argvValues = argvInput.map(String);
                    const hostValue = typeof input.host === 'string' ? input.host : undefined;
                    const auto = hostValue === undefined || hostValue === '' || hostValue === 'auto';
                    const query = {
                        ...(hostValue === undefined ? {} : { host: hostValue }),
                        ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
                        operation: selected === 'scratch' ? 'scratch' : 'workspace',
                    };
                    const probe = (candidate, digest) => probeHost(candidate, {
                        workspaceId: config.name,
                        agentPath: agentPath(),
                        ...(digest === undefined ? {} : { desiredManifestDigest: digest }),
                        ...(options.connect === undefined ? {} : { connect: options.connect }),
                    });
                    let host;
                    let prepared;
                    try {
                        if (auto && selected === 'workspace' && config.attached === undefined && syncMode !== 'never' && syncMode !== 'plan') {
                            const preliminary = await resolveHost(config, query, { probe });
                            prepared = await withClient(preliminary, context, (client) => prepareRunSelection(client, config, {
                                argv: argvValues,
                                sync: syncMode,
                                excludes: extra,
                                ...scanOptions,
                            }), { closeOnAbort: false });
                            host = await resolveHost(config, query, {
                                probe,
                                desiredManifestDigest: prepared.scanned.digest,
                            });
                        }
                        else if (config.attached !== undefined) {
                            host = selectHost(config, query);
                        }
                        else {
                            host = await resolveHost(config, query, { probe });
                        }
                    }
                    catch (error) {
                        if (error instanceof HostUnreachableError) {
                            throw new AgentError('INVALID_FRAME', error.message, true, { candidates: error.probes.map((entry) => `${entry.alias}: ${entry.reason ?? 'unreachable'}`) });
                        }
                        throw error;
                    }
                    const exec = validateExec(config, host, input);
                    const background = input.background === true;
                    const metadata = {
                        ...exec.metadata,
                        target: selected,
                        sync: syncMode,
                        excludes,
                        only,
                        background,
                    };
                    const descriptor = JSON.stringify({
                        ...JSON.parse(exec.descriptor),
                        workspaceId: config.name,
                        ...endpointFields(host.transport),
                        root: host.root,
                        target: selected,
                        sync: syncMode,
                        excludes,
                        only,
                    });
                    await assertPermission(ctx, context, 'tug.run', [descriptor], metadata, [descriptor]);
                    if (selected === 'workspace') {
                        const attached = attachedOf(config);
                        if (attached) {
                            if (input.sync === 'plan' || input.sync === 'apply') {
                                throw new AgentError('INVALID_REQUEST', 'attached projects have no sync; run the command directly');
                            }
                            if (extra.length > 0) {
                                throw new AgentError('INVALID_REQUEST', 'attached projects refuse excludes');
                            }
                            await assertShellPermission(ctx, context, exec, { target: selected, background, sync: syncMode, excludes, only });
                            if (background) {
                                const record = await registry.start({
                                    config,
                                    host: attached.host,
                                    target: 'attached',
                                    attachment: attached.target.attachment,
                                    attachedRoot: attached.target.root,
                                    attachedRoots: { ...attached.target.roots },
                                    workspaceId: attached.target.workspaceId,
                                    sessionID: sessionIDOf(context),
                                    ...connectionOptionsFor(attached.host.transport, agentPath()),
                                    argv: exec.argv,
                                    ...(exec.cwd === undefined ? {} : { cwd: exec.cwd }),
                                    env: exec.env,
                                    ...(exec.timeoutMs === undefined ? {} : { timeoutMs: exec.timeoutMs }),
                                });
                                if (record === null) {
                                    throw new AgentError('SUPERVISOR_UNAVAILABLE', 'the detached supervisor is unavailable or draining; retry the attached background job when it is running', true);
                                }
                                return jsonResult(runOutput(config, attached.host, exec.argv, true, record.state, null, null, record.jobId, true, 'attached'), {
                                    host: attached.host.alias,
                                    target: 'attached',
                                    jobId: record.jobId,
                                    background: true,
                                    attached: true,
                                });
                            }
                            const result = await withAttached(attached.target, (client) => execAttached(client, attached.target, {
                                argv: exec.argv,
                                ...(exec.cwd === undefined ? {} : { cwd: exec.cwd }),
                                env: exec.env,
                                ...(exec.timeoutMs === undefined ? {} : { timeoutMs: exec.timeoutMs }),
                                signal: context?.signal,
                            }));
                            return jsonResult(runOutput(config, attached.host, exec.argv, false, result.state, null, result, result.jobId, false, 'attached'), {
                                host: attached.host.alias,
                                target: 'attached',
                                state: result.state,
                                attached: true,
                            });
                        }
                    }
                    if (background) {
                        await assertShellPermission(ctx, context, exec, { target: selected, background: true, sync: syncMode, excludes, only });
                        const started = await startBackground(context, config, host, exec, selected, { sync: syncMode, extra, ...(prepared === undefined ? {} : { prepared }) });
                        return started.result;
                    }
                    await assertShellPermission(ctx, context, exec, { target: selected, background: false, sync: syncMode, excludes, only });
                    const { result, timings } = await runForeground(context, config, host, exec, selected, { sync: syncMode, extra, ...(prepared === undefined ? {} : { prepared }) });
                    return jsonResult(runOutput(config, host, exec.argv, false, result.state, result.sync, result.exec, result.exec?.jobId ?? '', false, selected), {
                        host: host.alias,
                        target: selected,
                        state: result.state,
                        changes: result.sync?.changes ?? 0,
                        timings,
                        scan: result.scan,
                    });
                },
            });
            addTool({
                name: 'tug_hosts',
                description: 'List configured hosts and their tags. Use it to choose a host or pass tags to tug_run/host=auto. In a projectless chat this also works without a workspace; target="scratch" lists only hosts allowed for scratch and defaults operation to scratch.',
                options: { codemode: false },
                input: schema({
                    tags: stringArray,
                    target,
                    operation: { type: 'string', enum: ['workspace', 'scratch', 'transfer'] },
                }),
                output: output({
                    workspace: string,
                    target: string,
                    hosts: {
                        type: 'array',
                        items: schema({ alias: string, tags: stringArray, tagsLabel: string, operations: stringArray, operationsLabel: string, ...PROBED_HOST_FIELDS }, ['alias', 'tags', 'tagsLabel', 'operations', 'operationsLabel', ...PROBED_HOST_REQUIRED]),
                    },
                    items: {
                        type: 'array',
                        items: schema({ alias: string, tags: stringArray, tagsLabel: string, operations: stringArray, operationsLabel: string, ...PROBED_HOST_FIELDS }, ['alias', 'tags', 'tagsLabel', 'operations', 'operationsLabel', ...PROBED_HOST_REQUIRED]),
                    },
                    selected: { type: ['string', 'null'] },
                }, ['workspace', 'target', 'hosts', 'items', 'selected']),
                async execute(input, context) {
                    const selectedTarget = targetOf(input);
                    const config = selectedTarget === 'scratch'
                        ? await workspaceOfTarget(ctx, context, 'scratch', 'tug_hosts')
                        : await hostsWorkspaceOf(ctx, context);
                    const operation = input.operation === 'workspace' || input.operation === 'scratch' || input.operation === 'transfer'
                        ? input.operation
                        : selectedTarget === 'scratch'
                            ? 'scratch'
                            : selectedTarget === 'workspace'
                                ? 'workspace'
                                : undefined;
                    const views = hostViews(config).filter((view) => operation === undefined || view.operations.includes(operation));
                    const probeOptions = {
                        workspaceId: config.name,
                        agentPath: agentPath(),
                        ...(options.connect === undefined ? {} : { connect: options.connect }),
                    };
                    const probes = await Promise.all(views.map((view) => probeHost(config.hosts[view.alias], probeOptions)));
                    const rows = withProbes(views, probes);
                    const cached = new Map(probes.map((probe) => [probe.alias, probe]));
                    const probe = async (candidate, digest) => digest === undefined
                        ? cached.get(candidate.alias) ?? probeHost(candidate, { ...probeOptions, workspaceId: config.name })
                        : probeHost(candidate, { ...probeOptions, workspaceId: config.name, desiredManifestDigest: digest });
                    let selected = null;
                    if (Array.isArray(input.tags) && input.tags.length > 0) {
                        try {
                            selected = (await resolveHost(config, {
                                tags: input.tags.map(String),
                                ...(operation === undefined ? {} : { operation }),
                            }, { probe })).alias;
                        }
                        catch {
                            selected = null;
                        }
                    }
                    return jsonResult({ workspace: workspaceLabel(config), target: selectedTarget ?? 'workspace', hosts: rows, items: rows, selected });
                },
            });
            addTool({
                name: 'tug_jobs',
                description: 'List background jobs of this session and its child sessions, newest first.',
                options: { codemode: false },
                input: schema({}),
                output: output({
                    jobs: { type: 'array', items: schema({
                            jobId: string,
                            owner: string,
                            target: string,
                            targetLabel: string,
                            host: string,
                            commandLabel: string,
                            replicaId: { type: ['number', 'null'] },
                            state: string,
                            stateLabel: string,
                            runLabel: string,
                            exitLabel: string,
                        }, ['jobId', 'owner', 'target', 'host', 'commandLabel', 'state', 'stateLabel', 'runLabel', 'exitLabel']) },
                    items: { type: 'array', items: schema({
                            jobId: string,
                            owner: string,
                            target: string,
                            targetLabel: string,
                            host: string,
                            commandLabel: string,
                            replicaId: { type: ['number', 'null'] },
                            state: string,
                            stateLabel: string,
                            runLabel: string,
                            exitLabel: string,
                        }, ['jobId', 'owner', 'target', 'host', 'commandLabel', 'state', 'stateLabel', 'runLabel', 'exitLabel']) },
                }, ['jobs', 'items']),
                async execute(_input, context) {
                    const sessionID = sessionIDOf(context);
                    const jobs = (await registry.list(sessionID))
                        .sort((left, right) => right.startedAt - left.startedAt)
                        .slice(0, 50);
                    const rows = jobs.map((record) => ({
                        jobId: record.jobId,
                        owner: record.sessionID,
                        target: record.target ?? 'workspace',
                        targetLabel: targetLabelOf(record.target ?? 'workspace'),
                        host: record.host,
                        commandLabel: commandLabelOf(record.argv),
                        replicaId: record.replicaId ?? null,
                        state: record.state,
                        stateLabel: stateLabelOf(record.state),
                        runLabel: record.supervised === true ? 'Detached' : 'Runtime',
                        exitLabel: exitLabelOf(record.exitCode ?? null, record.signal ?? null, record.state),
                    }));
                    return jsonResult({ jobs: rows, items: rows });
                },
            });
            addTool({
                name: 'tug_fetch',
                description: 'Copy one artifact from the selected workspace or scratch space to a local directory, verifying its digest before writing. For arbitrary single files use tug_download.',
                options: { codemode: false, permission: 'edit' },
                input: schema({
                    host: string,
                    target,
                    artifact: string,
                    dest: string,
                    replicaId: { type: 'number', minimum: 0 },
                    overwrite: boolean,
                }, ['host', 'artifact', 'dest']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    artifact: string,
                    replicaId: { type: ['number', 'null'] },
                    file: string,
                    bytes: { type: 'number' },
                    digest: string,
                    statusLabel: string,
                }, ['workspace', 'target', 'host', 'artifact', 'file', 'bytes', 'digest', 'statusLabel']),
                async execute(input, context) {
                    const selected = targetOf(input) ?? 'workspace';
                    const config = await workspaceOfTarget(ctx, context, targetOf(input), 'tug_fetch');
                    const rootKind = surfaceRootOf(config, selected);
                    const host = hostOf(config, input, 'transfer', {
                        tool: 'tug_fetch',
                        rootKind,
                        target: selected,
                    });
                    if (typeof input.artifact !== 'string' || typeof input.dest !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'artifact and dest are required');
                    }
                    const artifact = input.artifact;
                    const dest = path.resolve(config.dir, input.dest);
                    let targetIdentity;
                    try {
                        targetIdentity = transferTargetIdentity(path.join(dest, path.basename(artifact)));
                    }
                    catch (error) {
                        throw new AgentError('PATH_UNSAFE', friendlyErrorMessage(error));
                    }
                    if (targetIdentity.dev === null || targetIdentity.ino === null) {
                        throw new AgentError('INVALID_REQUEST', `destination parent for ${targetIdentity.path} does not exist`);
                    }
                    const target = targetIdentity.path;
                    await assertPermission(ctx, context, 'edit', [target], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        artifact,
                        destination: target,
                        replicaId: typeof input.replicaId === 'number' ? input.replicaId : null,
                    }, [`${path.dirname(target)}/*`]);
                    const endpoint = endpointIdentity(host.transport);
                    await assertPermission(ctx, context, 'tug.download', [`${host.alias}@${endpoint}:${host.root}:${artifact}->${target}:replica:${typeof input.replicaId === 'number' ? input.replicaId : 'auto'}`], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        artifact,
                        destination: target,
                        replicaId: typeof input.replicaId === 'number' ? input.replicaId : null,
                    });
                    const relative = path.relative(config.dir, target);
                    if (relative.startsWith('..') || path.isAbsolute(relative)) {
                        await assertPermission(ctx, context, 'external_directory', [`${path.dirname(target)}/*`], {
                            workspace: workspaceLabel(config),
                            target: selected,
                            host: host.alias,
                            destination: target,
                        }, [`${path.dirname(target)}/*`]);
                    }
                    const progress = progressReporter(context);
                    if (selected === 'workspace') {
                        const attached = attachedOf(config);
                        if (attached) {
                            const file = await withAttached(attached.target, (client) => receiveAttachedFile(client, attached.target, artifact, target, input.overwrite === true, context?.signal));
                            return jsonResult({
                                workspace: workspaceLabel(config),
                                target: selected,
                                host: attached.host.alias,
                                artifact,
                                replicaId: null,
                                file: target,
                                bytes: file.bytes,
                                digest: file.digest,
                                statusLabel: 'Verified',
                            }, { host: attached.host.alias, bytes: file.bytes, digest: file.digest, attached: true });
                        }
                    }
                    const result = await withClient(host, context, (client) => downloadFile(client, {
                        workspaceId: config.name,
                        root: host.root,
                        path: artifact,
                        dest: target,
                        unmanaged: selected === 'scratch',
                        ...(typeof input.replicaId === 'number' ? { replicaId: input.replicaId } : {}),
                        expectedTarget: target,
                        ...(targetIdentity.dev === null ? {} : { expectedParentDev: targetIdentity.dev }),
                        ...(targetIdentity.ino === null ? {} : { expectedParentIno: targetIdentity.ino }),
                        overwrite: input.overwrite === true,
                        signal: context?.signal,
                        onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                    }));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        artifact,
                        replicaId: result.replicaId ?? null,
                        statusLabel: 'Verified',
                        ...result,
                    });
                },
            });
            addTool({
                name: 'tug_upload',
                description: 'Upload one local regular file into the session scratch space on a host. Use this for files outside the workspace, such as /tmp artifacts. It never needs a project config and never syncs a workspace.',
                options: { codemode: false, permission: 'tug.upload' },
                input: schema({
                    host: string,
                    localPath: string,
                    remotePath: string,
                    overwrite: boolean,
                }, ['host', 'localPath', 'remotePath']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    source: string,
                    destination: string,
                    bytes: { type: 'number' },
                    digest: string,
                    statusLabel: string,
                }, ['workspace', 'target', 'host', 'source', 'destination', 'bytes', 'digest', 'statusLabel']),
                async execute(input, context) {
                    if (typeof input.localPath !== 'string' || typeof input.remotePath !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'localPath and remotePath are required');
                    }
                    const config = await workspaceOfTarget(ctx, context, 'scratch', 'tug_upload');
                    const host = hostOf(config, input, 'transfer', {
                        tool: 'tug_upload',
                        rootKind: 'scratch',
                        target: '-',
                    });
                    let sourceIdentity;
                    try {
                        sourceIdentity = transferSourceIdentity(path.resolve(config.dir, input.localPath));
                    }
                    catch (error) {
                        throw new AgentError('PATH_UNSAFE', friendlyErrorMessage(error));
                    }
                    const source = sourceIdentity.path;
                    let remotePath;
                    try {
                        remotePath = assertRelativePath(input.remotePath);
                    }
                    catch (error) {
                        throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
                    }
                    await assertPermission(ctx, context, 'read', [source], {
                        workspace: workspaceLabel(config),
                        target: 'scratch',
                        host: host.alias,
                        source,
                        destination: remotePath,
                    });
                    const endpoint = endpointIdentity(host.transport);
                    await assertPermission(ctx, context, 'tug.upload', [`${host.alias}@${endpoint}:${host.root}:${source}->${remotePath}`], {
                        workspace: workspaceLabel(config),
                        target: 'scratch',
                        host: host.alias,
                        source,
                        destination: remotePath,
                    });
                    const relative = path.relative(config.dir, source);
                    if (relative.startsWith('..') || path.isAbsolute(relative)) {
                        await assertPermission(ctx, context, 'external_directory', [`${path.dirname(source)}/*`], {
                            workspace: workspaceLabel(config),
                            target: 'scratch',
                            host: host.alias,
                            source,
                        });
                    }
                    const progress = progressReporter(context);
                    const result = await withRemotePathLock(remotePathKey(host, remotePath), () => withClient(host, context, (client) => uploadFile(client, {
                        workspaceId: config.name,
                        root: host.root,
                        path: remotePath,
                        source,
                        unmanaged: true,
                        expectedDev: sourceIdentity.dev,
                        expectedIno: sourceIdentity.ino,
                        overwrite: input.overwrite === true,
                        signal: context?.signal,
                        onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                    })));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: 'scratch',
                        host: host.alias,
                        source,
                        destination: remotePath,
                        bytes: result.bytes,
                        digest: result.digest,
                        statusLabel: 'Verified',
                    }, { host: host.alias, bytes: result.bytes, digest: result.digest });
                },
            });
            addTool({
                name: 'tug_download',
                description: 'Download one regular file from the selected workspace or session scratch space to a local path. The remote path must stay below that workspace root or scratch root; use an absolute remote path only through the workspace that owns it.',
                options: { codemode: false, permission: 'edit' },
                input: schema({
                    host: string,
                    target,
                    remotePath: string,
                    localPath: string,
                    replicaId: { type: 'number', minimum: 0 },
                    overwrite: boolean,
                }, ['host', 'remotePath', 'localPath']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    source: string,
                    replicaId: { type: ['number', 'null'] },
                    file: string,
                    bytes: { type: 'number' },
                    digest: string,
                    statusLabel: string,
                }, ['workspace', 'target', 'host', 'source', 'file', 'bytes', 'digest', 'statusLabel']),
                async execute(input, context) {
                    if (typeof input.remotePath !== 'string' || typeof input.localPath !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'remotePath and localPath are required');
                    }
                    const selected = targetOf(input) ?? 'workspace';
                    const config = await workspaceOfTarget(ctx, context, targetOf(input), 'tug_download');
                    const rootKind = surfaceRootOf(config, selected);
                    const host = hostOf(config, input, 'transfer', {
                        tool: 'tug_download',
                        rootKind,
                        target: selected,
                    });
                    let remotePath;
                    try {
                        remotePath = assertRelativePath(input.remotePath);
                    }
                    catch (error) {
                        throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
                    }
                    let targetIdentity;
                    try {
                        targetIdentity = transferTargetIdentity(path.resolve(config.dir, input.localPath));
                    }
                    catch (error) {
                        throw new AgentError('PATH_UNSAFE', friendlyErrorMessage(error));
                    }
                    if (targetIdentity.dev === null || targetIdentity.ino === null) {
                        throw new AgentError('INVALID_REQUEST', `destination parent for ${targetIdentity.path} does not exist`);
                    }
                    const destination = targetIdentity.path;
                    await assertPermission(ctx, context, 'edit', [destination], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        source: remotePath,
                        destination,
                        replicaId: typeof input.replicaId === 'number' ? input.replicaId : null,
                    }, [`${path.dirname(destination)}/*`]);
                    const endpoint = endpointIdentity(host.transport);
                    await assertPermission(ctx, context, 'tug.download', [`${host.alias}@${endpoint}:${host.root}:${remotePath}->${destination}:replica:${typeof input.replicaId === 'number' ? input.replicaId : 'auto'}`], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        source: remotePath,
                        destination,
                        replicaId: typeof input.replicaId === 'number' ? input.replicaId : null,
                    });
                    const relative = path.relative(config.dir, destination);
                    if (relative.startsWith('..') || path.isAbsolute(relative)) {
                        await assertPermission(ctx, context, 'external_directory', [`${path.dirname(destination)}/*`], {
                            workspace: workspaceLabel(config),
                            target: selected,
                            host: host.alias,
                            destination,
                        });
                    }
                    const progress = progressReporter(context);
                    if (selected === 'workspace') {
                        const attached = attachedOf(config);
                        if (attached) {
                            const file = await withAttached(attached.target, (client) => receiveAttachedFile(client, attached.target, remotePath, destination, input.overwrite === true, context?.signal));
                            return jsonResult({
                                workspace: workspaceLabel(config),
                                target: selected,
                                host: attached.host.alias,
                                source: remotePath,
                                replicaId: null,
                                file: destination,
                                bytes: file.bytes,
                                digest: file.digest,
                                statusLabel: 'Verified',
                            }, { host: attached.host.alias, bytes: file.bytes, digest: file.digest, attached: true });
                        }
                    }
                    const result = await withClient(host, context, (client) => downloadFile(client, {
                        workspaceId: config.name,
                        root: host.root,
                        path: remotePath,
                        dest: destination,
                        unmanaged: selected === 'scratch',
                        ...(typeof input.replicaId === 'number' ? { replicaId: input.replicaId } : {}),
                        expectedTarget: destination,
                        ...(targetIdentity.dev === null ? {} : { expectedParentDev: targetIdentity.dev }),
                        ...(targetIdentity.ino === null ? {} : { expectedParentIno: targetIdentity.ino }),
                        overwrite: input.overwrite === true,
                        signal: context?.signal,
                        onProgress: (update) => progress({ ...update, workspace: workspaceLabel(config), host: host.alias }),
                    }));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        source: remotePath,
                        replicaId: result.replicaId ?? null,
                        file: result.file,
                        bytes: result.bytes,
                        digest: result.digest,
                        statusLabel: 'Verified',
                    }, { host: host.alias, bytes: result.bytes, digest: result.digest });
                },
            });
            addTool({
                name: 'tug_read',
                description: 'Read one UTF-8 text file from the session scratch space or a managed replica. target is required: scratch reads the session scratch space, workspace reads a replica (a held claim is WORKSPACE_BUSY). Returns at most 64 Ki characters per call (2000 lines by default); files above 8 MiB are refused with TOO_LARGE and a hint to tug_run head/tail/grep or tug_download. A single line longer than the character cap is cut mid-line and reported truncated with no continuation (nextOffset: null); use tug_run with line-breaking tools such as fold, cut or grep for such files. Digest and size describe the whole file.',
                options: { codemode: false, permission: 'tug.read' },
                input: schema({
                    host: string,
                    target,
                    path: string,
                    root: string,
                    offset: { type: 'number', minimum: 1 },
                    limit: { type: 'number', minimum: 1 },
                    replicaId: { type: 'number', minimum: 0 },
                }, ['host', 'target', 'path']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    path: string,
                    root: { type: ['string', 'null'] },
                    replicaId: { type: ['number', 'null'] },
                    size: { type: 'number' },
                    digest: string,
                    totalLines: { type: 'number' },
                    startLine: { type: 'number' },
                    endLine: { type: 'number' },
                    truncated: boolean,
                    nextOffset: { type: ['number', 'null'] },
                    bom: boolean,
                    lineEnding: string,
                    statusLabel: string,
                    text: string,
                }, ['workspace', 'target', 'host', 'path', 'replicaId', 'size', 'digest', 'totalLines', 'startLine', 'endLine', 'truncated', 'nextOffset', 'bom', 'lineEnding', 'statusLabel', 'text']),
                async execute(input, context) {
                    const selected = targetOf(input);
                    if (selected === undefined) {
                        throw new AgentError('INVALID_REQUEST', 'target is required and must be "workspace" or "scratch"');
                    }
                    if (typeof input.path !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'path is required');
                    }
                    let remotePath;
                    try {
                        remotePath = assertRelativePath(input.path);
                    }
                    catch (error) {
                        throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
                    }
                    const offset = positiveInteger(input.offset, 'offset');
                    const limit = positiveInteger(input.limit, 'limit');
                    if (input.replicaId !== undefined
                        && (typeof input.replicaId !== 'number' || !Number.isInteger(input.replicaId) || input.replicaId < 0)) {
                        throw new AgentError('INVALID_REQUEST', 'replicaId must be a non-negative integer');
                    }
                    const replicaId = typeof input.replicaId === 'number' ? input.replicaId : undefined;
                    const rootName = typeof input.root === 'string' ? input.root : undefined;
                    const config = await workspaceOfTarget(ctx, context, selected, 'tug_read');
                    const readRoot = surfaceRootOf(config, selected);
                    const host = hostOf(config, input, 'transfer', {
                        tool: 'tug_read',
                        rootKind: readRoot,
                        target: selected,
                    });
                    const attached = selected === 'workspace' ? attachedOf(config) : null;
                    if (rootName !== undefined && attached === null) {
                        throw new AgentError('INVALID_REQUEST', 'root is only valid for an attached project');
                    }
                    const selectedRoot = attached === null ? host.root : attachedRootPath(attached.target, rootName);
                    const endpoint = endpointIdentity(host.transport);
                    const readResource = (root, path) => `${host.alias}@${endpoint}:${root}:${path}:replica:${replicaId ?? 'auto'}`;
                    await assertPermission(ctx, context, 'tug.read', [readResource(selectedRoot, remotePath)], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        path: remotePath,
                        replicaId: replicaId ?? null,
                        ...(rootName === undefined ? {} : { root: rootName }),
                    });
                    if (selected === 'workspace') {
                        if (attached) {
                            return withAttached(attached.target, async (client) => {
                                const ask = (root, path) => assertPermission(ctx, context, 'tug.read', [readResource(attachedRootPath(attached.target, root), path)], {
                                    workspace: workspaceLabel(config),
                                    target: selected,
                                    host: attached.host.alias,
                                    path,
                                    replicaId: null,
                                    ...(root === undefined ? {} : { root }),
                                });
                                const file = await readAttached(client, attached.target, remotePath, {
                                    ...(rootName === undefined ? {} : { root: rootName }),
                                    ...(context?.signal === undefined ? {} : { signal: context.signal }),
                                    onResolved: async (root, path) => ask(root, path),
                                });
                                const finalRoot = file.rootName ?? rootName;
                                let decoded;
                                try {
                                    decoded = decodeText(file.bytes);
                                }
                                catch (error) {
                                    if (error instanceof AgentError && error.code === 'NOT_TEXT') {
                                        throw new AgentError('NOT_TEXT', `not a UTF-8 text file; download it with tug_download target="workspace" remotePath=${JSON.stringify(remotePath)}`, false, { path: remotePath });
                                    }
                                    throw error;
                                }
                                const window = lineWindow(decoded.text, offset ?? 1, limit ?? REMOTE_READ_DEFAULT_LINES);
                                return jsonResult({
                                    workspace: workspaceLabel(config),
                                    target: selected,
                                    host: attached.host.alias,
                                    path: file.path,
                                    ...(finalRoot === undefined ? {} : { root: finalRoot }),
                                    replicaId: null,
                                    size: file.bytes.length,
                                    digest: file.digest,
                                    totalLines: window.totalLines,
                                    startLine: window.startLine,
                                    endLine: window.endLine,
                                    truncated: window.truncated,
                                    nextOffset: window.nextOffset,
                                    bom: decoded.bom,
                                    lineEnding: decoded.lineEnding,
                                    statusLabel: window.truncated ? 'Partial' : 'Read',
                                    text: window.text,
                                }, {
                                    host: attached.host.alias,
                                    target: selected,
                                    bytes: file.bytes.length,
                                    digest: file.digest,
                                    attached: true,
                                });
                            });
                        }
                    }
                    const result = await withClient(host, context, async (client) => {
                        const fetched = await getRemoteBytes(client, {
                            workspaceId: config.name,
                            root: host.root,
                            path: remotePath,
                            unmanaged: selected === 'scratch',
                            ...(replicaId === undefined ? {} : { replicaId }),
                            maxBytes: REMOTE_TEXT_MAX_FILE_BYTES,
                            ...(context?.signal === undefined ? {} : { signal: context.signal }),
                        });
                        const decoded = decodeText(fetched.bytes);
                        const window = lineWindow(decoded.text, offset ?? 1, limit ?? REMOTE_READ_DEFAULT_LINES);
                        return { fetched, decoded, window };
                    });
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        path: remotePath,
                        replicaId: result.fetched.replicaId ?? null,
                        size: result.fetched.size,
                        digest: result.fetched.digest,
                        totalLines: result.window.totalLines,
                        startLine: result.window.startLine,
                        endLine: result.window.endLine,
                        truncated: result.window.truncated,
                        nextOffset: result.window.nextOffset,
                        bom: result.decoded.bom,
                        lineEnding: result.decoded.lineEnding,
                        statusLabel: result.window.truncated ? 'Partial' : 'Read',
                        text: result.window.text,
                    }, {
                        host: host.alias,
                        target: selected,
                        bytes: result.fetched.size,
                        digest: result.fetched.digest,
                    });
                },
            });
            addTool({
                name: 'tug_write',
                description: 'Write one UTF-8 text file into the session scratch space or, with target="workspace" in an attached project, the attached source. Managed workspaces still use native write plus sync. The publish is atomic; overwrite=false refuses an existing path with DEST_EXISTS. The parent directory must already exist for scratch; an attached write creates parents.',
                options: { codemode: false, permission: 'tug.write' },
                input: schema({
                    host: string,
                    target,
                    path: string,
                    root: string,
                    content: string,
                    overwrite: boolean,
                }, ['host', 'path', 'content']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    path: string,
                    root: { type: ['string', 'null'] },
                    bytes: { type: 'number' },
                    digest: string,
                    lines: { type: 'number' },
                    overwrite: boolean,
                    mode: { type: ['string', 'null'] },
                    statusLabel: string,
                }, ['workspace', 'target', 'host', 'path', 'bytes', 'digest', 'lines', 'overwrite', 'statusLabel']),
                async execute(input, context) {
                    if (typeof input.path !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'path is required');
                    }
                    if (typeof input.content !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'content is required');
                    }
                    const content = input.content;
                    if (input.overwrite !== undefined && typeof input.overwrite !== 'boolean') {
                        throw new AgentError('INVALID_REQUEST', 'overwrite must be a boolean');
                    }
                    let remotePath;
                    try {
                        remotePath = assertRelativePath(input.path);
                    }
                    catch (error) {
                        throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
                    }
                    // Validate representability before the permission prompt; encodeText owns the same rule.
                    assertEditableText(content);
                    const bytes = encodeText(content);
                    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
                    const lines = countTextLines(content);
                    const overwrite = input.overwrite === true;
                    const selected = targetOf(input) ?? 'scratch';
                    const rootName = typeof input.root === 'string' ? input.root : undefined;
                    const config = await workspaceOfTarget(ctx, context, selected, 'tug_write');
                    const host = hostOf(config, input, 'transfer');
                    const attached = selected === 'workspace' ? attachedOf(config) : null;
                    if (rootName !== undefined && attached === null) {
                        throw new AgentError('INVALID_REQUEST', 'root is only valid for an attached project');
                    }
                    const selectedRoot = attached === null ? host.root : attachedRootPath(attached.target, rootName);
                    const endpoint = endpointIdentity(host.transport);
                    const preview = content.slice(0, PERMISSION_PREVIEW_CHARS);
                    const writeResource = (root, path = remotePath) => `${host.alias}@${endpoint}:${root}:${path}`;
                    await assertPermission(ctx, context, 'tug.write', [writeResource(selectedRoot)], {
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        path: remotePath,
                        bytes: bytes.length,
                        digest,
                        lines,
                        overwrite,
                        preview,
                        previewTruncated: content.length > PERMISSION_PREVIEW_CHARS,
                    });
                    if (selected === 'workspace') {
                        if (!attached) {
                            assertSurface('tug_write', {
                                rootKind: 'managed',
                                target: 'workspace',
                                hostAllow: 'allowed',
                                capability: '-',
                            });
                            throw new AgentError('INVALID_REQUEST', 'tug_write target="workspace" is only valid for an attached project; managed workspaces use native write plus sync');
                        }
                        const ask = (root, path) => assertPermission(ctx, context, 'tug.write', [writeResource(attachedRootPath(attached.target, root), path)], {
                            workspace: workspaceLabel(config),
                            target: selected,
                            host: attached.host.alias,
                            path,
                            ...(root === undefined ? {} : { root }),
                        });
                        const existing = await withAttached(attached.target, async (client) => {
                            try {
                                return await readAttached(client, attached.target, remotePath, {
                                    ...(rootName === undefined ? {} : { root: rootName }),
                                    ...(context?.signal === undefined ? {} : { signal: context.signal }),
                                    onResolved: ask,
                                });
                            }
                            catch (error) {
                                if (error instanceof AgentError && error.code === 'NOT_FOUND')
                                    return null;
                                throw error;
                            }
                        });
                        if (existing !== null && !overwrite)
                            throw new AgentError('DEST_EXISTS', remotePath);
                        const finalRoot = existing?.rootName ?? rootName;
                        const finalRelative = existing?.path ?? remotePath;
                        const written = await withAttached(attached.target, (client) => writeAttached(client, attached.target, finalRelative, bytes, {
                            overwrite: existing !== null,
                            ...(existing === null ? {} : { expectedDigest: existing.digest, mode: existing.mode }),
                            createParents: true,
                            ...(finalRoot === undefined ? {} : { root: finalRoot }),
                            ...(context?.signal === undefined ? {} : { signal: context.signal }),
                            onResolved: ask,
                        }));
                        const writtenRoot = written.rootName ?? finalRoot;
                        return jsonResult({
                            workspace: workspaceLabel(config),
                            target: selected,
                            host: attached.host.alias,
                            path: written.path,
                            ...(writtenRoot === undefined ? {} : { root: writtenRoot }),
                            bytes: written.size,
                            digest: written.digest,
                            lines,
                            overwrite,
                            mode: written.mode ?? null,
                            statusLabel: existing === null ? 'Written' : 'Overwritten',
                        }, {
                            host: attached.host.alias,
                            target: selected,
                            path: remotePath,
                            bytes: written.size,
                            digest: written.digest,
                            attached: true,
                        });
                    }
                    const result = await withRemotePathLock(remotePathKey(host, remotePath), () => withClient(host, context, (client) => putRemoteBytes(client, {
                        workspaceId: config.name,
                        root: host.root,
                        path: remotePath,
                        bytes,
                        overwrite,
                        ...(context?.signal === undefined ? {} : { signal: context.signal }),
                    })));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: selected,
                        host: host.alias,
                        path: remotePath,
                        bytes: result.bytes,
                        digest: result.digest,
                        lines,
                        overwrite,
                        mode: null,
                        statusLabel: overwrite ? 'Overwritten' : 'Written',
                    }, {
                        host: host.alias,
                        target: selected,
                        path: remotePath,
                        bytes: result.bytes,
                        digest: result.digest,
                    });
                },
            });
            addTool({
                name: 'tug_edit',
                description: 'Edit one UTF-8 text file in the session scratch space by replacing exactly one occurrence of oldString with newString. Scratch only; never creates a file (NOT_FOUND). The content basis is the digest-verified bytes returned by the agent\'s transfer.get plus one replacement. The published target is always either the previous or the new content, never partial; an abort before the commit request leaves it unchanged; after the commit request the agent may still publish. The file is published at mode 0600, so an edited 0755 script becomes 0600. Tug serializes its own writes to one path in this process, but this is not a compare-and-swap: a foreign process writing between the read and the publish wins (last writer wins). Pass expectedDigest from a prior read/edit/write to refuse a changed file before writing; without it the edit applies to the current bytes. No fuzzy or whitespace matching, and no replaceAll in this version.',
                options: { codemode: false, permission: 'tug.write' },
                input: schema({
                    host: string,
                    path: string,
                    oldString: string,
                    newString: string,
                    expectedDigest: string,
                }, ['host', 'path', 'oldString', 'newString']),
                output: output({
                    workspace: string,
                    target: string,
                    host: string,
                    path: string,
                    bytes: { type: 'number' },
                    digest: string,
                    previousDigest: string,
                    replacements: { type: 'number' },
                    startLine: { type: 'number' },
                    endLine: { type: 'number' },
                    totalLines: { type: 'number' },
                    lineEndingAdapted: boolean,
                    snippet: string,
                    statusLabel: string,
                }, ['workspace', 'target', 'host', 'path', 'bytes', 'digest', 'previousDigest', 'replacements', 'startLine', 'endLine', 'totalLines', 'lineEndingAdapted', 'snippet', 'statusLabel']),
                async execute(input, context) {
                    if (typeof input.path !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'path is required');
                    }
                    if (typeof input.oldString !== 'string' || typeof input.newString !== 'string') {
                        throw new AgentError('INVALID_REQUEST', 'oldString and newString are required');
                    }
                    const oldString = input.oldString;
                    const newString = input.newString;
                    if (oldString.length === 0) {
                        throw new AgentError('INVALID_REQUEST', 'oldString must not be empty');
                    }
                    if (oldString === newString) {
                        throw new AgentError('INVALID_REQUEST', 'oldString and newString must differ');
                    }
                    // Validate representability before the permission prompt; encodeText owns the same rule.
                    assertEditableText(oldString);
                    assertEditableText(newString);
                    if (input.expectedDigest !== undefined
                        && (typeof input.expectedDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(input.expectedDigest))) {
                        throw new AgentError('INVALID_REQUEST', 'expectedDigest must be a sha256:<hex> digest');
                    }
                    let remotePath;
                    try {
                        remotePath = assertRelativePath(input.path);
                    }
                    catch (error) {
                        throw new AgentError('INVALID_REQUEST', friendlyErrorMessage(error));
                    }
                    const expectedDigest = typeof input.expectedDigest === 'string' ? input.expectedDigest : undefined;
                    const config = await workspaceOfTarget(ctx, context, 'scratch', 'tug_edit');
                    const host = hostOf(config, input, 'transfer', {
                        tool: 'tug_edit',
                        rootKind: 'scratch',
                        target: '-',
                    });
                    const endpoint = endpointIdentity(host.transport);
                    await assertPermission(ctx, context, 'tug.write', [
                        `${host.alias}@${endpoint}:${host.root}:${remotePath}`,
                    ], {
                        workspace: workspaceLabel(config),
                        operation: 'edit',
                        target: 'scratch',
                        host: host.alias,
                        endpoint,
                        path: remotePath,
                        oldPreview: oldString.slice(0, EDIT_PREVIEW_CHARS),
                        newPreview: newString.slice(0, EDIT_PREVIEW_CHARS),
                        oldBytes: Buffer.byteLength(oldString),
                        newBytes: Buffer.byteLength(newString),
                        expectedDigest: expectedDigest ?? null,
                    });
                    const result = await withRemotePathLock(remotePathKey(host, remotePath), () => withClient(host, context, async (client) => {
                        const fetched = await getRemoteBytes(client, {
                            workspaceId: config.name,
                            root: host.root,
                            path: remotePath,
                            unmanaged: true,
                            maxBytes: REMOTE_TEXT_MAX_FILE_BYTES,
                            ...(context?.signal === undefined ? {} : { signal: context.signal }),
                        });
                        if (expectedDigest !== undefined && fetched.digest !== expectedDigest) {
                            throw new AgentError('CONTENT_CHANGED', 'the file changed since it was read', false, {
                                expected: expectedDigest,
                                actual: fetched.digest,
                            });
                        }
                        const decoded = decodeText(fetched.bytes);
                        const applied = applyEdit({ ...decoded, size: fetched.size, digest: fetched.digest }, oldString, newString);
                        const bytes = encodeText(applied.text);
                        const put = await putRemoteBytes(client, {
                            workspaceId: config.name,
                            root: host.root,
                            path: remotePath,
                            bytes,
                            overwrite: true,
                            ...(context?.signal === undefined ? {} : { signal: context.signal }),
                        });
                        return { fetched, applied, put, bytes };
                    }));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        target: 'scratch',
                        host: host.alias,
                        path: remotePath,
                        bytes: result.put.bytes,
                        digest: result.put.digest,
                        previousDigest: result.fetched.digest,
                        replacements: 1,
                        startLine: result.applied.startLine,
                        endLine: result.applied.endLine,
                        totalLines: result.applied.totalLines,
                        lineEndingAdapted: result.applied.lineEndingAdapted,
                        snippet: editSnippet(result.applied.text, result.applied.startLine, result.applied.endLine, {
                            changedStart: result.applied.changedStart,
                            changedEnd: result.applied.changedEnd,
                        }),
                        statusLabel: 'Edited',
                    }, {
                        host: host.alias,
                        target: 'scratch',
                        path: remotePath,
                        bytes: result.put.bytes,
                        digest: result.put.digest,
                        previousDigest: result.fetched.digest,
                    });
                },
            });
            addTool({
                name: 'tug_job_status',
                description: 'Show the state and bounded output tail of a background Tug job. The job must belong to this session or to a session below it.',
                options: { codemode: false },
                input: schema({
                    jobId: string,
                    stream: { type: 'string', enum: ['stdout', 'stderr'] },
                    offset: { type: 'number', minimum: 0 },
                    limit: { type: 'number', minimum: 1, maximum: 64 * 1024 },
                }, ['jobId']),
                output: output({
                    workspace: string, target: string, targetLabel: string, host: string, jobId: string,
                    argv: stringArray, commandLabel: string,
                    replicaId: { type: ['number', 'null'] }, generation: { type: ['number', 'null'] }, manifestDigest: { type: ['string', 'null'] },
                    state: string, stateLabel: string,
                    runLabel: string, supervised: boolean,
                    exitCode: { type: ['number', 'null'] }, exitLabel: string, signal: { type: ['number', 'null'] },
                    startedAt: { type: 'number' }, endedAt: { type: ['number', 'null'] },
                    stdoutBytes: { type: 'number' }, stderrBytes: { type: 'number' },
                    stdoutTail: string, stderrTail: string, error: { type: ['string', 'null'] },
                    stdoutLog: { type: ['string', 'null'] }, stderrLog: { type: ['string', 'null'] },
                    chunk: string, offset: { type: 'number' }, limit: { type: 'number' }, nextOffset: { type: 'number' },
                    eof: boolean, totalBytes: { type: 'number' },
                }, ['workspace', 'target', 'host', 'jobId', 'argv', 'commandLabel', 'replicaId', 'state', 'stateLabel', 'runLabel', 'supervised', 'exitLabel', 'startedAt', 'stdoutBytes', 'stderrBytes']),
                async execute(input, context) {
                    if (typeof input.jobId !== 'string')
                        throw new AgentError('INVALID_REQUEST', 'jobId is required');
                    const sessionID = sessionIDOf(context);
                    const job = await registry.status(input.jobId, sessionID);
                    if (!job)
                        throw new AgentError('JOB_NOT_FOUND', `unknown job ${input.jobId}`);
                    if (input.stream !== undefined || input.offset !== undefined || input.limit !== undefined) {
                        if (input.stream !== 'stdout' && input.stream !== 'stderr') {
                            throw new AgentError('INVALID_REQUEST', 'stream must be stdout or stderr');
                        }
                        if (job.supervised !== true) {
                            throw new AgentError('INVALID_REQUEST', 'this job has no controller-side log');
                        }
                        const offset = input.offset === undefined ? 0 : Number(input.offset);
                        const limit = input.limit === undefined ? 64 * 1024 : Number(input.limit);
                        if (!Number.isInteger(offset) || offset < 0)
                            throw new AgentError('INVALID_REQUEST', 'offset must be a non-negative integer');
                        if (!Number.isInteger(limit) || limit < 1 || limit > 64 * 1024) {
                            throw new AgentError('INVALID_REQUEST', 'limit must be an integer between 1 and 65536');
                        }
                        const log = await registry.readLog(input.jobId, sessionID, input.stream, offset, limit);
                        if (log === null)
                            throw new AgentError('JOB_NOT_FOUND', `unknown job ${input.jobId}`);
                        return jsonResult({ ...storedJobOutput(job), ...log });
                    }
                    return jsonResult(storedJobOutput(job));
                },
            });
            addTool({
                name: 'tug_job_cancel',
                description: 'Request cancellation of a background Tug job by id. The job must belong to this session or to a session below it.',
                options: { codemode: false, permission: 'tug.job.cancel' },
                input: schema({
                    jobId: string,
                    stream: { type: 'string', enum: ['stdout', 'stderr'] },
                    offset: { type: 'number', minimum: 0 },
                    limit: { type: 'number', minimum: 1, maximum: 64 * 1024 },
                }, ['jobId']),
                output: output({
                    workspace: string, target: string, targetLabel: string, host: string, jobId: string,
                    argv: stringArray, commandLabel: string,
                    replicaId: { type: ['number', 'null'] }, generation: { type: ['number', 'null'] }, manifestDigest: { type: ['string', 'null'] },
                    state: string, stateLabel: string,
                    runLabel: string, supervised: boolean,
                    exitCode: { type: ['number', 'null'] }, exitLabel: string, signal: { type: ['number', 'null'] },
                    startedAt: { type: 'number' }, endedAt: { type: ['number', 'null'] },
                    stdoutBytes: { type: 'number' }, stderrBytes: { type: 'number' },
                    stdoutTail: string, stderrTail: string, error: { type: ['string', 'null'] },
                    stdoutLog: { type: ['string', 'null'] }, stderrLog: { type: ['string', 'null'] },
                }, ['workspace', 'target', 'host', 'jobId', 'argv', 'commandLabel', 'replicaId', 'state', 'stateLabel', 'runLabel', 'supervised', 'exitLabel', 'startedAt', 'stdoutBytes', 'stderrBytes']),
                async execute(input, context) {
                    if (typeof input.jobId !== 'string')
                        throw new AgentError('INVALID_REQUEST', 'jobId is required');
                    const sessionID = sessionIDOf(context);
                    const job = await registry.status(input.jobId, sessionID);
                    if (!job)
                        throw new AgentError('JOB_NOT_FOUND', `unknown job ${input.jobId}`);
                    await assertPermission(ctx, context, 'tug.job.cancel', [`${job.workspace}@${job.host}:${input.jobId}`], {
                        workspace: job.workspace,
                        host: job.host,
                        jobId: input.jobId,
                    });
                    const cancelled = await registry.cancel(input.jobId, sessionID);
                    if (!cancelled)
                        throw new AgentError('JOB_NOT_FOUND', `unknown job ${input.jobId}`);
                    return jsonResult(storedJobOutput(cancelled));
                },
            });
            addTool({
                name: 'tug_recover',
                description: 'Inspect and resolve a Tug workspace left in RECOVERY. Default mode=recover completes an interrupted apply; mode=abort only works before apply.',
                options: { codemode: false, permission: 'tug.recover' },
                input: schema({ host: string, mode: { type: 'string', enum: ['recover', 'abort'] } }, ['host']),
                output: output({
                    workspace: string,
                    host: string,
                    state: string,
                    txnId: { type: ['string', 'null'] },
                    phase: { type: ['string', 'null'] },
                    generation: { type: ['number', 'null'] },
                    manifestDigest: { type: ['string', 'null'] },
                    recovered: boolean,
                    resultLabel: string,
                    nextStep: string,
                }, ['workspace', 'host', 'state', 'recovered', 'resultLabel', 'nextStep']),
                async execute(input, context) {
                    const config = await workspaceOf(ctx, context);
                    if (config.attached) {
                        assertSurface('tug_recover', { rootKind: 'attached', target: '-', hostAllow: '-', capability: '-' });
                    }
                    const host = hostOf(config, input, 'workspace', {
                        tool: 'tug_recover',
                        rootKind: 'managed',
                        target: '-',
                    });
                    if (input.mode !== undefined && input.mode !== 'abort' && input.mode !== 'recover') {
                        throw new AgentError('INVALID_REQUEST', 'mode must be recover or abort');
                    }
                    const mode = input.mode === 'abort' ? 'abort' : 'recover';
                    const descriptor = JSON.stringify({
                        workspaceId: config.name,
                        host: host.alias,
                        ...endpointFields(host.transport),
                        root: host.root,
                        mode,
                    });
                    await assertPermission(ctx, context, 'tug.recover', [descriptor], {
                        workspace: workspaceLabel(config),
                        host: host.alias,
                        mode,
                    }, [descriptor]);
                    const result = await withClient(host, context, (client) => recoverWorkspace(client, config.name, host.root, mode, context?.signal), { closeOnAbort: false });
                    const recovered = result.recovered === true;
                    const ready = result.state === 'READY';
                    const resultLabel = ready
                        ? recovered
                            ? mode === 'abort' ? 'Recovery aborted' : 'Recovered'
                            : 'Nothing to recover'
                        : 'Recovery still needed';
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        host: host.alias,
                        state: result.state,
                        txnId: result.txnId ?? null,
                        phase: result.phase ?? null,
                        generation: result.generation ?? null,
                        manifestDigest: result.manifestDigest ?? null,
                        recovered,
                        resultLabel,
                        nextStep: ready
                            ? recovered ? 'The replica is ready; continue with tug_sync.' : 'No action needed.'
                            : 'Inspect the workspace and retry tug_recover.',
                    });
                },
            });
            addTool({
                name: 'tug_gc',
                description: 'Collect unreferenced blobs and manifests from the project store on one host. Dry-run by default: it reports what would be deleted unless dryRun=false. minAge accepts a duration such as 30m, 1h or 7d; the agent default is seven days.',
                options: { codemode: false, permission: 'tug.gc' },
                input: schema({
                    host: string,
                    dryRun: boolean,
                    minAge: string,
                }, ['host']),
                output: output({
                    workspace: string,
                    host: string,
                    dryRun: boolean,
                    minAgeMs: { type: ['number', 'null'] },
                    deletedBlobs: { type: 'number' },
                    deletedBytes: { type: 'number' },
                    deletedManifests: { type: 'number' },
                    skipped: boolean,
                    reason: { type: ['string', 'null'] },
                    nextStep: string,
                }, ['workspace', 'host', 'dryRun', 'deletedBlobs', 'deletedBytes', 'deletedManifests', 'skipped', 'reason', 'nextStep']),
                async execute(input, context) {
                    const config = await workspaceOf(ctx, context);
                    // The attached refusal is produced by the agent (`WORKSPACE_UNKNOWN`); the plugin does
                    // not pre-empt it, so the declared row stays an observed surface.
                    const host = hostOf(config, input, 'workspace', config.attached ? undefined : {
                        tool: 'tug_gc',
                        rootKind: 'managed',
                        target: '-',
                    });
                    const dryRun = input.dryRun !== false;
                    let minAgeMs;
                    if (input.minAge !== undefined) {
                        if (typeof input.minAge !== 'string' || input.minAge.length === 0) {
                            throw new AgentError('INVALID_REQUEST', 'minAge must be a duration string such as 30m, 1h or 7d');
                        }
                        try {
                            minAgeMs = parseDurationMs(input.minAge);
                        }
                        catch (error) {
                            throw new AgentError('INVALID_REQUEST', error instanceof Error ? error.message : String(error));
                        }
                    }
                    const descriptor = JSON.stringify({
                        workspaceId: config.name,
                        host: host.alias,
                        ...endpointFields(host.transport),
                        root: host.root,
                        dryRun,
                        minAgeMs: minAgeMs ?? null,
                    });
                    await assertPermission(ctx, context, 'tug.gc', [descriptor], {
                        workspace: workspaceLabel(config),
                        host: host.alias,
                        dryRun,
                        ...(minAgeMs === undefined ? {} : { minAgeMs }),
                    }, [descriptor]);
                    const result = await withClient(host, context, (client) => storeGc(client, {
                        workspaceId: config.name,
                        dryRun,
                        ...(minAgeMs === undefined ? {} : { minAgeMs }),
                        ...(context?.signal === undefined ? {} : { signal: context.signal }),
                    }));
                    return jsonResult({
                        workspace: workspaceLabel(config),
                        host: host.alias,
                        dryRun,
                        minAgeMs: minAgeMs ?? null,
                        deletedBlobs: result.deletedBlobs,
                        deletedBytes: result.deletedBytes,
                        deletedManifests: result.deletedManifests,
                        skipped: result.skipped === true,
                        reason: result.reason ?? null,
                        nextStep: result.skipped === true
                            ? 'A sync holds the store lock; retry later.'
                            : dryRun
                                ? 'Review the counts; rerun with dryRun=false to delete.'
                                : 'No action needed.',
                    });
                },
            });
        });
        const startAttachedBackground = async (background) => {
            const record = await registry.start({
                config: background.session.config,
                host: background.session.host,
                target: 'attached',
                attachment: background.session.target.attachment,
                attachedRoot: background.session.target.root,
                ...(background.root === undefined ? {} : { attachedRootName: background.root }),
                attachedRoots: { ...background.session.target.roots },
                workspaceId: background.session.target.workspaceId,
                sessionID: sessionIDOf(background.context),
                ...connectionOptionsFor(background.session.host.transport, agentPath()),
                argv: [...background.argv],
                ...(background.cwd === undefined ? {} : { cwd: background.cwd }),
                env: { ...background.env },
                ...(background.timeoutMs === undefined ? {} : { timeoutMs: background.timeoutMs }),
            });
            if (record === null) {
                throw new AgentError('SUPERVISOR_UNAVAILABLE', 'the detached supervisor is unavailable or draining; retry the attached background job when it is running', true);
            }
            return record;
        };
        const restoreAttached = await installAttachedTools(ctx, {
            assertPermission,
            agentPath: agentPath(),
            connect: connectAttachment,
            startBackground: startAttachedBackground,
            onRouting: (routing) => {
                attachedRouting = routing;
                writeRoutingStatus(routing);
            },
        });
        return async () => {
            await restoreAttached();
            await registry.cleanup();
        };
    },
};
//# sourceMappingURL=index.js.map