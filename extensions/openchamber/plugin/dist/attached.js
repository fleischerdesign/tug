/** Controller-side operations for one attached source. Protocol 1.4 only, no fallback. */
import crypto from 'node:crypto';
import { WORKSPACE_ATTACH_VERSION } from './protocol/client.js';
import { AgentError } from './protocol/errors.js';
import { connectHost, startExecCommand } from './protocol/operations.js';
/** Which status path a project takes: attached or the managed/scratch status. */
export function statusKind(config, scratch) {
    return config.attached !== undefined && !scratch ? 'attached' : 'managed';
}
/** The agent's digest for an empty manifest; a probe that cannot reach `workspace.status` reports it. */
export const EMPTY_MANIFEST_DIGEST = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
/** The deterministic agent workspace id for one host attachment. */
export function attachedWorkspaceId(host, attachment) {
    const value = `attached-${host}-${attachment}`.toLowerCase();
    const safe = value.replace(/[^a-z0-9._-]/g, '-');
    return safe.length <= 64 ? safe : `attached-${safe.slice(-48)}`;
}
export function attachedTarget(host, attachment) {
    const configured = host.attachments?.[attachment];
    if (!configured) {
        throw new AgentError('INVALID_REQUEST', `host ${host.alias} has no attachment ${attachment}`);
    }
    return {
        host,
        attachment,
        root: configured.root,
        roots: { ...(configured.roots ?? {}) },
        workspaceId: attachedWorkspaceId(host.alias, attachment),
    };
}
/** The absolute remote path of one root; absent means the configured primary root. */
export function attachedRootPath(target, root) {
    if (root === undefined)
        return target.root;
    const value = target.roots[root];
    if (value === undefined) {
        throw new AgentError('INVALID_REQUEST', `attachment ${target.attachment} has no root ${JSON.stringify(root)}`);
    }
    return value;
}
export async function connectAttached(target, options = {}) {
    return connectHost(target.host, options);
}
/** Register (CLI) or open (plugin) the attached workspace. */
export async function attachWorkspace(client, target, options = {}) {
    const advertised = client.info.capabilities['workspace.attach'];
    if (advertised !== WORKSPACE_ATTACH_VERSION && advertised !== 1) {
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; upgrade tug-agent on ${target.host.alias}`);
    }
    if (advertised === 1 && Object.keys(target.roots).length > 0) {
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; secondary roots need an upgraded tug-agent on ${target.host.alias}`);
    }
    const root = options.rootName === undefined ? target.root : attachedRootPath(target, options.rootName);
    return (await client.request('workspace.attach', {
        workspaceId: target.workspaceId,
        root,
        ...(advertised === WORKSPACE_ATTACH_VERSION ? { roots: { ...target.roots } } : {}),
        ...(options.rootName === undefined ? {} : { rootName: options.rootName }),
        ...(options.register === undefined ? {} : { register: options.register }),
        ...(options.acceptDigest === undefined ? {} : { acceptDigest: options.acceptDigest }),
    }));
}
/**
 * Register or re-accept one named secondary root. `root` is the new absolute path; the attachment's
 * primary registration is checked by the agent and never rewritten here.
 */
export async function attachRoot(client, target, rootName, root, acceptDigest) {
    if (client.info.capabilities['workspace.attach'] !== WORKSPACE_ATTACH_VERSION) {
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; secondary roots need an upgraded tug-agent on ${target.host.alias}`);
    }
    return (await client.request('workspace.attach', {
        workspaceId: target.workspaceId,
        root,
        rootName,
        register: true,
        roots: { ...target.roots },
        ...(acceptDigest === undefined ? {} : { acceptDigest }),
    }));
}
/** Read one file, following the agent's `resolved` path exactly once. */
export async function readAttached(client, target, relative, options = {}) {
    const attempt = async (path, root) => {
        const reply = (await client.request('transfer.get', {
            workspaceId: target.workspaceId,
            path,
            ...(root === undefined ? {} : { root }),
        }));
        const bytes = await client.collect(reply.streamId, { timeoutMs: 120_000, signal: options.signal });
        if (bytes.length !== reply.size) {
            throw new AgentError('BLOB_CORRUPT', `${path} arrived with ${bytes.length} of ${reply.size} bytes`, true);
        }
        const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
        if (digest !== reply.digest) {
            throw new AgentError('BLOB_CORRUPT', `${path} digest mismatch`, true);
        }
        return {
            bytes,
            digest,
            path: reply.path,
            ...(reply.rootName === undefined ? {} : { rootName: reply.rootName }),
            ...(reply.mode === undefined ? {} : { mode: reply.mode }),
            ...(reply.mtimeMs === undefined ? {} : { mtimeMs: reply.mtimeMs }),
        };
    };
    try {
        return await attempt(relative, options.root);
    }
    catch (error) {
        if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
            const root = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
            await options.onResolved?.(root, error.details.resolved);
            return attempt(error.details.resolved, root);
        }
        throw error;
    }
}
/** Upload one file. An overwrite always names the digest it read. */
export async function writeAttached(client, target, relative, bytes, options) {
    if (options.overwrite && options.expectedDigest === undefined) {
        throw new AgentError('INVALID_REQUEST', 'an attached overwrite requires the digest read before the edit');
    }
    const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    const attempt = async (pathValue, root) => {
        const reply = (await client.request('transfer.put', {
            workspaceId: target.workspaceId,
            path: pathValue,
            ...(root === undefined ? {} : { root }),
            size: bytes.length,
            digest,
            overwrite: options.overwrite,
            ...(options.expectedDigest === undefined ? {} : { expectedDigest: options.expectedDigest }),
            ...(options.mode === undefined ? {} : { mode: options.mode }),
            ...(options.createParents === undefined ? {} : { createParents: options.createParents }),
        }));
        return (await client.upload(reply.streamId, bytes));
    };
    try {
        return await attempt(relative, options.root);
    }
    catch (error) {
        if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
            const root = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
            await options.onResolved?.(root, error.details.resolved);
            return attempt(error.details.resolved, root);
        }
        throw error;
    }
}
export async function attachedStatus(client, target) {
    return (await client.request('workspace.status', { workspaceId: target.workspaceId }));
}
/** The identity labels `RootIdentity::compare` reports, plus a missing root. */
function mismatchIdentity(details) {
    const reason = details.reason;
    if (reason === 'missing' || reason === 'replaced' || reason === 'unverifiable')
        return reason;
    return 'unverifiable';
}
function mismatchRoot(details, fallback) {
    if (typeof details.registered === 'string')
        return details.registered;
    if (typeof details.root === 'string')
        return details.root;
    return fallback;
}
/**
 * Open the attachment and read its identity, the one probe the CLI, the tool and the sidebar share.
 *
 * `workspace.attach` refuses a replaced, missing or unverifiable root before registering it, and
 * `workspace.status` only knows registered workspaces. The catch therefore reports the identity
 * from the error's data and uses `workspace.status` when the agent still answers it.
 */
export async function probeAttached(client, target) {
    let attached;
    try {
        attached = await attachWorkspace(client, target, { register: false });
    }
    catch (error) {
        if (!(error instanceof AgentError) || error.code !== 'ROOT_MISMATCH')
            throw error;
        const details = error.details;
        const identity = mismatchIdentity(details);
        const status = await attachedStatus(client, target).catch(() => undefined);
        const rootIdentity = status?.rootIdentity ?? details.expected ?? null;
        return {
            workspaceId: target.workspaceId,
            root: mismatchRoot(details, target.root),
            kind: 'attached',
            state: 'ATTACHED',
            generation: typeof status?.generation === 'number' ? status.generation : 0,
            manifestDigest: typeof status?.manifestDigest === 'string' ? status.manifestDigest : EMPTY_MANIFEST_DIGEST,
            ...(rootIdentity === null ? {} : { rootIdentity }),
            identity: typeof status?.identity === 'string' ? status.identity : identity,
            recovery: status?.recovery === true,
        };
    }
    const status = await attachedStatus(client, target);
    return {
        ...attached,
        ...status,
        kind: 'attached',
        state: 'ATTACHED',
        generation: typeof status.generation === 'number' ? status.generation : 0,
        manifestDigest: typeof status.manifestDigest === 'string' ? status.manifestDigest : EMPTY_MANIFEST_DIGEST,
        recovery: status.recovery === true,
        ...(attached.space === undefined ? {} : { space: attached.space }),
    };
}
export async function attachRemove(client, target, rootName) {
    return client.request('workspace.remove', {
        workspaceId: target.workspaceId,
        root: target.root,
        ...(rootName === undefined ? {} : { rootName }),
        dryRun: false,
    });
}
/**
 * Start one command in the attached root. The shared `startExecCommand` stream/status/cancel
 * implementation does the work; this wrapper only adapts names and streaming callbacks.
 */
export async function startAttachedExec(client, target, options) {
    const handle = await startExecCommand(client, {
        workspaceId: target.workspaceId,
        root: target.root,
        argv: [...options.argv],
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: { ...options.env } }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        attached: {
            root: target.root,
            ...(options.root === undefined ? {} : { rootName: options.root }),
            roots: { ...target.roots },
        },
        ...(options.onStart === undefined ? {} : { onStart: options.onStart }),
        ...(options.onStdout === undefined ? {} : { stdoutSink: options.onStdout }),
        ...(options.onStderr === undefined ? {} : { stderrSink: options.onStderr }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return {
        jobId: handle.jobId,
        result: handle.result,
        cancel: (graceMs) => handle.cancel(graceMs),
    };
}
/** Run one command in the attached root and wait for its bounded result. */
export async function execAttached(client, target, options) {
    const handle = await startAttachedExec(client, target, options);
    return handle.result;
}
//# sourceMappingURL=attached.js.map