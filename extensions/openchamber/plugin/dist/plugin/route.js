/** The attached-session routing function. It is pure: every fact it needs is an input.
 *
 * The session has exactly one project tree. A path under the project directory D or the remote
 * root R is routed to Tug's attached source; anything else keeps the native local executor. The
 * check is lexical first and only then consults a local realpath, so a symlink alias of D also
 * resolves to the project. There is no fallback and no ambiguity.
 */
import fs from 'node:fs';
import path from 'node:path';
/** Human-edited metadata files that stay local even though their path is under D/R. */
export const METADATA_EXCEPTIONS = [
    '.opencode/**',
    'opencode.json',
    'opencode.jsonc',
    'AGENTS.md',
    'CLAUDE.md',
];
function stripFileScheme(value) {
    return value.startsWith('file://') ? value.slice('file://'.length) : value;
}
function expandHome(value, home) {
    if (value === '~')
        return home ?? value;
    if (value.startsWith('~/'))
        return home === undefined ? value : path.join(home, value.slice(2));
    return value;
}
export function isHomeReference(value) {
    return value === '~' || value.startsWith('~/') || value.startsWith('~user');
}
function normalizeAbsolute(value) {
    const normalized = path.normalize(value);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}
/** Whether `child` is `parent` or lives below it, on whole path components. */
export function isUnder(child, parent) {
    const normalizedChild = normalizeAbsolute(child);
    const normalizedParent = normalizeAbsolute(parent);
    if (normalizedChild === normalizedParent)
        return true;
    const prefix = normalizedParent.endsWith('/') ? normalizedParent : `${normalizedParent}/`;
    return normalizedChild.startsWith(prefix);
}
function relativeTo(child, parent) {
    const relation = path.relative(parent, child);
    return relation === '' ? '.' : relation.split(path.sep).join('/');
}
function longestExistingPrefix(value, realpath) {
    let current = value;
    const remainder = [];
    for (;;) {
        const resolved = realpath(current);
        if (resolved !== null) {
            return {
                resolved: normalizeAbsolute(resolved),
                remainder: remainder.reverse().join('/'),
            };
        }
        const parent = path.dirname(current);
        if (parent === current)
            return null;
        remainder.push(path.basename(current));
        current = parent;
    }
}
function metadataMatch(relative, metadata) {
    if (relative === '.' || relative === '')
        return false;
    for (const entry of metadata) {
        if (entry.endsWith('/**')) {
            const prefix = entry.slice(0, -3);
            if (relative === prefix || relative.startsWith(`${prefix}/`))
                return true;
        }
        else if (relative === entry) {
            return true;
        }
    }
    return false;
}
/** Route one path. `~user` is handed to the native executor unchanged. */
export function routePath(input) {
    const home = input.home ?? process.env.HOME;
    let value = stripFileScheme(input.path);
    if (value.startsWith('~') && !value.startsWith('~/') && value !== '~') {
        return { target: 'local', path: value };
    }
    value = expandHome(value, home);
    const directory = normalizeAbsolute(input.directory);
    const root = normalizeAbsolute(input.root);
    const absolute = normalizeAbsolute(path.isAbsolute(value) ? value : path.join(directory, value));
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
    const realpath = input.realpath ?? ((value) => { try {
        return fs.realpathSync(value);
    }
    catch {
        return null;
    } });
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
export function globStaticPrefix(pattern) {
    let index = 0;
    while (index < pattern.length && !'*?[{'.includes(pattern[index] ?? ''))
        index += 1;
    return pattern.slice(0, index);
}
/** Rewrite an absolute glob pattern when only its static prefix moved (for example R -> D). */
export function rewriteGlobPattern(pattern, staticPrefix, routedPath) {
    const prefix = normalizeAbsolute(staticPrefix);
    const routed = normalizeAbsolute(routedPath);
    if (prefix === routed)
        return pattern;
    const suffix = pattern.slice(staticPrefix.length);
    if (suffix.length === 0) {
        return pattern.endsWith('/') ? `${routed.replace(/\/+$/, '')}/` : routed;
    }
    return `${routed}${suffix.startsWith('/') || routed.endsWith('/') ? '' : '/'}${suffix}`;
}
/** Whether a command mentions a boundary path at a literal word/path boundary. */
export function commandMentions(command, boundary) {
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(`(^|[^A-Za-z0-9_.\\-/])${escaped}($|[\\s"'\`;|&<>)]|/)`);
    return expression.test(command);
}
/** Refuse one command that names both hosts' project trees. */
export function checkMixedCommand(input) {
    const d = normalizeAbsolute(input.directory);
    const r = normalizeAbsolute(input.root);
    if (input.target === 'local') {
        if (commandMentions(input.command, d))
            return d;
        if (commandMentions(input.command, r))
            return r;
    }
    if (input.target === 'remote' && d !== r && commandMentions(input.command, d))
        return d;
    return null;
}
/** Extract the file paths from a patch body. */
export function patchFiles(patch) {
    const files = [];
    for (const line of patch.split('\n')) {
        const add = /^\*\*\* Add File: (.+)$/.exec(line);
        if (add) {
            files.push({ path: add[1].trim(), kind: 'add' });
            continue;
        }
        const update = /^\*\*\* Update File: (.+)$/.exec(line);
        if (update) {
            files.push({ path: update[1].trim(), kind: 'update' });
            continue;
        }
        const remove = /^\*\*\* Delete File: (.+)$/.exec(line);
        if (remove) {
            files.push({ path: remove[1].trim(), kind: 'delete' });
            continue;
        }
        const move = /^\*\*\* Move to: (.+)$/.exec(line);
        if (move && files.length > 0) {
            const last = files[files.length - 1];
            files[files.length - 1] = { ...last, kind: 'move', moveTo: move[1].trim() };
        }
    }
    return files;
}
/** All-local patches stay native; anything touching R is refused for now. */
export function routePatch(patch, input) {
    const files = patchFiles(patch);
    if (files.length === 0)
        return { target: 'local', path: input.directory };
    const routes = files.map((file) => ({ file, route: routePath({ ...input, path: file.path }) }));
    const remote = routes.filter((entry) => entry.route.target === 'remote');
    const local = routes.filter((entry) => entry.route.target === 'local');
    if (remote.length > 0 && local.length > 0) {
        return { target: 'refused', code: 'ROUTE_PATCH_MIXED', message: 'the patch mixes local and attached paths; split the patch per host' };
    }
    if (remote.length > 0) {
        const destructive = files.find((file) => file.kind === 'delete' || file.kind === 'move');
        if (destructive) {
            return { target: 'refused', code: 'ROUTE_UNSUPPORTED', message: `an attached patch cannot ${destructive.kind} files; use the shell`, path: destructive.path };
        }
        return { target: 'refused', code: 'ROUTE_UNSUPPORTED', message: 'attached patches are not supported yet; use edit or write' };
    }
    return { target: 'local', path: input.directory };
}
//# sourceMappingURL=route.js.map