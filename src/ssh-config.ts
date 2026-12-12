/**
 * Pure parsing for the effective SSH configuration and for SSH target strings.
 *
 * `ssh -G` prints the configuration ssh itself would use, including the known-hosts file lists
 * and any HostName/HostKeyAlias. This module never runs a command or reads a file; the service
 * supplies the output and the home directory.
 */

export interface SshTarget {
  readonly target: string;
  readonly host: string;
}

/** The validated target and its host part (after `user@`), safe as an ssh/ssh-keyscan argument. */
export function parseSshTarget(value: unknown): SshTarget | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
  if (value.startsWith('-') || !/^[A-Za-z0-9_.@:%[\]-]+$/.test(value)) return null;
  const at = value.lastIndexOf('@');
  const host = at === -1 ? value : value.slice(at + 1);
  if (host === '' || host.startsWith('-')) return null;
  return { target: value, host };
}

/** The spelling ssh-keygen -R and known_hosts use for a host and port. */
export function hostSpecFor(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

export interface SshConfig {
  readonly hostname: string | null;
  readonly hostkeyalias: string | null;
  readonly userKnownHostsFiles: string[];
  readonly globalKnownHostsFiles: string[];
  readonly knownHostsCommand: string | null;
  readonly proxyJump: string | null;
  readonly proxyCommand: string | null;
  /** The `HostKeyAlgorithms` list, in ssh's preference order; empty when ssh -G did not report it. */
  readonly hostKeyAlgorithms: string[];
}

/** A config value where `none` and empty both mean "not set". */
function optionalOption(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' || trimmed.toLowerCase() === 'none' ? null : trimmed;
}

/** Space-separated paths; `none` disables the list. Blank and duplicate option lines are ignored. */
function knownHostsPaths(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(/\s+/)
    .filter(Boolean)
    .filter((entry) => entry.toLowerCase() !== 'none');
}

/**
 * Parse the `key value` lines of `ssh -G`. The first occurrence of an option wins, matching the
 * effective config ssh has already resolved.
 */
export function parseSshConfig(output: string): SshConfig {
  const values = new Map<string, string>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const space = line.search(/\s/);
    const key = (space === -1 ? line : line.slice(0, space)).toLowerCase();
    const value = space === -1 ? '' : line.slice(space + 1).trim();
    if (!values.has(key)) values.set(key, value);
  }
  return {
    hostname: values.get('hostname')?.trim() || null,
    hostkeyalias: values.get('hostkeyalias')?.trim() || null,
    userKnownHostsFiles: knownHostsPaths(values.get('userknownhostsfile')),
    globalKnownHostsFiles: knownHostsPaths(values.get('globalknownhostsfile')),
    knownHostsCommand: optionalOption(values.get('knownhostscommand')),
    proxyJump: optionalOption(values.get('proxyjump')),
    proxyCommand: optionalOption(values.get('proxycommand')),
    hostKeyAlgorithms: (values.get('hostkeyalgorithms') ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  };
}

/** Characters OpenSSH refuses in a known_hosts host field. */
const UNUSABLE_SSH_NAME = new Set(['@', '?', '*', '#', '|', "'", '"', '`', ',', '!']);

/** A config-derived name is only usable when it cannot become an option or a malformed field. */
function usableSshName(value: string | null): string | null {
  if (value === null || value === '' || value.startsWith('-') || /\s/.test(value)) return null;
  for (const character of value) {
    if (UNUSABLE_SSH_NAME.has(character)) return null;
  }
  return value;
}

export interface SshNames {
  /** The name ssh-keyscan resolves and connects to: HostName, else the raw host. */
  readonly scanHost: string;
  /** The name known_hosts matches and stores: HostKeyAlias, else the scan host. */
  readonly lookupHost: string;
  /** The known_hosts spelling for ssh-keygen -R; a HostKeyAlias is stored without a port. */
  readonly hostSpec: string;
  /** A configured name ssh still uses but Tug cannot safely match or write. */
  readonly problem: string | null;
}

/**
 * OpenSSH connects to HostName but looks the host key up under HostKeyAlias. The scan must use the
 * former and every known_hosts check and write the latter, so a pin lands where ssh will find it.
 * A HostKeyAlias is stored bare even when the connection uses a non-default port.
 */
export function sshNames(config: SshConfig, rawHost: string, port: number): SshNames {
  const scanHost = usableSshName(config.hostname) ?? rawHost;
  const alias = usableSshName(config.hostkeyalias);
  const lookupHost = alias ?? scanHost;
  const problems: string[] = [];
  if (config.hostname !== null && usableSshName(config.hostname) === null) {
    problems.push(`HostName ${JSON.stringify(config.hostname)}`);
  }
  if (config.hostkeyalias !== null && alias === null) {
    problems.push(`HostKeyAlias ${JSON.stringify(config.hostkeyalias)}`);
  }
  const problem = problems.length === 0
    ? null
    : problems.length === 1
      ? `${problems[0]} is not a usable SSH host name`
      : `${problems.join(' and ')} are not usable SSH host names`;
  return {
    scanHost,
    lookupHost,
    hostSpec: alias ?? hostSpecFor(scanHost, port),
    problem,
  };
}

/** A literal known_hosts host field ssh-keygen -R can remove safely inside single quotes. */
export function removalSpecForHostField(hostField: string): string | null {
  if (hostField === '' || hostField.startsWith('|') || /[\s*?!,'"`]/.test(hostField)) return null;
  return hostField;
}

/** `ssh -G` expands these already; expand a leading `~` and `%d` again for a defensive parser. */
export function expandSshPath(value: string, home: string): string {
  const expanded = value.replace(/%d/g, home);
  if (expanded === '~') return home;
  if (expanded.startsWith('~/')) return home + expanded.slice(1);
  return expanded;
}
