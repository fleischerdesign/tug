import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { doctorExitCode, scanCacheOptionsFor, statusKind } from '../../dist/cli.js';
import { configPaths, defaultWorkspaceName, loadConfig } from '../../dist/config.js';
import { attachedState } from '../../dist/status.js';
import { acquireClaim } from '../../dist/protocol/claim.js';
import { compileMatcherDigest, connectProcess, syncWorkspace } from '../../dist/protocol/operations.js';
import { writeHosts, writeJson, writeProject } from '../helpers/config.js';
import { canonicalPath } from '../helpers/paths.js';

const tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'tug-cli-')));
const cli = path.resolve('bin/tug.js');
// Keep the CLI's controller defaults inside this test's temp tree; the migration tests cover the
// real defaults explicitly.
process.env.TUG_CONFIG_DIR = fs.mkdtempSync(path.join(tmp, 'controller-config-'));
process.env.TUG_STATE_DIR = fs.mkdtempSync(path.join(tmp, 'controller-state-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function repository() {
  const root = fs.mkdtempSync(path.join(tmp, 'repo-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  return { root, sub };
}

describe('scan cache adapter policy', () => {
  function envFor(value, state) {
    return {
      HOME: state,
      TUG_STATE_DIR: state,
      ...(value === undefined ? {} : { TUG_SCAN_CACHE: value }),
    };
  }

  test('unset, on and unknown use the cache; off disables it; verify audits it', async () => {
    for (const value of [undefined, 'on', 'bogus']) {
      const state = fs.mkdtempSync(path.join(tmp, 'scan-cache-on-'));
      const options = scanCacheOptionsFor(envFor(value, state));
      assert.ok(options.scanCache, `${value} uses the cache`);
      assert.equal(options.scanVerify, undefined);
      const loaded = await options.scanCache.load({ realpath: Buffer.from('/none'), dev: 1, ino: 1 }, 0);
      assert.equal(loaded.status, 'absent');
      assert.equal(
        fs.existsSync(path.join(state, 'scan-cache', 'v1')),
        true,
        'the store lives under the configured state root',
      );
    }
    const offState = fs.mkdtempSync(path.join(tmp, 'scan-cache-off-'));
    const off = scanCacheOptionsFor(envFor('off', offState));
    assert.equal(off.scanCache, undefined, 'off must not build a store');
    assert.equal(off.scanVerify, undefined);
    assert.equal(fs.existsSync(path.join(offState, 'scan-cache')), false);
    const verifyState = fs.mkdtempSync(path.join(tmp, 'scan-cache-verify-'));
    const verify = scanCacheOptionsFor(envFor('verify', verifyState));
    assert.ok(verify.scanCache, 'verify uses the cache');
    assert.equal(verify.scanVerify, true);
  });
});

describe('doctor exit code', () => {
  test('is 8 exactly when the doctor answer carries a warning', () => {
    assert.equal(doctorExitCode([]), 0);
    assert.equal(doctorExitCode([{ code: 'STATE_FS_NETWORK' }]), 8);
  });
});

describe('status resolution', () => {
  test('an attached source chooses attached status and never a managed probe', () => {
    assert.equal(statusKind({ attached: { host: 'worker', attachment: 'aosp' } }, false), 'attached');
    assert.equal(statusKind({ attached: { host: 'worker', attachment: 'aosp' } }, true), 'managed');
    assert.equal(statusKind({}, false), 'managed');
  });
});

describe('fail-closed command flags', () => {
  function configured() {
    const { root } = repository();
    const configDir = fs.mkdtempSync(path.join(tmp, 'flags-config-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'flags', '--config-dir', configDir], {
      cwd: root,
      stdio: 'pipe',
    });
    return { root, configDir };
  }

  test('a false apply flag is not an apply', () => {
    const { root, configDir } = configured();
    const result = spawnSync(process.execPath, [cli, 'sync', '--host', 'mob', '--apply=false', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /boolean flags/);
  });

  test('a plan token without a value is refused before SSH', () => {
    const { root, configDir } = configured();
    const result = spawnSync(process.execPath, [cli, 'sync', '--host', 'mob', '--apply', '--plan-token', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /plan-token requires a token value/);
  });

  test('sync rejects --sync, positionals and duplicate flags', () => {
    const { root, configDir } = configured();
    const syncFlag = spawnSync(process.execPath, [cli, 'sync', '--host', 'mob', '--plan', '--sync', 'plan', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(syncFlag.status, 2);
    assert.match(syncFlag.stderr, /--sync/);
    const positional = spawnSync(process.execPath, [cli, 'sync', '--host', 'mob', '--plan', 'unexpected', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(positional.status, 2);
    assert.match(positional.stderr, /positional/);
    const duplicate = spawnSync(process.execPath, [cli, 'sync', '--host', 'mob', '--plan', '--plan', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /more than once/);
  });

  test('gc defaults to dry-run and rejects bad durations before SSH', () => {
    const { root, configDir } = configured();
    const badApply = spawnSync(process.execPath, [cli, 'gc', '--host', 'mob', '--apply=false', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(badApply.status, 2);
    assert.match(badApply.stderr, /--apply is a boolean flag/);
    const badDuration = spawnSync(process.execPath, [cli, 'gc', '--host', 'mob', '--min-age', 'soon', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(badDuration.status, 2);
    assert.match(badDuration.stderr, /invalid duration/);
    const positional = spawnSync(process.execPath, [cli, 'gc', '--host', 'mob', 'unexpected', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(positional.status, 2);
    assert.match(positional.stderr, /positional/);
  });

  test('download and fetch reject a non-numeric replica before SSH', () => {
    const { root, configDir } = configured();
    const download = spawnSync(process.execPath, [cli, 'download', 'remote.txt', '--host', 'mob', '--dest', 'local.txt', '--replica', 'one', '--config-dir', configDir], { cwd: root, encoding: 'utf8' });
    assert.equal(download.status, 2);
    assert.match(download.stderr, /--replica needs a non-negative integer/);
    const fetch = spawnSync(process.execPath, [cli, 'fetch', '--host', 'mob', '--dest', '.', '--replica', '-1', '--config-dir', configDir, '--', 'artifact'], { cwd: root, encoding: 'utf8' });
    assert.equal(fetch.status, 2);
    assert.match(fetch.stderr, /--replica needs a non-negative integer/);
  });

  test('sync and recover reject a malformed --accept-root before SSH', () => {
    const { root, configDir } = configured();
    const badSync = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'mob', '--apply', '--accept-root', '1:nope', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(badSync.status, 2);
    assert.match(badSync.stderr, /accept-root/);
    const badRecover = spawnSync(process.execPath, [
      cli, 'recover', '--host', 'mob', '--accept-root', 'nope', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(badRecover.status, 2);
    assert.match(badRecover.stderr, /accept-root/);
    const conflict = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'mob', '--apply', '--replica', '0',
      '--accept-root', `1:sha256:${'0'.repeat(64)}`, '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /different replicas/);
    const plan = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'mob', '--plan', '--accept-root', `0:sha256:${'0'.repeat(64)}`,
      '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(plan.status, 2);
    assert.match(plan.stderr, /re-accept the root first/);
    const token = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'mob', '--apply', '--plan-token', 'token',
      '--accept-root', `0:sha256:${'0'.repeat(64)}`, '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(token.status, 2);
    assert.match(token.stderr, /re-accept the root first/);
  });

  test('run treats --apply=false as invalid instead of falling back to auto', () => {
    const { root, configDir } = configured();
    const result = spawnSync(process.execPath, [cli, 'run', '--host', 'mob', '--apply=false', '--config-dir', configDir, '--', 'true'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /boolean flags/);
  });

  test('run rejects conflicting plan flags and adopt', () => {
    const { root, configDir } = configured();
    const conflict = spawnSync(process.execPath, [cli, 'run', '--host', 'mob', '--plan', '--sync', 'plan', '--config-dir', configDir, '--', 'true'], { cwd: root, encoding: 'utf8' });
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /either --sync or --plan/);
    const adopt = spawnSync(process.execPath, [cli, 'run', '--host', 'mob', '--adopt', '--config-dir', configDir, '--', 'true'], { cwd: root, encoding: 'utf8' });
    assert.equal(adopt.status, 2);
    assert.match(adopt.stderr, /--adopt is only valid/);
  });
});

describe('tug init', () => {
  test('--workspace-file was removed and fails loudly', () => {
    const { root } = repository();
    const result = spawnSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--workspace-file'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /config-legacy: --workspace-file was removed in 0\.19/);
    assert.equal(fs.existsSync(path.join(root, 'tug.json')), false);
  });

  test('--config, TUG_CONFIG and FLEET_* fail fast', () => {
    const { root } = repository();
    const config = spawnSync(process.execPath, [cli, 'hosts', '--config', 'tug.json'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(config.status, 3, config.stderr);
    assert.match(config.stderr, /config-legacy: --config was removed in 0\.19/);

    for (const [name, value] of [['TUG_CONFIG', 'tug.json'], ['FLEET_CONFIG_DIR', '/tmp/old']]) {
      const result = spawnSync(process.execPath, [cli, 'hosts'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, [name]: value },
      });
      assert.equal(result.status, 3, `${name}: ${result.stderr}`);
      assert.match(result.stderr, new RegExp(`config-legacy: ${name} was removed in 0\\.19`));
      assert.match(result.stderr, /unset/);
    }
  });

  test('--clear=false does not clear the default', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'false-clear-config-'));
    const project = fs.mkdtempSync(path.join(tmp, 'false-clear-project-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'keep', '--config-dir', configDir], { cwd: project, stdio: 'pipe' });
    execFileSync(process.execPath, [cli, 'default', project, '--config-dir', configDir], { stdio: 'pipe' });
    const shown = JSON.parse(execFileSync(process.execPath, [cli, 'default', '--clear=false', '--json', '--config-dir', configDir], { encoding: 'utf8' }));
    assert.equal(shown.directory, fs.realpathSync(project));
  });

  test('tug hosts reports tags and auto-selection', () => {
    const { root } = repository();
    const configDir = fs.mkdtempSync(path.join(tmp, 'tags-config-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'tagged', '--tag', 'linux,gpu', '--config-dir', configDir], {
      cwd: root,
      stdio: 'pipe',
    });
    const output = execFileSync(process.execPath, [cli, 'hosts', '--tag', 'gpu', '--json', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    });
    const value = JSON.parse(output);
    assert.deepEqual(value.hosts[0].tags, ['linux', 'gpu']);
    assert.equal(value.selected, 'mob');
  });

  test('tug default serves projectless chats and tug hosts survives clearing it', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'default-config-'));
    const project = fs.mkdtempSync(path.join(tmp, 'default-project-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'defaulted', '--config-dir', configDir], {
      cwd: project,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [cli, 'default', project, '--config-dir', configDir], { stdio: 'pipe' });

    const shown = JSON.parse(execFileSync(process.execPath, [cli, 'default', '--json', '--config-dir', configDir], { encoding: 'utf8' }));
    assert.equal(shown.directory, project);

    const chat = path.join(tmp, '.config', 'openchamber', 'chats', 'session-cli');
    fs.mkdirSync(chat, { recursive: true });
    const selected = JSON.parse(execFileSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: chat,
      encoding: 'utf8',
    }));
    assert.equal(selected.workspace, 'defaulted');
    assert.equal(selected.hosts[0].alias, 'mob');

    execFileSync(process.execPath, [cli, 'default', '--clear', '--config-dir', configDir], { stdio: 'pipe' });
    const global = JSON.parse(execFileSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: chat,
      encoding: 'utf8',
    }));
    assert.equal(global.workspace, 'no project');
    assert.equal(global.hosts[0].alias, 'mob');
  });

  test('--config-dir writes the split configuration outside the repository', () => {
    const { root } = repository();
    const configDir = fs.mkdtempSync(path.join(tmp, 'config-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'split', '--config-dir', configDir], {
      cwd: root,
      stdio: 'pipe',
    });

    assert.equal(fs.existsSync(path.join(root, 'tug.json')), false);
    assert.equal(fs.existsSync(path.join(configDir, 'hosts.json')), true);
    assert.equal(fs.readdirSync(path.join(configDir, 'workspaces')).length, 1);
  });

  test('an existing registry alias creates the project without --ssh or --node', () => {
    const { root } = repository();
    const configDir = fs.mkdtempSync(path.join(tmp, 'self-init-config-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'registered', '--tag', 'linux', '--config-dir', configDir], {
      cwd: fs.mkdtempSync(path.join(tmp, 'self-init-first-')),
      stdio: 'pipe',
    });

    const created = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--requires', 'linux', '--excludes', 'target/,*.log', '--only', '/src,/docs', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /wrote .*workspaces/);
    const selected = JSON.parse(execFileSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    }));
    assert.deepEqual(selected.hosts.map((host) => host.alias), ['mob']);
    const projectFile = configPaths(root, { configDir }).projectFile;
    assert.deepEqual(JSON.parse(fs.readFileSync(projectFile, 'utf8')).only, ['/docs', '/src']);

    const again = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already exists/);
  });

  test('a fresh CLI self-init refuses to invent an exclude list', () => {
    const { root } = repository();
    const configDir = fs.mkdtempSync(path.join(tmp, 'self-init-no-excludes-config-'));
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { mob: { ssh: 'u@h' } },
    }));

    const result = spawnSync(process.execPath, [cli, 'init', '--host', 'mob', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /excludes/);
    assert.equal(fs.existsSync(path.join(configDir, 'workspaces')), false);
  });

  test('init --subtree writes the subtree project and reports its effective root', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'subtree-init-'));
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://example.invalid/team/cli-subtree.git']);
    const api = path.join(root, 'services', 'api');
    fs.mkdirSync(api, { recursive: true });
    fs.mkdirSync(path.join(root, 'services', 'web'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-init-config-'));
    writeHosts(configDir, { mob: { ssh: 'u@h' } });

    const result = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--subtree', 'services/api', '--excludes', '', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const paths = configPaths(api, { configDir });
    assert.match(result.stdout, new RegExp(paths.projectFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const saved = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    assert.deepEqual(saved.source, { kind: 'subtree', path: 'services/api' });
    assert.equal(saved.scope, 'checkout');
    assert.deepEqual(saved.excludes, []);
    assert.equal(loadConfig(api, { configDir }).dir, fs.realpathSync(api));

    const hosts = spawnSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: api,
      encoding: 'utf8',
    });
    assert.equal(hosts.status, 0, hosts.stderr);
    const value = JSON.parse(hosts.stdout);
    assert.equal(value.subtree, 'services/api');
    assert.equal(value.root, fs.realpathSync(api));
    assert.equal(value.workspace, 'api');

    const sibling = configPaths(path.join(root, 'services', 'web'), { configDir });
    assert.notEqual(sibling.projectId, paths.projectId);

    const refused = spawnSync(process.execPath, [
      cli, 'init', '--subtree', 'services/api', '--from', 'https://example.invalid/old', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /cannot be combined/);
  });

  test('init --id binds an explicit project identity and refuses a computed conflict', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'id-init-first-'));
    execFileSync('git', ['init', '-q', first]);
    execFileSync('git', ['-C', first, 'remote', 'add', 'origin', 'https://example.invalid/team/id-cli.git']);
    fs.mkdirSync(path.join(first, 'nested'));
    const second = fs.mkdtempSync(path.join(tmp, 'id-init-second-'));
    execFileSync('git', ['init', '-q', second]);
    execFileSync('git', ['-C', second, 'remote', 'add', 'origin', 'https://example.invalid/team/id-cli.git']);
    const configDir = fs.mkdtempSync(path.join(tmp, 'id-init-config-'));
    writeHosts(configDir, { mob: { ssh: 'u@h' } });
    const id = '0123456789abcdef0123456789abcdef';

    const bound = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--id', id, '--excludes', '', '--config-dir', configDir,
    ], { cwd: first, encoding: 'utf8' });
    assert.equal(bound.status, 0, bound.stderr);
    assert.equal(configPaths(path.join(first, 'nested'), { configDir }).projectId, id);
    const binding = path.join(
      configDir,
      'bindings',
      crypto.createHash('sha256').update(fs.realpathSync(first)).digest('hex'),
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(binding, 'utf8')), { version: 1, projectId: id });

    const conflict = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--id', 'fedcba9876543210fedcba9876543210', '--excludes', '', '--config-dir', configDir,
    ], { cwd: first, encoding: 'utf8' });
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /already bound/);

    const computed = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--excludes', '', '--config-dir', configDir,
    ], { cwd: second, encoding: 'utf8' });
    assert.equal(computed.status, 0, computed.stderr);
    const conflicting = spawnSync(process.execPath, [
      cli, 'init', '--host', 'mob', '--id', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--excludes', '', '--config-dir', configDir,
    ], { cwd: second, encoding: 'utf8' });
    assert.notEqual(conflicting.status, 0);
    assert.match(conflicting.stderr, /computed id/);
  });

  test('--from copies a previous project and --force allows a name-scoped source', () => {
    const source = fs.mkdtempSync(path.join(tmp, 'self-init-source-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'self-init-from-config-'));
    execFileSync(process.execPath, [cli, 'init', '--host', 'mob', '--ssh', 'u@h', '--name', 'shared', '--scope', 'name', '--config-dir', configDir], {
      cwd: source,
      stdio: 'pipe',
    });
    const sourceFile = path.join(configDir, 'workspaces', fs.readdirSync(path.join(configDir, 'workspaces'))[0]);
    const sourceId = path.basename(sourceFile, '.json');
    const target = repository().root;

    const refused = spawnSync(process.execPath, [
      cli, 'init', '--from', sourceId, '--config-dir', configDir,
    ], { cwd: target, encoding: 'utf8' });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /name-scoped/);

    const copied = spawnSync(process.execPath, [
      cli, 'init', '--from', sourceId, '--force', '--config-dir', configDir,
    ], { cwd: target, encoding: 'utf8' });
    assert.equal(copied.status, 0, copied.stderr);
    assert.match(copied.stdout, /wrote .*workspaces/);
    assert.equal(fs.existsSync(sourceFile), true);
  });
});

describe('shell argv display', () => {
  test('tug hosts shows a non-default shellArgv and omits the default', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'shell-argv-hosts-'));
    const configDir = path.join(root, 'config');
    fs.mkdirSync(configDir);
    writeHosts(configDir, { node: { ssh: 'u@h' } });
    writeProject(root, configDir, { name: 'shell-argv', shellArgv: ['bash', '-lc'] });
    const json = spawnSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).shellArgv, ['bash', '-lc']);
    const text = spawnSync(process.execPath, [cli, 'hosts', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /shellArgv\tbash -lc/);

    const plain = fs.mkdtempSync(path.join(tmp, 'shell-argv-default-'));
    const plainConfig = path.join(plain, 'config');
    fs.mkdirSync(plainConfig);
    writeHosts(plainConfig, { node: { ssh: 'u@h' } });
    writeProject(plain, plainConfig, { name: 'shell-argv-default' });
    const plainRun = spawnSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', plainConfig], {
      cwd: plain,
      encoding: 'utf8',
    });
    assert.equal(Object.hasOwn(JSON.parse(plainRun.stdout), 'shellArgv'), false);
  });
});

describe('host facts and auto selection', () => {
  test('tug hosts --probe adds live facts and keeps an unreachable row', { timeout: 30_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'hosts-probe-'));
    const configDir = path.join(root, 'config');
    fs.mkdirSync(configDir);
    writeHosts(configDir, { dead: { ssh: 'u@127.0.0.1', port: 1 } });
    writeProject(root, configDir, { name: 'hosts-probe', roots: { dead: path.join(root, 'remote') } });
    const plain = spawnSync(process.execPath, [cli, 'hosts', '--json', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(Object.hasOwn(JSON.parse(plain.stdout).hosts[0], 'reachable'), false);

    const probed = spawnSync(process.execPath, [cli, 'hosts', '--probe', '--json', '--config-dir', configDir], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(probed.status, 0, probed.stderr);
    const rows = JSON.parse(probed.stdout).hosts;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].alias, 'dead');
    assert.equal(rows[0].reachable, false);
    assert.equal(typeof rows[0].reason, 'string');
    assert.equal(rows[0].agent, null);
    assert.equal(rows[0].state, null);
    assert.equal(rows[0].space, null);
  });
});

const agentBinary = path.resolve(process.env.TUG_AGENT_BIN ?? 'agent/target/debug/tug-agent');

describe('CLI attached status through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('reports ATTACHED without probing a managed root', { timeout: 60_000 }, () => {
    const root = fs.mkdtempSync(path.join(tmp, 'attached-status-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const project = path.join(root, 'project');
    const remoteRoot = path.join(root, 'remote');
    for (const dir of [home, configDir, stateDir, project, remoteRoot]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { local: { ssh: 'u@local', port: 22, allow: ['attach'] } },
    }));
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_CONFIG_DIR: configDir,
      TUG_STATE_DIR: stateDir,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const run = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', env, timeout: 30_000,
    });
    const added = run(['attach', 'add', 'local', 'aosp', remoteRoot, '--config-dir', configDir], root);
    assert.equal(added.status, 0, added.stderr);
    const init = run(['init', '--attach', 'local:aosp', '--config-dir', configDir]);
    assert.equal(init.status, 0, init.stderr);

    const json = run(['status', '--host', 'local', '--json', '--config-dir', configDir]);
    assert.equal(json.status, 0, json.stderr);
    const value = JSON.parse(json.stdout);
    assert.equal(value.kind, 'attached');
    assert.equal(value.state, 'ATTACHED');
    assert.equal(value.root, remoteRoot);
    assert.equal(typeof value.space.freeBytes, 'number');
    assert.equal(typeof value.space.totalBytes, 'number');
    assert.equal(value.workspaceId, 'attached-local-aosp');

    const text = run(['status', '--host', 'local', '--config-dir', configDir]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /kind attached/);
    assert.match(text.stdout, /ATTACHED/);
    assert.match(text.stdout, new RegExp(remoteRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(text.stdout, /WORKSPACE_ROOT_CONFLICT/);

    const processes = run(['status', '--host', 'local', '--processes', '--json', '--config-dir', configDir]);
    assert.equal(processes.status, 0, processes.stderr);
    const withProcesses = JSON.parse(processes.stdout);
    assert.equal(withProcesses.processes.available, false);
    assert.match(withProcesses.processes.reason, /attached projects/);

    const human = run(['status', '--host', 'local', '--processes', '--config-dir', configDir]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /processes: unavailable \(attached projects have no replica pool\)/);

    // A secondary root is a separate registration and a separate list line.
    const secondary = path.join(root, 'secondary');
    fs.mkdirSync(secondary);
    const addRoot = run(['attach', 'add-root', 'local', 'aosp', 'out', secondary, '--config-dir', configDir], root);
    assert.equal(addRoot.status, 0, addRoot.stderr);
    const listed = run(['attach', 'list', '--config-dir', configDir], root);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, new RegExp(`local:aosp@out ${secondary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const configWithRoot = JSON.parse(fs.readFileSync(path.join(configDir, 'hosts.json'), 'utf8'));
    assert.deepEqual(configWithRoot.hosts.local.attachments.aosp.roots, { out: secondary });
    const rootStatus = run(['status', '--host', 'local', '--json', '--config-dir', configDir]);
    assert.equal(rootStatus.status, 0, rootStatus.stderr);
    const rootValue = JSON.parse(rootStatus.stdout);
    assert.deepEqual(rootValue.roots.map((entry) => entry.rootName), ['out']);
    assert.equal(rootValue.roots[0].root, secondary);
    const removeRoot = run(['attach', 'remove-root', 'local', 'aosp', 'out', '--config-dir', configDir], root);
    assert.equal(removeRoot.status, 0, removeRoot.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'hosts.json'), 'utf8')).hosts.local.attachments.aosp.roots, undefined);
    assert.equal(fs.existsSync(secondary), true, 'remove-root deleted the root');
    const listedAfter = run(['attach', 'list', '--config-dir', configDir], root);
    assert.doesNotMatch(listedAfter.stdout, /aosp@out/);

    // A replaced root keeps reporting the attachment with an identity label instead of crashing.
    fs.rmSync(remoteRoot, { recursive: true, force: true });
    fs.mkdirSync(remoteRoot);
    const replaced = run(['status', '--host', 'local', '--json', '--config-dir', configDir]);
    assert.equal(replaced.status, 0, replaced.stderr);
    const replacedValue = JSON.parse(replaced.stdout);
    assert.notEqual(replacedValue.identity, 'same');
    assert.ok(['replaced', 'unverifiable'].includes(replacedValue.identity), replacedValue.identity);
    assert.equal(replacedValue.state, 'ATTACHED');
    assert.equal('space' in replacedValue, false, 'a failed attach has no space');
    const replacedHuman = run(['status', '--host', 'local', '--config-dir', configDir]);
    assert.equal(replacedHuman.status, 0, replacedHuman.stderr);
    assert.match(replacedHuman.stdout, new RegExp(`status: ${attachedState(replacedValue.identity).label}`));

    // A missing root reports the identity error with its own next step.
    fs.rmSync(remoteRoot, { recursive: true, force: true });
    const missing = run(['status', '--host', 'local', '--json', '--config-dir', configDir]);
    assert.equal(missing.status, 0, missing.stderr);
    const missingValue = JSON.parse(missing.stdout);
    assert.equal(missingValue.identity, 'missing');
    assert.equal(missingValue.root, remoteRoot);
    const missingHuman = run(['status', '--host', 'local', '--config-dir', configDir]);
    assert.equal(missingHuman.status, 0, missingHuman.stderr);
    assert.match(missingHuman.stdout, /status: Root missing/);
  });
});

describe('CLI scratch transfer through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('fetch --scratch reads a freshly uploaded file', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'scratch-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const destination = path.join(root, 'out');
    fs.mkdirSync(home);
    fs.mkdirSync(configDir);
    fs.mkdirSync(stateDir);
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { local: { ssh: 'u@local', port: 22 } },
    }));
    fs.writeFileSync(path.join(root, 'input.txt'), 'scratch through the CLI\n');
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n`);
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const uploaded = spawnSync(process.execPath, [
      cli, 'upload', 'input.txt', '--host', 'local', '--to', 'input.txt', '--config-dir', configDir,
    ], { cwd: root, encoding: 'utf8', env });
    assert.equal(uploaded.status, 0, uploaded.stderr);
    const fetched = spawnSync(process.execPath, [
      cli, 'fetch', '--host', 'local', '--dest', destination, '--scratch', '--config-dir', configDir, '--', 'input.txt',
    ], { cwd: root, encoding: 'utf8', env });
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.equal(fs.readFileSync(path.join(destination, 'input.txt'), 'utf8'), 'scratch through the CLI\n');
  });
});

describe('CLI doctor and host=auto through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  function localSetup(name) {
    const root = fs.mkdtempSync(path.join(tmp, name));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_CONFIG_DIR: configDir,
      TUG_STATE_DIR: stateDir,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    return { root, home, configDir, stateDir, project, env };
  }

  test('tug doctor reports state-root facts and the standalone agent uses the same payload', { timeout: 60_000 }, () => {
    const setup = localSetup('doctor-facts-');
    writeHosts(setup.configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(setup.project, setup.configDir, { name: 'doctor-facts', roots: { local: path.join(setup.root, 'remote') } });
    const run = (args, cwd = setup.project) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', env: setup.env, timeout: 30_000,
    });
    const json = run(['doctor', '--host', 'local', '--json', '--config-dir', setup.configDir]);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout).hosts[0];
    assert.equal(report.alias, 'local');
    assert.equal(report.protocol.major, 1);
    assert.equal(typeof report.agent.version, 'string');
    for (const key of ['state', 'workspaceState']) {
      assert.equal(typeof report[key].path, 'string');
      assert.equal(typeof report[key].fsType, 'string');
      assert.equal(typeof report[key].network, 'boolean');
      assert.equal(typeof report[key].writable, 'boolean');
      assert.equal(typeof report[key].freeBytes, 'number');
      assert.equal(typeof report[key].totalBytes, 'number');
    }
    assert.ok(Array.isArray(report.warnings));

    const text = run(['doctor', '--host', 'local', '--config-dir', setup.configDir]);
    assert.equal(text.status, 0, text.stderr);
    for (const key of ['state', 'workspaceState']) {
      assert.match(text.stdout, new RegExp(`^  ${key} `, 'm'));
      // The text line carries the same filesystem type the JSON reports; naming the expected
      // filesystems here would only repeat the host platform's vocabulary.
      assert.ok(
        text.stdout.includes(`(${report[key].fsType},`),
        `${key} prints the fsType from --json (${report[key].fsType})`,
      );
    }

    const standalone = spawnSync(agentBinary, ['doctor'], {
      cwd: setup.root,
      encoding: 'utf8',
      env: { ...setup.env },
      timeout: 30_000,
    });
    assert.equal(standalone.status, 0, standalone.stderr);
    const direct = JSON.parse(standalone.stdout).result;
    for (const key of ['state', 'workspaceState']) {
      for (const field of ['path', 'fsType', 'network', 'writable', 'totalBytes']) {
        assert.deepEqual(direct[key][field], report[key][field], `${key}.${field}`);
      }
      assert.equal(typeof direct[key].freeBytes, 'number');
      assert.equal(typeof report[key].freeBytes, 'number');
    }
    assert.deepEqual(direct.warnings, report.warnings);
  });

  test('host=auto reuses the selection scan for a managed run', { timeout: 60_000 }, () => {
    const setup = localSetup('auto-managed-');
    writeHosts(setup.configDir, { local: { ssh: 'u@local', port: 22 } });
    const remoteRoot = path.join(setup.root, 'remote');
    writeProject(setup.project, setup.configDir, {
      name: 'auto-managed',
      roots: { local: remoteRoot },
      excludes: [],
    });
    fs.writeFileSync(path.join(setup.project, 'file.txt'), 'selected once\n');
    const run = spawnSync(process.execPath, [
      cli, 'run', '--host', 'auto', '--json', '--config-dir', setup.configDir, '--', 'sh', '-c', 'cat file.txt',
    ], { cwd: setup.project, encoding: 'utf8', env: setup.env, timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    const value = JSON.parse(run.stdout);
    assert.equal(value.host, 'local');
    assert.equal(value.exitCode, 0);
    assert.equal(value.scan.scans, 1, 'selection and sync share one local scan');
  });

  test('host=auto skips an unreachable candidate and reports every dead candidate', { timeout: 60_000 }, () => {
    const setup = localSetup('auto-run-');
    writeHosts(setup.configDir, {
      dead: { ssh: 'u@127.0.0.1', port: 1 },
      local: { ssh: 'u@local', port: 22 },
    });
    const run = (args) => spawnSync(process.execPath, [cli, ...args], {
      cwd: setup.root, encoding: 'utf8', env: setup.env, timeout: 30_000,
    });
    const executed = run(['run', '--scratch', '--host', 'auto', '--config-dir', setup.configDir, '--', 'sh', '-c', 'echo auto-ok']);
    assert.equal(executed.status, 0, executed.stderr);
    assert.equal(executed.stdout, 'auto-ok\n');

    const deadConfig = path.join(setup.root, 'dead-config');
    fs.mkdirSync(deadConfig);
    writeHosts(deadConfig, {
      first: { ssh: 'u@127.0.0.1', port: 1 },
      second: { ssh: 'u@127.0.0.1', port: 2 },
    });
    const failing = path.join(setup.root, 'ssh-fail');
    fs.writeFileSync(failing, '#!/bin/sh\nexit 255\n');
    fs.chmodSync(failing, 0o755);
    const refused = spawnSync(process.execPath, [
      cli, 'run', '--scratch', '--host', 'auto', '--config-dir', deadConfig, '--', 'true',
    ], { cwd: setup.root, encoding: 'utf8', env: { ...setup.env, TUG_SSH_PATH: failing }, timeout: 30_000 });
    assert.equal(refused.status, 4, refused.stderr);
    assert.match(refused.stderr, /node-unreachable/);
    assert.match(refused.stderr, /first \(/);
    assert.match(refused.stderr, /second \(/);
  });

  test('other commands keep auto as a usage error', () => {
    const setup = localSetup('auto-usage-');
    writeHosts(setup.configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(setup.project, setup.configDir, { name: 'auto-usage', roots: { local: path.join(setup.root, 'remote') } });
    const status = spawnSync(process.execPath, [cli, 'status', '--host', 'auto', '--config-dir', setup.configDir], {
      cwd: setup.project, encoding: 'utf8', env: setup.env, timeout: 30_000,
    });
    assert.notEqual(status.status, 0);
    assert.match(status.stderr, /unknown host/);
  });
});

describe('CLI subtree status through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('reports the subtree path and effective root', { timeout: 60_000 }, () => {
    const root = fs.mkdtempSync(path.join(tmp, 'subtree-status-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const repository = path.join(root, 'repository');
    const remoteRoot = path.join(root, 'remote');
    for (const dir of [home, configDir, stateDir, repository, remoteRoot]) fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', repository]);
    execFileSync('git', ['-C', repository, 'remote', 'add', 'origin', 'https://example.invalid/team/status-subtree.git']);
    const api = path.join(repository, 'services', 'api');
    fs.mkdirSync(api, { recursive: true });
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_CONFIG_DIR: configDir,
      TUG_STATE_DIR: stateDir,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const run = (args, cwd) => spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: 'utf8', env, timeout: 30_000,
    });

    const init = run(['init', '--host', 'local', '--subtree', 'services/api', '--excludes', '', '--config-dir', configDir], repository);
    assert.equal(init.status, 0, init.stderr);
    const paths = configPaths(api, { configDir });
    const project = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    writeJson(paths.projectFile, { ...project, roots: { local: remoteRoot } });

    const json = run(['status', '--host', 'local', '--json', '--config-dir', configDir], api);
    assert.equal(json.status, 0, json.stderr);
    const value = JSON.parse(json.stdout);
    assert.equal(value.subtree, 'services/api');
    assert.equal(value.root, fs.realpathSync(api));

    const text = run(['status', '--host', 'local', '--config-dir', configDir], api);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /subtree: services\/api \(root /);
  });
});

describe('CLI exec through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('tug exec is a never run, keeps an excluded replica file and keeps the --json keys', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'exec-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'app through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'exec-cli', roots: { local: remoteRoot }, excludes: ['cache/'] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };

    const sync = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'local', '--apply', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(sync.status, 0, sync.stderr);
    fs.mkdirSync(path.join(remoteRoot, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(remoteRoot, 'cache/blob'), 'BLOB\n');

    const text = spawnSync(process.execPath, [
      cli, 'exec', '--host', 'local', '--config-dir', configDir, '--', 'sh', '-c', 'cat cache/blob',
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(text.status, 0, text.stderr);
    assert.equal(text.stdout, 'BLOB\n');
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'cache/blob'), 'utf8'), 'BLOB\n');

    const json = spawnSync(process.execPath, [
      cli, 'exec', '--host', 'local', '--json', '--config-dir', configDir, '--', 'true',
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(json.status, 0, json.stderr);
    const output = JSON.parse(json.stdout);
    assert.deepEqual(
      Object.keys(output).sort(),
      ['exitCode', 'generation', 'jobId', 'manifestDigest', 'replicaId', 'state'],
    );
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'cache/blob'), 'utf8'), 'BLOB\n');

    const run = spawnSync(process.execPath, [
      cli, 'run', '--host', 'local', '--json', '--config-dir', configDir, '--', 'true',
    ], { cwd: project, encoding: 'utf8', env, timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    const runJson = JSON.parse(run.stdout);
    for (const phase of [
      'matcherCompile', 'scanWalk', 'scanHash', 'claimAcquire', 'syncBegin',
      'entriesUpload', 'plan', 'commit', 'execStartRtt', 'command', 'release', 'total',
    ]) {
      assert.equal(typeof runJson.timings[phase], 'number', `timings.${phase}`);
    }
    assert.equal(runJson.scan.scans, 1, 'a run walks the tree exactly once');
    assert.ok(runJson.scan.hashed >= 1);
    assert.ok(runJson.scan.bytesHashed > 0);
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'cache/blob'), 'utf8'), 'BLOB\n');

    const timed = spawnSync(process.execPath, [
      cli, 'run', '--host', 'local', '--config-dir', configDir, '--', 'true',
    ], { cwd: project, encoding: 'utf8', env: { ...env, TUG_TIMINGS: '1' }, timeout: 60_000 });
    assert.equal(timed.status, 0, timed.stderr);
    assert.doesNotMatch(timed.stdout, /timings/);
    assert.match(timed.stderr, /tug: timings: matcherCompile=\d+ms .* total=\d+ms/);
    assert.match(timed.stderr, /tug: scan: scans=1 files=\d+ hashed=\d+ bytesHashed=\d+/);
  });
});

describe('CLI status processes through a local transport', {
  skip: !fs.existsSync(agentBinary)
    ? `agent binary not built at ${agentBinary}`
    : process.platform !== 'linux' ? 'the /proc process scan is Linux-only' : false,
}, () => {
  test('reports a process in a free replica as unclaimed', { timeout: 90_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'processes-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'processes through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'processes-cli', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const sync = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'local', '--apply', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 60_000 });
    assert.equal(sync.status, 0, sync.stderr);

    const child = spawn(process.execPath, [
      '-e', `process.chdir(${JSON.stringify(remoteRoot)}); setTimeout(() => {}, 60000);`,
    ], { stdio: 'ignore' });
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          if (fs.readlinkSync(`/proc/${child.pid}/cwd`) === remoteRoot) break;
        } catch {
          // The child is still starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const status = spawnSync(process.execPath, [
        cli, 'status', '--host', 'local', '--processes', '--json', '--config-dir', configDir,
      ], { cwd: project, encoding: 'utf8', env, timeout: 60_000 });
      assert.equal(status.status, 0, status.stderr);
      const value = JSON.parse(status.stdout);
      assert.equal(value.processes.available, true, value.processes.reason);
      assert.ok(
        value.processes.unclaimed.some((row) => row.pid === child.pid && row.replicaId === 0),
        JSON.stringify(value.processes),
      );

      const text = spawnSync(process.execPath, [
        cli, 'status', '--host', 'local', '--processes', '--config-dir', configDir,
      ], { cwd: project, encoding: 'utf8', env, timeout: 60_000 });
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /processes: \d+ unclaimed, \d+ claimed, \d+ stale, \d+ unknown/);
      assert.match(text.stdout, new RegExp(`unclaimed pid ${child.pid} replica 0 `));
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('CLI workspaces own through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('lists the foreign paths and grants only with --yes', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'own-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, remoteRoot, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'app through the CLI\n');
    fs.writeFileSync(path.join(remoteRoot, 'existing.txt'), 'existing\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'own-cli', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };

    const adopt = spawnSync(process.execPath, [
      cli, 'sync', '--host', 'local', '--apply', '--adopt', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(adopt.status, 0, adopt.stderr);
    fs.writeFileSync(path.join(remoteRoot, 'late.txt'), 'late\n');

    const dry = spawnSync(process.execPath, [
      cli, 'workspaces', 'own', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /foreign 1 path/);
    assert.match(dry.stdout, /late\.txt/);
    assert.match(dry.stdout, /not granted/);
    assert.equal(fs.existsSync(path.join(remoteRoot, 'late.txt')), true, 'a dry run must not grant or delete');

    const granted = spawnSync(process.execPath, [
      cli, 'workspaces', 'own', '--host', 'local', '--yes', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(granted.status, 0, granted.stderr);
    assert.match(granted.stdout, /late\.txt/);
    assert.match(granted.stdout, /granted/);
    assert.equal(fs.existsSync(path.join(remoteRoot, 'late.txt')), false);

    const clean = spawnSync(process.execPath, [
      cli, 'workspaces', 'own', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /foreign 0 path/);
    assert.match(clean.stdout, /no grant required/);
  });
});


describe('CLI recover through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('reports every blocked replica instead of READY', { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'recover-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'app through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'recover-cli', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = stateDir;
    const client = await connectProcess(agentBinary);
    try {
      await syncWorkspace(client, {
        workspaceId: 'recover-cli',
        source: path.join(project),
        root: remoteRoot,
        excludes: [],
        mode: 'apply',
      });
      const matcherDigest = await compileMatcherDigest(client, []);
      const options = { workspaceId: 'recover-cli', root: remoteRoot, excludes: [], matcherDigest };
      const zero = await acquireClaim(client, { ...options, prefer: 0 });
      const derived = await acquireClaim(client, options);
      try {
        assert.equal(derived.replicaId, 1);
        await syncWorkspace(client, {
          workspaceId: 'recover-cli',
          source: path.join(project),
          root: remoteRoot,
          excludes: [],
          mode: 'apply',
          claim: derived,
        });
      } finally {
        await derived.release();
        await zero.release();
      }
      // A state file that parses but records another root blocks the derived replica.
      const stateFile = path.join(stateDir, 'recover-cli', 'replicas', '1', 'state.json');
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state.root = '/somewhere/else';
      fs.writeFileSync(stateFile, JSON.stringify(state));
    } finally {
      client.close();
      if (previousState === undefined) delete process.env.TUG_AGENT_STATE_DIR;
      else process.env.TUG_AGENT_STATE_DIR = previousState;
    }

    const text = spawnSync(process.execPath, [
      cli, 'recover', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /RECOVERY/);
    assert.doesNotMatch(text.stdout, /READY/);
    assert.match(text.stdout, /replica 1: ROOT_MISMATCH/);

    const json = spawnSync(process.execPath, [
      cli, 'recover', '--host', 'local', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(json.status, 0, json.stderr);
    const result = JSON.parse(json.stdout);
    assert.equal(result.state, 'RECOVERY');
    assert.equal(result.blocked.length, 1);
    assert.equal(result.blocked[0].replicaId, 1);
    assert.equal(result.blocked[0].code, 'ROOT_MISMATCH');
  });

  test('prints consent for a journaled replica 0 whose recovery fails on the root', { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'recover-consent-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'consent through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'recover-consent', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = stateDir;
    const client = await connectProcess(agentBinary);
    try {
      await syncWorkspace(client, {
        workspaceId: 'recover-consent',
        source: path.join(project),
        root: remoteRoot,
        excludes: [],
        mode: 'apply',
      });
    } finally {
      client.close();
      if (previousState === undefined) delete process.env.TUG_AGENT_STATE_DIR;
      else process.env.TUG_AGENT_STATE_DIR = previousState;
    }

    const workspaceState = path.join(stateDir, 'recover-consent');
    const stateFile = path.join(workspaceState, 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const actual = fs.statSync(remoteRoot);
    fs.writeFileSync(path.join(workspaceState, 'journal.json'), JSON.stringify({
      schema: 3,
      txnId: 'cli-consent-txn',
      workspace: 'recover-consent',
      baseGeneration: state.generation,
      phase: 'applying',
      policy: { excludes: [] },
      matcherDigest: state.policy.matcherDigest,
      claimId: 'cli-consent-claim',
      replicaId: 0,
      entries: [],
      rootIdentity: { dev: actual.dev, ino: actual.ino },
      startedAt: Date.now(),
    }));
    state.rootIdentity = { dev: actual.dev + 1, ino: actual.ino };
    fs.writeFileSync(stateFile, JSON.stringify(state));

    const result = spawnSync(process.execPath, [
      cli, 'recover', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ROOT_MISMATCH/);
    assert.match(result.stderr, /consent: tug recover --host local --accept-root sha256:[0-9a-f]{64}/);
  });
});

describe('CLI workspaces list/remove through a local transport', { skip: !fs.existsSync(agentBinary) && `agent binary not built at ${agentBinary}` }, () => {
  test('lists a managed workspace and removes it only with --yes', { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'admin-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'admin through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'admin-cli', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = stateDir;
    const client = await connectProcess(agentBinary);
    try {
      await syncWorkspace(client, {
        workspaceId: 'admin-cli',
        source: project,
        root: remoteRoot,
        excludes: [],
        mode: 'apply',
      });
    } finally {
      client.close();
      if (previousState === undefined) delete process.env.TUG_AGENT_STATE_DIR;
      else process.env.TUG_AGENT_STATE_DIR = previousState;
    }
    const stateDirEntry = path.join(stateDir, 'admin-cli');
    assert.equal(fs.existsSync(stateDirEntry), true);
    assert.equal(fs.existsSync(remoteRoot), true);

    const listed = spawnSync(process.execPath, [
      cli, 'workspaces', 'list', '--host', 'local', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(listed.status, 0, listed.stderr);
    const workspaces = JSON.parse(listed.stdout).workspaces;
    const entry = workspaces.find((workspace) => workspace.workspaceId === 'admin-cli');
    assert.ok(entry, listed.stdout);
    assert.equal(entry.kind, 'managed');
    assert.equal(entry.root, remoteRoot);

    const sized = spawnSync(process.execPath, [
      cli, 'workspaces', 'list', '--host', 'local', '--sizes', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(sized.status, 0, sized.stderr);
    assert.match(sized.stdout, /size: \d+ bytes in \d+ entries/);

    const plan = spawnSync(process.execPath, [
      cli, 'workspaces', 'remove', 'admin-cli', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /not removed/);
    assert.equal(fs.existsSync(stateDirEntry), true);
    assert.equal(fs.existsSync(remoteRoot), true);

    const removed = spawnSync(process.execPath, [
      cli, 'workspaces', 'remove', 'admin-cli', '--host', 'local', '--yes', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(fs.existsSync(stateDirEntry), false);
    assert.equal(fs.existsSync(remoteRoot), false);
  });

  test('evicts one derived replica only with --yes and refuses a held-backed replica', { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'evict-cli-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'evict through the CLI\n');
    writeHosts(configDir, { local: { ssh: 'u@local', port: 22 } });
    writeProject(project, configDir, { name: 'evict-cli', roots: { local: remoteRoot }, excludes: [] });
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = stateDir;
    const client = await connectProcess(agentBinary);
    try {
      await syncWorkspace(client, {
        workspaceId: 'evict-cli',
        source: project,
        root: remoteRoot,
        excludes: [],
        mode: 'apply',
      });
      const matcherDigest = await compileMatcherDigest(client, []);
      const options = { workspaceId: 'evict-cli', root: remoteRoot, excludes: [], matcherDigest };
      const zero = await acquireClaim(client, { ...options, prefer: 0 });
      const derived = await acquireClaim(client, options);
      try {
        assert.equal(derived.replicaId, 1);
        await syncWorkspace(client, {
          workspaceId: 'evict-cli',
          source: project,
          root: remoteRoot,
          excludes: [],
          mode: 'apply',
          claim: derived,
        });
      } finally {
        await derived.release();
        await zero.release();
      }
    } finally {
      client.close();
      if (previousState === undefined) delete process.env.TUG_AGENT_STATE_DIR;
      else process.env.TUG_AGENT_STATE_DIR = previousState;
    }
    const derivedState = path.join(stateDir, 'evict-cli', 'replicas', '1');
    const derivedRoot = path.join(remoteRoot + '.tug', 'replicas', '1');
    assert.equal(fs.existsSync(derivedState), true);
    assert.equal(fs.existsSync(derivedRoot), true);

    const plan = spawnSync(process.execPath, [
      cli, 'workspaces', 'evict', 'evict-cli', '--replica', '1', '--host', 'local', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /would evict/);
    assert.equal(fs.existsSync(derivedRoot), true, 'a plan must not evict');

    // An adopted derived replica is not Tug-owned: --yes reports evicted:false and exits non-zero.
    // Edit the origin as text: birthNs exceeds JS's safe integer range and must not be round-tripped
    // through JSON.parse/stringify.
    const stateFile = path.join(derivedState, 'state.json');
    const original = fs.readFileSync(stateFile, 'utf8');
    const adopted = original.replace(/"origin":\s*"created"/, '"origin": "adopted"');
    assert.notEqual(adopted, original, 'the derived state must record its origin');
    fs.writeFileSync(stateFile, adopted);
    const refused = spawnSync(process.execPath, [
      cli, 'workspaces', 'evict', 'evict-cli', '--replica', '1', '--host', 'local', '--yes', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.notEqual(refused.status, 0);
    assert.equal(JSON.parse(refused.stdout).evicted, false, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stderr, /not-owned/);
    assert.equal(fs.existsSync(derivedRoot), true);

    fs.writeFileSync(stateFile, original);
    const evicted = spawnSync(process.execPath, [
      cli, 'workspaces', 'evict', 'evict-cli', '--replica', '1', '--host', 'local', '--yes', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(evicted.status, 0, evicted.stderr);
    const applied = JSON.parse(evicted.stdout);
    assert.equal(applied.evicted, true);
    assert.equal(applied.replicaId, 1);
    assert.equal(fs.existsSync(derivedRoot), false);
    assert.equal(fs.existsSync(derivedState), false);
  });

  test('lists and removes with only a host registry', { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'admin-hosts-only-'));
    const home = path.join(root, 'home');
    const configDir = path.join(root, 'config');
    const stateDir = path.join(root, 'state');
    const remoteRoot = path.join(root, 'remote');
    const project = path.join(root, 'project');
    for (const dir of [home, configDir, stateDir, project]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(project, 'app.txt'), 'hosts only\n');
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { local: { ssh: 'u@local', port: 22 } },
    }, null, 2));
    const wrapper = path.join(root, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    const env = {
      ...process.env,
      HOME: home,
      TUG_AGENT_BIN: agentBinary,
      TUG_AGENT_STATE_DIR: stateDir,
      TUG_SSH_PATH: wrapper,
    };
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = stateDir;
    const client = await connectProcess(agentBinary);
    try {
      await syncWorkspace(client, {
        workspaceId: 'hosts-only',
        source: project,
        root: remoteRoot,
        excludes: [],
        mode: 'apply',
      });
    } finally {
      client.close();
      if (previousState === undefined) delete process.env.TUG_AGENT_STATE_DIR;
      else process.env.TUG_AGENT_STATE_DIR = previousState;
    }
    const stateDirEntry = path.join(stateDir, 'hosts-only');
    assert.equal(fs.existsSync(stateDirEntry), true);

    const listed = spawnSync(process.execPath, [
      cli, 'workspaces', 'list', '--host', 'local', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(listed.status, 0, listed.stderr);
    const workspaces = JSON.parse(listed.stdout).workspaces;
    assert.deepEqual(workspaces.map((entry) => entry.workspaceId), ['hosts-only']);
    assert.equal(workspaces[0].root, remoteRoot);

    const removed = spawnSync(process.execPath, [
      cli, 'workspaces', 'remove', 'hosts-only', '--host', 'local', '--yes', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(fs.existsSync(stateDirEntry), false);
    assert.equal(fs.existsSync(remoteRoot), false);

    const tombstone = path.join(stateDir, '.remove-ghost@123');
    fs.mkdirSync(tombstone);

    const unknown = spawnSync(process.execPath, [
      cli, 'workspaces', 'remove', 'ghost', '--host', 'local', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(unknown.status, 0, unknown.stderr);
    const parsed = JSON.parse(unknown.stdout);
    assert.equal(parsed.workspaceId, 'ghost');
    assert.equal(parsed.removed, false);
    assert.equal(parsed.reason, 'unknown');
    assert.equal(fs.existsSync(tombstone), true, 'a dry run must not collect the tombstone');

    const healed = spawnSync(process.execPath, [
      cli, 'workspaces', 'remove', 'ghost', '--host', 'local', '--yes', '--json', '--config-dir', configDir,
    ], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(healed.status, 0, healed.stderr);
    assert.equal(JSON.parse(healed.stdout).reason, 'unknown');
    assert.equal(fs.existsSync(tombstone), false, 'the CLI must call the agent to heal a tombstone');
  });
});
