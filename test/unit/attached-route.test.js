import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkMixedCommand, commandMentions, rewriteGlobPattern, routePatch, routePath } from '../../dist/plugin/route.js';

const directory = '/local/project';
const root = '/remote/aosp';

function context(overrides = {}) {
  return { directory, root, home: '/home/me', ...overrides };
}

describe('attached routing', () => {
  test('relative and root paths are remote', () => {
    assert.equal(routePath({ path: 'src/main.java', ...context() }).target, 'remote');
    assert.equal(routePath({ path: `${root}/frameworks/base`, ...context() }).target, 'remote');
    assert.equal(routePath({ path: '.', ...context() }).target, 'remote');
  });

  test('paths outside D and R stay local', () => {
    assert.equal(routePath({ path: '/etc/os-release', ...context() }).target, 'local');
    assert.equal(routePath({ path: '~', ...context() }).target, 'local');
  });

  test('metadata exceptions stay local', () => {
    for (const value of ['.opencode/plugins/x.ts', 'opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md']) {
      assert.equal(routePath({ path: value, ...context() }).target, 'local', value);
    }
  });

  test('normalization happens before the exception check', () => {
    assert.equal(routePath({ path: `${directory}/.opencode/../src/x`, ...context() }).target, 'remote');
    assert.equal(routePath({ path: `${directory}/x/.opencode`, ...context() }).target, 'remote');
  });

  test('a path under a sibling directory with a common prefix stays local', () => {
    assert.equal(routePath({ path: `${directory}2/src`, ...context() }).target, 'local');
  });

  test('a local realpath alias of D routes remote', () => {
    const realpath = (value) => value === '/local/alias' ? directory : value === directory ? directory : null;
    assert.equal(routePath({ path: '/local/alias/src', ...context({ realpath }) }).target, 'remote');
  });

  test('a missing remote file is remote, not a local retry', () => {
    const realpath = () => null;
    assert.equal(routePath({ path: `${root}/missing`, ...context({ realpath }) }).target, 'remote');
  });

  test('mixed command boundaries do not match a path prefix', () => {
    assert.equal(checkMixedCommand({ command: `cat ${directory}/x`, directory, root, target: 'local' }), directory);
    assert.equal(checkMixedCommand({ command: `cat ${directory}2/x`, directory, root, target: 'local' }), null);
    assert.equal(checkMixedCommand({ command: `cat ${root}/x`, directory, root, target: 'local' }), root);
    assert.equal(checkMixedCommand({ command: `cat ${root}/x`, directory, root, target: 'remote' }), null);
    assert.equal(checkMixedCommand({ command: `cat ${directory}/x`, directory, root, target: 'remote' }), directory);
  });

  test('a project path is found after shell operators, quotes and command substitution', () => {
    for (const command of [
      `cat ${directory}/x`,
      `cat<${directory}/x`,
      `cat>${directory}/x`,
      `$(cat ${directory}/x)`,
      `;${directory}/x`,
      '`cat ' + `${directory}/x` + '`',
    ]) {
      assert.equal(commandMentions(command, directory), true, command);
    }
    assert.equal(commandMentions(`${directory}2/x`, directory), false);
    assert.equal(commandMentions(`x${directory}/x`, directory), false);
  });

  test('an absolute glob keeps its wildcard when its prefix is rewritten', () => {
    assert.equal(rewriteGlobPattern('/usr/lib/**/*.so', '/usr/lib/', '/usr/lib'), '/usr/lib/**/*.so');
    assert.equal(
      rewriteGlobPattern('/remote/aosp/.opencode/**/*.md', '/remote/aosp/.opencode/', '/local/project/.opencode'),
      '/local/project/.opencode/**/*.md',
    );
    assert.equal(rewriteGlobPattern('/remote/aosp/*', '/remote/aosp/', '/local/project'), '/local/project/*');
  });

  test('patches split by host and refuse remote deletes', () => {
    const local = routePatch(`*** Add File: /tmp/local/a.txt\n+x\n`, context());
    assert.equal(local.target, 'local');
    const remoteAdd = routePatch(`*** Add File: ${root}/a.txt\n+x\n`, context());
    assert.equal(remoteAdd.target, 'refused');
    assert.equal(remoteAdd.code, 'ROUTE_UNSUPPORTED');
    const mixed = routePatch(`*** Add File: /tmp/local/a.txt\n+x\n*** Add File: ${root}/b.txt\n+y\n`, context());
    assert.equal(mixed.target, 'refused');
    assert.equal(mixed.code, 'ROUTE_PATCH_MIXED');
    const remove = routePatch(`*** Delete File: ${root}/a.txt\n`, context());
    assert.equal(remove.target, 'refused');
  });
});
