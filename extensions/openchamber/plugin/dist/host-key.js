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
export function preferredHostKey(keys) {
    return keys.find((key) => key.type === 'ssh-ed25519') ?? keys[0] ?? null;
}
/** OpenSSH's `SHA256:` fingerprint form for a base64 public-key blob. */
export function hostKeyFingerprint(base64Key) {
    const digest = crypto
        .createHash('sha256')
        .update(Buffer.from(base64Key, 'base64'))
        .digest('base64')
        .replace(/=+$/, '');
    return `SHA256:${digest}`;
}
/** A fingerprint shape the trust route accepts: SHA-256 only, never MD5 or a raw key. */
export function isHostKeyFingerprint(value) {
    return typeof value === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value);
}
/**
 * The host specs a line may match. A default port stays bare. On a non-default port OpenSSH also
 * checks a bare host pin for ordinary key lines, but not for CA or revoked markers.
 */
function hostCandidates(host, port, includeBare) {
    const spec = port === 22 ? host : `[${host}]:${port}`;
    const specs = includeBare && port !== 22 ? [spec, host] : [spec];
    const candidates = new Set();
    for (const candidate of specs) {
        candidates.add(candidate);
        candidates.add(candidate.toLowerCase());
    }
    return [...candidates];
}
/**
 * An OpenSSH host pattern: `*` any run, `?` one character, all other characters literal.
 * The two-pointer form has at most one backtrack point, so a hostile pattern cannot make the
 * service backtrack exponentially.
 */
function globMatches(pattern, value) {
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
        }
        else if (patternIndex < needle.length && (character === '?' || character === text[textIndex])) {
            patternIndex += 1;
            textIndex += 1;
        }
        else if (starIndex !== -1) {
            patternIndex = starIndex + 1;
            starTextIndex += 1;
            textIndex = starTextIndex;
        }
        else {
            return false;
        }
    }
    while (patternIndex < needle.length && needle[patternIndex] === '*')
        patternIndex += 1;
    return patternIndex === needle.length;
}
function decodeBase64(value) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value))
        return null;
    const decoded = Buffer.from(value, 'base64');
    return decoded.length > 0 ? decoded : null;
}
/** A plain host field is a comma-separated pattern list; a negated match always wins. */
function plainHostMatches(field, candidates) {
    let matched = false;
    for (const raw of field.split(',')) {
        const pattern = raw.trim();
        if (pattern === '' || pattern === '!')
            continue; // an empty entry and a lone ! are ignored
        const negated = pattern.startsWith('!');
        const body = negated ? pattern.slice(1) : pattern;
        if (body === '' || !candidates.some((candidate) => globMatches(body, candidate)))
            continue;
        if (negated)
            return false;
        matched = true;
    }
    return matched;
}
/** `|1|<salt>|<hash>`: HMAC-SHA1 over the host spec; the key blob in the next field stays plain. */
function hashedHostMatches(field, candidates) {
    const parts = field.split('|');
    if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1')
        return false;
    const salt = decodeBase64(parts[2]);
    const expected = decodeBase64(parts[3]);
    if (salt === null || expected === null)
        return false;
    return candidates.some((candidate) => {
        const digest = crypto.createHmac('sha1', salt).update(candidate).digest();
        return digest.length === expected.length && crypto.timingSafeEqual(digest, expected);
    });
}
function hostFieldMatches(field, host, port, includeBare) {
    const candidates = hostCandidates(host, port, includeBare);
    return field.startsWith('|') ? hashedHostMatches(field, candidates) : plainHostMatches(field, candidates);
}
/** A line longer than this is treated as malformed, so no pattern can stall the host matcher. */
const KNOWN_HOSTS_LINE_MAX = 8 * 1024;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;
function knownHostEntry(raw) {
    if (raw.length > KNOWN_HOSTS_LINE_MAX)
        return null;
    const line = raw.trim();
    if (line === '' || line.startsWith('#'))
        return null;
    const fields = line.split(/\s+/);
    if (fields.length < 3)
        return null;
    const hostField = fields[0];
    const type = fields[1];
    const key = fields[2];
    if (!hostField || !type || !key || hostField.startsWith('@') || !KEY_BLOB.test(key))
        return null;
    return { hostField, type, key };
}
/** The keys `known_hosts` pins for this host and port; matching covers plain and hashed hosts. */
export function pinnedHostKeysForHost(knownHosts, host, port) {
    const pinned = [];
    for (const raw of knownHosts.split(/\r?\n/)) {
        const entry = knownHostEntry(raw);
        if (entry === null || !hostFieldMatches(entry.hostField, host, port, true))
            continue;
        pinned.push({
            host: entry.hostField,
            type: entry.type,
            key: entry.key,
            fingerprint: hostKeyFingerprint(entry.key),
        });
    }
    return pinned;
}
/**
 * Whether `known_hosts` pins this key for this host and port. Plain entries match with the
 * OpenSSH pattern rules; hashed entries match the HMAC-SHA1 of the host spec. The key blob is
 * readable in both forms, so a line counts only when its host field and its key field agree.
 */
export function knownHostKeyForHost(knownHosts, host, port, key) {
    return pinnedHostKeysForHost(knownHosts, host, port).some((entry) => entry.key === key);
}
/** The first pinned key whose blob differs, regardless of type: a changed host key. */
export function changedHostKey(pinned, key) {
    return pinned.find((entry) => entry.key !== key) ?? null;
}
function markerKey(raw, marker) {
    if (raw.length > KNOWN_HOSTS_LINE_MAX)
        return null;
    const line = raw.trim();
    if (line === '' || line.startsWith('#'))
        return null;
    const fields = line.split(/\s+/);
    if (fields.length < 4 || fields[0] !== marker)
        return null;
    const host = fields[1];
    const type = fields[2];
    const key = fields[3];
    if (!host || !type || !key || !KEY_BLOB.test(key))
        return null;
    return { host, type, key };
}
/**
 * A scanned key is revoked when a matching `@revoked` line names its type and blob. The host
 * field is a pattern list (`*` allowed), so one revocation can cover a whole domain.
 */
export function revokedHostKeyForHost(knownHosts, host, port, type, key) {
    for (const raw of knownHosts.split(/\r?\n/)) {
        const entry = markerKey(raw, '@revoked');
        if (entry === null || entry.type !== type || entry.key !== key)
            continue;
        if (hostFieldMatches(entry.host, host, port, false))
            return entry;
    }
    return null;
}
/**
 * A matching `@cert-authority` means ssh may accept a certificate this key signs, which Tug
 * cannot verify. The host field uses the same pattern and hashed matching as other lines.
 */
export function certificateAuthorityForHost(knownHosts, host, port) {
    for (const raw of knownHosts.split(/\r?\n/)) {
        const entry = markerKey(raw, '@cert-authority');
        if (entry === null)
            continue;
        if (hostFieldMatches(entry.host, host, port, false))
            return entry;
    }
    return null;
}
/**
 * The probe's one decision. A changed key is only reported when the scanned key is neither
 * already pinned nor revoked, so a rekeyed-then-retrusted host does not warn forever.
 */
export function hostKeyTrustState(knownHosts, host, port, type, key) {
    const pinned = pinnedHostKeysForHost(knownHosts, host, port);
    const known = pinned.some((entry) => entry.key === key);
    const revoked = revokedHostKeyForHost(knownHosts, host, port, type, key);
    return {
        known,
        revoked,
        changed: known || revoked !== null ? null : changedHostKey(pinned, key),
    };
}
/**
 * Assess every scanned key against this host's pins. A pin of any offered key means the host is
 * known; changed is only reported when no offered key is pinned but something else is.
 */
export function assessHostKeys(knownHosts, host, port, scanned) {
    const pinned = pinnedHostKeysForHost(knownHosts, host, port);
    let revoked = null;
    for (const key of scanned) {
        revoked = revokedHostKeyForHost(knownHosts, host, port, key.type, key.key);
        if (revoked !== null)
            break;
    }
    let known = null;
    for (const key of scanned) {
        known = pinned.find((entry) => entry.key === key.key) ?? null;
        if (known !== null)
            break;
    }
    const changed = known === null && revoked === null && scanned.length > 0 && pinned.length > 0
        ? pinned[0]
        : null;
    return { known, revoked, changed };
}
/** The trust route's branch order: revoked wins, then an exact pin, then a changed key. */
export function hostKeyTrustAction(knownHosts, host, port, type, key) {
    const state = hostKeyTrustState(knownHosts, host, port, type, key);
    if (state.revoked !== null)
        return { action: 'revoked', key: state.revoked };
    if (state.known)
        return { action: 'known' };
    if (state.changed !== null)
        return { action: 'changed', key: state.changed };
    return { action: 'append' };
}
/**
 * A line safe to append to known_hosts: the validated lookup host spec, a key type ssh can use
 * as a host key, and the scanned base64 blob. The scanned line's own host field is never used.
 */
export function formatKnownHostsLine(hostSpec, type, key) {
    if (hostSpec === '' || hostSpec.startsWith('-') || /[\s,!]/.test(hostSpec))
        return null;
    if (!/^ssh-|^ecdsa-/.test(type) || !KEY_BLOB.test(key))
        return null;
    return `${hostSpec} ${type} ${key}`;
}
/**
 * The service-side trust gate. The fresh scan must still offer the fingerprint the user saw;
 * otherwise a changed host, a stale panel or a substituted key could pin something never shown.
 */
export function matchHostKeyFingerprint(scanned, expectedFingerprint) {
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
//# sourceMappingURL=host-key.js.map