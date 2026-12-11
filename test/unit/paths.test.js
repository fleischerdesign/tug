import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TugError } from '../../dist/errors.js';
import { assertRelativePath, assertRemoteRoot, assertSshTarget, quoteArgv, quoteShell } from '../../dist/paths.js';

describe('path validation (SEC-04, SYNC-18)', () => {
  test('accepts and normalizes relative paths', () => {
    assert.equal(assertRelativePath('target/app'), 'target/app');
    assert.equal(assertRelativePath('./dist/../dist/app'), 'dist/app');
    assert.equal(assertRelativePath('with space/file'), 'with space/file');
  });

  test('rejects traversal and absolute paths', () => {
    for (const value of ['../x', 'a/../../x', '/etc/passwd', '..', '']) {
      assert.throws(() => assertRelativePath(value), (error) => error instanceof TugError && error.code === 'usage');
    }
  });

  test('rejects NUL', () => {
    assert.throws(() => assertRelativePath('a\0b'), /NUL/);
  });

  test('remote roots must be absolute or ~/', () => {
    assert.equal(assertRemoteRoot('/srv/x/'), '/srv/x');
    assert.equal(assertRemoteRoot('~/x'), '~/x');
    assert.throws(() => assertRemoteRoot('relative/path'), /absolute/);
  });
});

describe('ssh target validation (F-01)', () => {
  test('refuses a leading dash in the user or host', () => {
    for (const value of ['-Fa@b', 'u@-h', '-oProxyCommand@host', 'user@-oProxyCommand']) {
      assert.throws(
        () => assertSshTarget(value),
        (error) => error instanceof TugError && error.code === 'config-invalid' && /must not start/.test(error.message),
        value,
      );
    }
  });

  test('accepts a normal target', () => {
    assert.equal(assertSshTarget('philipp@10.10.100.20'), 'philipp@10.10.100.20');
    assert.equal(assertSshTarget('user-name@host.example'), 'user-name@host.example');
  });
});

describe('shell quoting (EXEC-03, EXEC-04)', () => {
  test('single quotes are escaped', () => {
    assert.equal(quoteShell("it's"), "'it'\\''s'");
  });

  test('argv quoting preserves boundaries', () => {
    assert.equal(quoteArgv(['a b', 'c']), "'a b' 'c'");
  });

  test('newlines survive quoting', () => {
    assert.equal(quoteShell('a\nb'), "'a\nb'");
  });
});
