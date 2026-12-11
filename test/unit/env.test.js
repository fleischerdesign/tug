import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { configDirOf, loadConfig } from '../../dist/config.js';
import {
  agentPathOverride,
  assertNoRemovedEnvironment,
  configDirOverride,
  irohBinOverride,
  sshPathOverride,
  stateDirOverride,
} from '../../dist/env.js';
import { makeProject } from '../helpers/config.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-env-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('environment overrides', () => {
  test('each TUG_* name is read directly', () => {
    const env = {
      TUG_CONFIG_DIR: '/config',
      TUG_STATE_DIR: '/state',
      TUG_AGENT_PATH: '/bin/agent',
      TUG_SSH_PATH: '/bin/ssh',
      TUG_IROH_BIN: '/bin/iroh',
    };
    assert.equal(configDirOverride(env), '/config');
    assert.equal(stateDirOverride(env), '/state');
    assert.equal(agentPathOverride(env), '/bin/agent');
    assert.equal(sshPathOverride(env), '/bin/ssh');
    assert.equal(irohBinOverride(env), '/bin/iroh');
    assert.equal(configDirOf({ configDir: '/explicit' }), '/explicit');
  });

  test('a removed Fleet name is not a fallback', () => {
    const env = { FLEET_CONFIG_DIR: '/old', FLEET_STATE_DIR: '/old-state' };
    assert.equal(configDirOverride(env), undefined);
    assert.equal(stateDirOverride(env), undefined);
  });
});

describe('removed names fail fast', () => {
  test('FLEET_* and TUG_CONFIG are refused', () => {
    assert.throws(
      () => assertNoRemovedEnvironment({ FLEET_CONFIG_DIR: '/old' }),
      (error) => error.code === 'config-legacy' && /FLEET_CONFIG_DIR/.test(error.message) && /unset/.test(error.message),
    );
    assert.throws(
      () => assertNoRemovedEnvironment({ FLEET_AGENT_PATH: '/bin/old' }),
      (error) => error.code === 'config-legacy' && /FLEET_AGENT_PATH/.test(error.message),
    );
    assert.throws(
      () => assertNoRemovedEnvironment({ TUG_CONFIG: 'tug.json' }),
      (error) => error.code === 'config-legacy'
        && /TUG_CONFIG was removed/.test(error.message)
        && /TUG_CONFIG_DIR/.test(error.details?.hint ?? ''),
    );
  });

  test('a clean environment passes', () => {
    assert.doesNotThrow(() => assertNoRemovedEnvironment({ TUG_CONFIG_DIR: '/config' }));
  });
});

describe('data kept from earlier releases', () => {
  test('rootBase still selects the legacy default root for a project that records it', () => {
    const { directory, configDir } = makeProject('env-rootbase-', {
      name: 'proj',
      roots: {},
      rootBase: '~/.cache/openchamber-fleet',
    });
    const loaded = loadConfig(directory, { configDir });
    assert.equal(loaded.hosts.node.root, '~/.cache/openchamber-fleet/proj');
  });
});
