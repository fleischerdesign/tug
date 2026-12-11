/** Controller-side operations for one attached source. Protocol 1.3 only, no fallback. */

import crypto from 'node:crypto';
import type { AgentClient } from './protocol/client.js';
import { AgentError } from './protocol/errors.js';
import { connectHost, type ConnectOptions } from './protocol/operations.js';
import type { HostConfig, WorkspaceConfig } from './config.js';
import { BoundedCapture, tee, type CapturedOutput } from './protocol/output.js';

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
    workspaceId: attachedWorkspaceId(host.alias, attachment),
  };
}

export async function connectAttached(target: AttachedTarget, options: ConnectOptions = {}): Promise<AgentClient> {
  return connectHost(target.host, options);
}

export interface AttachResult {
  readonly workspaceId: string;
  readonly root: string;
  readonly kind: 'attached';
  readonly state: 'ATTACHED';
  readonly rootIdentity?: unknown;
  readonly space?: { readonly freeBytes: number; readonly totalBytes: number };
}

/** Register (CLI) or open (plugin) the attached workspace. */
export async function attachWorkspace(
  client: AgentClient,
  target: AttachedTarget,
  options: { register?: boolean; acceptDigest?: string } = {},
): Promise<AttachResult> {
  if (client.info.capabilities['workspace.attach@1'] !== 1) {
    throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@1; upgrade tug-agent on ${target.host.alias}`);
  }
  return (await client.request('workspace.attach', {
    workspaceId: target.workspaceId,
    root: target.root,
    ...(options.register === undefined ? {} : { register: options.register }),
    ...(options.acceptDigest === undefined ? {} : { acceptDigest: options.acceptDigest }),
  })) as AttachResult;
}

export interface AttachedFile {
  readonly bytes: Buffer;
  readonly digest: string;
  readonly mode?: string;
  readonly mtimeMs?: number;
  readonly path: string;
}

/** Read one file, following the agent's `resolved` path exactly once. */
export async function readAttached(
  client: AgentClient,
  target: AttachedTarget,
  relative: string,
  signal?: AbortSignal,
): Promise<AttachedFile> {
  const attempt = async (path: string): Promise<AttachedFile> => {
    const reply = (await client.request('transfer.get', {
      workspaceId: target.workspaceId,
      path,
    })) as { streamId: number; size: number; digest: string; path: string; mode?: string; mtimeMs?: number };
    const bytes = await client.collect(reply.streamId, { timeoutMs: 120_000, signal });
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
      ...(reply.mode === undefined ? {} : { mode: reply.mode }),
      ...(reply.mtimeMs === undefined ? {} : { mtimeMs: reply.mtimeMs }),
    };
  };
  try {
    return await attempt(relative);
  } catch (error) {
    if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
      return attempt(error.details.resolved);
    }
    throw error;
  }
}

export interface AttachedPutOptions {
  readonly expectedDigest?: string;
  readonly mode?: string;
  readonly createParents?: boolean;
  readonly overwrite: boolean;
  readonly signal?: AbortSignal;
}

export interface AttachedWriteResult {
  readonly digest: string;
  readonly size: number;
  readonly path: string;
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
  const attempt = async (pathValue: string): Promise<AttachedWriteResult> => {
    const reply = (await client.request('transfer.put', {
      workspaceId: target.workspaceId,
      path: pathValue,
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
    return await attempt(relative);
  } catch (error) {
    if (error instanceof AgentError && error.code === 'PATH_UNSAFE' && typeof error.details.resolved === 'string') {
      return attempt(error.details.resolved);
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

export async function attachRemove(client: AgentClient, target: AttachedTarget): Promise<unknown> {
  return client.request('workspace.remove', {
    workspaceId: target.workspaceId,
    root: target.root,
    dryRun: false,
  });
}

export interface AttachedExecOptions {
  readonly argv: readonly string[];
  readonly cwd?: string;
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

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AgentError('CANCELLED', 'operation cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AgentError('CANCELLED', 'operation cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Start one command in the attached root and return a handle. There is no claim and no replica.
 *
 * Without `timeoutMs` there is no controller wall clock: only `signal` and connection loss end the
 * wait. With `timeoutMs`, the agent owns the deadline and the controller waits for its grace.
 */
export async function startAttachedExec(
  client: AgentClient,
  target: AttachedTarget,
  options: AttachedExecOptions,
): Promise<AttachedExecHandle> {
  const start = (await client.request('exec.start', {
    workspaceId: target.workspaceId,
    argv: options.argv,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })) as { jobId: string; stdoutStream: number; stderrStream: number };
  options.onStart?.(start.jobId);
  const stdoutCapture = new BoundedCapture();
  const stderrCapture = new BoundedCapture();
  const stdoutTee = tee(
    (chunk) => stdoutCapture.push(chunk),
    ...(options.onStdout === undefined ? [] : [options.onStdout]),
  );
  const stderrTee = tee(
    (chunk) => stderrCapture.push(chunk),
    ...(options.onStderr === undefined ? [] : [options.onStderr]),
  );
  const timeout = options.timeoutMs === undefined ? null : options.timeoutMs + 60_000;
  const stdout = client.collect(start.stdoutStream, {
    initialCredit: 8 * 1024 * 1024,
    timeoutMs: timeout,
    signal: options.signal,
    sink: stdoutTee,
  });
  const stderr = client.collect(start.stderrStream, {
    initialCredit: 8 * 1024 * 1024,
    timeoutMs: timeout,
    signal: options.signal,
    sink: stderrTee,
  });

  const cancel = async (graceMs = 2000): Promise<void> => {
    await client.request('exec.cancel', { jobId: start.jobId, graceMs }, 5000);
  };

  const result = (async (): Promise<AttachedExecResult> => {
    try {
      await Promise.all([stdout, stderr]);
      let record = (await client.request('exec.status', { jobId: start.jobId })) as {
        state: string;
        exitCode: number | null;
        signal: number | null;
      };
      const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs + 60_000;
      while (!TERMINAL.has(record.state)) {
        if (deadline !== undefined && Date.now() >= deadline) break;
        await delay(100, options.signal);
        record = (await client.request('exec.status', { jobId: start.jobId })) as typeof record;
      }
      if (!TERMINAL.has(record.state)) {
        throw new AgentError('OPERATION_UNKNOWN', `attached job ${start.jobId} did not finish`, true);
      }
      return {
        jobId: start.jobId,
        state: record.state,
        exitCode: record.exitCode,
        signal: record.signal,
        stdout: stdoutCapture.finish(),
        stderr: stderrCapture.finish(),
      };
    } catch (error) {
      try { await cancel(); } catch { /* connection gone */ }
      throw error;
    }
  })();

  return { jobId: start.jobId, result, cancel };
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
