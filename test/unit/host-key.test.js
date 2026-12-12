import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  hostKeyFingerprint,
  isHostKeyFingerprint,
  knownHostKeyForHost,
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
  const entry = (host, key = KEY_A) => `${host} ssh-ed25519 ${key}`;
  const file = (...lines) => lines.join('\n');

  test('the same key under another hostname is not known for this host', () => {
    const known = file(entry('other.example.com'));
    assert.equal(knownHostKeyForHost(known, 'other.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'this.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(file(entry('this.example.com', KEY_B)), 'this.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost('', 'this.example.com', 22, KEY_A), false);
  });

  test('plain entries match their host case-insensitively', () => {
    const known = file(entry('WORKSTATION.example.com'));
    assert.equal(knownHostKeyForHost(known, 'workstation.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'WORKSTATION.EXAMPLE.COM', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'other.example.com', 22, KEY_A), false);
  });

  test('a bracketed non-default port matches only that port', () => {
    const known = file(entry('[workstation.example.com]:2222'));
    assert.equal(knownHostKeyForHost(known, 'workstation.example.com', 2222, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'workstation.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(known, 'other.example.com', 2222, KEY_A), false);
    const defaultPorts = file(entry('workstation.example.com'), entry('[bracketed.example.com]:22'));
    assert.equal(knownHostKeyForHost(defaultPorts, 'workstation.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(defaultPorts, 'bracketed.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(defaultPorts, 'workstation.example.com', 2222, KEY_A), false);
  });

  test('wildcards match and negation excludes', () => {
    const known = file(entry('!bad.example.com,*.example.com'));
    assert.equal(knownHostKeyForHost(known, 'a.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'bad.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(known, 'example.org', 22, KEY_A), false);
  });

  test('hashed entries match the hashed host spec, not another host', () => {
    const hashed = file(`|1|dHVnLXRlc3Qtc2FsdA==|8n+NldB8vJ5PF6Ht7L38B4aPLNU= ssh-ed25519 ${KEY_A}`);
    assert.equal(knownHostKeyForHost(hashed, 'hashed.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(hashed, 'HASHED.EXAMPLE.COM', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(hashed, 'other.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(hashed, 'hashed.example.com', 22, KEY_B), false);
    const hashedPort = file(`|1|dHVnLXRlc3Qtc2FsdA==|Ts3fdfMzC9jFGAI+I7lh5oMAQps= ssh-ed25519 ${KEY_A}`);
    assert.equal(knownHostKeyForHost(hashedPort, 'hashed.example.com', 2222, KEY_A), true);
    assert.equal(knownHostKeyForHost(hashedPort, 'hashed.example.com', 22, KEY_A), false);
  });

  test('comments, blank lines and malformed entries are ignored', () => {
    const known = file(
      '# a comment mentioning a host and a key',
      '',
      'garbage',
      'onlyhost ssh-ed25519',
      `@cert-authority marking.example.com ssh-ed25519 ${KEY_A}`,
      `|1|not-base64|also-not ssh-ed25519 ${KEY_A}`,
      `|1|dHVnLXRlc3Qtc2FsdA==|not-base64 ssh-ed25519 ${KEY_A}`,
      `|2|dHVnLXRlc3Qtc2FsdA==|8n+NldB8vJ5PF6Ht7L38B4aPLNU= ssh-ed25519 ${KEY_A}`,
    );
    assert.equal(knownHostKeyForHost(known, 'marking.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(known, 'hashed.example.com', 22, KEY_A), false);
  });

  test('the trust decision appends a key pinned only for another host', () => {
    const pinnedElsewhere = file(entry('a.example.com'));
    assert.equal(knownHostKeyForHost(pinnedElsewhere, 'b.example.com', 22, KEY_A), false);
    const appended = `${pinnedElsewhere}\n${entry('b.example.com')}\n`;
    assert.equal(knownHostKeyForHost(appended, 'b.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(appended, 'c.example.com', 22, KEY_A), false);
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
