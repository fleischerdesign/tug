/** One error type for the whole tool, with stable codes and exit codes. */

import { AgentError } from './protocol/errors.js';

export const EXIT = {
  ok: 0,
  command: 1,
  usage: 2,
  config: 3,
  unreachable: 4,
  lease: 5,
  replica: 6,
  artifact: 7,
  timeout: 124,
  doctor: 8,
} as const;

export type ErrorCode =
  | 'usage'
  | 'config-missing'
  | 'config-invalid'
  | 'migration-conflict'
  | 'node-unreachable'
  | 'host-key-mismatch'
  | 'ssh-auth-failed'
  | 'rsync-missing'
  | 'lease-busy'
  | 'replica-missing'
  | 'replica-stale'
  | 'replica-diverged'
  | 'sync-failed'
  | 'sync-not-converged'
  | 'artifact-missing'
  | 'timeout'
  | 'command-failed'
  | 'state-corrupt'
  | 'internal';

const EXIT_BY_CODE: Record<ErrorCode, number> = {
  usage: EXIT.usage,
  'config-missing': EXIT.config,
  'config-invalid': EXIT.config,
  'migration-conflict': EXIT.config,
  'node-unreachable': EXIT.unreachable,
  'host-key-mismatch': EXIT.unreachable,
  'ssh-auth-failed': EXIT.unreachable,
  'rsync-missing': EXIT.unreachable,
  'lease-busy': EXIT.lease,
  'replica-missing': EXIT.replica,
  'replica-stale': EXIT.replica,
  'replica-diverged': EXIT.replica,
  'sync-failed': EXIT.replica,
  'sync-not-converged': EXIT.replica,
  'artifact-missing': EXIT.artifact,
  timeout: EXIT.timeout,
  'command-failed': EXIT.command,
  'state-corrupt': EXIT.replica,
  internal: EXIT.replica,
};

export type TugErrorDetails = Record<string, string | number | boolean | null | undefined>;

export class TugError extends Error {
  readonly code: ErrorCode;
  readonly details: TugErrorDetails;
  readonly exitCode: number;

  constructor(code: ErrorCode, message: string, details: TugErrorDetails = {}) {
    super(message);
    this.name = 'TugError';
    this.code = code;
    this.details = details;
    this.exitCode = EXIT_BY_CODE[code];
  }
}

export function toTugError(error: unknown): TugError {
  if (error instanceof TugError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TugError('internal', message);
}

export function formatError(error: unknown): string {
  const tug = toTugError(error);
  const entries = Object.entries(tug.details).filter(([, value]) => value !== undefined);
  const suffix = entries.length > 0
    ? ' (' + entries.map(([key, value]) => `${key}: ${String(value)}`).join(', ') + ')'
    : '';
  return `${tug.code}: ${tug.message}${suffix}`;
}

/** Human-facing copy for the agent codes people actually hit. */
export function friendlyErrorMessage(error: unknown): string {
  if (error instanceof AgentError) {
    switch (error.code) {
      case 'WORKSPACE_BUSY':
        return 'Another Tug operation is using this workspace. Wait for it to finish and retry.';
      case 'RECOVERY_REQUIRED':
        return 'The replica needs recovery before syncing. Run tug_recover first.';
      case 'GENERATION_MISMATCH':
      case 'PLAN_MISMATCH':
        return 'The replica changed during the operation. Run tug_sync plan again and review the new plan.';
      case 'DISK_FULL':
        return 'The target machine ran out of disk space. Free space and retry.';
      case 'INVALID_FRAME':
        return 'The remote agent rejected a protocol frame. Make sure Tug is the same version on both ends.';
      case 'UNSUPPORTED_PROTOCOL':
      case 'UNSUPPORTED_CAPABILITY':
        return 'The remote Tug agent is incompatible. Install a matching tug-agent.';
      case 'OPERATION_UNKNOWN':
        return 'The remote operation state is unknown. Inspect the job or run tug_recover before continuing.';
      case 'PERMISSION_DENIED':
        return 'The remote agent denied this operation.';
      case 'REPLICA_REQUIRED':
        return 'This workspace has more than one replica; pass a replica id to choose one.';
      case 'SYNC_REQUIRED':
        return 'This replica cannot materialize without a source; run a full sync once.';
      case 'STATE_TOO_OLD':
        return 'The agent state was written before protocol 1.3. Finish or abort it with tug-agent 0.12 before upgrading, or move the journal and state aside deliberately (SPEC 7.7).';
      case 'STATE_TOO_NEW':
        return 'The agent state was written by a newer Tug agent. Upgrade tug-agent on the host before continuing.';
      case 'CANCELLED':
        return 'The operation was cancelled.';
      case 'RESOURCE_EXHAUSTED':
        return 'The remote agent ran out of resources. Retry when it has capacity.';
      case 'TOO_LARGE': {
        const size = typeof error.details.size === 'number' ? error.details.size : undefined;
        const max = typeof error.details.max === 'number' ? error.details.max : undefined;
        const detail = size !== undefined && max !== undefined ? ` (${size} bytes > ${max} bytes)` : '';
        return `The file is too large for a model-facing text operation${detail}. Use tug_run with head/tail/grep, or tug_download for the whole file.`;
      }
      case 'NOT_TEXT':
        return 'The file is not UTF-8 text (it contains NUL bytes or invalid UTF-8). Use tug_download or tug_run.';
      case 'NO_MATCH': {
        const candidates = Array.isArray(error.details.candidates)
          ? error.details.candidates.filter((value): value is number => typeof value === 'number')
          : [];
        const hint = candidates.length > 0
          ? ` The first line of oldString appears near line ${candidates.join(', ')}; read the file again and copy the exact text.`
          : ' Read the file again and copy the exact text.';
        return `oldString was not found in the file.${hint}`;
      }
      case 'AMBIGUOUS_MATCH': {
        const count = typeof error.details.count === 'number' ? error.details.count : 'several';
        const lines = Array.isArray(error.details.lines)
          ? error.details.lines.filter((value): value is number => typeof value === 'number')
          : [];
        const where = lines.length > 0 ? ` (lines ${lines.join(', ')})` : '';
        return `oldString occurs ${count} times${where}; include more surrounding text so exactly one occurrence matches.`;
      }
      case 'CONTENT_CHANGED': {
        const expected = typeof error.details.expected === 'string' ? error.details.expected : 'unknown';
        const actual = typeof error.details.actual === 'string' ? error.details.actual : 'unknown';
        return `The file changed since it was read (expected ${expected}, got ${actual}). Read it again and retry; nothing was written.`;
      }
      case 'PATH_UNSAFE':
        if (/below the root/.test(error.message) && /No such file or directory|os error 2/.test(error.message)) {
          return `${error.message} (the parent directory must already exist; create it with tug_run argv ["mkdir","-p",...])`;
        }
        return error.message;
      default:
        return error.message;
    }
  }
  if (error instanceof TugError) {
    if (error.code === 'lease-busy') {
      return 'Another Tug operation is using this workspace. Wait for it to finish and retry.';
    }
    const hint = error.details.hint;
    return hint ? `${error.message} (${hint})` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
