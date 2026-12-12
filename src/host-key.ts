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

/** The host specs OpenSSH may store for this connection; port 22 also accepts its bracketed form. */
function hostCandidates(host: string, port: number): string[] {
  const specs = port === 22 ? [host, `[${host}]:22`] : [`[${host}]:${port}`];
  const candidates = new Set<string>();
  for (const spec of specs) {
    candidates.add(spec);
    candidates.add(spec.toLowerCase());
  }
  return [...candidates];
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
  const patterns = field.split(',').map((pattern) => pattern.trim());
  if (patterns.some((pattern) => pattern === '' || pattern === '!')) return false;
  let matched = false;
  for (const pattern of patterns) {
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

function hostFieldMatches(field: string, host: string, port: number): boolean {
  const candidates = hostCandidates(host, port);
  return field.startsWith('|') ? hashedHostMatches(field, candidates) : plainHostMatches(field, candidates);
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
  readonly type: string;
  readonly key: string;
  readonly fingerprint: string;
}

/** The keys `known_hosts` pins for this host and port; matching covers plain and hashed hosts. */
export function pinnedHostKeysForHost(knownHosts: string, host: string, port: number): PinnedHostKey[] {
  const pinned: PinnedHostKey[] = [];
  for (const raw of knownHosts.split(/\r?\n/)) {
    const entry = knownHostEntry(raw);
    if (entry === null || !hostFieldMatches(entry.hostField, host, port)) continue;
    pinned.push({ type: entry.type, key: entry.key, fingerprint: hostKeyFingerprint(entry.key) });
  }
  return pinned;
}

/**
 * Whether `known_hosts` pins this key for this host and port. Plain entries match with the
 * OpenSSH pattern rules; hashed entries match the HMAC-SHA1 of the host spec. The key blob is
 * readable in both forms, so a line counts only when its host field and its key field agree.
 */
export function knownHostKeyForHost(knownHosts: string, host: string, port: number, key: string): boolean {
  return pinnedHostKeysForHost(knownHosts, host, port).some((entry) => entry.key === key);
}

/** The first pinned key of the same type with a different blob: a changed host key. */
export function changedHostKey(
  pinned: readonly PinnedHostKey[],
  type: string,
  key: string,
): PinnedHostKey | null {
  return pinned.find((entry) => entry.type === type && entry.key !== key) ?? null;
}

export interface RevokedHostKey {
  readonly host: string;
  readonly type: string;
  readonly key: string;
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
    if (raw.length > KNOWN_HOSTS_LINE_MAX) continue;
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 4 || fields[0] !== '@revoked') continue;
    const hostField = fields[1];
    const revokedType = fields[2];
    const revokedKey = fields[3];
    if (!hostField || !revokedType || !revokedKey || !KEY_BLOB.test(revokedKey)) continue;
    if (revokedType !== type || revokedKey !== key) continue;
    if (hostFieldMatches(hostField, host, port)) {
      return { host: hostField, type: revokedType, key: revokedKey };
    }
  }
  return null;
}

export interface HostKeyTrustState {
  readonly known: boolean;
  readonly changed: PinnedHostKey | null;
  readonly revoked: RevokedHostKey | null;
}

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
  const known = pinned.some((entry) => entry.type === type && entry.key === key);
  const revoked = revokedHostKeyForHost(knownHosts, host, port, type, key);
  return {
    known,
    revoked,
    changed: known || revoked !== null ? null : changedHostKey(pinned, type, key),
  };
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
