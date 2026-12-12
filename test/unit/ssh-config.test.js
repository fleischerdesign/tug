import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  expandSshPath,
  hostSpecFor,
  parseSshConfig,
  parseSshTarget,
  sshNames,
} from '../../dist/ssh-config.js';

describe('ssh -G parsing', () => {
  test('reads hostname, alias and the known-hosts path lists', () => {
    const parsed = parseSshConfig([
      'hostname real.example.com',
      'hostkeyalias pinned.example.com',
      'userknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2',
      'globalknownhostsfile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2',
    ].join('\n'));
    assert.equal(parsed.hostname, 'real.example.com');
    assert.equal(parsed.hostkeyalias, 'pinned.example.com');
    assert.deepEqual(parsed.userKnownHostsFiles, ['~/.ssh/known_hosts', '~/.ssh/known_hosts2']);
    assert.deepEqual(parsed.globalKnownHostsFiles, ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2']);
  });

  test('none disables a list and a missing alias is null', () => {
    const parsed = parseSshConfig([
      'hostname real.example.com',
      'userknownhostsfile none',
      'globalknownhostsfile none',
    ].join('\n'));
    assert.equal(parsed.hostkeyalias, null);
    assert.deepEqual(parsed.userKnownHostsFiles, []);
    assert.deepEqual(parsed.globalKnownHostsFiles, []);
  });

  test('blank lines, comments and duplicate keys keep the first value', () => {
    const parsed = parseSshConfig([
      '',
      '# effective config',
      'hostname first.example.com',
      'hostname second.example.com',
      'userknownhostsfile ~/.ssh/one',
      'userknownhostsfile ~/.ssh/two',
      '   ',
    ].join('\n'));
    assert.equal(parsed.hostname, 'first.example.com');
    assert.deepEqual(parsed.userKnownHostsFiles, ['~/.ssh/one']);
  });

  test('a missing key list parses as empty', () => {
    const parsed = parseSshConfig('hostname only.example.com\n');
    assert.deepEqual(parsed.userKnownHostsFiles, []);
    assert.deepEqual(parsed.globalKnownHostsFiles, []);
  });
});

describe('ssh scan and lookup names', () => {
  test('HostName only: scan and look up the hostname', () => {
    const config = parseSshConfig('hostname real.example.com\n');
    assert.deepEqual(sshNames(config, 'foo'), {
      scanHost: 'real.example.com',
      lookupHost: 'real.example.com',
    });
  });

  test('HostName and HostKeyAlias: scan the hostname, look up the alias', () => {
    const config = parseSshConfig('hostname real.example.com\nhostkeyalias bar\n');
    assert.deepEqual(sshNames(config, 'foo'), {
      scanHost: 'real.example.com',
      lookupHost: 'bar',
    });
  });

  test('HostKeyAlias only: scan the raw host, look up the alias', () => {
    const config = parseSshConfig('hostkeyalias bar\n');
    assert.deepEqual(sshNames(config, 'foo'), {
      scanHost: 'foo',
      lookupHost: 'bar',
    });
  });

  test('nothing set: scan and look up the raw host', () => {
    const config = parseSshConfig('');
    assert.deepEqual(sshNames(config, 'foo'), {
      scanHost: 'foo',
      lookupHost: 'foo',
    });
  });

  test('an option-looking hostname or alias is not used', () => {
    const dashes = parseSshConfig('hostname -oProxyCommand=none\nhostkeyalias bad alias\n');
    assert.deepEqual(sshNames(dashes, 'foo'), {
      scanHost: 'foo',
      lookupHost: 'foo',
    });
    const spaces = parseSshConfig('hostname real example.com\nhostkeyalias -oProxyCommand=none\n');
    assert.deepEqual(sshNames(spaces, 'foo'), {
      scanHost: 'foo',
      lookupHost: 'foo',
    });
  });
});

describe('ssh paths and hosts', () => {
  test('expands %d and a leading ~ defensively', () => {
    assert.equal(expandSshPath('%d/.ssh/known_hosts', '/home/tester'), '/home/tester/.ssh/known_hosts');
    assert.equal(expandSshPath('~/alt_known_hosts', '/home/tester'), '/home/tester/alt_known_hosts');
    assert.equal(expandSshPath('~', '/home/tester'), '/home/tester');
    assert.equal(expandSshPath('/etc/ssh/ssh_known_hosts', '/home/tester'), '/etc/ssh/ssh_known_hosts');
  });

  test('hostSpecFor keeps 22 bare and brackets other ports', () => {
    assert.equal(hostSpecFor('h.example.com', 22), 'h.example.com');
    assert.equal(hostSpecFor('h.example.com', 2222), '[h.example.com]:2222');
  });
});

describe('ssh target validation', () => {
  test('accepts user@host and returns the host part', () => {
    assert.deepEqual(parseSshTarget('user@h.example.com'), { target: 'user@h.example.com', host: 'h.example.com' });
    assert.deepEqual(parseSshTarget('h.example.com'), { target: 'h.example.com', host: 'h.example.com' });
  });

  test('rejects an option-looking target and an option-looking host part', () => {
    assert.equal(parseSshTarget('-oProxyCommand=none'), null);
    assert.equal(parseSshTarget('user@-fnonexistent'), null);
    assert.equal(parseSshTarget('user@'), null);
    assert.equal(parseSshTarget(''), null);
    assert.equal(parseSshTarget(undefined), null);
  });
});
