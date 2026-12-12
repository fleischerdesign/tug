/**
 * Host-key selection and trust matching, shared by the panel and the service.
 *
 * This module is pure: it never scans a host, reads `known_hosts` or writes anything. The service
 * supplies the scanned keys and the fingerprint strings; the helpers decide which key a person is
 * shown and whether a rescan still offers exactly the fingerprint that was displayed.
 */

import crypto from 'node:crypto';

/**
 * The key a person sees for a host: `ssh-ed25519` when it was scanned, the first key otherwise.
 * The panel and the service must both call this so *Trust* pins the key whose fingerprint was shown.
 */
export function preferredHostKey<T extends { readonly type: string }>(keys: readonly T[]): T | null {
  return keys.find((key) => key.type === 'ssh-ed25519') ?? keys[0] ?? null;
}

/** OpenSSH's `SHA256:` fingerprint form for a base64 public-key blob. */
export function hostKeyFingerprint(base64Key: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(Buffer.from(base64Key, 'base64'))
    .digest('base64')
    .replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/** A fingerprint shape the trust route accepts: SHA-256 only, never MD5 or a raw key. */
export function isHostKeyFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value);
}

/** The canonical known_hosts spelling: `host` for 22, `[host]:port` otherwise. */
function canonicalHostSpec(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/**
 * An OpenSSH host pattern: `*` any run, `?` one character, all other characters literal.
 * The two-pointer form has at most one backtrack point, so a hostile pattern cannot make the
 * service backtrack exponentially.
 */
function globMatches(pattern: string, value: string): boolean {
  const needle = pattern.toLowerCase();
  const text = value.toLowerCase();
  let patternIndex = 0;
  let textIndex = 0;
  let starIndex = -1;
  let starTextIndex = 0;
  while (textIndex < text.length) {
    const character = needle[patternIndex];
    if (patternIndex < needle.length && character === '*') {
      starIndex = patternIndex;
      starTextIndex = textIndex;
      patternIndex += 1;
    } else if (patternIndex < needle.length && (character === '?' || character === text[textIndex])) {
      patternIndex += 1;
      textIndex += 1;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      starTextIndex += 1;
      textIndex = starTextIndex;
    } else {
      return false;
    }
  }
  while (patternIndex < needle.length && needle[patternIndex] === '*') patternIndex += 1;
  return patternIndex === needle.length;
}

function decodeBase64(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length > 0 ? decoded : null;
}

/** A plain host field is a comma-separated pattern list; a negated match always wins. */
function plainHostMatches(field: string, candidates: readonly string[]): boolean {
  let matched = false;
  for (const raw of field.split(',')) {
    const pattern = raw.trim();
    if (pattern === '' || pattern === '!') continue; // an empty entry and a lone ! are ignored
    const negated = pattern.startsWith('!');
    const body = negated ? pattern.slice(1) : pattern;
    if (body === '' || !candidates.some((candidate) => globMatches(body, candidate))) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/** `|1|<salt>|<hash>`: HMAC-SHA1 over the host spec; the key blob in the next field stays plain. */
function hashedHostMatches(field: string, candidates: readonly string[]): boolean {
  const parts = field.split('|');
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') return false;
  const salt = decodeBase64(parts[2]!);
  const expected = decodeBase64(parts[3]!);
  if (salt === null || expected === null) return false;
  return candidates.some((candidate) => {
    const digest = crypto.createHmac('sha1', salt).update(candidate).digest();
    return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
  });
}

function matchesHostSpec(field: string, spec: string): boolean {
  const candidates = [...new Set([spec, spec.toLowerCase()])];
  return field.startsWith('|') ? hashedHostMatches(field, candidates) : plainHostMatches(field, candidates);
}

/**
 * CA and revoked markers re-check the bare host when the canonical `[host]:port` form has no
 * entry, so both forms count. Over-matching only refuses more trust, which is safe.
 */
function markerHostMatches(field: string, host: string, port: number): boolean {
  if (matchesHostSpec(field, canonicalHostSpec(host, port))) return true;
  return port !== 22 && matchesHostSpec(field, host);
}

/** A line longer than this is treated as malformed, so no pattern can stall the host matcher. */
const KNOWN_HOSTS_LINE_MAX = 8 * 1024;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

interface KnownHostEntry {
  readonly hostField: string;
  readonly type: string;
  readonly key: string;
}

function knownHostEntry(raw: string): KnownHostEntry | null {
  if (raw.length > KNOWN_HOSTS_LINE_MAX) return null;
  const line = raw.trim();
  if (line === '' || line.startsWith('#')) return null;
  const fields = line.split(/\s+/);
  if (fields.length < 3) return null;
  const hostField = fields[0];
  const type = fields[1];
  const key = fields[2];
  if (!hostField || !type || !key || hostField.startsWith('@') || !KEY_BLOB.test(key)) return null;
  return { hostField, type, key };
}

export interface PinnedHostKey {
  /** The host field of the matching known_hosts line. */
  readonly host: string;
  readonly type: string;
  readonly key: string;
  readonly fingerprint: string;
  /** True when this key was found only through the bare-host fallback on a non-default port. */
  readonly portless: boolean;
}

interface ClassifiedPins {
  readonly canonical: PinnedHostKey[];
  readonly bare: PinnedHostKey[];
}

/**
 * Split ordinary key lines into canonical pins and the bare-host fallback. ssh consults the bare
 * name only when `[host]:port` has no entry, so the fallback never merges with canonical pins.
 */
function classifyPinnedHostKeys(knownHosts: string, host: string, port: number): ClassifiedPins {
  const canonical: PinnedHostKey[] = [];
  const bare: PinnedHostKey[] = [];
  const canonicalSpec = canonicalHostSpec(host, port);
  for (const raw of knownHosts.split(/\r?\n/)) {
    const entry = knownHostEntry(raw);
    if (entry === null) continue;
    const pin = {
      host: entry.hostField,
      type: entry.type,
      key: entry.key,
      fingerprint: hostKeyFingerprint(entry.key),
    };
    if (matchesHostSpec(entry.hostField, canonicalSpec)) {
      canonical.push({ ...pin, portless: false });
    } else if (port !== 22 && matchesHostSpec(entry.hostField, host)) {
      bare.push({ ...pin, portless: true });
    }
  }
  return { canonical, bare };
}

/**
 * The effective pins ssh sees: canonical pins for this port if any exist, otherwise the bare-host
 * pins for a non-default port. A bare pin is never combined with a canonical pin.
 */
export function pinnedHostKeysForHost(knownHosts: string, host: string, port: number): PinnedHostKey[] {
  const { canonical, bare } = classifyPinnedHostKeys(knownHosts, host, port);
  return canonical.length > 0 ? canonical : bare;
}

/**
 * Whether `known_hosts` pins this key for this host and port. Plain entries match with the
 * OpenSSH pattern rules; hashed entries match the HMAC-SHA1 of the host spec. The key blob is
 * readable in both forms, so a line counts only when its host field and its key field agree.
 */
export function knownHostKeyForHost(knownHosts: string, host: string, port: number, key: string): boolean {
  return pinnedHostKeysForHost(knownHosts, host, port).some((entry) => entry.key === key);
}

/** The first pinned key whose blob differs, regardless of type: a changed host key. */
export function changedHostKey(
  pinned: readonly PinnedHostKey[],
  key: string,
): PinnedHostKey | null {
  return pinned.find((entry) => entry.key !== key) ?? null;
}

export interface RevokedHostKey {
  readonly host: string;
  readonly type: string;
  readonly key: string;
}

export interface CertificateAuthority {
  readonly host: string;
  readonly type: string;
  readonly key: string;
}

interface MarkerKey {
  readonly host: string;
  readonly type: string;
  readonly key: string;
}

function markerKey(raw: string, marker: string): MarkerKey | null {
  if (raw.length > KNOWN_HOSTS_LINE_MAX) return null;
  const line = raw.trim();
  if (line === '' || line.startsWith('#')) return null;
  const fields = line.split(/\s+/);
  if (fields.length < 4 || fields[0] !== marker) return null;
  const host = fields[1];
  const type = fields[2];
  const key = fields[3];
  if (!host || !type || !key || !KEY_BLOB.test(key)) return null;
  return { host, type, key };
}

/**
 * A scanned key is revoked when a matching `@revoked` line names its type and blob. The host
 * field is a pattern list (`*` allowed), so one revocation can cover a whole domain.
 */
export function revokedHostKeyForHost(
  knownHosts: string,
  host: string,
  port: number,
  type: string,
  key: string,
): RevokedHostKey | null {
  for (const raw of knownHosts.split(/\r?\n/)) {
    const entry = markerKey(raw, '@revoked');
    if (entry === null || entry.type !== type || entry.key !== key) continue;
    if (markerHostMatches(entry.host, host, port)) return entry;
  }
  return null;
}

/**
 * A matching `@cert-authority` means ssh may accept a certificate this key signs, which Tug
 * cannot verify. The host field uses the same pattern and hashed matching as other lines.
 */
export function certificateAuthorityForHost(
  knownHosts: string,
  host: string,
  port: number,
): CertificateAuthority | null {
  for (const raw of knownHosts.split(/\r?\n/)) {
    const entry = markerKey(raw, '@cert-authority');
    if (entry === null) continue;
    if (markerHostMatches(entry.host, host, port)) return entry;
  }
  return null;
}

export interface HostKeyTrustState {
  readonly known: boolean;
  readonly changed: PinnedHostKey | null;
  readonly revoked: RevokedHostKey | null;
}

export type HostKeyTrustAction =
  | { readonly action: 'revoked'; readonly key: RevokedHostKey }
  | { readonly action: 'known' }
  | { readonly action: 'changed'; readonly key: PinnedHostKey }
  | { readonly action: 'append' };

/**
 * The probe's one decision. A changed key is only reported when the scanned key is neither
 * already pinned nor revoked, so a rekeyed-then-retrusted host does not warn forever.
 */
export function hostKeyTrustState(
  knownHosts: string,
  host: string,
  port: number,
  type: string,
  key: string,
): HostKeyTrustState {
  const pinned = pinnedHostKeysForHost(knownHosts, host, port);
  const known = pinned.some((entry) => entry.key === key);
  const revoked = revokedHostKeyForHost(knownHosts, host, port, type, key);
  // Prefer the same-type pin when reporting the conflict; a host known only through other
  // types reports its first pin, matching the canonical-tier rule in assessHostKeys.
  const sameType = pinned.filter((entry) => entry.type === type);
  const changedPin = changedHostKey(sameType, key)
    ?? (sameType.length === 0 ? changedHostKey(pinned, key) : null);
  return {
    known,
    revoked,
    changed: known || revoked !== null ? null : changedPin,
  };
}

export interface ScannedHostKey {
  readonly type: string;
  readonly key: string;
}

export interface HostKeyAssessment {
  readonly known: PinnedHostKey | null;
  readonly revoked: RevokedHostKey | null;
  readonly changed: PinnedHostKey | null;
}

/**
 * Map an ssh host-key algorithm name to the known_hosts key type it presents: certificate
 * variants present their plain type, and the rsa-sha2 names present `ssh-rsa`.
 */
function hostKeyTypeForAlgorithm(algorithm: string): string {
  const base = algorithm.replace(/@openssh\.com$/, '').replace(/-cert-v01$|-cert$/, '');
  return base === 'rsa-sha2-512' || base === 'rsa-sha2-256' ? 'ssh-rsa' : base;
}

/**
 * The known_hosts key types in the order ssh would negotiate them, from a `HostKeyAlgorithms`
 * list as reported by `ssh -G`. Duplicates collapse to their first occurrence.
 */
export function hostKeyTypePreference(algorithms: readonly string[]): string[] {
  const preference: string[] = [];
  for (const algorithm of algorithms) {
    const type = hostKeyTypeForAlgorithm(algorithm.trim());
    if (type !== '' && !preference.includes(type)) preference.push(type);
  }
  return preference;
}

/** OpenSSH's default plain-key ranking, used when no configured preference is known. */
function defaultHostKeyRank(type: string): number {
  switch (hostKeyTypeForAlgorithm(type)) {
    case 'ssh-ed25519': return 0;
    case 'ecdsa-sha2-nistp256': return 1;
    case 'ecdsa-sha2-nistp384': return 2;
    case 'ecdsa-sha2-nistp521': return 3;
    case 'ssh-rsa': return 4;
    default: return 5;
  }
}

/**
 * The scanned keys in the order ssh would consider them: the configured preference when one is
 * known (types ssh would not negotiate drop out), otherwise the default ranking, stable within
 * a rank. A preference that excludes every scanned type falls back to the default ranking.
 */
function candidateKeysInOrder(
  scanned: readonly ScannedHostKey[],
  preference: readonly string[],
): ScannedHostKey[] {
  const indexed = scanned.map((key, index) => ({ key, index }));
  if (preference.length > 0) {
    const rank = new Map(preference.map((type, position) => [type, position] as const));
    const configured = indexed
      .filter(({ key }) => rank.has(hostKeyTypeForAlgorithm(key.type)))
      .sort((a, b) => rank.get(hostKeyTypeForAlgorithm(a.key.type))! - rank.get(hostKeyTypeForAlgorithm(b.key.type))! || a.index - b.index);
    if (configured.length > 0) return configured.map(({ key }) => key);
  }
  return indexed
    .sort((a, b) => defaultHostKeyRank(a.key.type) - defaultHostKeyRank(b.key.type) || a.index - b.index)
    .map(({ key }) => key);
}

/**
 * Assess the scanned keys the way ssh decides, verified against a live sshd on a non-default
 * port (OpenSSH 10.6p2): candidates are considered in negotiation preference order. In the
 * canonical tier the first candidate whose type is pinned decides — an exact pin is known, a
 * different pin of that type is changed, even when a later type is pinned exactly. When no
 * candidate type is pinned but the canonical tier is non-empty, the host is known through other
 * types and the first candidate is changed. The bare-host fallback decides on the first
 * candidate alone: an exact bare pin is known; anything else is reported changed (portless),
 * where ssh itself only says the host is unknown — refusing more is deliberate.
 */
export function assessHostKeys(
  knownHosts: string,
  host: string,
  port: number,
  scanned: readonly ScannedHostKey[],
  preference: readonly string[] = [],
): HostKeyAssessment {
  let revoked: RevokedHostKey | null = null;
  for (const key of scanned) {
    revoked = revokedHostKeyForHost(knownHosts, host, port, key.type, key.key);
    if (revoked !== null) break;
  }
  const candidates = candidateKeysInOrder(scanned, preference);
  if (candidates.length === 0) return { known: null, revoked, changed: null };
  const { canonical, bare } = classifyPinnedHostKeys(knownHosts, host, port);
  const canonicalTier = canonical.length > 0;
  const tier = canonicalTier ? canonical : bare;
  let known: PinnedHostKey | null = null;
  let changed: PinnedHostKey | null = null;
  if (canonicalTier) {
    for (const candidate of candidates) {
      const pinsOfType = tier.filter((entry) => entry.type === candidate.type);
      if (pinsOfType.length === 0) continue;
      known = pinsOfType.find((entry) => entry.key === candidate.key) ?? null;
      changed = known === null ? pinsOfType[0]! : null;
      break;
    }
    if (known === null && changed === null) changed = tier[0]!;
  } else {
    const first = candidates[0]!;
    known = tier.find((entry) => entry.type === first.type && entry.key === first.key) ?? null;
    if (known === null && tier.length > 0) {
      changed = tier.find((entry) => entry.type === first.type) ?? tier[0]!;
    }
  }
  return { known, revoked, changed: revoked === null ? changed : null };
}

/** The trust route's branch order: revoked wins, then an exact pin, then a changed key. */
export function hostKeyTrustAction(
  knownHosts: string,
  host: string,
  port: number,
  type: string,
  key: string,
): HostKeyTrustAction {
  const state = hostKeyTrustState(knownHosts, host, port, type, key);
  if (state.revoked !== null) return { action: 'revoked', key: state.revoked };
  if (state.known) return { action: 'known' };
  if (state.changed !== null) return { action: 'changed', key: state.changed };
  return { action: 'append' };
}

/**
 * A line safe to append to known_hosts: the validated lookup host spec, a key type ssh can use
 * as a host key, and the scanned base64 blob. The scanned line's own host field is never used.
 */
export function formatKnownHostsLine(hostSpec: string, type: string, key: string): string | null {
  if (hostSpec === '' || hostSpec.startsWith('-') || /[\s,!]/.test(hostSpec)) return null;
  if (!/^ssh-|^ecdsa-/.test(type) || !KEY_BLOB.test(key)) return null;
  return `${hostSpec} ${type} ${key}`;
}

export interface FingerprintedKey<T> {
  readonly key: T;
  readonly fingerprint: string;
}

export type HostKeyMatch<T> =
  | { readonly ok: true; readonly key: T; readonly fingerprint: string }
  | { readonly ok: false; readonly error: string };

/**
 * The service-side trust gate. The fresh scan must still offer the fingerprint the user saw;
 * otherwise a changed host, a stale panel or a substituted key could pin something never shown.
 */
export function matchHostKeyFingerprint<T>(
  scanned: readonly FingerprintedKey<T>[],
  expectedFingerprint: string,
): HostKeyMatch<T> {
  for (const entry of scanned) {
    if (entry.fingerprint === expectedFingerprint) {
      return { ok: true, key: entry.key, fingerprint: entry.fingerprint };
    }
  }
  return {
    ok: false,
    error: `the host did not offer the SHA-256 fingerprint that was shown (${expectedFingerprint}); run Check again and compare the host key`,
  };
}
