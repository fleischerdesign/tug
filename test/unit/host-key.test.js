import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, test } from 'node:test';
import {
  changedHostKey,
  formatKnownHostsLine,
  hostKeyFingerprint,
  hostKeyTrustAction,
  hostKeyTrustState,
  isHostKeyFingerprint,
  knownHostKeyForHost,
  matchHostKeyFingerprint,
  pinnedHostKeysForHost,
  preferredHostKey,
  revokedHostKeyForHost,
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
    assert.equal(knownHostKeyForHost(defaultPorts, 'bracketed.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(defaultPorts, 'workstation.example.com', 2222, KEY_A), false);
  });

  test('wildcards match and negation excludes', () => {
    const known = file(entry('!bad.example.com,*.example.com'));
    assert.equal(knownHostKeyForHost(known, 'a.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, 'bad.example.com', 22, KEY_A), false);
    assert.equal(knownHostKeyForHost(known, 'example.org', 22, KEY_A), false);
  });

  test('a star wildcard also matches a literal star in the text', () => {
    const known = file(entry('*a'));
    assert.equal(knownHostKeyForHost(known, '*aa', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(known, '*ab', 22, KEY_A), false);
  });

  test('empty pattern entries and a lone negation are skipped, not fatal', () => {
    assert.equal(knownHostKeyForHost(file(entry('h.example.com,,other.example.com')), 'h.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(file(entry('!,other.example.com')), 'other.example.com', 22, KEY_A), true);
    assert.equal(knownHostKeyForHost(file(entry('!')), 'h.example.com', 22, KEY_A), false);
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

  test('a line longer than 8 KiB is ignored as malformed', () => {
    const huge = `${'a'.repeat(9 * 1024)} ${entry('a', KEY_A)}`;
    assert.equal(knownHostKeyForHost(huge, 'a', 22, KEY_A), false);
  });

  test('a hostile star pattern returns immediately instead of backtracking', async () => {
    const moduleUrl = new URL('../../dist/host-key.js', import.meta.url).href;
    const pattern = `${'*a'.repeat(30)}*Q`;
    const script = `
      import { knownHostKeyForHost } from ${JSON.stringify(moduleUrl)};
      const pattern = ${JSON.stringify(pattern)};
      const host = 'a'.repeat(60) + '.example.com';
      const key = ${JSON.stringify(KEY_A)};
      process.stdout.write(String(knownHostKeyForHost(pattern + ' ssh-ed25519 ' + key, host, 22, key)));
    `;
    const output = await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`matcher child failed: ${error.message}${stderr ? `: ${stderr}` : ''}`));
        else resolve(stdout.trim());
      });
    });
    assert.equal(output, 'false');
  });
});

describe('changed and revoked host keys', () => {
  const entry = (host, type, key) => `${host} ${type} ${key}`;
  const file = (...lines) => lines.join('\n');

  test('a different key for this host is a change, regardless of type', () => {
    const pinned = pinnedHostKeysForHost(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B)),
      'h.example.com',
      22,
    );
    assert.deepEqual(changedHostKey(pinned, KEY_A), {
      type: 'ssh-ed25519',
      key: KEY_B,
      fingerprint: FINGERPRINT_B,
    });
    assert.equal(changedHostKey(pinned, KEY_B), null);
    const crossType = hostKeyTrustState(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B)),
      'h.example.com',
      22,
      'ecdsa-sha2-nistp256',
      KEY_A,
    );
    assert.equal(crossType.known, false);
    assert.equal(crossType.changed?.type, 'ssh-ed25519');
    assert.equal(crossType.changed?.fingerprint, FINGERPRINT_B);
  });

  test('the exact key wins over another type pinned for the same host', () => {
    const state = hostKeyTrustState(
      file(entry('h.example.com', 'ssh-ed25519', KEY_A), entry('h.example.com', 'ssh-rsa', KEY_B)),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(state.known, true);
    assert.equal(state.changed, null);
  });

  test('a host with no pinned key is appendable', () => {
    const before = hostKeyTrustState('', 'h.example.com', 22, 'ssh-ed25519', KEY_A);
    assert.deepEqual(
      { known: before.known, changed: before.changed, revoked: before.revoked },
      { known: false, changed: null, revoked: null },
    );
    const after = hostKeyTrustState(
      entry('h.example.com', 'ssh-ed25519', KEY_A),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(after.known, true);
  });

  test('a pin in a system file participates in the decision', () => {
    const systemOnly = entry('h.example.com', 'ssh-ed25519', KEY_B);
    const changed = hostKeyTrustState(systemOnly, 'h.example.com', 22, 'ssh-ed25519', KEY_A);
    assert.notEqual(changed.changed, null);
    const known = hostKeyTrustState(systemOnly, 'h.example.com', 22, 'ssh-ed25519', KEY_B);
    assert.equal(known.known, true);
    assert.equal(known.changed, null);
  });

  test('the trust action refuses changes, keeps known keys and appends on an empty host', () => {
    const changed = hostKeyTrustAction(
      entry('h.example.com', 'ssh-ed25519', KEY_B),
      'h.example.com',
      22,
      'ecdsa-sha2-nistp256',
      KEY_A,
    );
    assert.equal(changed.action, 'changed');
    assert.equal(changed.key.fingerprint, FINGERPRINT_B);
    const known = hostKeyTrustAction(
      file(entry('h.example.com', 'ssh-ed25519', KEY_A), entry('h.example.com', 'ssh-rsa', KEY_B)),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(known.action, 'known');
    const fresh = hostKeyTrustAction('', 'h.example.com', 22, 'ssh-ed25519', KEY_A);
    assert.equal(fresh.action, 'append');
    const revoked = hostKeyTrustAction(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B), `@revoked * ssh-ed25519 ${KEY_A}`),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(revoked.action, 'revoked');
  });

  test('a key pinned for another host is not a change for this host', () => {
    const pinned = pinnedHostKeysForHost(entry('other.example.com', 'ssh-ed25519', KEY_B), 'this.example.com', 22);
    assert.deepEqual(pinned, []);
    assert.equal(changedHostKey(pinned, KEY_A), null);
    const otherPort = pinnedHostKeysForHost(entry('[h.example.com]:2222', 'ssh-ed25519', KEY_B), 'h.example.com', 22);
    assert.deepEqual(otherPort, []);
  });

  test('an appended line uses only the validated host spec, type and blob', () => {
    assert.equal(formatKnownHostsLine('h.example.com', 'ssh-ed25519', KEY_A), `h.example.com ssh-ed25519 ${KEY_A}`);
    assert.equal(
      formatKnownHostsLine('[h.example.com]:2222', 'ecdsa-sha2-nistp256', KEY_A),
      `[h.example.com]:2222 ecdsa-sha2-nistp256 ${KEY_A}`,
    );
    assert.equal(formatKnownHostsLine('h.example.com', 'rsa-sha2-256', KEY_A), null);
    assert.equal(formatKnownHostsLine('h.example.com', 'ssh-ed25519', 'not a key'), null);
    assert.equal(formatKnownHostsLine('-h.example.com', 'ssh-ed25519', KEY_A), null);
    assert.equal(formatKnownHostsLine('h example.com', 'ssh-ed25519', KEY_A), null);
  });

  test('a rekeyed host stops reporting a change once the scanned key is pinned', () => {
    const notYetPinned = hostKeyTrustState(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B)),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(notYetPinned.known, false);
    assert.equal(notYetPinned.changed?.fingerprint, FINGERPRINT_B);
    const retrusted = hostKeyTrustState(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B), entry('h.example.com', 'ssh-ed25519', KEY_A)),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(retrusted.known, true);
    assert.equal(retrusted.changed, null);
  });

  test('a revoked scanned key suppresses the changed report', () => {
    const state = hostKeyTrustState(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B), `@revoked * ssh-ed25519 ${KEY_A}`),
      'h.example.com',
      22,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(state.known, false);
    assert.notEqual(state.revoked, null);
    assert.equal(state.changed, null);
  });

  test('a revoked scanned key is detected for a wildcard or matching host', () => {
    const wildcard = file(`@revoked * ssh-ed25519 ${KEY_B}`);
    assert.deepEqual(revokedHostKeyForHost(wildcard, 'a.example.com', 22, 'ssh-ed25519', KEY_B), {
      host: '*',
      type: 'ssh-ed25519',
      key: KEY_B,
    });
    assert.equal(revokedHostKeyForHost(wildcard, 'a.example.com', 22, 'ssh-ed25519', KEY_A), null);
    assert.equal(revokedHostKeyForHost(wildcard, 'a.example.com', 22, 'ssh-rsa', KEY_B), null);
    const scoped = file(`@revoked bad.example.com ssh-ed25519 ${KEY_B}`);
    assert.notEqual(revokedHostKeyForHost(scoped, 'bad.example.com', 22, 'ssh-ed25519', KEY_B), null);
    assert.equal(revokedHostKeyForHost(scoped, 'good.example.com', 22, 'ssh-ed25519', KEY_B), null);
    assert.equal(revokedHostKeyForHost('@revoked * ssh-ed25519 not-a-key', 'a.example.com', 22, 'ssh-ed25519', KEY_B), null);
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
