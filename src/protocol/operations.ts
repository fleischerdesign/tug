/** High-level operations over a connected agent. */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AgentClient, WORKSPACE_ATTACH_VERSION } from './client.js';
import { acquireClaim } from './claim.js';
import type { ReplicaClaim } from './claim.js';
import { AgentError } from './errors.js';
import { compileMatcherAst, parseMatcherAst } from './matcher.js';
import type { CompiledMatcher, MatcherAst } from './matcher.js';
import { scanWorkspace, sha256File } from './workspace.js';
import type { Entry, ScanOptions, ScanStats, ScannedWorkspace, SourceReport } from './workspace.js';
import type { ScanCacheStore } from './scan-cache.js';
import { openTransport, spawnTransport } from './transport.js';
import type { AgentTransport, HostTransport } from './transport.js';
import type { PhaseTimingSink, RunPhase } from '../timing.js';
import { BoundedCapture, tee, type CapturedOutput } from './output.js';

export interface Host {
  readonly transport: HostTransport;
  readonly root: string;
}

export interface ConnectOptions {
  readonly agentPath?: string;
  readonly env?: Record<string, string>;
  readonly sshPath?: string;
  readonly helperPath?: string;
  readonly keyPath?: string;
  /** SSH only: `ConnectTimeout` seconds; normal connections keep the transport default. */
  readonly connectTimeoutSeconds?: number;
  /** Handshake timeout for a probe; normal connections keep the client default. */
  readonly timeoutMs?: number;
}

const PAGE = 5000;
const CHANGE_PAGE = 50;
const MAX_ENTRY_BYTES = 700 * 1024;
/** Admin calls measure and delete trees synchronously; keep their request timeout above the default. */
const ADMIN_REQUEST_TIMEOUT_MS = 1_800_000;
/** A download may idle this long between DATA chunks. */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;
/** A download has this absolute total budget. */
export const DOWNLOAD_TOTAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

/** Protocol 1.4: one connection, one managed-sync contract, no probe or fallback. */
const REQUIRED_CAPABILITIES = [
  'workspace.sync@1',
  'workspace.replicas@1',
  'workspace.policy@2',
  'workspace.invariant@1',
  'exec@1',
  'artifact@1',
  'transfer@1',
] as const;

export async function connectHost(host: Host, options: ConnectOptions = {}): Promise<AgentClient> {
  return AgentClient.connect(
    openTransport(host.transport, {
      ...(host.transport.kind === 'ssh' ? { agentPath: options.agentPath ?? 'tug-agent' } : {}),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.sshPath === undefined ? {} : { sshPath: options.sshPath }),
      ...(options.helperPath === undefined ? {} : { helperPath: options.helperPath }),
      ...(options.keyPath === undefined ? {} : { keyPath: options.keyPath }),
      ...(options.connectTimeoutSeconds === undefined ? {} : { connectTimeoutSeconds: options.connectTimeoutSeconds }),
    }),
    {
      capabilities: [...REQUIRED_CAPABILITIES],
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
  );
}

/** The SSH adapter kept as a public alias; the seam itself is `connectHost`. */
export const connectSsh = connectHost;

/** Test/in-process transport: run the agent binary directly. */
export function connectProcess(command: string, args: readonly string[] = ['stdio']): Promise<AgentClient> {
  return AgentClient.connect(spawnTransport(command, args), { capabilities: [...REQUIRED_CAPABILITIES] });
}

function requireCapability(client: AgentClient, name: string, version = 1): void {
  if (client.info.capabilities[name] !== version) {
    throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide ${name}@${version}; update tug-agent`);
  }
}

/** Compile excludes and only through the agent and return the digest it verifies. */
export async function compileMatcherDigest(
  client: AgentClient,
  excludes: readonly string[],
  only: readonly string[] = [],
): Promise<string> {
  return (await compileAgentMatcher(client, excludes, only)).matcherDigest;
}

/** The agent is the only compiler; the controller scans with the AST it returned. */
export async function compileAgentMatcher(
  client: AgentClient,
  excludes: readonly string[],
  only: readonly string[] = [],
): Promise<CompiledMatcher> {
  const compiled = (await client.request('policy.compile', { excludes, only })) as {
    ast?: unknown;
    matcherDigest?: unknown;
  };
  if (typeof compiled.matcherDigest !== 'string' || compiled.matcherDigest.length === 0) {
    throw new AgentError('INVALID_REQUEST', 'policy.compile returned no matcher digest');
  }
  return { ast: parseMatcherAst(compiled.ast), matcherDigest: compiled.matcherDigest };
}

/** One state-root snapshot in the additive `doctor` result. */
export interface DoctorRootFacts {
  readonly path: string;
  readonly fsType: string;
  readonly network: boolean;
  readonly writable: boolean;
  readonly freeBytes: number;
  readonly totalBytes: number;
}

export interface DoctorWarning {
  readonly code: string;
  readonly path: string;
  readonly fsType: string;
  readonly message: string;
}

export interface DoctorReport {
  readonly protocol: { readonly major: number; readonly minor: number };
  readonly agent: { readonly version: string; readonly installationId?: string };
  readonly os: string;
  readonly arch: string;
  readonly stateDir: string;
  readonly workspaceStateDir: string;
  /** Absent on an agent from before the additive facts. */
  readonly state?: DoctorRootFacts;
  readonly workspaceState?: DoctorRootFacts;
  readonly warnings: readonly DoctorWarning[];
  readonly capabilities: Readonly<Record<string, number>>;
}

function doctorFacts(value: unknown): DoctorRootFacts | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const number = (field: unknown): number => typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : 0;
  return {
    path: typeof entry.path === 'string' ? entry.path : '',
    fsType: typeof entry.fsType === 'string' && entry.fsType.length > 0 ? entry.fsType : 'unknown',
    network: entry.network === true,
    writable: entry.writable === true,
    freeBytes: number(entry.freeBytes),
    totalBytes: number(entry.totalBytes),
  };
}

/** Read the diagnostic facts. Additive fields are optional so a 1.4 peer without them still answers. */
export async function doctor(client: AgentClient, timeoutMs = 15_000): Promise<DoctorReport> {
  const raw = (await client.request('doctor', {}, timeoutMs)) as Record<string, unknown>;
  const protocol = raw.protocol && typeof raw.protocol === 'object' ? raw.protocol as Record<string, unknown> : {};
  const agent = raw.agent && typeof raw.agent === 'object' ? raw.agent as Record<string, unknown> : {};
  const capabilities = raw.capabilities && typeof raw.capabilities === 'object' && !Array.isArray(raw.capabilities)
    ? Object.fromEntries(Object.entries(raw.capabilities).filter((entry): entry is [string, number] => typeof entry[1] === 'number'))
    : {};
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.flatMap((entry) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const warning = entry as Record<string, unknown>;
      return [{
        code: typeof warning.code === 'string' ? warning.code : 'UNKNOWN',
        path: typeof warning.path === 'string' ? warning.path : '',
        fsType: typeof warning.fsType === 'string' ? warning.fsType : 'unknown',
        message: typeof warning.message === 'string' ? warning.message : '',
      }];
    })
    : [];
  const state = doctorFacts(raw.state);
  const workspaceState = doctorFacts(raw.workspaceState);
  return {
    protocol: {
      major: typeof protocol.major === 'number' ? protocol.major : 0,
      minor: typeof protocol.minor === 'number' ? protocol.minor : 0,
    },
    agent: {
      version: typeof agent.version === 'string' ? agent.version : 'unknown',
      ...(typeof agent.installationId === 'string' ? { installationId: agent.installationId } : {}),
    },
    os: typeof raw.os === 'string' ? raw.os : 'unknown',
    arch: typeof raw.arch === 'string' ? raw.arch : 'unknown',
    stateDir: typeof raw.stateDir === 'string' ? raw.stateDir : '',
    workspaceStateDir: typeof raw.workspaceStateDir === 'string' ? raw.workspaceStateDir : '',
    ...(state === undefined ? {} : { state }),
    ...(workspaceState === undefined ? {} : { workspaceState }),
    warnings,
    capabilities,
  };
}

function operationId(): string {
  return crypto.randomBytes(6).toString('hex');
}

function isManifestDigest(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(value);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AgentError('CANCELLED', 'operation cancelled');
}

async function report<T>(
  onProgress: ((progress: T) => void | Promise<void>) | undefined,
  progress: T,
): Promise<void> {
  if (!onProgress) return;
  try {
    await onProgress(progress);
  } catch {
    // Progress reporting is observational and must never change the operation's outcome.
  }
}

/** One request under a phase; a missing sink means no observable change at all. */
async function timed<T>(
  timings: PhaseTimingSink | undefined,
  phase: RunPhase,
  work: () => Promise<T>,
): Promise<T> {
  if (timings === undefined) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    timings.add(phase, performance.now() - started);
  }
}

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

export interface WorkspaceInfo {
  generation: number;
  manifestDigest: string;
  recovery: boolean;
  root?: string;
  state?: 'ABSENT' | 'UNMANAGED' | 'READY' | 'RECOVERY';
  /** Scratch preflight from `statvfs`; absent for a managed open. */
  space?: { freeBytes: number; totalBytes: number };
}

/** A scratch root below this many free bytes is refused before a transfer or job. */
export const MIN_SCRATCH_FREE_BYTES = 1024 ** 3;
const SCRATCH_FREE_WARN_RATIO = 0.05;

export interface WorkspaceExpectation {
  readonly root?: string;
  readonly manifestDigest?: string;
  readonly state?: string;
}

export async function openWorkspace(
  client: AgentClient,
  workspaceId: string,
  root: string,
  adopt = false,
  signal?: AbortSignal,
  expected?: WorkspaceExpectation,
): Promise<WorkspaceInfo> {
  throwIfAborted(signal);
  const result = (await client.request('workspace.open', {
    workspaceId,
    root,
    adopt,
    ...(expected?.root === undefined ? {} : { expectedRoot: expected.root }),
    ...(expected?.manifestDigest === undefined ? {} : { expectedManifestDigest: expected.manifestDigest }),
    ...(expected?.state === undefined ? {} : { expectedState: expected.state }),
  })) as WorkspaceInfo;
  throwIfAborted(signal);
  return result;
}

/** Open a snapshot for reading. Never creates a root, state directory or manifest. */
export async function openWorkspaceReadOnly(
  client: AgentClient,
  workspaceId: string,
  root: string,
  signal?: AbortSignal,
): Promise<WorkspaceInfo> {
  throwIfAborted(signal);
  const result = (await client.request('workspace.open', { workspaceId, root, readOnly: true })) as WorkspaceInfo;
  throwIfAborted(signal);
  return result;
}

/** Scratch roots registered before 0.16; warn once per workspace id and process. */
const warnedScratchRoots = new Set<string>();

/** Test seam: clear the once-per-process scratch-root warnings. */
export function resetScratchRootWarningsForTest(): void {
  warnedScratchRoots.clear();
}

/**
 * A pre-0.16 scratch root: `<...>/scratch/<digest>` for `scratch-<digest>`. Anything else, including
 * a different digest or a root below another directory, is not adopted.
 */
function isPre016ScratchRoot(workspaceId: string, root: string): boolean {
  if (!workspaceId.startsWith('scratch-')) return false;
  const digest = workspaceId.slice('scratch-'.length);
  if (digest.length === 0) return false;
  const parent = path.posix.dirname(root);
  return path.posix.basename(root) === digest && path.posix.basename(parent) === 'scratch';
}

/**
 * A 0.16 root rename left old scratch entries registered at their pre-0.16 root. The agent keeps
 * the root it registered, so adopt that root from the admin list instead of guessing from the
 * conflict message. Returns undefined when the entry is missing, unreadable or not a scratch root.
 */
async function registeredScratchRoot(
  client: AgentClient,
  workspaceId: string,
): Promise<string | undefined> {
  let list: AdminWorkspaceList;
  try {
    list = await listWorkspaces(client);
  } catch {
    return undefined;
  }
  const entry = list.workspaces.find((workspace) => workspace.workspaceId === workspaceId);
  const root = entry?.root;
  return typeof root === 'string' && isPre016ScratchRoot(workspaceId, root) ? root : undefined;
}

/** Register a root as unmanaged scratch; the agent creates no state directory or manifest. */
export async function openWorkspaceUnmanaged(
  client: AgentClient,
  workspaceId: string,
  root: string,
  signal?: AbortSignal,
  idleMs?: number,
  spaceOptions: { readonly refuseLowSpace?: boolean } = {},
): Promise<WorkspaceInfo> {
  throwIfAborted(signal);
  let result: WorkspaceInfo;
  try {
    result = (await client.request('workspace.open', {
      workspaceId,
      root,
      unmanaged: true,
      ...(idleMs === undefined ? {} : { idleMs }),
    })) as WorkspaceInfo;
  } catch (error) {
    // A pre-0.16 entry can be an unmanaged `scratch.json` (WORKSPACE_ROOT_CONFLICT) or older
    // managed state (WORKSPACE_MANAGED); both name the root the agent registered. An old managed
    // scratch entry converts to unmanaged once the retry opens it at that root.
    if (!(error instanceof AgentError)
      || (error.code !== 'WORKSPACE_ROOT_CONFLICT' && error.code !== 'WORKSPACE_MANAGED')
      || !error.message.includes('is registered at')) {
      throw error;
    }
    const registered = await registeredScratchRoot(client, workspaceId);
    if (registered === undefined) throw error;
    if (!warnedScratchRoots.has(workspaceId)) {
      warnedScratchRoots.add(workspaceId);
      console.warn(
        `tug: keeping the pre-0.16 scratch root ${registered} for ${workspaceId}; new scratch ids use ~/.cache/tug/scratch/<hash>`,
      );
    }
    result = (await client.request('workspace.open', {
      workspaceId,
      root: registered,
      unmanaged: true,
      ...(idleMs === undefined ? {} : { idleMs }),
    })) as WorkspaceInfo;
  }
  throwIfAborted(signal);
  checkScratchSpace(result.space, spaceOptions);
  return result;
}

/**
 * Refuse an obviously full node before a job starts. The agent reports free/total from `statvfs`;
 * a host that omits the field is not refused here (the write itself still fails honestly).
 */
export function checkScratchSpace(
  space: WorkspaceInfo['space'],
  options: { readonly refuseLowSpace?: boolean } = {},
): void {
  if (space === undefined) return;
  if (options.refuseLowSpace !== false && space.freeBytes < MIN_SCRATCH_FREE_BYTES) {
    const free = (space.freeBytes / 1024 ** 3).toFixed(2);
    throw new AgentError(
      'DISK_FULL',
      `the scratch root has ${free} GiB free; at least 1 GiB is required`,
    );
  }
  if (space.totalBytes > 0 && space.freeBytes / space.totalBytes < SCRATCH_FREE_WARN_RATIO) {
    process.stderr.write(
      `tug: warning: the scratch root is ${(100 * space.freeBytes / space.totalBytes).toFixed(1)}% free\n`,
    );
  }
}

export interface WorkspaceProbe {
  readonly state: 'ABSENT' | 'UNMANAGED' | 'READY' | 'RECOVERY';
  readonly root: string;
  readonly generation: number;
  readonly manifestDigest: string;
  readonly recovery: boolean;
}

/** Inspect a workspace without provisioning its root or state. */
export interface AdminWorkspaceSize {
  readonly bytes: number;
  readonly entries: number;
  readonly complete: boolean;
}

export interface AdminWorkspaceReplica {
  readonly replicaId: number;
  readonly root: string;
  readonly state: string;
  readonly origin: string;
  readonly generation: number;
  readonly manifestDigest: string;
  readonly retained?: { code: string; message: string; data?: unknown };
  readonly size?: AdminWorkspaceSize;
}

export interface AdminWorkspace {
  readonly workspaceId: string;
  readonly root: string | null;
  readonly kind: 'managed' | 'scratch';
  readonly origin: string | null;
  readonly generation: number;
  readonly manifestDigest: string;
  readonly state: 'READY' | 'RECOVERY' | 'SYNCING' | 'UNMANAGED' | 'UNREADABLE' | 'RETAINED';
  readonly retained?: { code: string; message: string; data?: unknown };
  readonly error?: string;
  readonly replicas: readonly AdminWorkspaceReplica[];
  readonly size?: AdminWorkspaceSize;
}

export interface AdminWorkspaceList {
  readonly workspaces: readonly AdminWorkspace[];
}

export interface AdminWorkspaceRemove {
  readonly workspaceId: string;
  readonly dryRun: boolean;
  readonly removed: boolean;
  readonly rootKept?: boolean;
  /** Why a created replica-0 root was kept: `unverifiable`, `replaced` or `missing`. */
  readonly rootIdentity?: string;
  readonly stateDir?: string;
  readonly replicas?: readonly { replicaId: number; root: string; state: string; reason?: string }[];
  /** Derived roots kept as explicit orphans, with the reason removal refused to delete them. */
  readonly retained?: readonly { replicaId: number; root: string; reason: string }[];
  readonly deletedBytes?: number;
  readonly reason?: string;
  readonly remains?: readonly { path: string; error: string }[];
}

export async function listWorkspaces(
  client: AgentClient,
  options: { readonly includeRetained?: boolean; readonly sizes?: boolean } = {},
): Promise<AdminWorkspaceList> {
  return (await client.request('workspace.list', {
    ...(options.includeRetained === undefined ? {} : { includeRetained: options.includeRetained }),
    ...(options.sizes === true ? { sizes: true } : {}),
  })) as AdminWorkspaceList;
}

export async function removeWorkspace(
  client: AgentClient,
  workspaceId: string,
  root?: string,
  dryRun = true,
  expectUnknown = false,
): Promise<AdminWorkspaceRemove> {
  return (await client.request('workspace.remove', {
    workspaceId,
    ...(root === undefined ? {} : { root }),
    dryRun,
    ...(expectUnknown ? { expectUnknown: true } : {}),
  }, ADMIN_REQUEST_TIMEOUT_MS)) as AdminWorkspaceRemove;
}

export interface AdminReplicaEvict {
  readonly workspaceId: string;
  readonly replicaId: number;
  readonly dryRun: boolean;
  /** True only when an apply deleted the replica; a plan never reports it. */
  readonly evicted: boolean;
  /** A plan sets this when the apply would evict; an apply never sets it. */
  readonly wouldEvict?: boolean;
  readonly root: string;
  /** `not-owned`, `weak-root-identity`, `root-only` or `unknown` when nothing was evicted. */
  readonly reason?: string;
  readonly deletedBytes?: number;
  readonly remains?: readonly { path: string; error: string }[];
}

export async function evictReplica(
  client: AgentClient,
  workspaceId: string,
  root: string,
  replicaId: number,
  dryRun = true,
): Promise<AdminReplicaEvict> {
  return (await client.request('replica.evict', {
    workspaceId,
    root,
    replicaId,
    dryRun,
  }, ADMIN_REQUEST_TIMEOUT_MS)) as AdminReplicaEvict;
}

export async function probeWorkspace(
  client: AgentClient,
  workspaceId: string,
  root: string,
  signal?: AbortSignal,
): Promise<WorkspaceProbe> {
  throwIfAborted(signal);
  requireCapability(client, 'workspace.probe');
  const result = (await client.request('workspace.probe', { workspaceId, root })) as WorkspaceProbe;
  throwIfAborted(signal);
  return result;
}

export async function status(
  client: AgentClient,
  workspaceId: string,
  root: string,
  signal?: AbortSignal,
): Promise<WorkspaceInfo> {
  const probe = await probeWorkspace(client, workspaceId, root, signal);
  if (probe.state === 'READY' || probe.state === 'RECOVERY') {
    return {
      generation: probe.generation,
      manifestDigest: probe.manifestDigest,
      recovery: probe.recovery,
      state: probe.state,
    };
  }
  return { generation: 0, manifestDigest: '', recovery: false, state: probe.state };
}

/** One foreign path a plan would delete or overwrite. */
export interface OwnershipEntry {
  readonly path: string;
  readonly type: string;
  readonly action: 'delete' | 'overwrite';
}

export interface SweepSkip {
  readonly path: string;
  readonly reason: 'changed' | 'enotempty' | 'eacces' | 'mount' | 'content' | 'type-conflict' | 'recoverable';
}

/**
 * Canonical ownership digest: SHA-256 over `action\0type\0path\n`, sorted by path bytes.
 * It is the value a grant binds and the agent recomputes before applying.
 */
export function ownershipDigest(entries: readonly OwnershipEntry[]): string {
  const sorted = [...entries].sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const hash = crypto.createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.action);
    hash.update('\0');
    hash.update(entry.type);
    hash.update('\0');
    hash.update(entry.path);
    hash.update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

export interface SyncOptions {
  readonly workspaceId: string;
  /** Local canonical directory that is scanned and uploaded. */
  readonly source: string;
  /** Remote replica root owned by the agent. */
  readonly root: string;
  readonly excludes: string[];
  /** Include prefixes; empty means no include restriction. */
  readonly only: readonly string[];
  readonly mode: 'plan' | 'apply';
  readonly adopt?: boolean;
  /** Apply the plan's ownership set with a durable grant. Never implied. */
  readonly grantOwnership?: boolean;
  /** Preferred replica for an owned claim. */
  readonly preferReplica?: number;
  /** Explicit acceptance of an unverifiable root; sets the preferred replica. */
  readonly acceptRoot?: { readonly replicaId: number; readonly consentDigest: string };
  /** Existing claim; when set, sync neither opens nor claims/releases the workspace. */
  readonly claim?: ReplicaClaim;
  /** Affinity key used when selecting a preview replica or acquiring a claim. */
  readonly owner?: string;
  /** Register the root as unmanaged scratch (only meaningful for a claim-less caller). */
  readonly unmanaged?: boolean;
  /** Token returned by a plan; an apply refuses to use a different desired state. */
  readonly planToken?: string;
  /** Endpoint identity (`ssh:port` or `iroh:<nodeId>`); binds a plan token to the machine, never to the alias. */
  readonly hostIdentity?: string;
  /** Pool policy for a self-owned claim; a supplied claim already carries one. */
  readonly maxReplicas?: number;
  readonly idleMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: SyncProgress) => void | Promise<void>;
  /** Additive phase timings; never changes behaviour. */
  readonly timings?: PhaseTimingSink;
  /** Advisory digest cache for the sync's own fallback scan (no prepared scan supplied). */
  readonly scanCache?: ScanCacheStore;
  /** Hash every file on a hit and emit the fresh digest; requires `scanCache`. */
  readonly scanVerify?: boolean;
  /**
   * A scan the caller already made for this exact source and exclude set. When it matches, the
   * sync reuses it instead of compiling and walking the tree a second time.
   */
  readonly scan?: PreparedScan;
}

/**
 * One real local scan, prepared before a claim so replica matching can use its manifest digest and
 * then reused by the sync that follows. All fields come from the same walk.
 */
export interface PreparedScan {
  /** Canonical local directory the scan describes; a mismatch falls back to a fresh scan. */
  readonly source: string;
  /** Raw excludes the agent compiled for this scan. */
  readonly excludes: readonly string[];
  /** Raw include prefixes the agent compiled for this scan. */
  readonly only: readonly string[];
  readonly matcherDigest: string;
  /** The agent's compiled exclude AST. */
  readonly ast: MatcherAst;
  readonly scanned: ScannedWorkspace;
}

/** Order-insensitive exclude comparison; duplicates never make two sets different. */
function sameExcludes(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/** Order-insensitive `only` comparison; duplicates never make two sets different. */
function sameOnly(left: readonly string[], right: readonly string[]): boolean {
  return sameExcludes(left, right);
}

/**
 * Bind an apply to the desired state, not to a base replica. The desired manifest digest covers
 * source content and policy, so the same approval is valid on any replica that can reach it.
 */
export function syncPlanToken(input: {
  workspaceId: string;
  hostIdentity?: string;
  root: string;
  excludes: readonly string[];
  only: readonly string[];
  desiredManifestDigest: string;
  /** Agent-compiled exclude AST digest. */
  matcherDigest: string;
  /** Digest of the foreign ownership set seen by the plan. */
  foreignDigest?: string;
}): string {
  const value = JSON.stringify({
    workspaceId: input.workspaceId,
    hostIdentity: input.hostIdentity ?? '',
    root: input.root,
    excludes: [...new Set(input.excludes)].sort(),
    only: [...new Set(input.only ?? [])].sort(),
    matcherDigest: input.matcherDigest ?? '',
    foreignDigest: input.foreignDigest ?? '',
    desiredManifestDigest: input.desiredManifestDigest,
  });
  return `tug-plan-v3:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export interface SyncProgress {
  readonly phase: 'scanning' | 'opening' | 'planning' | 'uploading' | 'committing' | 'done';
  readonly entries?: number;
  readonly changes?: number;
  readonly needed?: number;
  readonly bytes?: number;
  readonly digest?: string;
}

export interface PlanMetrics {
  readonly bytes: { desired: number; changed: number; needed: number };
  readonly topPrefixes: readonly {
    prefix: string;
    entries: number;
    bytes: number;
    neededBytes: number;
  }[];
  /** Desired paths a lifted exclusion exposes; null without a committed policy. */
  readonly exposed: number | null;
}

export interface SyncSummary {
  readonly planDigest: string;
  readonly planToken?: string;
  readonly changes: { action: string; path: string }[];
  readonly needed: string[];
  readonly generation?: number;
  readonly manifestDigest?: string;
  readonly replicaId?: number;
  readonly mode?: 'noop' | 'known' | 'entries';
  /** Foreign paths the plan would delete or overwrite. */
  readonly foreign: OwnershipEntry[];
  readonly foreignDigest?: string;
  readonly ownershipRequired: boolean;
  readonly sweepSkipped?: SweepSkip[];
  /** Response-only sizes and top prefixes; not part of the plan digest or plan token. */
  readonly metrics?: PlanMetrics;
  /** Report-only scan facts: special file/mode bits and paths the manifest cannot represent. */
  readonly source: SourceReport;
  /** Work the sync's own scan did; absent when it reused a caller's prepared scan. */
  readonly scanStats?: ScanStats;
}

export interface ReplicaInfo {
  readonly replicaId: number;
  readonly root: string;
  readonly state: 'FREE' | 'HELD' | 'SYNCING' | 'STALE';
  readonly generation: number;
  readonly manifestDigest: string;
  readonly owner?: string;
  readonly lastOwner?: string;
  readonly lastUsedAt: number;
  readonly journalPhase?: string;
  readonly recovery?: {
    readonly code: string;
    readonly message: string;
    readonly data?: unknown;
  };
  /** Why idle eviction would refuse this derived replica. */
  readonly evictionHold?: 'weak-root-identity' | 'not-owned';
  readonly entries: number;
  /** Advisory store growth from the last 20 workspace commits, per replica. */
  readonly growth?: {
    readonly runs: number;
    readonly medianStoreBytes: number;
    readonly maxStoreBytes: number;
    readonly lastDesiredBytes: number;
  };
  /** Advisory free-space capacity; never a replica counter. */
  readonly capacity?: {
    readonly storeFreeBytes: number;
    readonly rootFreeBytes: number;
    /** Present only when the agent reports a total for the replica root. */
    readonly rootTotalBytes?: number;
    readonly estimatedRuns?: number;
  };
}

export interface ReplicaPoolInfo {
  readonly replicas: ReplicaInfo[];
  readonly store: { blobs: number; bytes: number; manifests: number };
  readonly maxReplicas: number;
  readonly idleMs: number;
}

export interface StoreGcResult {
  readonly deletedBlobs: number;
  readonly deletedBytes: number;
  readonly deletedManifests: number;
  readonly skipped: boolean;
  readonly reason?: string;
}

export interface PinInfo {
  readonly pinId: string;
  readonly expiresAt: number;
}

async function fetchPlanPages(
  client: AgentClient,
  txnId: string,
  kind: 'changes' | 'needed' | 'foreign',
  signal?: AbortSignal,
  claimParams: Record<string, string> = {},
): Promise<unknown[]> {
  const items: unknown[] = [];
  let offset = 0;
  for (;;) {
    throwIfAborted(signal);
    const page = (await client.request('sync.planPage', {
      txnId,
      kind,
      offset,
      limit: kind === 'changes' ? CHANGE_PAGE : PAGE,
      ...claimParams,
    })) as {
      items: unknown[];
      more: boolean;
    };
    items.push(...page.items);
    if (!page.more) break;
    offset += page.items.length;
  }
  return items;
}

async function fetchPreviewPages(
  client: AgentClient,
  txnId: string,
  kind: 'changes' | 'needed' | 'foreign',
  signal?: AbortSignal,
): Promise<unknown[]> {
  const items: unknown[] = [];
  let offset = 0;
  for (;;) {
    throwIfAborted(signal);
    const page = (await client.request('sync.previewPage', {
      txnId,
      kind,
      offset,
      limit: kind === 'changes' ? CHANGE_PAGE : PAGE,
    })) as {
      items: unknown[];
      total: number;
    };
    items.push(...page.items);
    if (offset + page.items.length >= page.total) break;
    offset += page.items.length;
  }
  return items;
}

function entryBatches(entries: readonly { path: string }[]): { entries: readonly { path: string }[]; bytes: number }[] {
  const batches: { entries: { path: string }[]; bytes: number }[] = [];
  let current: { path: string }[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry)) + 2;
    if (current.length > 0 && bytes + size > MAX_ENTRY_BYTES) {
      batches.push({ entries: current, bytes });
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += size;
  }
  if (current.length > 0) batches.push({ entries: current, bytes });
  return batches;
}

function claimTransactionParams(claim: ReplicaClaim): Record<string, string> {
  return { claimId: claim.id };
}

function claimTokenParams(claim: ReplicaClaim): Record<string, string> {
  return { claimId: claim.id };
}

function byLastUsed(left: ReplicaInfo, right: ReplicaInfo): number {
  return right.lastUsedAt - left.lastUsedAt;
}

async function previewReplicaId(
  client: AgentClient,
  options: SyncOptions,
  desiredManifestDigest: string,
): Promise<number | undefined> {
  try {
    // `replica.list` is scoped to an opened workspace. A read-only open loads the
    // snapshot without provisioning, so a plan can see affinity replicas.
    try {
      await openWorkspaceReadOnly(client, options.workspaceId, options.root, options.signal);
    } catch (error) {
      if (error instanceof AgentError && error.code === 'CANCELLED') throw error;
      // An absent/unmanaged/corrupt workspace may still be previewable as replica 0.
    }
    const pool = await poolStatus(client, options.workspaceId, options.root, options.signal);
    if (!pool) return 0;
    const free = pool.replicas.filter((replica) => replica.state === 'FREE').sort(byLastUsed);
    if (options.owner !== undefined) {
      const affinity = free.find((replica) => replica.lastOwner === options.owner);
      if (affinity) return affinity.replicaId;
    }
    const matching = free.find((replica) => replica.manifestDigest === desiredManifestDigest);
    if (matching) return matching.replicaId;
    if (free.length > 0 && free[0] !== undefined) return free[0].replicaId;
    return 0;
  } catch {
    // An absent/unopened workspace has no replica list; replica 0 is still a valid
    // read-only preview target (the agent treats an absent replica as empty).
    return 0;
  }
}

/**
 * Synchronize a source tree to a replica.
 *
 * The agent is the only exclude compiler: `policy.compile` returns the AST the controller scans
 * with (`src/protocol/matcher.ts`) and the digest the agent verifies on every transaction.
 */
export async function syncWorkspace(
  client: AgentClient,
  options: SyncOptions,
): Promise<SyncSummary> {
  if (options.mode === 'plan' && options.grantOwnership === true) {
    throw new AgentError('INVALID_REQUEST', 'grantOwnership is only valid with mode=apply');
  }
  if (
    options.acceptRoot !== undefined
    && (options.mode !== 'apply' || options.planToken !== undefined)
  ) {
    throw new AgentError(
      'INVALID_REQUEST',
      're-accept the root first, then plan and apply; acceptRoot cannot be combined with a plan or planToken',
    );
  }
  if (
    options.acceptRoot !== undefined
    && options.preferReplica !== undefined
    && options.preferReplica !== options.acceptRoot.replicaId
  ) {
    throw new AgentError('INVALID_REQUEST', 'acceptRoot and preferReplica name different replicas');
  }
  if (options.unmanaged === true) {
    throw new AgentError('INVALID_REQUEST', 'scratch has no source tree; sync requires a managed workspace');
  }
  throwIfAborted(options.signal);
  const only = [...(options.only ?? [])];
  // One walk per run: a caller that prepared a scan for this exact source and policy hands it in,
  // so the sync does not compile and hash the whole tree a second time.
  const prepared = options.scan !== undefined
    && options.scan.source === options.source
    && sameExcludes(options.scan.excludes, options.excludes)
    && sameOnly(options.scan.only, only)
    ? options.scan
    : undefined;
  await report(options.onProgress, { phase: 'scanning' });
  let matcherDigest: string;
  let scanned: ScannedWorkspace;
  let scanStats: ScanStats | undefined;
  if (prepared !== undefined) {
    matcherDigest = prepared.matcherDigest;
    scanned = prepared.scanned;
  } else {
    const agentMatcher = await compileAgentMatcher(client, options.excludes, only);
    matcherDigest = agentMatcher.matcherDigest;
    const scanOptions: ScanOptions = {
      ...(options.scanCache === undefined ? {} : { cache: options.scanCache }),
      ...(options.scanVerify === true ? { verify: true } : {}),
    };
    scanned = await scanWorkspace(
      options.source,
      compileMatcherAst(agentMatcher.ast),
      options.timings,
      options.scanCache === undefined && options.scanVerify !== true ? undefined : scanOptions,
    );
    scanStats = scanned.stats;
  }
  throwIfAborted(options.signal);
  await report(options.onProgress, { phase: 'scanning', entries: scanned.entries.length });
  const blobs = new Map<string, { file: string; size: number }>();
  for (const entry of scanned.entries) {
    if (entry.type === 'file' && entry.digest) {
      blobs.set(entry.digest, { file: path.join(options.source, entry.path), size: entry.size });
    }
  }
  const policy = { excludes: options.excludes, only };
  const desiredManifestDigest = scanned.digest;
  const tokenInput = (foreignDigest: string | undefined): Parameters<typeof syncPlanToken>[0] => ({
    workspaceId: options.workspaceId,
    ...(options.hostIdentity === undefined ? {} : { hostIdentity: options.hostIdentity }),
    root: options.root,
    excludes: options.excludes,
    only,
    matcherDigest,
    ...(foreignDigest === undefined ? {} : { foreignDigest }),
    desiredManifestDigest,
  });
  const basePlanToken = syncPlanToken(tokenInput(undefined));

  // A plan is a read-only preview of the affinity replica. It may inspect an
  // absent replica, never creates state or a journal, and cannot be turned into
  // an apply by a background caller. An adopt preview scans an unmanaged root
  // read-only so the plan shows M0 minus M_new.
  const preview = async (): Promise<{
    planDigest: string;
    changes: { action: string; path: string }[];
    needed: string[];
    foreign: OwnershipEntry[];
    foreignDigest?: string;
    ownershipRequired: boolean;
    replicaId?: number;
    metrics?: PlanMetrics;
  }> => {
    requireCapability(client, 'workspace.preview');
    const replicaId = await previewReplicaId(client, options, desiredManifestDigest);
    let txnId: string | undefined;
    try {
      const begin = (await timed(options.timings, 'syncBegin', () => client.request('sync.previewBegin', {
        workspaceId: options.workspaceId,
        root: options.root,
        policy,
        matcherDigest,
        ...(replicaId === undefined ? {} : { replicaId }),
        ...(options.adopt === true ? { adopt: true } : {}),
      }))) as {
        txnId: string;
        generation: number;
        state: 'READY' | 'ABSENT' | 'UNMANAGED';
        root: string;
        manifestDigest: string;
        replicaId?: number;
      };
      txnId = begin.txnId;
      const txn = begin.txnId;
      const batches = entryBatches(scanned.entries);
      for (const [index, batch] of batches.entries()) {
        throwIfAborted(options.signal);
        await timed(options.timings, 'entriesUpload', () => client.request('sync.previewEntries', {
          txnId: txn,
          entries: batch.entries,
          more: index + 1 < batches.length,
        }));
      }
      const plan = (await timed(options.timings, 'plan', () => client.request('sync.previewPlan', { txnId: txn }))) as {
        planDigest: string;
        changes: number;
        needed: number;
        foreign?: number;
        foreignDigest?: string;
        ownershipRequired?: boolean;
        metrics?: PlanMetrics;
      };
      const changes = (await timed(options.timings, 'plan', () => fetchPreviewPages(client, txn, 'changes', options.signal))) as { action: string; path: string }[];
      const needed = (await timed(options.timings, 'plan', () => fetchPreviewPages(client, txn, 'needed', options.signal))) as string[];
      const foreign = (await timed(options.timings, 'plan', () => fetchPreviewPages(client, txn, 'foreign', options.signal))) as OwnershipEntry[];
      return {
        planDigest: plan.planDigest,
        changes,
        needed,
        foreign,
        ...(plan.foreignDigest === undefined ? {} : { foreignDigest: plan.foreignDigest }),
        ownershipRequired: plan.ownershipRequired === true,
        ...(plan.metrics === undefined ? {} : { metrics: plan.metrics }),
        replicaId: begin.replicaId ?? replicaId ?? 0,
      };
    } finally {
      if (txnId) {
        try { await client.request('sync.previewEnd', { txnId }); } catch { /* connection gone */ }
      }
    }
  };

  if (options.mode === 'plan') {
    const result = await preview();
    const planToken = syncPlanToken(tokenInput(result.foreignDigest));
    await report(options.onProgress, {
      phase: 'done',
      changes: result.changes.length,
      digest: result.planDigest,
    });
    return {
      planDigest: result.planDigest,
      planToken,
      changes: result.changes,
      needed: result.needed,
      foreign: result.foreign,
      ...(result.foreignDigest === undefined ? {} : { foreignDigest: result.foreignDigest }),
      ownershipRequired: result.ownershipRequired,
      ...(result.metrics === undefined ? {} : { metrics: result.metrics }),
      ...(result.replicaId === undefined ? {} : { replicaId: result.replicaId }),
      source: scanned.source,
      ...(scanStats === undefined ? {} : { scanStats }),
    };
  }

  // A stale approval is rejected before any workspace.open or claim can provision
  // or adopt anything. An invariant plan token also binds the foreign ownership
  // set, which needs a read-only preview to learn.
  let approvedToken = basePlanToken;
  let approvedForeignDigest: string | undefined;
  if (options.planToken !== undefined) {
    const previewed = await preview();
    approvedForeignDigest = previewed.foreignDigest;
    approvedToken = syncPlanToken(tokenInput(approvedForeignDigest));
    if (options.planToken !== approvedToken) {
      throw new AgentError('PLAN_STALE', 'the local source or policy changed since it was approved; plan again');
    }
  }

  let claim = options.claim;
  let ownClaim = false;
  if (claim === undefined) {
    await report(options.onProgress, { phase: 'opening' });
    await openWorkspace(client, options.workspaceId, options.root, options.adopt === true, options.signal);
    throwIfAborted(options.signal);
    claim = await acquireClaim(client, {
      workspaceId: options.workspaceId,
      root: options.root,
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.acceptRoot === undefined
        ? options.preferReplica === undefined
          ? {}
          : { prefer: options.preferReplica }
        : { prefer: options.acceptRoot.replicaId }),
      ...(options.acceptRoot === undefined ? {} : { acceptRoot: options.acceptRoot }),
      operationId: operationId(),
      desiredManifestDigest,
      ...(options.maxReplicas === undefined ? {} : { maxReplicas: options.maxReplicas }),
      ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
      matcherDigest,
      excludes: options.excludes,
      only,
      signal: options.signal,
    });
    ownClaim = true;
  }
  const activeClaim = claim;

  let txnId: string | undefined;
  let beginPromise: Promise<{ txnId?: string; mode?: string; generation?: number; manifestDigest?: string }> | undefined;
  const abort = async (): Promise<void> => {
    if (beginPromise !== undefined && txnId === undefined) {
      try {
        const begun = await beginPromise;
        txnId ??= begun.txnId;
      } catch {
        // The agent may have accepted begin before the response was lost.
      }
    }
    if (txnId) {
      try {
        await client.request('sync.abort', { txnId, ...claimTokenParams(activeClaim) });
      } catch {
        // applying, committed or connection gone
      }
      txnId = undefined;
    }
    if (ownClaim) {
      await activeClaim.release();
    }
  };
  const onAbort = () => {
    void abort().finally(() => {
      if (ownClaim) client.close();
    });
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    throwIfAborted(options.signal);
    const begin = await timed(options.timings, 'syncBegin', async () => {
      const promise = client.request('sync.begin', {
        workspaceId: options.workspaceId,
        claimId: activeClaim.id,
        baseGeneration: activeClaim.generation,
        policy: { excludes: options.excludes, only },
        matcherDigest,
        desiredManifestDigest,
      }) as Promise<{ txnId?: string; mode?: string; generation?: number; manifestDigest?: string }>;
      beginPromise = promise;
      const value = await promise;
      beginPromise = undefined;
      return value;
    });
    const mode = begin.mode ?? 'entries';
    if (mode === 'noop') {
      const generation = begin.generation ?? activeClaim.generation;
      const manifestDigest = begin.manifestDigest ?? activeClaim.manifestDigest;
      activeClaim.markSynced(generation, manifestDigest);
      return {
        planDigest: '',
        planToken: options.planToken ?? approvedToken,
        changes: [],
        needed: [],
        foreign: [],
        ownershipRequired: false,
        generation,
        manifestDigest,
        replicaId: activeClaim.replicaId,
        mode: 'noop',
        source: scanned.source,
        ...(scanStats === undefined ? {} : { scanStats }),
      };
    }
    if (begin.txnId === undefined) {
      throw new AgentError('INTERNAL', 'sync.begin returned no transaction id');
    }
    txnId = begin.txnId;
    const txn = begin.txnId;
    throwIfAborted(options.signal);

    if (mode !== 'known') {
      let sent = 0;
      const batches = entryBatches(scanned.entries);
      for (const [index, batch] of batches.entries()) {
        throwIfAborted(options.signal);
        await timed(options.timings, 'entriesUpload', () => client.request('sync.entries', {
          txnId: txn,
          entries: batch.entries,
          more: index + 1 < batches.length,
          ...claimTransactionParams(activeClaim),
        }));
        sent += batch.entries.length;
        await report(options.onProgress, { phase: 'planning', entries: sent });
      }
    }
    const plan = (await timed(options.timings, 'plan', () => client.request('sync.plan', {
      txnId: txn,
      ...claimTransactionParams(activeClaim),
    }))) as {
      planDigest: string;
      changes: number;
      needed: number;
      foreign?: number;
      foreignDigest?: string;
      ownershipRequired?: boolean;
      metrics?: PlanMetrics;
    };
    const transactionClaim = claimTransactionParams(activeClaim);
    const changes = (await timed(options.timings, 'plan', () => fetchPlanPages(client, txn, 'changes', options.signal, transactionClaim))) as { action: string; path: string }[];
    const needed = (await timed(options.timings, 'plan', () => fetchPlanPages(client, txn, 'needed', options.signal, transactionClaim))) as string[];
    const foreign = (await timed(options.timings, 'plan', () => fetchPlanPages(client, txn, 'foreign', options.signal, transactionClaim))) as OwnershipEntry[];
    const planToken = syncPlanToken(tokenInput(plan.foreignDigest));
    if (options.planToken !== undefined) {
      // The preview and the claimed replica may differ. A changed foreign set invalidates the
      // approval before any blob is uploaded.
      if (plan.foreignDigest !== approvedForeignDigest || planToken !== options.planToken) {
        throw new AgentError('PLAN_STALE', 'the ownership set changed since it was approved; plan again');
      }
    }
    await report(options.onProgress, {
      phase: 'planning',
      changes: changes.length,
      needed: needed.length,
      digest: plan.planDigest,
    });

    let uploaded = 0;
    for (const digest of needed) {
      throwIfAborted(options.signal);
      const blob = blobs.get(digest);
      if (!blob) throw new AgentError('BLOB_MISSING', `no local file for ${digest}`);
      const put = (await timed(options.timings, 'entriesUpload', () => client.request('blob.put', {
        txnId: txn,
        digest,
        size: blob.size,
        ...claimTransactionParams(activeClaim),
      }))) as { streamId: number };
      const bytes = await fs.promises.readFile(blob.file);
      if (`sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` !== digest) {
        throw new AgentError('BLOB_CORRUPT', `local file ${blob.file} changed during upload`);
      }
      await timed(options.timings, 'entriesUpload', () => client.upload(put.streamId, bytes));
      uploaded += bytes.length;
      await report(options.onProgress, {
        phase: 'uploading',
        bytes: uploaded,
        needed: needed.length,
        digest,
      });
    }

    await report(options.onProgress, { phase: 'committing', digest: plan.planDigest });
    const grant = options.grantOwnership === true && plan.foreignDigest !== undefined
      ? { matcherDigest, foreignDigest: plan.foreignDigest }
      : undefined;
    const committed = (await timed(options.timings, 'commit', () => client.request('sync.commit', {
      txnId: txn,
      ...claimTokenParams(activeClaim),
      planDigest: plan.planDigest,
      ...(grant === undefined ? {} : { ownership: grant }),
    }, 1_800_000))) as {
      generation: number;
      manifestDigest: string;
      sweepSkipped?: SweepSkip[];
    };
    txnId = undefined;
    activeClaim.markSynced(committed.generation, committed.manifestDigest);
    await report(options.onProgress, {
      phase: 'done',
      changes: changes.length,
      bytes: uploaded,
      digest: committed.manifestDigest,
    });
    return {
      planDigest: plan.planDigest,
      planToken,
      changes,
      needed,
      foreign,
      ...(plan.foreignDigest === undefined ? {} : { foreignDigest: plan.foreignDigest }),
      ownershipRequired: plan.ownershipRequired === true,
      ...(plan.metrics === undefined ? {} : { metrics: plan.metrics }),
      ...(committed.sweepSkipped === undefined ? {} : { sweepSkipped: committed.sweepSkipped }),
      generation: committed.generation,
      manifestDigest: committed.manifestDigest,
      replicaId: activeClaim.replicaId,
      mode: mode === 'known' ? 'known' : 'entries',
      source: scanned.source,
      ...(scanStats === undefined ? {} : { scanStats }),
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    if (txnId) {
      try {
        await client.request('sync.abort', { txnId, ...claimTokenParams(activeClaim) });
      } catch {
        // committed or already aborted
      }
    }
    if (ownClaim) {
      await activeClaim.release();
    }
  }
}

export interface SyncPolicy {
  readonly excludes: readonly string[];
  readonly only: readonly string[];
}

export interface MaterializedClaim {
  readonly generation: number;
  readonly manifestDigest: string;
}

/**
 * Materialize a claim's desired manifest from the agent's store without a source tree.
 * This is the same plan/commit engine used by sync, not a second apply path.
 */
export async function ensureReplica(
  client: AgentClient,
  claim: ReplicaClaim,
  desiredManifestDigest: string,
  policy: SyncPolicy,
): Promise<MaterializedClaim> {
  let txnId: string | undefined;
  try {
    const begin = (await client.request('sync.begin', {
      claimId: claim.id,
      baseGeneration: claim.generation,
      desiredManifestDigest,
      policy: { excludes: policy.excludes, only: policy.only ?? [] },
      verifyOnly: true,
      matcherDigest: claim.matcherDigest,
    })) as {
      txnId?: string;
      mode?: 'noop' | 'known' | 'entries';
      generation?: number;
      manifestDigest?: string;
    };
    const mode = begin.mode ?? 'entries';
    if (mode === 'noop') {
      const generation = begin.generation ?? claim.generation;
      const manifestDigest = begin.manifestDigest ?? claim.manifestDigest;
      claim.markSynced(generation, manifestDigest);
      return { generation, manifestDigest };
    }
    if (begin.txnId === undefined) {
      throw new AgentError('INTERNAL', 'sync.begin returned no transaction id');
    }
    txnId = begin.txnId;
    if (mode === 'entries') {
      throw new AgentError(
        'SYNC_REQUIRED',
        `replica ${claim.replicaId} cannot materialize ${desiredManifestDigest} without a source; run a full sync once so the manifest is published`,
        false,
        { replicaId: claim.replicaId, desiredManifestDigest },
      );
    }
    const plan = (await client.request('sync.plan', {
      txnId,
      claimId: claim.id,
    })) as { planDigest: string };
    const committed = (await client.request('sync.commit', {
      txnId,
      claimId: claim.id,
      planDigest: plan.planDigest,
    }, 1_800_000)) as { generation: number; manifestDigest: string };
    txnId = undefined;
    claim.markSynced(committed.generation, committed.manifestDigest);
    return { generation: committed.generation, manifestDigest: committed.manifestDigest };
  } finally {
    if (txnId !== undefined) {
      try { await client.request('sync.abort', { txnId, claimId: claim.id }); } catch { /* applying or committed */ }
    }
  }
}

/** Read the replica pool. */
export async function poolStatus(
  client: AgentClient,
  workspaceId: string,
  root?: string,
  signal?: AbortSignal,
): Promise<ReplicaPoolInfo | null> {
  throwIfAborted(signal);
  const result = (await client.request('replica.list', {
    workspaceId,
    ...(root === undefined ? {} : { root }),
  })) as ReplicaPoolInfo;
  throwIfAborted(signal);
  return result;
}

export async function storeGc(
  client: AgentClient,
  options: {
    workspaceId: string;
    dryRun?: boolean;
    minAgeMs?: number;
    signal?: AbortSignal;
  },
): Promise<StoreGcResult> {
  throwIfAborted(options.signal);
  const result = (await client.request('store.gc', {
    workspaceId: options.workspaceId,
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
    ...(options.minAgeMs === undefined ? {} : { minAgeMs: options.minAgeMs }),
  })) as StoreGcResult;
  throwIfAborted(options.signal);
  return result;
}

export async function pinManifest(
  client: AgentClient,
  options: {
    workspaceId: string;
    manifestDigest: string;
    ttlMs?: number;
    signal?: AbortSignal;
  },
): Promise<PinInfo> {
  throwIfAborted(options.signal);
  const result = (await client.request('store.pin', {
    workspaceId: options.workspaceId,
    manifestDigest: options.manifestDigest,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  })) as PinInfo;
  throwIfAborted(options.signal);
  return result;
}

export async function unpinManifest(
  client: AgentClient,
  options: { workspaceId: string; pinId: string; signal?: AbortSignal },
): Promise<boolean> {
  throwIfAborted(options.signal);
  const result = (await client.request('store.unpin', {
    workspaceId: options.workspaceId,
    pinId: options.pinId,
  })) as { released?: boolean };
  throwIfAborted(options.signal);
  return result.released === true;
}

/** A replica the agent retains from wiping, claiming or eviction and a human must resolve. */
export interface BlockedReplica {
  readonly replicaId: number;
  readonly root: string;
  readonly statePath?: string;
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export interface RecoveryInfo {
  readonly state: 'READY' | 'RECOVERY';
  readonly txnId?: string;
  readonly planDigest?: string;
  readonly startedAt?: number;
  readonly phase?: string;
  readonly generation?: number;
  readonly manifestDigest?: string;
  readonly recovered?: boolean;
  /** Every replica a human must resolve, replica 0 included. Live and self-healing journals are not blocked. */
  readonly blocked?: readonly BlockedReplica[];
}

/** Read the pool's human-blocked replicas. A pool read is advisory here and never fails recovery. */
async function blockedReplicas(
  client: AgentClient,
  workspaceId: string,
  root: string | undefined,
  signal?: AbortSignal,
): Promise<BlockedReplica[]> {
  try {
    const pool = await poolStatus(client, workspaceId, root, signal);
    return (pool?.replicas ?? [])
      .filter((replica) => replica.recovery !== undefined)
      .map((replica) => ({
        replicaId: replica.replicaId,
        root: replica.root,
        code: replica.recovery?.code ?? 'RECOVERY_REQUIRED',
        message: replica.recovery?.message ?? 'the replica needs recovery',
        ...(replica.recovery?.data === undefined ? {} : { data: replica.recovery.data }),
      }));
  } catch {
    // An older agent or an absent workspace has no pool to report; the replica-0 status stands.
    return [];
  }
}

export async function inspectRecovery(
  client: AgentClient,
  workspaceId: string,
  root: string,
  signal?: AbortSignal,
): Promise<RecoveryInfo> {
  // The agent reads the journal for this root directly; a read must never
  // provision a missing state directory.
  const result = (await client.request('sync.inspect', { workspaceId, root })) as RecoveryInfo;
  const blocked = await blockedReplicas(client, workspaceId, root, signal);
  throwIfAborted(signal);
  return {
    ...result,
    state: result.state === 'READY' && blocked.length > 0 ? 'RECOVERY' : result.state,
    blocked,
  };
}

export async function recoverWorkspace(
  client: AgentClient,
  workspaceId: string,
  root: string,
  mode: 'recover' | 'abort' = 'recover',
  signal?: AbortSignal,
  acceptRoot?: string,
): Promise<RecoveryInfo> {
  const inspected = await inspectRecovery(client, workspaceId, root, signal);
  if (inspected.state === 'READY') return inspected;
  if (!inspected.txnId) {
    if (acceptRoot !== undefined) {
      throw new AgentError(
        'INVALID_REQUEST',
        `replica 0 has no journal to recover; re-accept the root with tug sync --apply --accept-root 0:${acceptRoot}`,
      );
    }
    // A derived replica can be blocked while replica 0 has no orphan journal. There is nothing
    // for `tug recover` to resume, but the workspace is not READY and the cause is reported.
    if ((inspected.blocked?.length ?? 0) > 0) return inspected;
    throw new AgentError('OPERATION_UNKNOWN', 'recovery state has no transaction id');
  }
  throwIfAborted(signal);
  await openWorkspace(client, workspaceId, root, false, signal);
  const operation = operationId();
  const leaseInfo = (await client.request('workspace.lease', {
    workspaceId,
    operationId: operation,
    ttlMs: 600_000,
    recovery: true,
    txnId: inspected.txnId,
    ...(acceptRoot === undefined ? {} : { acceptRoot: { consentDigest: acceptRoot } }),
  })) as { leaseId: string };
  const lease = leaseInfo.leaseId;
  try {
    if (mode === 'abort') {
      await client.request('sync.abort', { txnId: inspected.txnId, leaseId: lease });
      const after = await inspectRecovery(client, workspaceId, root, signal);
      return { ...after, recovered: true };
    }
    const resumed = (await client.request('sync.recover', { txnId: inspected.txnId, leaseId: lease }, 1_800_000)) as {
      generation: number;
      manifestDigest: string;
    };
    throwIfAborted(signal);
    const after = await inspectRecovery(client, workspaceId, root, signal);
    return {
      ...after,
      recovered: true,
      generation: resumed.generation,
      manifestDigest: resumed.manifestDigest,
    };
  } finally {
    try { await client.request('workspace.release', { leaseId: lease }); } catch { /* connection gone */ }
  }
}

export interface ExecOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly argv: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  /** Existing claim; when set, exec neither opens nor claims/releases the workspace. */
  readonly claim?: ReplicaClaim;
  /** Manifest the command expects; a pool claim materializes it from the store if needed. */
  readonly expectedManifestDigest?: string;
  /** Register the root as unmanaged scratch and run without a claim (new agent only). */
  readonly unmanaged?: boolean;
  /** Run in an attached source without a claim or any sync lifecycle. */
  readonly attached?: {
    readonly root: string;
    readonly rootName?: string;
    readonly roots?: Readonly<Record<string, string>>;
  };
  /** Affinity key for a self-owned claim. */
  readonly owner?: string;
  /** Preferred replica for a self-owned claim (for example the replica just synced). */
  readonly preferReplica?: number;
  /** Pool policy for a self-owned claim. */
  readonly maxReplicas?: number;
  readonly idleMs?: number;
  /** Never create a derived replica when self-claiming (a no-sync execution). */
  readonly createDerived?: boolean;
  /** Policy used if materialization is needed; it must match the preparing sync. */
  readonly syncPolicy?: SyncPolicy;
  /** Generation the caller synchronized against; the agent refuses another one. */
  readonly expectedGeneration?: number;
  /** A caller that owns a local lifecycle can refuse the final remote start. */
  readonly assertOwnership?: () => boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ExecProgress) => void | Promise<void>;
  /** Additive phase timings; never changes behaviour. */
  readonly timings?: PhaseTimingSink;
  /** Supervisor log sink; bytes are written as they arrive, never retained here. */
  readonly stdoutSink?: (chunk: Buffer) => void;
  readonly stderrSink?: (chunk: Buffer) => void;
  /** Called after exec.start accepts the job, before any output can arrive. */
  readonly onStart?: (jobId: string) => void;
}

export interface ExecProgress {
  readonly phase: 'starting' | 'streaming' | 'waiting' | 'done';
  readonly jobId?: string;
  readonly state?: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
}

export interface ExecResult {
  readonly jobId: string;
  readonly state: string;
  readonly exitCode: number | null;
  readonly signal: number | null;
  readonly stdout: CapturedOutput;
  readonly stderr: CapturedOutput;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly replicaId?: number;
  readonly generation?: number;
  readonly manifestDigest?: string;
}

/** The `exec.start` response. */
export interface StartExecResult {
  readonly jobId: string;
  readonly stdoutStream: number;
  readonly stderrStream: number;
  readonly replicaId?: number;
  /** Drifted managed paths restored at this start; always present, 0 when clean. */
  readonly repaired: number;
  /** Retained or blocked sweep paths; absent when empty. */
  readonly sweepSkipped?: readonly SweepSkip[];
}

export interface ExecHandle {
  readonly jobId: string;
  /** Replica the remote job actually started on; absent only for an unmanaged scratch job. */
  readonly replicaId?: number;
  /** Drifted managed paths restored while starting this job. */
  readonly repaired: number;
  /** Retained or blocked sweep paths reported by the establish pass. */
  readonly sweepSkipped?: readonly SweepSkip[];
  readonly result: Promise<ExecResult>;
  cancel(graceMs?: number): Promise<void>;
  close(): void;
}

interface ExecRecord {
  state: string;
  exitCode: number | null;
  signal: number | null;
  startedAt?: number;
  endedAt?: number;
}

function appendTail(current: string, chunk: Buffer): string {
  return (current + chunk.toString('utf8')).slice(-4096);
}

export async function startExecCommand(client: AgentClient, options: ExecOptions): Promise<ExecHandle> {
  throwIfAborted(options.signal);
  await report(options.onProgress, {
    phase: 'starting', stdoutBytes: 0, stderrBytes: 0, stdoutTail: '', stderrTail: '',
  });
  const suppliedClaim = options.claim !== undefined;
  const attached = options.attached !== undefined;
  let claim = options.claim;
  let ownClaim = false;
  let unmanaged = false;
  let materialized: MaterializedClaim | undefined;
  try {
    if (attached) {
      const advertised = client.info.capabilities['workspace.attach'];
      const roots = options.attached!.roots ?? {};
      if (advertised !== WORKSPACE_ATTACH_VERSION && advertised !== 1) {
        throw new AgentError('UNSUPPORTED_CAPABILITY', `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; upgrade tug-agent`);
      }
      if (advertised === 1 && (Object.keys(roots).length > 0 || options.attached!.rootName !== undefined)) {
        throw new AgentError(
          'UNSUPPORTED_CAPABILITY',
          `agent does not provide workspace.attach@${WORKSPACE_ATTACH_VERSION}; secondary roots need an upgraded tug-agent`,
        );
      }
      await client.request('workspace.attach', {
        workspaceId: options.workspaceId,
        root: options.attached!.root,
        ...(advertised === WORKSPACE_ATTACH_VERSION ? { roots: { ...roots } } : {}),
        register: false,
      });
    } else if (claim === undefined) {
      if (options.unmanaged === true) {
        await openWorkspaceUnmanaged(client, options.workspaceId, options.root, options.signal);
        unmanaged = true;
      } else {
        if (options.syncPolicy === undefined) {
          throw new AgentError('INVALID_REQUEST', 'a managed exec without a supplied claim needs the project sync policy; use runWorkspace with sync "never"');
        }
        await openWorkspace(client, options.workspaceId, options.root, false, options.signal);
        // Every claim carries one compiled matcher and excludes only.
        const excludes = options.syncPolicy.excludes;
        const only = [...(options.syncPolicy.only ?? [])];
        const matcherDigest = await compileMatcherDigest(client, excludes, only);
        claim = await acquireClaim(client, {
          workspaceId: options.workspaceId,
          root: options.root,
          ...(options.owner === undefined ? {} : { owner: options.owner }),
          ...(options.preferReplica === undefined ? {} : { prefer: options.preferReplica }),
          ...(options.expectedManifestDigest === undefined ? {} : { desiredManifestDigest: options.expectedManifestDigest }),
          ...(options.maxReplicas === undefined ? {} : { maxReplicas: options.maxReplicas }),
          ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
          matcherDigest,
          excludes,
          only,
          // Without a prepared manifest a new derived replica would be an empty tree, never the
          // caller's workspace. Only a prepared expected manifest may create one.
          createDerived: options.createDerived ?? options.expectedManifestDigest !== undefined,
          operationId: operationId(),
          signal: options.signal,
        });
        ownClaim = true;
      }
    }
    const activeClaim = claim;
    const desiredDigest = options.expectedManifestDigest ?? activeClaim?.manifestDigest ?? '';
    const mustMaterialize = activeClaim !== undefined
      && (
        options.syncPolicy !== undefined
          // A supplied policy applies on every materialization, even when this is the same
          // replica and the digests already match. An empty manifest cannot be sent to
          // sync.begin; a never-synced workspace must still execute on its empty root.
          ? isManifestDigest(desiredDigest)
          : (
            !activeClaim.synced
            && options.expectedManifestDigest !== undefined
            && options.expectedManifestDigest !== activeClaim.manifestDigest
          )
      );
    if (mustMaterialize) {
      if (options.syncPolicy === undefined) {
        throw new AgentError('INTERNAL', 'a supplied-claim exec cannot materialize without the project sync policy; pass the preparing sync policy');
      }
      materialized = await ensureReplica(client, activeClaim, desiredDigest, options.syncPolicy);
    }
    if (!attached && options.assertOwnership !== undefined && !options.assertOwnership()) {
      throw new AgentError('CANCELLED', 'the owner lost its lock before the remote start');
    }
    throwIfAborted(options.signal);
    const startParams: Record<string, unknown> = {
      workspaceId: options.workspaceId,
      argv: options.argv,
      cwd: options.cwd,
      env: options.env ?? {},
      timeoutMs: options.timeoutMs,
    };
    if (attached && options.attached!.rootName !== undefined) {
      startParams.root = options.attached!.rootName;
    }
    if (activeClaim !== undefined) {
      startParams.claimId = activeClaim.id;
      const expectedManifest =
        materialized?.manifestDigest ?? options.expectedManifestDigest ?? activeClaim.manifestDigest;
      if (expectedManifest !== '') startParams.expectedManifestDigest = expectedManifest;
      // A self-owned claim may have materialized a different replica; the claim's
      // generation is the one exec.start must compare against.
      startParams.expectedGeneration = suppliedClaim
        ? materialized?.generation ?? options.expectedGeneration ?? activeClaim.generation
        : materialized?.generation ?? activeClaim.generation;
    } else if (!attached && !unmanaged && options.expectedGeneration !== undefined) {
      startParams.expectedGeneration = options.expectedGeneration;
    }

    const start = (await timed(options.timings, 'execStartRtt', () => client.request('exec.start', startParams))) as StartExecResult;
    options.onStart?.(start.jobId);

    if (options.signal?.aborted) {
      try { await client.request('exec.cancel', { jobId: start.jobId, graceMs: 2000 }); } catch { /* connection gone */ }
      if (ownClaim && activeClaim !== undefined) await activeClaim.release();
      throw new AgentError('CANCELLED', 'operation cancelled');
    }

    const commandStartedAt = performance.now();
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTail = '';
    let stderrTail = '';
    let lastProgress = 0;
    const progress = (phase: ExecProgress['phase'], state?: string) => {
      const now = Date.now();
      if (phase !== 'done' && now - lastProgress < 200) return;
      lastProgress = now;
      void report(options.onProgress, {
        phase,
        jobId: start.jobId,
        state,
        stdoutBytes,
        stderrBytes,
        stdoutTail,
        stderrTail,
      });
    };

    const stdoutCapture = new BoundedCapture();
    const stderrCapture = new BoundedCapture();
    const stdoutTee = tee(
      (chunk) => stdoutCapture.push(chunk),
      ...(options.stdoutSink === undefined ? [] : [options.stdoutSink]),
    );
    const stderrTee = tee(
      (chunk) => stderrCapture.push(chunk),
      ...(options.stderrSink === undefined ? [] : [options.stderrSink]),
    );
    const timeoutMs = options.timeoutMs;
    const stdout = client.collect(start.stdoutStream, {
      initialCredit: 8 * 1024 * 1024,
      timeoutMs: timeoutMs === undefined ? null : timeoutMs + 60_000,
      sink: (chunk) => {
        stdoutBytes += chunk.length;
        stdoutTail = appendTail(stdoutTail, chunk);
        progress('streaming');
        stdoutTee(chunk);
      },
    });
    const stderr = client.collect(start.stderrStream, {
      initialCredit: 8 * 1024 * 1024,
      timeoutMs: timeoutMs === undefined ? null : timeoutMs + 60_000,
      sink: (chunk) => {
        stderrBytes += chunk.length;
        stderrTail = appendTail(stderrTail, chunk);
        progress('streaming');
        stderrTee(chunk);
      },
    });

    const onAbort = () => {
      void client.request('exec.cancel', { jobId: start.jobId, graceMs: 2000 }).catch(() => {});
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const result = (async (): Promise<ExecResult> => {
      try {
        await Promise.all([stdout, stderr]);
        let record = (await client.request('exec.status', { jobId: start.jobId })) as ExecRecord;
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs + 60_000;
        while (!TERMINAL.has(record.state)) {
          if (deadline !== undefined && Date.now() >= deadline) break;
          progress('waiting', record.state);
          await delay(100, options.signal);
          record = (await client.request('exec.status', { jobId: start.jobId })) as ExecRecord;
        }
        if (!TERMINAL.has(record.state)) {
          throw new AgentError('OPERATION_UNKNOWN', `job ${start.jobId} did not reach a terminal state`, true);
        }
        progress('done', record.state);
        return {
          jobId: start.jobId,
          state: record.state,
          exitCode: record.exitCode,
          signal: record.signal,
          stdout: stdoutCapture.finish(),
          stderr: stderrCapture.finish(),
          startedAt: record.startedAt,
          endedAt: record.endedAt,
          ...(activeClaim === undefined ? {} : { replicaId: activeClaim.replicaId }),
          ...(activeClaim === undefined ? {} : { generation: activeClaim.generation }),
          ...(activeClaim === undefined || activeClaim.manifestDigest === ''
            ? {}
            : { manifestDigest: activeClaim.manifestDigest }),
        };
      } catch (error) {
        try { await client.request('exec.cancel', { jobId: start.jobId, graceMs: 2000 }, 5000); } catch { /* connection gone or job already terminal */ }
        throw error;
      } finally {
        options.timings?.add('command', performance.now() - commandStartedAt);
        options.signal?.removeEventListener('abort', onAbort);
        if (ownClaim && activeClaim !== undefined) await activeClaim.release();
      }
    })();
    void result.catch(() => {});

    return {
      jobId: start.jobId,
      ...(activeClaim === undefined ? {} : { replicaId: activeClaim.replicaId }),
      repaired: start.repaired ?? 0,
      ...(start.sweepSkipped === undefined ? {} : { sweepSkipped: start.sweepSkipped }),
      result,
      async cancel(graceMs = 2000) {
        await client.request('exec.cancel', { jobId: start.jobId, graceMs });
      },
      close() {
        client.close();
      },
    };
  } catch (error) {
    if (ownClaim) await claim?.release();
    if (error instanceof AgentError && error.code === 'OWNERSHIP_REQUIRED') throw execOwnershipError(error);
    throw error;
  }
}

/** A run without synchronization cannot grant ownership, so its refusal must not invite one. */
function execOwnershipError(error: AgentError): AgentError {
  const count = typeof error.details.count === 'number' ? error.details.count : 'Some';
  const replica = error.details.replicaId ?? '?';
  return new AgentError('OWNERSHIP_REQUIRED',
    `${count} path(s) in replica ${replica} are not managed by Tug, and a run without synchronization `
    + `(tug_run sync=never or a background job start) never grants ownership. `
    + `Run tug_run with sync=auto (CLI: tug run) to review them in a plan. Do not delete them by hand `
    + `and do not switch to target="scratch" to work around this.`,
    false, { ...error.details, grantable: false, operation: 'exec' });
}

export async function execCommand(client: AgentClient, options: ExecOptions): Promise<ExecResult> {
  const handle = await startExecCommand(client, options);
  const result = await handle.result;
  throwIfAborted(options.signal);
  return result;
}

export interface FetchOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly artifact: string;
  readonly dest: string;
  readonly overwrite?: boolean;
  readonly replicaId?: number;
  readonly unmanaged?: boolean;
  readonly expectedTarget?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: FetchProgress) => void | Promise<void>;
}

export interface TransferProgress {
  readonly phase: 'opening' | 'uploading' | 'downloading' | 'writing' | 'done';
  readonly bytes: number;
  readonly digest?: string;
}

export interface TransferResult {
  readonly bytes: number;
  readonly digest: string;
  readonly file: string;
  readonly replicaId?: number;
}

export interface UploadOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly source: string;
  readonly expectedDev?: number;
  readonly expectedIno?: number;
  readonly overwrite?: boolean;
  /** Register the root as unmanaged scratch instead of opening managed state. */
  readonly unmanaged?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TransferProgress) => void | Promise<void>;
}

export interface DownloadOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly dest: string;
  readonly overwrite?: boolean;
  /** Read from unmanaged scratch instead of a managed replica. */
  readonly unmanaged?: boolean;
  /** Replica to read; required when more than one exists. */
  readonly replicaId?: number;
  /** Path approved by the permission layer; a later change is refused. */
  readonly expectedTarget?: string;
  readonly expectedParentDev?: number;
  readonly expectedParentIno?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TransferProgress) => void | Promise<void>;
}

/**
 * Resolve a local path to the real path the OS will open. The nearest existing ancestor goes
 * through `realpathSync` (so platform aliases such as macOS `/var` -> `/private/var` resolve),
 * and the missing components are appended. A dangling symlink on the way is `PATH_UNSAFE`.
 */
function canonicalizeLocalLenient(absolute: string): string {
  let current = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new AgentError('PATH_UNSAFE', `${absolute} cannot be resolved`);
        }
        missing.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw new AgentError('PATH_UNSAFE', `${absolute} has an unresolvable component at ${current}`);
    }
    let resolved: string;
    try {
      resolved = fs.realpathSync(current);
    } catch {
      throw new AgentError('PATH_UNSAFE', `${absolute} contains a dangling symlink at ${current}`);
    }
    return missing.length === 0 ? resolved : path.join(resolved, ...missing);
  }
}

/** Canonical local source for an upload; the returned path is the one opened. */
export function canonicalTransferSource(file: string): string {
  const absolute = path.resolve(file);
  const source = canonicalizeLocalLenient(absolute);
  const metadata = fs.lstatSync(source);
  if (!metadata.isFile()) {
    throw new AgentError('PATH_UNSAFE', `local file ${absolute} must be a regular file`);
  }
  return source;
}

/** Identity of the exact source object that was approved and will be opened. */
export function transferSourceIdentity(file: string): { path: string; dev: number; ino: number } {
  const source = canonicalTransferSource(file);
  const metadata = fs.lstatSync(source);
  return { path: source, dev: metadata.dev, ino: metadata.ino };
}

/** Identity of the destination parent that was approved. */
export function transferTargetIdentity(file: string): { path: string; dev: number | null; ino: number | null } {
  const target = canonicalTransferTarget(file, false);
  try {
    const metadata = fs.lstatSync(path.dirname(target));
    return { path: target, dev: metadata.dev, ino: metadata.ino };
  } catch {
    return { path: target, dev: null, ino: null };
  }
}

/**
 * Resolve a local write target. The parent is realpath-resolved leniently; the final component
 * keeps its own name and must not be a symlink, so a redirect there is refused before approval.
 */
export function canonicalTransferTarget(file: string, createParent = true): string {
  const absolute = path.resolve(file);
  const parent = canonicalizeLocalLenient(path.dirname(absolute));
  const target = path.join(parent, path.basename(absolute));
  let metadata: fs.Stats | undefined;
  try {
    metadata = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AgentError('PATH_UNSAFE', `destination ${absolute} has an unresolvable parent`);
    }
  }
  if (metadata?.isSymbolicLink()) {
    throw new AgentError('PATH_UNSAFE', `destination ${absolute} is a symlink`);
  }
  if (metadata && !metadata.isFile()) {
    throw new AgentError('PATH_UNSAFE', `destination ${absolute} is not a regular file`);
  }
  if (createParent) fs.mkdirSync(parent, { recursive: true });
  return target;
}

async function sha256Fd(fd: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Where a streamed upload is published. Scratch is an unmanaged root. */
export interface PutStreamTarget {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly unmanaged: boolean;
  readonly overwrite: boolean;
}

/**
 * Open the target workspace, start a `transfer.put`, stream the bytes and end the stream.
 * The send callback owns the bytes and receives the stream id; its result is `stream.end`'s reply.
 */
export async function putStream(
  client: AgentClient,
  target: PutStreamTarget,
  size: number,
  digest: string,
  send: (streamId: number) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  throwIfAborted(signal);
  requireCapability(client, 'transfer');
  // An upload is a write: scratch has no sync lifecycle and no managed state.
  if (target.unmanaged) {
    await openWorkspaceUnmanaged(client, target.workspaceId, target.root, signal);
  } else {
    await openWorkspace(client, target.workspaceId, target.root, false, signal);
  }
  let streamId: number;
  try {
    const put = (await client.request('transfer.put', {
      workspaceId: target.workspaceId,
      path: target.path,
      size,
      digest,
      overwrite: target.overwrite,
    })) as { streamId: number };
    streamId = put.streamId;
  } catch (error) {
    if (error instanceof AgentError
      && error.code === 'PATH_UNSAFE'
      && /is not accessible below the root/.test(error.message)
      && /os error 2\b/.test(error.message)) {
      throw new AgentError(
        'PATH_UNSAFE',
        `${error.message} (the parent directory must already exist; create it with tug_run argv ["mkdir","-p",...])`,
        error.retryable,
        error.details,
      );
    }
    throw error;
  }
  throwIfAborted(signal);
  return send(streamId);
}

export interface PutRemoteBytesOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly bytes: Buffer;
  readonly overwrite?: boolean;
  readonly signal?: AbortSignal;
}

export interface PutRemoteBytesResult {
  readonly bytes: number;
  readonly digest: string;
  readonly path: string;
}

/**
 * Publish bytes into scratch. Scratch only: the type has no `unmanaged` switch, so a managed tree
 * can never be written here; `sync` stays its only writer. The agent's transfer publish is atomic
 * (temporary file at mode 0600, fsync, rename or no-clobber hard link).
 */
export async function putRemoteBytes(
  client: AgentClient,
  options: PutRemoteBytesOptions,
): Promise<PutRemoteBytesResult> {
  throwIfAborted(options.signal);
  const digest = `sha256:${crypto.createHash('sha256').update(options.bytes).digest('hex')}`;
  const reply = await putStream(client, {
    workspaceId: options.workspaceId,
    root: options.root,
    path: options.path,
    unmanaged: true,
    overwrite: options.overwrite === true,
  }, options.bytes.length, digest, (streamId) => client.upload(streamId, options.bytes), options.signal);
  const result = (reply ?? {}) as { digest?: unknown; size?: unknown; path?: unknown };
  return {
    bytes: typeof result.size === 'number' ? result.size : options.bytes.length,
    digest: typeof result.digest === 'string' ? result.digest : digest,
    path: typeof result.path === 'string' ? result.path : options.path,
  };
}

export async function uploadFile(client: AgentClient, options: UploadOptions): Promise<TransferResult> {
  throwIfAborted(options.signal);
  requireCapability(client, 'transfer');
  let source: string;
  try {
    source = canonicalTransferSource(options.source);
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError('NOT_FOUND', `local file ${options.source} does not exist`);
  }
  const noFollow = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
  try {
    const metadata = fs.fstatSync(fd);
    if (!metadata.isFile()) {
      throw new AgentError('PATH_UNSAFE', `local file ${source} must be a regular file`);
    }
    if (options.expectedDev !== undefined && options.expectedDev !== metadata.dev) {
      throw new AgentError('PATH_UNSAFE', `local file ${source} changed after permission check (device)`);
    }
    if (options.expectedIno !== undefined && options.expectedIno !== metadata.ino) {
      throw new AgentError('PATH_UNSAFE', `local file ${source} changed after permission check (inode)`);
    }
    const digest = await sha256Fd(fd);
    throwIfAborted(options.signal);
    await report(options.onProgress, { phase: 'opening', bytes: 0 });
    await putStream(client, {
      workspaceId: options.workspaceId,
      root: options.root,
      path: options.path,
      unmanaged: options.unmanaged === true,
      overwrite: options.overwrite === true,
    }, metadata.size, digest, async (streamId) => {
      await report(options.onProgress, { phase: 'uploading', bytes: 0, digest });
      return client.uploadFd(streamId, fd, options.signal);
    }, options.signal);
    const after = fs.fstatSync(fd);
    if (after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs) {
      throw new AgentError('BLOB_CORRUPT', `local file ${source} changed during upload`);
    }
    await report(options.onProgress, { phase: 'done', bytes: metadata.size, digest });
    return { bytes: metadata.size, digest, file: options.path };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolve which replica a read addresses. An explicit id wins. Without one, a pool agent reads
 * only when exactly one replica exists; more than one is `REPLICA_REQUIRED` with the list. An old
 * agent has only replica 0.
 */
export async function resolveReadReplica(
  client: AgentClient,
  workspaceId: string,
  root: string,
  replicaId?: number,
  signal?: AbortSignal,
): Promise<number> {
  if (replicaId !== undefined && (!Number.isInteger(replicaId) || replicaId < 0)) {
    throw new AgentError('INVALID_REQUEST', `replicaId must be a non-negative integer, got ${String(replicaId)}`);
  }
  // An explicit id still needs the workspace registered on this connection; open read-only is
  // non-provisioning and does not gate on replica 0 being READY.
  const probe = await probeWorkspace(client, workspaceId, root, signal);
  if (probe.state === 'ABSENT' || probe.state === 'UNMANAGED') {
    throw new AgentError('WORKSPACE_ABSENT', 'the source workspace does not exist on this host yet', false, {
      state: probe.state,
    });
  }
  await openWorkspaceReadOnly(client, workspaceId, root, signal);
  if (replicaId !== undefined) return replicaId;
  const pool = await poolStatus(client, workspaceId, root, signal);
  if (pool === null || pool.replicas.length === 1) return pool?.replicas[0]?.replicaId ?? 0;
  const summaries = pool.replicas.map((replica) => ({
    replicaId: replica.replicaId,
    state: replica.state,
    lastUsedAt: replica.lastUsedAt,
    manifestDigest: replica.manifestDigest,
  }));
  throw new AgentError(
    'REPLICA_REQUIRED',
    `workspace ${workspaceId} has ${pool.replicas.length} replicas; pass a replica id (${summaries
      .map((replica) => replica.replicaId)
      .join(', ')})`,
    false,
    { replicas: summaries },
  );
}

export interface OpenRemoteFileOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly unmanaged: boolean;
  readonly replicaId?: number;
  readonly signal?: AbortSignal;
}

export interface RemoteFileStream {
  readonly streamId: number;
  readonly size: number;
  readonly digest: string;
  readonly replicaId?: number;
}

/**
 * Open one file for reading and return the agent's stream. A managed read resolves the replica
 * first (a held claim is `WORKSPACE_BUSY`); a scratch read keeps the download-friendly open that
 * does not refuse a full node.
 */
export async function openRemoteFile(
  client: AgentClient,
  options: OpenRemoteFileOptions,
): Promise<RemoteFileStream> {
  throwIfAborted(options.signal);
  requireCapability(client, 'transfer');
  let replicaId: number | undefined;
  if (options.unmanaged) {
    // A full node must still be able to deliver results; keep the warning, skip the refusal.
    await openWorkspaceUnmanaged(client, options.workspaceId, options.root, options.signal, undefined, {
      refuseLowSpace: false,
    });
  } else {
    // Never gate a pool read on replica 0 being READY: a stale c0 may sit beside a healthy c1.
    replicaId = await resolveReadReplica(
      client,
      options.workspaceId,
      options.root,
      options.replicaId,
      options.signal,
    );
  }
  let opened: { streamId: number; size: number; digest: string };
  try {
    opened = (await client.request('transfer.get', {
      workspaceId: options.workspaceId,
      path: options.path,
      ...(replicaId === undefined ? {} : { replicaId }),
    })) as { streamId: number; size: number; digest: string };
  } catch (error) {
    // `transfer.get` uses safe_join(..., false): a missing leaf is PATH_UNSAFE with this message.
    // Map only ENOENT/ENOTDIR to NOT_FOUND; a permission error or a symlink stays PATH_UNSAFE.
    if (error instanceof AgentError
      && error.code === 'PATH_UNSAFE'
      && /is not accessible below the root/.test(error.message)
      && /os error (2|20)\b/.test(error.message)) {
      throw new AgentError('NOT_FOUND', `remote file ${options.path} does not exist`, false, {
        path: options.path,
      });
    }
    throw error;
  }
  throwIfAborted(options.signal);
  return {
    streamId: opened.streamId,
    size: opened.size,
    digest: opened.digest,
    ...(replicaId === undefined ? {} : { replicaId }),
  };
}

export interface GetRemoteBytesOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly path: string;
  readonly unmanaged: boolean;
  readonly replicaId?: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface GetRemoteBytesResult {
  readonly bytes: Buffer;
  readonly size: number;
  readonly digest: string;
  readonly replicaId?: number;
}

/**
 * Read one file into memory. The size from the `transfer.get` reply is checked before any data is
 * collected, so an over-cap file costs no model text and no buffer. Collected bytes are re-hashed
 * against the digest the agent reported.
 */
export async function getRemoteBytes(
  client: AgentClient,
  options: GetRemoteBytesOptions,
): Promise<GetRemoteBytesResult> {
  throwIfAborted(options.signal);
  if (!Number.isInteger(options.maxBytes) || options.maxBytes < 0) {
    throw new AgentError('INVALID_REQUEST', 'maxBytes must be a non-negative integer');
  }
  const opened = await openRemoteFile(client, options);
  if (opened.size > options.maxBytes) {
    throw new AgentError(
      'TOO_LARGE',
      `the file is ${opened.size} bytes; the limit is ${options.maxBytes} bytes`,
      false,
      { size: opened.size, max: options.maxBytes },
    );
  }
  const bytes = await client.collect(opened.streamId, {
    initialCredit: 8 * 1024 * 1024,
    timeoutMs: 1_800_000,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  throwIfAborted(options.signal);
  const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  if (bytes.length !== opened.size || digest !== opened.digest) {
    throw new AgentError('BLOB_CORRUPT', `read verification failed for ${options.path}`, false, {
      expected: opened.digest,
      actual: digest,
    });
  }
  return {
    bytes,
    size: opened.size,
    digest: opened.digest,
    ...(opened.replicaId === undefined ? {} : { replicaId: opened.replicaId }),
  };
}

export async function downloadFile(client: AgentClient, options: DownloadOptions): Promise<TransferResult> {
  throwIfAborted(options.signal);
  requireCapability(client, 'transfer');
  const target = canonicalTransferTarget(options.dest, false);
  if (options.expectedTarget !== undefined && target !== options.expectedTarget) {
    throw new AgentError('PATH_UNSAFE', `download target changed after permission check: expected ${options.expectedTarget}, got ${target}`);
  }
  const parentPath = path.dirname(target);
  let parentIdentity: fs.Stats;
  try {
    parentIdentity = fs.lstatSync(parentPath);
  } catch {
    throw new AgentError('INVALID_REQUEST', `destination parent ${parentPath} does not exist`);
  }
  if (!parentIdentity.isDirectory() || parentIdentity.isSymbolicLink()) {
    throw new AgentError('PATH_UNSAFE', `destination parent ${parentPath} is not a real directory`);
  }
  if (fs.existsSync(target) && options.overwrite !== true) {
    throw new AgentError('DEST_EXISTS', `${target} exists; pass overwrite`);
  }
  if (options.expectedParentDev !== undefined
    && (parentIdentity.dev !== options.expectedParentDev || parentIdentity.ino !== options.expectedParentIno)) {
    throw new AgentError('PATH_UNSAFE', `download parent changed after permission check: ${parentPath}`);
  }
  const parent = path.dirname(target);
  const temporary = path.join(
    parent,
    `.tug-download-${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
  );
  await report(options.onProgress, { phase: 'opening', bytes: 0 });
  const opened = await openRemoteFile(client, {
    workspaceId: options.workspaceId,
    root: options.root,
    path: options.path,
    unmanaged: options.unmanaged === true,
    ...(options.replicaId === undefined ? {} : { replicaId: options.replicaId }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const replicaId = opened.replicaId;
  throwIfAborted(options.signal);
  await report(options.onProgress, { phase: 'downloading', bytes: 0, digest: opened.digest });
  const currentParent = fs.lstatSync(parent);
  if (currentParent.dev !== parentIdentity.dev || currentParent.ino !== parentIdentity.ino) {
    throw new AgentError('PATH_UNSAFE', `download parent changed before writing: ${parent}`);
  }
  try {
    await client.collectToFile(opened.streamId, temporary, {
      initialCredit: 8 * 1024 * 1024,
      timeoutMs: DOWNLOAD_TOTAL_TIMEOUT_MS,
      idleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfAborted(options.signal);
    const digest = await sha256File(temporary);
    const size = fs.statSync(temporary).size;
    if (size !== opened.size || digest !== opened.digest) {
      throw new AgentError('BLOB_CORRUPT', `download verification failed for ${options.path}`);
    }
    await report(options.onProgress, { phase: 'writing', bytes: size, digest });
    // The approved path and its parent may not change while the bytes are in flight.
    if (options.expectedParentDev !== undefined) {
      const parent = fs.lstatSync(path.dirname(target));
      if (parent.dev !== options.expectedParentDev || parent.ino !== options.expectedParentIno) {
        throw new AgentError('PATH_UNSAFE', `download parent changed while writing: ${path.dirname(target)}`);
      }
    }
    const finalTarget = canonicalTransferTarget(target, false);
    if (finalTarget !== target) {
      throw new AgentError('PATH_UNSAFE', `download target changed while writing: expected ${target}, got ${finalTarget}`);
    }
    if (options.overwrite === true) {
      fs.renameSync(temporary, target);
    } else {
      try {
        fs.linkSync(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new AgentError('DEST_EXISTS', `${target} exists; pass overwrite`);
        }
        throw error;
      }
      fs.unlinkSync(temporary);
    }
    await report(options.onProgress, { phase: 'done', bytes: size, digest });
    return { bytes: size, digest, file: target, ...(replicaId === undefined ? {} : { replicaId }) };
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* already published */ }
  }
}

export interface FetchProgress {
  readonly phase: 'opening' | 'streaming' | 'writing' | 'done';
  readonly bytes: number;
  readonly digest?: string;
}

export interface FetchResult {
  readonly file: string;
  readonly bytes: number;
  readonly digest: string;
  readonly replicaId?: number;
}

export function artifactTarget(dest: string, artifact: string): string {
  return path.resolve(dest, path.basename(artifact));
}

/** Resolve existing symlinks and reject dangling links before a local artifact write. */
export function canonicalArtifactTarget(dest: string, artifact: string): string {
  return canonicalTransferTarget(artifactTarget(dest, artifact), false);
}

export async function fetchArtifact(client: AgentClient, options: FetchOptions): Promise<FetchResult> {
  throwIfAborted(options.signal);
  const target = canonicalTransferTarget(path.join(options.dest, path.basename(options.artifact)), false);
  let parent: fs.Stats;
  try {
    parent = fs.lstatSync(path.dirname(target));
  } catch {
    throw new AgentError('INVALID_REQUEST', `artifact destination parent ${path.dirname(target)} does not exist`);
  }
  if (!parent.isDirectory() || parent.isSymbolicLink()) {
    throw new AgentError('PATH_UNSAFE', `artifact destination parent ${path.dirname(target)} is not a real directory`);
  }
  if (options.expectedTarget !== undefined && target !== options.expectedTarget) {
    throw new AgentError('PATH_UNSAFE', `artifact target changed after permission check: expected ${options.expectedTarget}, got ${target}`);
  }
  const result = await downloadFile(client, {
    workspaceId: options.workspaceId,
    root: options.root,
    path: options.artifact,
    dest: target,
    expectedTarget: target,
    overwrite: options.overwrite === true,
    ...(options.replicaId === undefined ? {} : { replicaId: options.replicaId }),
    ...(options.unmanaged === undefined ? {} : { unmanaged: options.unmanaged }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onProgress === undefined
      ? {}
      : {
          onProgress: (progress: TransferProgress) => {
            const phase = progress.phase === 'downloading' || progress.phase === 'uploading'
              ? 'streaming'
              : progress.phase;
            return options.onProgress?.({
              phase,
              bytes: progress.bytes,
              ...(progress.digest === undefined ? {} : { digest: progress.digest }),
            });
          },
        }),
  });
  return {
    file: result.file,
    bytes: result.bytes,
    digest: result.digest,
    ...(result.replicaId === undefined ? {} : { replicaId: result.replicaId }),
  };
}

export async function localDigest(file: string): Promise<string> {
  return sha256File(file);
}

export type { Entry };
