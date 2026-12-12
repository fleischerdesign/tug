import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  hostKeyFingerprint,
  isHostKeyFingerprint,
  knownHostKey,
  matchHostKeyFingerprint,
  preferredHostKey,
} from '../../dist/host-key.js';

// Two fixed blobs, so the expected fingerprints below do not come from the implementation.
const KEY_A = 'dHVnIGhvc3Qga2V5';
const KEY_B = 'YW5vdGhlciBob3N0IGtleQ==';
const FINGERPRINT_A = 'SHA256:MZvN5WVtTC3u+P/ni/OGrpPpd2ZqgH8qkM34pli/4vg';
const FINGERPRINT_B = 'SHA256:Ld6rXlsVR1RhNg1e8kNzKKuzQsqHJXDz6Q0MKZzsFeU';

const key = (type, base64, host = 'example.test') => ({
  host,
  type,
  key: base64,
  line: `${host} ${type} ${base64}`,
});

describe('host key fingerprints', () => {
  test('computes the OpenSSH SHA256 form without padding', () => {
    assert.equal(hostKeyFingerprint(KEY_A), FINGERPRINT_A);
    assert.equal(hostKeyFingerprint(KEY_B), FINGERPRINT_B);
    assert.equal(FINGERPRINT_A.endsWith('='), false);
  });

  test('accepts only SHA-256 fingerprints', () => {
    assert.equal(isHostKeyFingerprint(FINGERPRINT_A), true);
    assert.equal(isHostKeyFingerprint(`MD5:${'aa:'.repeat(15)}aa`), false);
    assert.equal(isHostKeyFingerprint(KEY_A), false);
    assert.equal(isHostKeyFingerprint(undefined), false);
  });
});

describe('host key selection', () => {
  test('shows ssh-ed25519 when the scan offers it', () => {
    const rsa = key('ssh-rsa', KEY_A);
    const ed25519 = key('ssh-ed25519', KEY_B);
    assert.equal(preferredHostKey([rsa, ed25519]), ed25519);
  });

  test('falls back to the first key and to null for an empty scan', () => {
    const ecdsa = key('ecdsa-sha2-nistp256', KEY_A);
    const rsa = key('ssh-rsa', KEY_B);
    assert.equal(preferredHostKey([ecdsa, rsa]), ecdsa);
    assert.equal(preferredHostKey([]), null);
  });
});

describe('known_hosts matching', () => {
  test('matches the key field, including hashed host entries', () => {
    const known = [
      '# a comment mentioning no key',
      `plain.example ssh-ed25519 ${KEY_A}`,
      `|1|hashhashhash= ssh-ed25519 ${KEY_B}`,
    ].join('\n');
    assert.equal(knownHostKey(known, KEY_A), true);
    assert.equal(knownHostKey(known, KEY_B), true);
    assert.equal(knownHostKey('plain.example ssh-ed25519 other-key', KEY_A), false);
    assert.equal(knownHostKey('', KEY_A), false);
  });
});

describe('trust matching', () => {
  const scannedA = { key: key('ssh-ed25519', KEY_A), fingerprint: FINGERPRINT_A };
  const scannedB = { key: key('ssh-ed25519', KEY_B), fingerprint: FINGERPRINT_B };

  test('pins only the key whose fingerprint the user saw', () => {
    const match = matchHostKeyFingerprint([scannedA, scannedB], FINGERPRINT_B);
    assert.equal(match.ok, true);
    assert.equal(match.fingerprint, FINGERPRINT_B);
    assert.equal(match.key.line, `example.test ssh-ed25519 ${KEY_B}`);
  });

  test('a rescan that no longer offers the displayed fingerprint is refused', () => {
    const match = matchHostKeyFingerprint([scannedA], FINGERPRINT_B);
    assert.equal(match.ok, false);
    assert.match(match.error, /did not offer the SHA-256 fingerprint/);
    assert.match(match.error, /run Check again/);
  });

  test('an empty scan is refused instead of accepting anything', () => {
    const match = matchHostKeyFingerprint([], FINGERPRINT_A);
    assert.equal(match.ok, false);
  });
});
