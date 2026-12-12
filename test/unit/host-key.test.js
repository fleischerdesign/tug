import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, test } from 'node:test';
import {
  assessHostKeys,
  certificateAuthorityForHost,
  changedHostKey,
  formatKnownHostsLine,
  hostKeyFingerprint,
  hostKeyTrustAction,
  hostKeyTypePreference,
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
    // S5: a bare pin also counts on a non-default port.
    assert.equal(knownHostKeyForHost(defaultPorts, 'workstation.example.com', 2222, KEY_A), true);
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
      host: 'h.example.com',
      type: 'ssh-ed25519',
      key: KEY_B,
      fingerprint: FINGERPRINT_B,
      portless: false,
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

  test('a non-default port also accepts a bare pinned key', () => {
    assert.equal(
      knownHostKeyForHost(entry('h.example.com', 'ssh-ed25519', KEY_A), 'h.example.com', 2222, KEY_A),
      true,
    );
    const state = hostKeyTrustState(
      entry('h.example.com', 'ssh-ed25519', KEY_B),
      'h.example.com',
      2222,
      'ssh-ed25519',
      KEY_A,
    );
    assert.equal(state.known, false);
    assert.equal(state.changed?.host, 'h.example.com');
    assert.equal(state.changed?.fingerprint, FINGERPRINT_B);
    assert.equal(state.changed?.portless, true);
    assert.equal(
      knownHostKeyForHost(entry('[h.example.com]:2222', 'ssh-ed25519', KEY_A), 'h.example.com', 22, KEY_A),
      false,
    );
  });

  test('canonical pins take precedence over the bare fallback', () => {
    const canonicalB = entry('[h.example.com]:2222', 'ssh-ed25519', KEY_B);
    const bareA = entry('h.example.com', 'ssh-ed25519', KEY_A);
    const file = `${canonicalB}\n${bareA}`;
    const pinned = pinnedHostKeysForHost(file, 'h.example.com', 2222);
    assert.deepEqual(pinned.map((pin) => pin.key), [KEY_B]);
    assert.equal(pinned[0]?.portless, false);
    const scanA = hostKeyTrustState(file, 'h.example.com', 2222, 'ssh-ed25519', KEY_A);
    assert.equal(scanA.known, false);
    assert.equal(scanA.changed?.key, KEY_B);
    assert.equal(scanA.changed?.portless, false);
    const scanB = hostKeyTrustState(file, 'h.example.com', 2222, 'ssh-ed25519', KEY_B);
    assert.equal(scanB.known, true);
    const reversed = `${entry('[h.example.com]:2222', 'ssh-ed25519', KEY_A)}\n${entry('h.example.com', 'ssh-ed25519', KEY_B)}`;
    assert.equal(hostKeyTrustState(reversed, 'h.example.com', 2222, 'ssh-ed25519', KEY_A).known, true);
    const onlyBare = entry('h.example.com', 'ssh-ed25519', KEY_A);
    assert.equal(hostKeyTrustState(onlyBare, 'h.example.com', 2222, 'ssh-ed25519', KEY_A).known, true);
    const bareChanged = hostKeyTrustState(onlyBare, 'h.example.com', 2222, 'ssh-ed25519', KEY_B);
    assert.equal(bareChanged.changed?.key, KEY_A);
    assert.equal(bareChanged.changed?.portless, true);
  });

  test('CA and revoked markers also apply bare on a non-default port', () => {
    const ca = `@cert-authority h.example.com ssh-ed25519 ${KEY_A}`;
    const wildcard = `@cert-authority *.example.com ssh-ed25519 ${KEY_A}`;
    const revoked = `@revoked h.example.com ssh-ed25519 ${KEY_A}`;
    assert.notEqual(certificateAuthorityForHost(ca, 'h.example.com', 2222), null);
    assert.notEqual(certificateAuthorityForHost(wildcard, 'a.example.com', 2222), null);
    assert.notEqual(revokedHostKeyForHost(revoked, 'h.example.com', 2222, 'ssh-ed25519', KEY_A), null);
    // Port 22 still matches the same bare marker entries.
    assert.notEqual(certificateAuthorityForHost(ca, 'h.example.com', 22), null);
    assert.notEqual(revokedHostKeyForHost(revoked, 'h.example.com', 22, 'ssh-ed25519', KEY_A), null);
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
    assert.equal(formatKnownHostsLine('h,evil.example.com', 'ssh-ed25519', KEY_A), null);
    assert.equal(formatKnownHostsLine('h!evil.example.com', 'ssh-ed25519', KEY_A), null);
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

describe('certificate authority lines', () => {
  const entry = (host, type, key) => `${host} ${type} ${key}`;
  const file = (...lines) => lines.join('\n');

  test('a matching CA line is reported for the lookup host', () => {
    const ca = file(`@cert-authority *.example.com ssh-ed25519 ${KEY_A}`);
    assert.deepEqual(certificateAuthorityForHost(ca, 'a.example.com', 22), {
      host: '*.example.com',
      type: 'ssh-ed25519',
      key: KEY_A,
    });
    assert.equal(certificateAuthorityForHost(ca, 'example.org', 22), null);
    assert.notEqual(certificateAuthorityForHost(ca, 'a.example.com', 2222), null);
  });

  test('negation, comments and hashed CA fields use the normal host matcher', () => {
    const negated = file(`@cert-authority !bad.example.com,*.example.com ssh-ed25519 ${KEY_A}`);
    assert.notEqual(certificateAuthorityForHost(negated, 'a.example.com', 22), null);
    assert.equal(certificateAuthorityForHost(negated, 'bad.example.com', 22), null);
    const hashed = file(`@cert-authority |1|dHVnLXRlc3Qtc2FsdA==|8n+NldB8vJ5PF6Ht7L38B4aPLNU= ssh-ed25519 ${KEY_A}`);
    assert.notEqual(certificateAuthorityForHost(hashed, 'hashed.example.com', 22), null);
    assert.equal(certificateAuthorityForHost(file(`# @cert-authority * ssh-ed25519 ${KEY_A}`), 'a.example.com', 22), null);
    assert.equal(certificateAuthorityForHost(file(`@cert-authority * ssh-ed25519 not-a-key`), 'a.example.com', 22), null);
  });
});

describe('host key assessment', () => {
  const entry = (host, type, key) => `${host} ${type} ${key}`;
  const file = (...lines) => lines.join('\n');

  test('a pin of any scanned key is known, not changed', () => {
    const assessment = assessHostKeys(
      entry('h.example.com', 'ecdsa-sha2-nistp256', KEY_B),
      'h.example.com',
      22,
      [{ type: 'ecdsa-sha2-nistp256', key: KEY_B }, { type: 'ssh-ed25519', key: KEY_A }],
    );
    assert.equal(assessment.known?.type, 'ecdsa-sha2-nistp256');
    assert.equal(assessment.known?.fingerprint, FINGERPRINT_B);
    assert.equal(assessment.changed, null);
    const exactPlusExtra = assessHostKeys(
      file(entry('h.example.com', 'ssh-ed25519', KEY_A), entry('h.example.com', 'ssh-rsa', KEY_B)),
      'h.example.com',
      22,
      [{ type: 'ssh-ed25519', key: KEY_A }],
    );
    assert.equal(exactPlusExtra.known?.key, KEY_A);
    assert.equal(exactPlusExtra.changed, null);
  });

  test('changed is reported only when no scanned key is pinned', () => {
    const changed = assessHostKeys(
      entry('h.example.com', 'ssh-ed25519', KEY_B),
      'h.example.com',
      22,
      [{ type: 'ecdsa-sha2-nistp256', key: KEY_A }],
    );
    assert.equal(changed.known, null);
    assert.equal(changed.changed?.host, 'h.example.com');
    assert.equal(changed.changed?.fingerprint, FINGERPRINT_B);
    const empty = assessHostKeys(entry('h.example.com', 'ssh-ed25519', KEY_B), 'h.example.com', 22, []);
    assert.equal(empty.changed, null);
  });

  test('revocation wins over a known or changed report', () => {
    const assessment = assessHostKeys(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B), `@revoked * ssh-ed25519 ${KEY_A}`),
      'h.example.com',
      22,
      [{ type: 'ssh-ed25519', key: KEY_A }],
    );
    assert.notEqual(assessment.revoked, null);
    assert.equal(assessment.changed, null);
  });

  // The candidate model below mirrors a live OpenSSH 10.6p2 sshd on a non-default port:
  // canonical pins are consulted per candidate type in preference order, bare pins only
  // for the first candidate.
  test('a wrong pin of the preferred type is changed even when a later type is pinned exactly', () => {
    const knownHosts = file(
      entry('[h.example.com]:2222', 'ssh-ed25519', KEY_B),
      entry('[h.example.com]:2222', 'ssh-rsa', KEY_A),
    );
    const scanned = [
      { type: 'ssh-rsa', key: KEY_A },
      { type: 'ssh-ed25519', key: KEY_A },
    ];
    const assessment = assessHostKeys(knownHosts, 'h.example.com', 2222, scanned);
    assert.equal(assessment.known, null);
    assert.equal(assessment.changed?.type, 'ssh-ed25519');
    assert.equal(assessment.changed?.fingerprint, FINGERPRINT_B);
    assert.equal(assessment.changed?.portless, false);
  });

  test('an unpinned preferred type falls through to an exactly pinned later type', () => {
    const knownHosts = entry('[h.example.com]:2222', 'ssh-rsa', KEY_A);
    const assessment = assessHostKeys(knownHosts, 'h.example.com', 2222, [
      { type: 'ssh-ed25519', key: KEY_B },
      { type: 'ssh-rsa', key: KEY_A },
    ]);
    assert.equal(assessment.known?.type, 'ssh-rsa');
    assert.equal(assessment.changed, null);
  });

  test('a host pinned only through an unoffered type reports that pin as changed', () => {
    const assessment = assessHostKeys(
      entry('[h.example.com]:2222', 'ssh-rsa', KEY_B),
      'h.example.com',
      2222,
      [{ type: 'ssh-ed25519', key: KEY_A }],
    );
    assert.equal(assessment.known, null);
    assert.equal(assessment.changed?.type, 'ssh-rsa');
    assert.equal(assessment.changed?.portless, false);
  });

  test('bare pins decide on the preferred candidate alone', () => {
    const scanned = [
      { type: 'ssh-ed25519', key: KEY_A },
      { type: 'ssh-rsa', key: KEY_B },
    ];
    const wrongPreferred = assessHostKeys(
      file(entry('h.example.com', 'ssh-ed25519', KEY_B), entry('h.example.com', 'ssh-rsa', KEY_B)),
      'h.example.com',
      2222,
      scanned,
    );
    assert.equal(wrongPreferred.known, null);
    assert.equal(wrongPreferred.changed?.type, 'ssh-ed25519');
    assert.equal(wrongPreferred.changed?.portless, true);
    const unpinnedPreferred = assessHostKeys(
      entry('h.example.com', 'ssh-rsa', KEY_B),
      'h.example.com',
      2222,
      scanned,
    );
    assert.equal(unpinnedPreferred.known, null);
    assert.equal(unpinnedPreferred.changed?.type, 'ssh-rsa');
    assert.equal(unpinnedPreferred.changed?.portless, true);
    const exactPreferred = assessHostKeys(
      file(entry('h.example.com', 'ssh-ed25519', KEY_A), entry('h.example.com', 'ssh-rsa', KEY_A)),
      'h.example.com',
      2222,
      scanned,
    );
    assert.equal(exactPreferred.known?.type, 'ssh-ed25519');
    assert.equal(exactPreferred.changed, null);
  });

  test('a configured preference reorders the candidates', () => {
    const knownHosts = file(
      entry('[h.example.com]:2222', 'ssh-ed25519', KEY_B),
      entry('[h.example.com]:2222', 'ssh-rsa', KEY_A),
    );
    const assessment = assessHostKeys(
      knownHosts,
      'h.example.com',
      2222,
      [
        { type: 'ssh-ed25519', key: KEY_A },
        { type: 'ssh-rsa', key: KEY_A },
      ],
      hostKeyTypePreference(['rsa-sha2-256', 'ssh-ed25519']),
    );
    assert.equal(assessment.known?.type, 'ssh-rsa');
    assert.equal(assessment.changed, null);
  });

  test('algorithm names map to known_hosts types in preference order', () => {
    assert.deepEqual(
      hostKeyTypePreference([
        'ssh-ed25519-cert-v01@openssh.com',
        'rsa-sha2-512-cert-v01@openssh.com',
        'ssh-ed25519',
        'rsa-sha2-256',
        'ecdsa-sha2-nistp256',
      ]),
      ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256'],
    );
    assert.deepEqual(hostKeyTypePreference([]), []);
  });

  test('the single-key decision reports the same-type pin as the conflict', () => {
    const knownHosts = file(
      entry('[h.example.com]:2222', 'ssh-rsa', KEY_A),
      entry('[h.example.com]:2222', 'ssh-ed25519', KEY_B),
    );
    const state = hostKeyTrustState(knownHosts, 'h.example.com', 2222, 'ssh-ed25519', 'Y2FuZGlkYXRlIGtleQ==');
    assert.equal(state.known, false);
    assert.equal(state.changed?.type, 'ssh-ed25519');
    assert.equal(state.changed?.fingerprint, FINGERPRINT_B);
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
