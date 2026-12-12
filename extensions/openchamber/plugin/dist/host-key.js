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
 * Whether a `known_hosts` document already carries this key. A hashed hostname hides only the
 * host field; the key blob stays readable, so matching the field works for hashed entries too.
 */
export function knownHostKey(knownHosts, key) {
    return knownHosts.split(/\r?\n/).some((line) => {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith('#'))
            return false;
        return trimmed.split(/\s+/).includes(key);
    });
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