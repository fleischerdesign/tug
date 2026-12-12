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

/** An OpenSSH host pattern: `*` any run, `?` one character, all other characters literal. */
function globMatches(pattern: string, value: string): boolean {
  let source = '^';
  for (const character of pattern) {
    if (character === '*') source += '.*';
    else if (character === '?') source += '.';
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`, 'i').test(value);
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

/**
 * Whether `known_hosts` pins this key for this host and port. Plain entries match with the
 * OpenSSH pattern rules; hashed entries match the HMAC-SHA1 of the host spec. The key blob is
 * readable in both forms, so a line counts only when its host field and its key field agree.
 */
export function knownHostKeyForHost(knownHosts: string, host: string, port: number, key: string): boolean {
  for (const raw of knownHosts.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;
    const hostField = fields[0];
    const keyBlob = fields[2];
    if (!hostField || !keyBlob || hostField.startsWith('@')) continue;
    if (keyBlob !== key) continue;
    if (hostFieldMatches(hostField, host, port)) return true;
  }
  return false;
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
