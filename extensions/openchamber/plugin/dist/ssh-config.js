/**
 * Pure parsing for the effective SSH configuration and for SSH target strings.
 *
 * `ssh -G` prints the configuration ssh itself would use, including the known-hosts file lists
 * and any HostName/HostKeyAlias. This module never runs a command or reads a file; the service
 * supplies the output and the home directory.
 */
/** The validated target and its host part (after `user@`), safe as an ssh/ssh-keyscan argument. */
export function parseSshTarget(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255)
        return null;
    if (value.startsWith('-') || !/^[A-Za-z0-9_.@:%[\]-]+$/.test(value))
        return null;
    const at = value.lastIndexOf('@');
    const host = at === -1 ? value : value.slice(at + 1);
    if (host === '' || host.startsWith('-'))
        return null;
    return { target: value, host };
}
/** The spelling ssh-keygen -R and known_hosts use for a host and port. */
export function hostSpecFor(host, port) {
    return port === 22 ? host : `[${host}]:${port}`;
}
/** Space-separated paths; `none` disables the list. Blank and duplicate option lines are ignored. */
function knownHostsPaths(value) {
    if (value === undefined)
        return [];
    return value
        .split(/\s+/)
        .filter(Boolean)
        .filter((entry) => entry.toLowerCase() !== 'none');
}
/**
 * Parse the `key value` lines of `ssh -G`. The first occurrence of an option wins, matching the
 * effective config ssh has already resolved.
 */
export function parseSshConfig(output) {
    const values = new Map();
    for (const raw of output.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === '' || line.startsWith('#'))
            continue;
        const space = line.search(/\s/);
        const key = (space === -1 ? line : line.slice(0, space)).toLowerCase();
        const value = space === -1 ? '' : line.slice(space + 1).trim();
        if (!values.has(key))
            values.set(key, value);
    }
    return {
        hostname: values.get('hostname')?.trim() || null,
        hostkeyalias: values.get('hostkeyalias')?.trim() || null,
        userKnownHostsFiles: knownHostsPaths(values.get('userknownhostsfile')),
        globalKnownHostsFiles: knownHostsPaths(values.get('globalknownhostsfile')),
    };
}
/** A config-derived name is only usable when it cannot become an option or a malformed field. */
function usableSshName(value) {
    return value !== null && value !== '' && !value.startsWith('-') && !/\s/.test(value) ? value : null;
}
/**
 * OpenSSH connects to HostName but looks the host key up under HostKeyAlias. The scan must use the
 * former and every known_hosts check and write the latter, so a pin lands where ssh will find it.
 */
export function sshNames(config, rawHost) {
    const scanHost = usableSshName(config.hostname) ?? rawHost;
    const lookupHost = usableSshName(config.hostkeyalias) ?? scanHost;
    return { scanHost, lookupHost };
}
/** `ssh -G` expands these already; expand a leading `~` and `%d` again for a defensive parser. */
export function expandSshPath(value, home) {
    const expanded = value.replace(/%d/g, home);
    if (expanded === '~')
        return home;
    if (expanded.startsWith('~/'))
        return home + expanded.slice(1);
    return expanded;
}
//# sourceMappingURL=ssh-config.js.map