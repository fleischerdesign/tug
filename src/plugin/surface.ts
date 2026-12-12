/**
 * The plugin tool surface as one table.
 *
 * Every tool handler asks this module, directly or through a guard, whether a tool is allowed in
 * a context and, when it is refused, with which stable code and alternative. The same rows generate
 * the `tug_status.surface` list, the tool description summary and the attached-session instruction;
 * the drift test executes every row against a stubbed context.
 *
 * Later 0.20 slices MUST add their rows and their tool handlers here, in the same change:
 * Slice 3 (`only`, matcher v2, plan token v3), Slice 4 (secondary roots and `attached-root`),
 * Slice 6 (surface/table consumers), Slice 7 and Slice 8. Do not add a new surface refusal in a
 * tool handler outside this table.
 *
 * Dimensions:
 * - `rootKind` is the root an operation touches: a managed workspace replica, the attached primary
 *   root, the scratch root, or a session with no Tug project. `attached-root` is reserved for the
 *   secondary attached roots of Slice 4 and has no rows yet.
 * - `target` is the effective target root. `-` means the tool has no target parameter. A tool whose
 *   optional target defaults to workspace is recorded once under `workspace`; a projectless
 *   session additionally records `-` because an absent target is `TARGET_REQUIRED` there.
 * - `hostAllow` is the host allowlist result for the operation that the tool actually checks:
 *   `-` when the tool does not consult the allowlist. `tug_run` uses host selection
 *   (`INVALID_REQUEST`); the other host-checking tools use `HOST_NOT_ALLOWED`.
 * - `capability` is the agent capability the operation needs: `-` when it needs none. The attach
 *   capability is checked at the point of use (`UNSUPPORTED_CAPABILITY`) and is never a fallback.
 *
 * Codes are existing controller or agent codes. No code is invented here.
 *
 * There is no `tug_projects` tool in 0.20.0; a later slice that adds one adds its rows here too.
 */

export type SurfaceTool =
  | 'tug_status'
  | 'tug_sync'
  | 'tug_run'
  | 'tug_recover'
  | 'tug_read'
  | 'tug_write'
  | 'tug_edit'
  | 'tug_upload'
  | 'tug_download'
  | 'tug_fetch'
  | 'tug_gc'
  | 'tug_jobs'
  | 'tug_job_status'
  | 'tug_job_cancel'
  | 'tug_hosts'
  | 'tug_init'
  | 'read'
  | 'write'
  | 'edit'
  | 'glob'
  | 'grep'
  | 'shell'
  | 'patch';

export type SurfaceRootKind = 'managed' | 'attached' | 'scratch' | 'projectless' | 'attached-root';
export type SurfaceTarget = 'workspace' | 'scratch' | '-';
export type SurfaceHostAllow = 'allowed' | 'not-allowed' | '-';
export type SurfaceCapability = 'present' | 'missing' | '-';
export type SurfaceVerdict = 'ok' | 'refused';
export type SurfaceEnforcement = 'plugin' | 'route' | 'agent';

export interface SurfaceContext {
  readonly rootKind: SurfaceRootKind;
  readonly target: SurfaceTarget;
  readonly hostAllow: SurfaceHostAllow;
  readonly capability: SurfaceCapability;
}

export interface SurfaceRow extends SurfaceContext {
  readonly tool: SurfaceTool;
  readonly verdict: SurfaceVerdict;
  readonly code?: string;
  readonly alternative?: string;
  /** Where the refusal is produced today; not emitted in status. */
  readonly enforcedBy?: SurfaceEnforcement;
}

export interface SurfaceResult {
  readonly verdict: SurfaceVerdict;
  readonly code?: string;
  readonly alternative?: string;
}

export interface SurfaceStatusRow {
  readonly tool: SurfaceTool;
  readonly rootKind: SurfaceRootKind;
  readonly target: SurfaceTarget;
  readonly hostAllow: SurfaceHostAllow;
  readonly capability: SurfaceCapability;
  readonly verdict: SurfaceVerdict;
  readonly code?: string;
  readonly alternative?: string;
}

const TARGET_REQUIRED_ALTERNATIVE = 'This chat has no project workspace. Run `tug init` or call `tug_init` in the project, pass target="scratch" for remote-only execution, or open a project / set a default workspace.';
const CONFIG_MISSING_ALTERNATIVE = 'no Tug project is selected; run `tug_init` or open a project';
const HOST_NOT_ALLOWED_ALTERNATIVE = 'the host is not allowed for this operation';
const INVALID_HOST_OPERATION_ALTERNATIVE = 'the host is not allowed for this operation';
const WORKSPACE_ATTACHED_SYNC = 'attached projects have no sync';
const WORKSPACE_ATTACHED_RECOVER = 'attached projects have no recovery: there is no journal';
const ATTACHED_STORE_ALTERNATIVE = 'attached projects have no store; run tug_gc against a managed workspace';
const ATTACHED_CAPABILITY_ALTERNATIVE = 'agent does not provide workspace.attach@2; upgrade tug-agent';
const ATTACHED_PATCH_ALTERNATIVE = 'attached patches are not supported; use edit, write or the shell';
const MANAGED_WRITE_ALTERNATIVE = 'tug_write target="workspace" is only valid for an attached project; managed workspaces use native write plus sync';

function ok(
  tool: SurfaceTool,
  rootKind: SurfaceRootKind,
  target: SurfaceTarget,
  hostAllow: SurfaceHostAllow = '-',
  capability: SurfaceCapability = '-',
): SurfaceRow {
  return { tool, rootKind, target, hostAllow, capability, verdict: 'ok' };
}

function refuse(
  tool: SurfaceTool,
  rootKind: SurfaceRootKind,
  target: SurfaceTarget,
  hostAllow: SurfaceHostAllow,
  capability: SurfaceCapability,
  code: string,
  alternative: string,
  enforcedBy: SurfaceEnforcement,
): SurfaceRow {
  return { tool, rootKind, target, hostAllow, capability, verdict: 'refused', code, alternative, enforcedBy };
}

/**
 * Every row is one exact `(tool, rootKind, target, hostAllow, capability)` key. A row is never
 * duplicated; `evaluateSurface` fails loudly when no row matches so a missing combination cannot
 * silently become a fallback. `attached-root` intentionally has no rows until Slice 4.
 */
export const SURFACE_ROWS: readonly SurfaceRow[] = [
  // ---- tug_status -------------------------------------------------------
  ok('tug_status', 'managed', 'workspace', 'allowed'),
  refuse('tug_status', 'managed', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_status', 'scratch', 'scratch', 'allowed'),
  refuse('tug_status', 'scratch', 'scratch', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_status', 'attached', 'workspace', '-', 'present'),
  refuse('tug_status', 'attached', 'workspace', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_status', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),
  refuse('tug_status', 'projectless', '-', '-', '-', 'TARGET_REQUIRED', TARGET_REQUIRED_ALTERNATIVE, 'plugin'),

  // ---- tug_init ---------------------------------------------------------
  ok('tug_init', 'managed', '-'),
  ok('tug_init', 'attached', '-'),
  ok('tug_init', 'projectless', '-'),

  // ---- tug_sync ---------------------------------------------------------
  ok('tug_sync', 'managed', '-', 'allowed'),
  refuse('tug_sync', 'managed', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_sync', 'attached', '-', '-', '-', 'WORKSPACE_ATTACHED', WORKSPACE_ATTACHED_SYNC, 'plugin'),
  refuse('tug_sync', 'projectless', '-', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),

  // ---- tug_run ----------------------------------------------------------
  ok('tug_run', 'managed', 'workspace', 'allowed'),
  refuse('tug_run', 'managed', 'workspace', 'not-allowed', '-', 'INVALID_REQUEST', INVALID_HOST_OPERATION_ALTERNATIVE, 'plugin'),
  ok('tug_run', 'scratch', 'scratch', 'allowed'),
  refuse('tug_run', 'scratch', 'scratch', 'not-allowed', '-', 'INVALID_REQUEST', INVALID_HOST_OPERATION_ALTERNATIVE, 'plugin'),
  ok('tug_run', 'attached', 'workspace', 'allowed', 'present'),
  refuse('tug_run', 'attached', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_run', 'attached', 'workspace', 'not-allowed', '-', 'INVALID_REQUEST', INVALID_HOST_OPERATION_ALTERNATIVE, 'plugin'),
  refuse('tug_run', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),
  refuse('tug_run', 'projectless', '-', '-', '-', 'TARGET_REQUIRED', TARGET_REQUIRED_ALTERNATIVE, 'plugin'),

  // ---- tug_recover ------------------------------------------------------
  ok('tug_recover', 'managed', '-', 'allowed'),
  refuse('tug_recover', 'managed', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_recover', 'attached', '-', '-', '-', 'WORKSPACE_ATTACHED', WORKSPACE_ATTACHED_RECOVER, 'plugin'),
  refuse('tug_recover', 'projectless', '-', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),

  // ---- tug_read ---------------------------------------------------------
  ok('tug_read', 'managed', 'workspace', 'allowed'),
  refuse('tug_read', 'managed', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_read', 'scratch', 'scratch', 'allowed'),
  refuse('tug_read', 'scratch', 'scratch', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_read', 'attached', 'workspace', 'allowed', 'present'),
  refuse('tug_read', 'attached', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_read', 'attached', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_read', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),

  // ---- tug_write --------------------------------------------------------
  ok('tug_write', 'scratch', 'scratch', 'allowed'),
  refuse('tug_write', 'scratch', 'scratch', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_write', 'managed', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_write', 'managed', 'workspace', 'allowed', '-', 'INVALID_REQUEST', MANAGED_WRITE_ALTERNATIVE, 'plugin'),
  ok('tug_write', 'attached', 'workspace', 'allowed', 'present'),
  refuse('tug_write', 'attached', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_write', 'attached', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_write', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),

  // ---- tug_edit ---------------------------------------------------------
  ok('tug_edit', 'scratch', '-', 'allowed'),
  refuse('tug_edit', 'scratch', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),

  // ---- tug_upload -------------------------------------------------------
  ok('tug_upload', 'scratch', '-', 'allowed'),
  refuse('tug_upload', 'scratch', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),

  // ---- tug_download -----------------------------------------------------
  ok('tug_download', 'managed', 'workspace', 'allowed'),
  refuse('tug_download', 'managed', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_download', 'scratch', 'scratch', 'allowed'),
  refuse('tug_download', 'scratch', 'scratch', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_download', 'attached', 'workspace', 'allowed', 'present'),
  refuse('tug_download', 'attached', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_download', 'attached', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_download', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),
  refuse('tug_download', 'projectless', '-', '-', '-', 'TARGET_REQUIRED', TARGET_REQUIRED_ALTERNATIVE, 'plugin'),

  // ---- tug_fetch --------------------------------------------------------
  ok('tug_fetch', 'managed', 'workspace', 'allowed'),
  refuse('tug_fetch', 'managed', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_fetch', 'scratch', 'scratch', 'allowed'),
  refuse('tug_fetch', 'scratch', 'scratch', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  ok('tug_fetch', 'attached', 'workspace', 'allowed', 'present'),
  refuse('tug_fetch', 'attached', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  refuse('tug_fetch', 'attached', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_fetch', 'projectless', 'workspace', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),
  refuse('tug_fetch', 'projectless', '-', '-', '-', 'TARGET_REQUIRED', TARGET_REQUIRED_ALTERNATIVE, 'plugin'),

  // ---- tug_gc -----------------------------------------------------------
  ok('tug_gc', 'managed', '-', 'allowed'),
  refuse('tug_gc', 'managed', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_gc', 'attached', '-', 'allowed', '-', 'WORKSPACE_UNKNOWN', ATTACHED_STORE_ALTERNATIVE, 'agent'),
  refuse('tug_gc', 'attached', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'plugin'),
  refuse('tug_gc', 'projectless', '-', '-', '-', 'CONFIG_MISSING', CONFIG_MISSING_ALTERNATIVE, 'plugin'),

  // ---- tug_jobs ---------------------------------------------------------
  ok('tug_jobs', 'managed', '-'),
  ok('tug_jobs', 'attached', '-'),
  ok('tug_jobs', 'projectless', '-'),

  // ---- tug_job_status ---------------------------------------------------
  ok('tug_job_status', 'managed', '-'),
  ok('tug_job_status', 'attached', '-'),
  ok('tug_job_status', 'projectless', '-'),

  // ---- tug_job_cancel ---------------------------------------------------
  ok('tug_job_cancel', 'managed', '-'),
  ok('tug_job_cancel', 'attached', '-'),
  ok('tug_job_cancel', 'projectless', '-'),

  // ---- tug_hosts --------------------------------------------------------
  ok('tug_hosts', 'managed', '-'),
  ok('tug_hosts', 'attached', '-'),
  ok('tug_hosts', 'projectless', '-'),
  ok('tug_hosts', 'scratch', 'scratch'),

  // ---- native overrides -------------------------------------------------
  // They delegate unchanged outside an attached project. In an attached project the six file and
  // shell overrides route to the attachment; every remote operation needs workspace.attach@2.
  ok('read', 'managed', '-'),
  ok('read', 'attached', '-', '-', 'present'),
  refuse('read', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('read', 'projectless', '-'),
  ok('write', 'managed', '-'),
  ok('write', 'attached', '-', '-', 'present'),
  refuse('write', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('write', 'projectless', '-'),
  ok('edit', 'managed', '-'),
  ok('edit', 'attached', '-', '-', 'present'),
  refuse('edit', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('edit', 'projectless', '-'),
  ok('glob', 'managed', '-'),
  ok('glob', 'attached', '-', '-', 'present'),
  refuse('glob', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('glob', 'projectless', '-'),
  ok('grep', 'managed', '-'),
  ok('grep', 'attached', '-', '-', 'present'),
  refuse('grep', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('grep', 'projectless', '-'),
  ok('shell', 'managed', '-'),
  ok('shell', 'attached', '-', '-', 'present'),
  refuse('shell', 'attached', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'plugin'),
  ok('shell', 'projectless', '-'),
  // A patch whose paths are local delegates; a remote patch is refused. The row records the
  // remote verdict because that is the attached deviation a session must know.
  ok('patch', 'managed', '-'),
  refuse('patch', 'attached', '-', '-', '-', 'ROUTE_UNSUPPORTED', ATTACHED_PATCH_ALTERNATIVE, 'route'),
  ok('patch', 'projectless', '-'),

  // ---- attached secondary roots ----------------------------------------
  // A session still sees one tree; these rows describe the same native names when the routed
  // path lives in a registered secondary root. The primary `attached` rows above stay unchanged.
  refuse('tug_sync', 'attached-root', '-', '-', '-', 'WORKSPACE_ATTACHED', WORKSPACE_ATTACHED_SYNC, 'route'),
  ok('tug_run', 'attached-root', 'workspace', 'allowed', 'present'),
  refuse('tug_run', 'attached-root', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('tug_run', 'attached-root', 'workspace', 'not-allowed', '-', 'INVALID_REQUEST', INVALID_HOST_OPERATION_ALTERNATIVE, 'route'),
  refuse('tug_recover', 'attached-root', '-', '-', '-', 'WORKSPACE_ATTACHED', WORKSPACE_ATTACHED_RECOVER, 'route'),
  ok('tug_read', 'attached-root', 'workspace', 'allowed', 'present'),
  refuse('tug_read', 'attached-root', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('tug_read', 'attached-root', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'route'),
  ok('tug_write', 'attached-root', 'workspace', 'allowed', 'present'),
  refuse('tug_write', 'attached-root', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('tug_write', 'attached-root', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'route'),
  refuse('tug_edit', 'attached-root', '-', '-', '-', 'INVALID_REQUEST', 'tug_edit is scratch-only; use the native edit on the attached root', 'route'),
  ok('tug_download', 'attached-root', 'workspace', 'allowed', 'present'),
  refuse('tug_download', 'attached-root', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('tug_download', 'attached-root', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'route'),
  ok('tug_fetch', 'attached-root', 'workspace', 'allowed', 'present'),
  refuse('tug_fetch', 'attached-root', 'workspace', 'allowed', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('tug_fetch', 'attached-root', 'workspace', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'route'),
  refuse('tug_gc', 'attached-root', '-', 'allowed', '-', 'WORKSPACE_UNKNOWN', ATTACHED_STORE_ALTERNATIVE, 'agent'),
  refuse('tug_gc', 'attached-root', '-', 'not-allowed', '-', 'HOST_NOT_ALLOWED', HOST_NOT_ALLOWED_ALTERNATIVE, 'route'),

  ok('read', 'attached-root', '-', '-', 'present'),
  refuse('read', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  ok('write', 'attached-root', '-', '-', 'present'),
  refuse('write', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  ok('edit', 'attached-root', '-', '-', 'present'),
  refuse('edit', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  ok('glob', 'attached-root', '-', '-', 'present'),
  refuse('glob', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  ok('grep', 'attached-root', '-', '-', 'present'),
  refuse('grep', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  ok('shell', 'attached-root', '-', '-', 'present'),
  refuse('shell', 'attached-root', '-', '-', 'missing', 'UNSUPPORTED_CAPABILITY', ATTACHED_CAPABILITY_ALTERNATIVE, 'route'),
  refuse('patch', 'attached-root', '-', '-', '-', 'ROUTE_UNSUPPORTED', ATTACHED_PATCH_ALTERNATIVE, 'route'),
];

export const SURFACE_TOOL_NAMES: readonly SurfaceTool[] = [
  'tug_status',
  'tug_sync',
  'tug_run',
  'tug_recover',
  'tug_read',
  'tug_write',
  'tug_edit',
  'tug_upload',
  'tug_download',
  'tug_fetch',
  'tug_gc',
  'tug_jobs',
  'tug_job_status',
  'tug_job_cancel',
  'tug_hosts',
  'tug_init',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
  'patch',
];

const ROOT_ORDER: readonly SurfaceRootKind[] = ['managed', 'attached', 'scratch', 'projectless', 'attached-root'];
const TARGET_ORDER: readonly SurfaceTarget[] = ['workspace', 'scratch', '-'];
const HOST_ORDER: readonly SurfaceHostAllow[] = ['allowed', 'not-allowed', '-'];
const CAPABILITY_ORDER: readonly SurfaceCapability[] = ['present', 'missing', '-'];

function rowKey(tool: SurfaceTool, context: SurfaceContext): string {
  return [tool, context.rootKind, context.target, context.hostAllow, context.capability].join('\u0000');
}

const ROWS_BY_KEY = new Map<string, SurfaceRow>();
for (const row of SURFACE_ROWS) {
  const key = rowKey(row.tool, row);
  if (ROWS_BY_KEY.has(key)) throw new Error(`duplicate surface row ${key.replaceAll('\u0000', '/')}`);
  ROWS_BY_KEY.set(key, row);
}

/** The one surface decision for a tool in a context. A missing row is a table bug, never a fallback. */
export function evaluateSurface(tool: SurfaceTool, context: SurfaceContext): SurfaceResult {
  const row = ROWS_BY_KEY.get(rowKey(tool, context));
  if (row === undefined) {
    throw new Error(
      `no surface row for ${tool} ${context.rootKind}/${context.target}/${context.hostAllow}/${context.capability}`,
    );
  }
  return row.verdict === 'ok'
    ? { verdict: 'ok' }
    : { verdict: 'refused', code: row.code!, alternative: row.alternative! };
}

function compareRows(left: SurfaceStatusRow, right: SurfaceStatusRow): number {
  return (SURFACE_TOOL_NAMES.indexOf(left.tool) - SURFACE_TOOL_NAMES.indexOf(right.tool))
    || (ROOT_ORDER.indexOf(left.rootKind) - ROOT_ORDER.indexOf(right.rootKind))
    || (TARGET_ORDER.indexOf(left.target) - TARGET_ORDER.indexOf(right.target))
    || (HOST_ORDER.indexOf(left.hostAllow) - HOST_ORDER.indexOf(right.hostAllow))
    || (CAPABILITY_ORDER.indexOf(left.capability) - CAPABILITY_ORDER.indexOf(right.capability));
}

/** The complete, stably sorted list for `tug_status.surface`. */
export function surfaceStatus(): SurfaceStatusRow[] {
  return SURFACE_ROWS
    .map((row): SurfaceStatusRow => ({
      tool: row.tool,
      rootKind: row.rootKind,
      target: row.target,
      hostAllow: row.hostAllow,
      capability: row.capability,
      verdict: row.verdict,
      ...(row.code === undefined ? {} : { code: row.code }),
      ...(row.alternative === undefined ? {} : { alternative: row.alternative }),
    }))
    .sort(compareRows);
}

function surfacePlace(row: SurfaceRow): string {
  const target = row.target === '-' ? '' : `/${row.target}`;
  const capability = row.capability === '-' ? '' : ` (${row.capability})`;
  const host = row.hostAllow === 'not-allowed' ? ' host-not-allowed' : '';
  return `${row.rootKind}${target}${capability}${host}`;
}

/** One static description line per tool, generated from the same rows. */
export function surfaceSummary(tool: SurfaceTool): string {
  const rows = SURFACE_ROWS.filter((row) => row.tool === tool);
  if (rows.length === 0) throw new Error(`no surface rows for ${tool}`);
  const allowed = [...new Set(rows.filter((row) => row.verdict === 'ok').map(surfacePlace))];
  const refused = [...new Set(rows.filter((row) => row.verdict === 'refused').map((row) => row.code!))];
  const parts: string[] = [];
  if (allowed.length > 0) parts.push(`ok ${allowed.join(', ')}`);
  if (refused.length > 0) parts.push(`refused ${refused.join(', ')}`);
  return `Surface: ${parts.join('; ') || 'no context'}.`;
}

export interface AttachedInstructionValues {
  readonly host: string;
  readonly root: string;
  readonly directory: string;
  readonly attachment?: string;
  /** Secondary roots, sorted by name; empty keeps the primary-only instruction unchanged. */
  readonly roots?: ReadonlyArray<{ readonly name: string; readonly root: string }>;
  /** Effective shell argv prefix; absent keeps the historical bash -c text. */
  readonly shellArgv?: readonly string[];
}

/**
 * The session instruction for an attached project. Only the attached root produces one; managed
 * sessions are the default and get no instruction. The surface deviations are generated from the
 * rows so a later slice cannot add a row without this text carrying it.
 */
export function attachedSurfaceInstruction(values: AttachedInstructionValues): string {
  const attachedRows = SURFACE_ROWS.filter((row) => row.rootKind === 'attached');
  const remoteNative = attachedRows
    .filter((row) => row.verdict === 'ok' && isNativeTool(row.tool) && row.tool !== 'patch')
    .map((row) => row.tool);
  const attachedTools = [...new Set(attachedRows
    .filter((row) => row.verdict === 'ok' && row.target === 'workspace')
    .map((row) => row.tool))];
  const refusalCodes = new Map<SurfaceTool, Set<string>>();
  for (const row of attachedRows) {
    if (row.verdict !== 'refused' || row.capability === 'missing') continue;
    const codes = refusalCodes.get(row.tool) ?? new Set<string>();
    codes.add(row.code!);
    refusalCodes.set(row.tool, codes);
  }
  const refusals = [...refusalCodes.entries()]
    .map(([tool, codes]) => `${tool} (${[...codes].join(', ')}${tool === 'patch' ? ' for remote paths' : ''})`);
  const hostCodes = [...new Set(attachedRows
    .filter((row) => row.verdict === 'refused' && row.hostAllow === 'not-allowed')
    .map((row) => row.code!))];
  const capabilityMissing = attachedRows.some((row) => row.capability === 'missing');

  const surface = [
    attachedTools.length > 0 ? `${attachedTools.join(', ')} with target="workspace" use that remote tree` : '',
    refusals.length > 0 ? `refused: ${refusals.join(', ')}` : '',
    hostCodes.length > 0 ? `a host allowlist can refuse an operation (${hostCodes.join(', ')})` : '',
    capabilityMissing ? 'remote attached operations need workspace.attach@2; without it they fail with UNSUPPORTED_CAPABILITY' : '',
  ].filter((part) => part !== '').join('; ');

  const roots = values.roots ?? [];
  const rootText = roots.length === 0
    ? ''
    : ` Secondary roots: ${roots.map((entry) => `${entry.name}=${entry.root} (keys tug:${values.host}/${values.attachment ?? '<attachment>'}@${entry.name}/...)`).join(', ')}.`;
  const shellText = values.shellArgv === undefined
    ? ''
    : ` shell runs as ${values.shellArgv.join(' ')} plus the command.`;
  return `This project is attached: its files live on ${values.host} at ${values.root}. Relative paths and paths under ${values.directory} mean that remote tree for ${remoteNative.join(', ')}, even if a local file exists. Exceptions stay local: .opencode/, opencode.json(c), AGENTS.md and CLAUDE.md in the project root. Any other absolute path is local to the controller host. shell runs remotely in the project; set workdir outside the project to run locally.${shellText}${rootText} One command runs on one host: never mix local and project paths in one command; move files with tug_upload/tug_download. Remote shell has only the declared environment. The remote shell has no PATH unless the project declares env.PATH. No LSP; session undo does not restore remote files. Every result starts with its host. Attached surface: ${surface}.`;
}

function isNativeTool(tool: SurfaceTool): boolean {
  return tool === 'read' || tool === 'write' || tool === 'edit' || tool === 'glob'
    || tool === 'grep' || tool === 'shell' || tool === 'patch';
}

/** A managed session is the default and gets no instruction; only the attached root deviates. */
export function surfaceInstruction(
  rootKind: SurfaceRootKind,
  values: AttachedInstructionValues,
): string | null {
  return rootKind === 'attached' ? attachedSurfaceInstruction(values) : null;
}
