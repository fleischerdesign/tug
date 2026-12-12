/** Controller-side operations for one attached source. Protocol 1.4 only, no fallback. */

import crypto from 'node:crypto';
import { WORKSPACE_ATTACH_VERSION, type AgentClient } from './protocol/client.js';
import { AgentError } from './protocol/errors.js';
import { connectHost, startExecCommand, type ConnectOptions } from './protocol/operations.js';
import type { HostConfig, WorkspaceConfig } from './config.js';
import type { CapturedOutput } from './protocol/output.js';

/** Which status path a project takes: attached or the managed/scratch status. */
export function statusKind(config: Pick<WorkspaceConfig, 'attached'>, scratch: boolean): 'attached' | 'managed' {
  return config.attached !== undefined && !scratch ? 'attached' : 'managed';
}

/** The agent's digest for an empty manifest; a probe that cannot reach `workspace.status` reports it. */
export const EMPTY_MANIFEST_DIGEST = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** The deterministic agent workspace id for one host attachment. */
export function attachedWorkspaceId(host: string, attachment: string): string {
  const value = `attached-${host}-${attachment}`.toLowerCase();
  const safe = value.replace(/[^a-z0-9._-]/g, '-');
  return safe.length <= 64 ? safe : `attached-${safe.slice(-48)}`;
}

export interface AttachedTarget {
  readonly host: HostConfig;
  readonly attachment: string;
  readonly root: string;
  /** Named secondary roots of this attachment, by root name. */
  readonly roots: Readonly<Record<string, string>>;
  readonly workspaceId: string;
}

export function attachedTarget(host: HostConfig, attachment: string): AttachedTarget {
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
export function attachedRootPath(target: AttachedTarget, root?: string): string {
  if (root === undefined) return target.root;
  const value = target.roots[root];
  if (value === undefined) {
    throw new AgentError('INVALID_REQUEST', `attachment ${target.attachment} has no root ${JSON.stringify(root)}`);
  }
  return value;
}

export async function connectAttached(target: AttachedTarget, options: ConnectOptions = {}): Promise<AgentClient> {
  return connectHost(target.host, options);
}

export interface AttachedRootInfo {
  readonly rootName: string;
  readonly root: string;
  readonly rootIdentity?: unknown;
  readonly identity?: string;
}

export interface AttachResult {
  readonly workspaceId: string;
  readonly root: string;
  readonly kind: 'attached' | 'attached-root';
  readonly state: 'ATTACHED';
  readonly rootName?: string;
  readonly rootIdentity?: unknown;
  readonly roots?: readonly AttachedRootInfo[];
  readonly space?: { readonly freeBytes: number; readonly totalBytes: number };
}

/** Register (CLI) or open (plugin) the attached workspace. */
export async function attachWorkspace(
  client: AgentClient,
  target: AttachedTarget,
  options: { register?: boolean; acceptDigest?: string; rootName?: string } = {},
): Promise<AttachResult> {
  const advertised = client.info.capabilities['workspace.attach'];
  if (advertised !== WORKSPACE_ATTACH_VERSION && advertised !== 1) {
    throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; upgrade tug-agent on ${target.host.alias}`);
  }
  if (advertised === 1 && Object.keys(target.roots).length > 0) {
    throw new AgentError(
      'UNSUPPORTED_CAPABILITY',
      `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; secondary roots need an upgraded tug-agent on ${target.host.alias}`,
    );
  }
  const root = options.rootName === undefined ? target.root : attachedRootPath(target, options.rootName);
  return (await client.request('workspace.attach', {
    workspaceId: target.workspaceId,
    root,
    ...(advertised === WORKSPACE_ATTACH_VERSION ? { roots: { ...target.roots } } : {}),
    ...(options.rootName === undefined ? {} : { rootName: options.rootName }),
    ...(options.register === undefined ? {} : { register: options.register }),
    ...(options.acceptDigest === undefined ? {} : { acceptDigest: options.acceptDigest }),
  })) as AttachResult;
}

/**
 * Register or re-accept one named secondary root. `root` is the new absolute path; the attachment's
 * primary registration is checked by the agent and never rewritten here.
 */
export async function attachRoot(
  client: AgentClient,
  target: AttachedTarget,
  rootName: string,
  root: string,
  acceptDigest?: string,
): Promise<AttachResult> {
  if (client.info.capabilities['workspace.attach'] !== WORKSPACE_ATTACH_VERSION) {
    throw new AgentError(
      'UNSUPPORTED_CAPABILITY',
      `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; secondary roots need an upgraded tug-agent on ${target.host.alias}`,
    );
  }
  return (await client.request('workspace.attach', {
    workspaceId: target.workspaceId,
    root,
    rootName,
    register: true,
    roots: { ...target.roots },
    ...(acceptDigest === undefined ? {} : { acceptDigest }),
  })) as AttachResult;
}

export interface AttachedFile {
  readonly bytes: Buffer;
  readonly digest: string;
  readonly mode?: string;
  readonly mtimeMs?: number;
  readonly path: string;
  readonly rootName?: string;
}

/** Read one file, following the agent's `resolved` path exactly once. */
export async function readAttached(
  client: AgentClient,
  target: AttachedTarget,
  relative: string,
  options: {
    readonly root?: string;
    readonly signal?: AbortSignal;
    /** Ask for the secondary root's permission before the one follow-up attempt. */
    readonly onResolved?: (root: string | undefined, relative: string) => Promise<void>;
  } = {},
): Promise<AttachedFile> {
  const attempt = async (path: string, root: string | undefined): Promise<AttachedFile> => {
    const reply = (await client.request('transfer.get', {
      workspaceId: target.workspaceId,
      path,
      ...(root === undefined ? {} : { root }),
    })) as { streamId: number; size: number; digest: string; path: string; rootName?: string; mode?: string; mtimeMs?: number };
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
  } catch (error) {
    if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
      const root = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
      await options.onResolved?.(root, error.details.resolved);
      return attempt(error.details.resolved, root);
    }
    throw error;
  }
}

export interface AttachedPutOptions {
  readonly expectedDigest?: string;
  readonly mode?: string;
  readonly createParents?: boolean;
  readonly overwrite: boolean;
  readonly root?: string;
  readonly signal?: AbortSignal;
  /** Ask for the secondary root's permission before the one follow-up attempt. */
  readonly onResolved?: (root: string | undefined, relative: string) => Promise<void>;
}

export interface AttachedWriteResult {
  readonly digest: string;
  readonly size: number;
  readonly path: string;
  readonly rootName?: string;
  readonly mode?: string;
  readonly previousDigest?: string;
}

/** Upload one file. An overwrite always names the digest it read. */
export async function writeAttached(
  client: AgentClient,
  target: AttachedTarget,
  relative: string,
  bytes: Buffer,
  options: AttachedPutOptions,
): Promise<AttachedWriteResult> {
  if (options.overwrite && options.expectedDigest === undefined) {
    throw new AgentError('INVALID_REQUEST', 'an attached overwrite requires the digest read before the edit');
  }
  const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  const attempt = async (pathValue: string, root: string | undefined): Promise<AttachedWriteResult> => {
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
    })) as { streamId: number };
    return (await client.upload(reply.streamId, bytes)) as AttachedWriteResult;
  };
  try {
    return await attempt(relative, options.root);
  } catch (error) {
    if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
      const root = typeof error.details.resolvedRoot === 'string' ? error.details.resolvedRoot : undefined;
      await options.onResolved?.(root, error.details.resolved);
      return attempt(error.details.resolved, root);
    }
    throw error;
  }
}

export interface AttachedStatus {
  readonly workspaceId: string;
  readonly root: string;
  readonly kind: 'attached';
  readonly state: string;
  readonly generation?: number;
  readonly manifestDigest?: string;
  readonly identity?: string;
  readonly rootIdentity?: unknown;
  readonly roots?: readonly AttachedRootInfo[];
  readonly recovery?: boolean;
}

export async function attachedStatus(client: AgentClient, target: AttachedTarget): Promise<AttachedStatus> {
  return (await client.request('workspace.status', { workspaceId: target.workspaceId })) as AttachedStatus;
}

export interface AttachedProbe {
  readonly workspaceId: string;
  readonly root: string;
  readonly kind: 'attached';
  readonly state: 'ATTACHED';
  readonly generation: number;
  readonly manifestDigest: string;
  readonly rootIdentity?: unknown;
  readonly identity?: string;
  readonly roots?: readonly AttachedRootInfo[];
  readonly recovery: boolean;
  readonly space?: { readonly freeBytes: number; readonly totalBytes: number };
}

/** The identity labels `RootIdentity::compare` reports, plus a missing root. */
function mismatchIdentity(details: Record<string, unknown>): string {
  const reason = details.reason;
  if (reason === 'missing' || reason === 'replaced' || reason === 'unverifiable') return reason;
  return 'unverifiable';
}

function mismatchRoot(details: Record<string, unknown>, fallback: string): string {
  if (typeof details.registered === 'string') return details.registered;
  if (typeof details.root === 'string') return details.root;
  return fallback;
}

/**
 * Open the attachment and read its identity, the one probe the CLI, the tool and the sidebar share.
 *
 * `workspace.attach` refuses a replaced, missing or unverifiable root before registering it, and
 * `workspace.status` only knows registered workspaces. The catch therefore reports the identity
 * from the error's data and uses `workspace.status` when the agent still answers it.
 */
export async function probeAttached(client: AgentClient, target: AttachedTarget): Promise<AttachedProbe> {
  let attached: AttachResult | undefined;
  try {
    attached = await attachWorkspace(client, target, { register: false });
  } catch (error) {
    if (!(error instanceof AgentError) || error.code !== 'ROOT_MISMATCH') throw error;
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

export async function attachRemove(client: AgentClient, target: AttachedTarget, rootName?: string): Promise<unknown> {
  return client.request('workspace.remove', {
    workspaceId: target.workspaceId,
    root: target.root,
    ...(rootName === undefined ? {} : { rootName }),
    dryRun: false,
  });
}

export interface AttachedExecOptions {
  readonly argv: readonly string[];
  readonly cwd?: string;
  /** Secondary root name; absent means the primary root. */
  readonly root?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** The agent's own timeout. Absent means no controller deadline. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Called once the agent accepts the job, before any output can arrive. */
  readonly onStart?: (jobId: string) => void;
  /** Streaming search consumers; output is still bounded-captured for the result. */
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
}

export interface AttachedExecResult {
  readonly state: string;
  readonly exitCode: number | null;
  readonly signal: number | null;
  readonly stdout: CapturedOutput;
  readonly stderr: CapturedOutput;
  readonly jobId: string;
}

export interface AttachedExecHandle {
  readonly jobId: string;
  readonly result: Promise<AttachedExecResult>;
  cancel(graceMs?: number): Promise<void>;
}

/**
 * Start one command in the attached root. The shared `startExecCommand` stream/status/cancel
 * implementation does the work; this wrapper only adapts names and streaming callbacks.
 */
export async function startAttachedExec(
  client: AgentClient,
  target: AttachedTarget,
  options: AttachedExecOptions,
): Promise<AttachedExecHandle> {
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
    cancel: (graceMs?: number) => handle.cancel(graceMs),
  };
}

/** Run one command in the attached root and wait for its bounded result. */
export async function execAttached(
  client: AgentClient,
  target: AttachedTarget,
  options: AttachedExecOptions,
): Promise<AttachedExecResult> {
  const handle = await startAttachedExec(client, target, options);
  return handle.result;
}
