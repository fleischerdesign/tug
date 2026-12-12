import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  expandSshPath,
  hostSpecFor,
  parseSshConfig,
  parseSshTarget,
  removalSpecForHostField,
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
      'knownhostscommand none',
      'proxyjump none',
      'proxycommand none',
    ].join('\n'));
    assert.equal(parsed.hostkeyalias, null);
    assert.deepEqual(parsed.userKnownHostsFiles, []);
    assert.deepEqual(parsed.globalKnownHostsFiles, []);
    assert.equal(parsed.knownHostsCommand, null);
    assert.equal(parsed.proxyJump, null);
    assert.equal(parsed.proxyCommand, null);
  });

  test('reads KnownHostsCommand and proxy options, with none and empty as unset', () => {
    const parsed = parseSshConfig([
      'knownhostscommand /usr/local/bin/hosts',
      'proxyjump bastion.example.com',
      'proxycommand ssh -W %h:%p jump.example.com',
    ].join('\n'));
    assert.equal(parsed.knownHostsCommand, '/usr/local/bin/hosts');
    assert.equal(parsed.proxyJump, 'bastion.example.com');
    assert.equal(parsed.proxyCommand, 'ssh -W %h:%p jump.example.com');
    const empty = parseSshConfig('knownhostscommand\nproxycommand\n');
    assert.equal(empty.knownHostsCommand, null);
    assert.equal(empty.proxyCommand, null);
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
    assert.deepEqual(parsed.hostKeyAlgorithms, []);
  });

  test('HostKeyAlgorithms parses as an ordered comma list', () => {
    const parsed = parseSshConfig('hostkeyalgorithms rsa-sha2-256, ssh-ed25519-cert-v01@openssh.com,ssh-ed25519\n');
    assert.deepEqual(parsed.hostKeyAlgorithms, [
      'rsa-sha2-256',
      'ssh-ed25519-cert-v01@openssh.com',
      'ssh-ed25519',
    ]);
  });
});

describe('ssh scan and lookup names', () => {
  test('HostName only: scan and look up the hostname', () => {
    const config = parseSshConfig('hostname real.example.com\n');
    assert.deepEqual(sshNames(config, 'foo', 22), {
      scanHost: 'real.example.com',
      lookupHost: 'real.example.com',
      hostSpec: 'real.example.com',
      problem: null,
    });
  });

  test('HostName and HostKeyAlias: scan the hostname, pin the portless alias', () => {
    const config = parseSshConfig('hostname real.example.com\nhostkeyalias bar\n');
    assert.deepEqual(sshNames(config, 'foo', 22), {
      scanHost: 'real.example.com',
      lookupHost: 'bar',
      hostSpec: 'bar',
      problem: null,
    });
    assert.deepEqual(sshNames(config, 'foo', 2222), {
      scanHost: 'real.example.com',
      lookupHost: 'bar',
      hostSpec: 'bar',
      problem: null,
    });
  });

  test('HostKeyAlias only: scan the raw host, pin the portless alias', () => {
    const config = parseSshConfig('hostkeyalias bar\n');
    assert.deepEqual(sshNames(config, 'foo', 2222), {
      scanHost: 'foo',
      lookupHost: 'bar',
      hostSpec: 'bar',
      problem: null,
    });
  });

  test('nothing set: scan and look up the raw host with its port', () => {
    const config = parseSshConfig('');
    assert.deepEqual(sshNames(config, 'foo', 22), {
      scanHost: 'foo',
      lookupHost: 'foo',
      hostSpec: 'foo',
      problem: null,
    });
    assert.deepEqual(sshNames(config, 'foo', 2222), {
      scanHost: 'foo',
      lookupHost: 'foo',
      hostSpec: '[foo]:2222',
      problem: null,
    });
  });

  test('an option-looking or malformed hostname or alias is reported as a problem', () => {
    const dashes = parseSshConfig('hostname -oProxyCommand=none\nhostkeyalias bad alias\n');
    const dashed = sshNames(dashes, 'foo', 2222);
    assert.equal(dashed.scanHost, 'foo');
    assert.equal(dashed.lookupHost, 'foo');
    assert.equal(dashed.hostSpec, '[foo]:2222');
    assert.match(dashed.problem ?? '', /HostName "-oProxyCommand=none"/);
    assert.match(dashed.problem ?? '', /HostKeyAlias "bad alias"/);
    const refused = parseSshConfig('hostname real.example.com\nhostkeyalias bad!alias\n');
    const refusedNames = sshNames(refused, 'foo', 22);
    assert.equal(refusedNames.lookupHost, 'real.example.com');
    assert.match(refusedNames.problem ?? '', /HostKeyAlias "bad!alias"/);
    const wildcard = parseSshConfig('hostkeyalias bad*alias\n');
    const wildcardNames = sshNames(wildcard, 'foo', 22);
    assert.equal(wildcardNames.lookupHost, 'foo');
    assert.match(wildcardNames.problem ?? '', /HostKeyAlias "bad\*alias"/);
  });
});

describe('known_hosts removal hints', () => {
  test('literal host fields are removable with ssh-keygen -R', () => {
    assert.equal(removalSpecForHostField('h.example.com'), 'h.example.com');
    assert.equal(removalSpecForHostField('[h.example.com]:2222'), '[h.example.com]:2222');
  });

  test('patterns and hashed fields need a manual edit', () => {
    assert.equal(removalSpecForHostField('*.example.com'), null);
    assert.equal(removalSpecForHostField('!bad.example.com'), null);
    assert.equal(removalSpecForHostField('h1.example.com,h2.example.com'), null);
    assert.equal(removalSpecForHostField('|1|salt|hash'), null);
    assert.equal(removalSpecForHostField(''), null);
  });

  test('quotes and a backtick cannot be shown safely in a shell hint', () => {
    assert.equal(removalSpecForHostField("h'example.com"), null);
    assert.equal(removalSpecForHostField('h"example.com'), null);
    assert.equal(removalSpecForHostField('h`example.com'), null);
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
