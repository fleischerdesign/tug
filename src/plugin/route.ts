/** The attached-session routing function. It is pure: every fact it needs is an input.
 *
 * The session has exactly one project tree. A path under the project directory D or the remote
 * root R is routed to Tug's attached source; anything else keeps the native local executor. The
 * check is lexical first and only then consults a local realpath, so a symlink alias of D also
 * resolves to the project. There is no fallback and no ambiguity.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Human-edited metadata files that stay local even though their path is under D/R. */
export const METADATA_EXCEPTIONS: readonly string[] = [
  '.opencode/**',
  'opencode.json',
  'opencode.jsonc',
  'AGENTS.md',
  'CLAUDE.md',
];

export interface RouteInput {
  /** The path as the model wrote it. */
  readonly path: string;
  /** The local project directory D. */
  readonly directory: string;
  /** The remote attached primary root R. */
  readonly root: string;
  /** Named secondary roots of the same attachment, by root name. */
  readonly roots?: Readonly<Record<string, string>>;
  /** The local HOME used for `~` expansion. */
  readonly home?: string;
  /** Returns the local realpath of an existing path, or null. Injected for purity. */
  readonly realpath?: (value: string) => string | null;
  /** Metadata exceptions; fixed by default. */
  readonly metadata?: readonly string[];
}

export type RouteResult =
  | { readonly target: 'remote'; readonly relative: string; readonly path: string; readonly root?: string }
  | { readonly target: 'local'; readonly path: string };

type FileUrl =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'external' }
  | null;

/**
 * Convert a local `file:` URL to a filesystem path. Only the empty host and `localhost` name the
 * local machine; any other host is a network spelling and stays with the native executor
 * unmodified. Percent escapes are decoded by `fileURLToPath`.
 */
function fileUrl(value: string): FileUrl {
  if (!value.startsWith('file:')) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;
  if (url.hostname !== '' && url.hostname !== 'localhost') return { kind: 'external' };
  try {
    return { kind: 'path', path: fileURLToPath(url) };
  } catch {
    return { kind: 'external' };
  }
}

function expandHome(value: string, home: string | undefined): string {
  if (value === '~') return home ?? value;
  if (value.startsWith('~/')) return home === undefined ? value : path.join(home, value.slice(2));
  return value;
}

export function isHomeReference(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~user');
}

function normalizeAbsolute(value: string): string {
  const normalized = path.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** Whether `child` is `parent` or lives below it, on whole path components. */
export function isUnder(child: string, parent: string): boolean {
  const normalizedChild = normalizeAbsolute(child);
  const normalizedParent = normalizeAbsolute(parent);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith('/') ? normalizedParent : `${normalizedParent}/`;
  return normalizedChild.startsWith(prefix);
}

function relativeTo(child: string, parent: string): string {
  const relation = path.relative(parent, child);
  return relation === '' ? '.' : relation.split(path.sep).join('/');
}

function longestExistingPrefix(value: string, realpath: (value: string) => string | null): { resolved: string; remainder: string } | null {
  let current = value;
  const remainder: string[] = [];
  for (;;) {
    const resolved = realpath(current);
    if (resolved !== null) {
      return {
        resolved: normalizeAbsolute(resolved),
        remainder: remainder.reverse().join('/'),
      };
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    remainder.push(path.basename(current));
    current = parent;
  }
}

function metadataMatch(relative: string, metadata: readonly string[]): boolean {
  if (relative === '.' || relative === '') return false;
  for (const entry of metadata) {
    if (entry.endsWith('/**')) {
      const prefix = entry.slice(0, -3);
      if (relative === prefix || relative.startsWith(`${prefix}/`)) return true;
    } else if (relative === entry) {
      return true;
    }
  }
  return false;
}

/** Route one path. `~user` is handed to the native executor unchanged. */
export function routePath(input: RouteInput): RouteResult {
  const home = input.home ?? process.env.HOME;
  const url = fileUrl(input.path);
  if (url?.kind === 'external') return { target: 'local', path: input.path };
  let value = url?.kind === 'path' ? url.path : input.path;
  if (value.startsWith('~') && !value.startsWith('~/') && value !== '~') {
    return { target: 'local', path: value };
  }
  value = expandHome(value, home);
  const directory = normalizeAbsolute(input.directory);
  const root = normalizeAbsolute(expandHome(input.root, home));
  const absolute = normalizeAbsolute(path.isAbsolute(value) ? value : path.join(directory, value));
  // Overlap is refused at registration, so one named root owns this path; the primary root keeps
  // the 0.19 spelling and its byte-identical permission keys.
  for (const [rootName, rootPath] of Object.entries(input.roots ?? {})) {
    const secondary = normalizeAbsolute(expandHome(rootPath, home));
    if (isUnder(absolute, secondary)) {
      const relative = relativeTo(absolute, secondary);
      if (metadataMatch(relative, input.metadata ?? METADATA_EXCEPTIONS)) {
        return { target: 'local', path: path.join(directory, relative) };
      }
      return { target: 'remote', root: rootName, relative, path: absolute };
    }
  }
  if (isUnder(absolute, root) || isUnder(absolute, directory)) {
    const relative = isUnder(absolute, root) ? relativeTo(absolute, root) : relativeTo(absolute, directory);
    if (metadataMatch(relative, input.metadata ?? METADATA_EXCEPTIONS)) {
      return { target: 'local', path: path.join(directory, relative) };
    }
    return {
      target: 'remote',
      relative,
      path: isUnder(absolute, root) ? absolute : path.join(root, relative),
    };
  }
  const realpath = input.realpath ?? ((value: string) => { try { return fs.realpathSync(value); } catch { return null; } });
  if (realpath !== undefined) {
    const directoryReal = realpath(directory);
    if (directoryReal !== null) {
      const prefix = longestExistingPrefix(absolute, realpath);
      if (prefix !== null && isUnder(prefix.resolved, normalizeAbsolute(directoryReal))) {
        const localRelative = relativeTo(prefix.resolved, normalizeAbsolute(directoryReal));
        const resolvedRelative = prefix.remainder === ''
          ? localRelative
          : localRelative === '.'
            ? prefix.remainder
            : `${localRelative}/${prefix.remainder}`;
        if (metadataMatch(resolvedRelative, input.metadata ?? METADATA_EXCEPTIONS)) {
          return { target: 'local', path: path.join(directory, resolvedRelative) };
        }
        return { target: 'remote', relative: relativeTo(path.join(root, resolvedRelative), root), path: absolute };
      }
    }
  }
  return { target: 'local', path: absolute };
}

/** The static prefix of a glob pattern, up to its first wildcard. */
export function globStaticPrefix(pattern: string): string {
  let index = 0;
  while (index < pattern.length && !'*?[{'.includes(pattern[index] ?? '')) index += 1;
  return pattern.slice(0, index);
}

/** Rewrite an absolute glob pattern when only its static prefix moved (for example R -> D). */
export function rewriteGlobPattern(pattern: string, staticPrefix: string, routedPath: string): string {
  const prefix = normalizeAbsolute(staticPrefix);
  const routed = normalizeAbsolute(routedPath);
  if (prefix === routed) return pattern;
  const suffix = pattern.slice(staticPrefix.length);
  if (suffix.length === 0) {
    return pattern.endsWith('/') ? `${routed.replace(/\/+$/, '')}/` : routed;
  }
  return `${routed}${suffix.startsWith('/') || routed.endsWith('/') ? '' : '/'}${suffix}`;
}

/** Normalize repeated and `.` path separators for the lexical accident guard only. */
function normalizeCommandSeparators(command: string): string {
  return command
    .replace(/\/\.(?=\/|$)/g, '')
    .replace(/\/{2,}/g, '/');
}

/**
 * Whether a command mentions a boundary path at a literal word/path boundary.
 *
 * This is a best-effort accident guard, not a sandbox: `//` and `/./` are normalized, but `~`,
 * `$HOME` and `$PWD` are not expanded because they name the executing host's home or cwd, not the
 * controller's.
 */
export function commandMentions(command: string, boundary: string): boolean {
  const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(`(^|[^A-Za-z0-9_.\\-/])${escaped}($|[\\s"'\`;|&<>)]|/)`);
  return expression.test(normalizeCommandSeparators(command));
}

export interface MultiHostCheckInput {
  readonly command: string;
  readonly directory: string;
  readonly root: string;
  readonly target: 'local' | 'remote';
}

/** Refuse one command that names both hosts' project trees. */
export function checkMixedCommand(input: MultiHostCheckInput): string | null {
  const d = normalizeAbsolute(input.directory);
  const r = normalizeAbsolute(input.root);
  if (input.target === 'local') {
    if (commandMentions(input.command, d)) return d;
    if (commandMentions(input.command, r)) return r;
  }
  if (input.target === 'remote' && d !== r && commandMentions(input.command, d)) return d;
  return null;
}

export interface PatchFile {
  readonly path: string;
  readonly kind: 'add' | 'update' | 'delete' | 'move';
  readonly moveTo?: string;
}

/** Extract the file paths from a patch body. */
export function patchFiles(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  for (const line of patch.split('\n')) {
    const add = /^\*\*\* Add File: (.+)$/.exec(line);
    if (add) { files.push({ path: add[1]!.trim(), kind: 'add' }); continue; }
    const update = /^\*\*\* Update File: (.+)$/.exec(line);
    if (update) { files.push({ path: update[1]!.trim(), kind: 'update' }); continue; }
    const remove = /^\*\*\* Delete File: (.+)$/.exec(line);
    if (remove) { files.push({ path: remove[1]!.trim(), kind: 'delete' }); continue; }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && files.length > 0) {
      const last = files[files.length - 1]!;
      files[files.length - 1] = { ...last, kind: 'move', moveTo: move[1]!.trim() };
    }
  }
  return files;
}

/** All-local patches stay native; anything touching R is refused for now. */
export function routePatch(patch: string, input: Omit<RouteInput, 'path'>): RouteResult | { readonly target: 'refused'; readonly code: 'ROUTE_PATCH_MIXED' | 'ROUTE_UNSUPPORTED'; readonly message: string; readonly path?: string } {
  const files = patchFiles(patch);
  if (files.length === 0) return { target: 'local', path: input.directory };
  const routes = files.flatMap((file) => {
    const entries = [{ file, path: file.path, route: routePath({ ...input, path: file.path }) }];
    if (file.moveTo !== undefined) {
      entries.push({ file, path: file.moveTo, route: routePath({ ...input, path: file.moveTo }) });
    }
    return entries;
  });
  const remote = routes.filter((entry) => entry.route.target === 'remote');
  const local = routes.filter((entry) => entry.route.target === 'local');
  if (remote.length > 0 && local.length > 0) {
    return { target: 'refused', code: 'ROUTE_PATCH_MIXED', message: 'the patch mixes local and attached paths; split the patch per host' };
  }
  if (remote.length > 0) {
    const destructive = routes.find((entry) => entry.file.kind === 'delete' || entry.file.kind === 'move');
    if (destructive) {
      return { target: 'refused', code: 'ROUTE_UNSUPPORTED', message: `an attached patch cannot ${destructive.file.kind} files; use the shell`, path: destructive.path };
    }
    return { target: 'refused', code: 'ROUTE_UNSUPPORTED', message: 'attached patches are not supported yet; use edit or write' };
  }
  return { target: 'local', path: input.directory };
}


