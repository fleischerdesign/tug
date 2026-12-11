import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import plugin from '../../dist/plugin/index.js';
import { configPaths } from '../../dist/config.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-fallback-'));
const oldConfigDir = process.env.TUG_CONFIG_DIR;
after(() => {
  if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
  else process.env.TUG_CONFIG_DIR = oldConfigDir;
  fs.rmSync(root, { recursive: true, force: true });
});

function writeProject(configDir, directory, body) {
  fs.mkdirSync(path.join(configDir, 'workspaces'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: { worker: { ssh: 'user@example', attachments: { aosp: { root: '/remote/tree' } } } },
  }));
  const paths = configPaths(directory, { configDir });
  fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
  fs.writeFileSync(paths.projectFile, body);
}

async function harness(directory, sessionGet, permission = async () => {}) {
  const native = new Map();
  const calls = [];
  for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'patch']) {
    native.set(name, {
      name,
      execute: async (input) => {
        calls.push({ name, input });
        return { content: `local:${name}`, output: { local: true } };
      },
    });
  }
  const editor = {
    get: (name) => native.get(name),
    update: (name, change) => { const tool = native.get(name); if (tool) change(tool); },
    add: (tool) => native.set(tool.name, tool),
    remove: (name) => native.delete(name),
  };
  const storage = new Map();
  const ctx = {
    location: { directory },
    tool: { transform: async (edit) => edit(editor) },
    session: { get: sessionGet },
    permission: { assert: permission },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => { storage.set(key, value); },
      remove: async (key) => { storage.delete(key); },
      scan: async () => ({ entries: [] }),
    },
  };
  const cleanup = await plugin.setup(ctx);
  return { native, calls, cleanup, tools: native };
}

const context = { sessionID: 'ses_fallback' };

describe('attached routing never falls back across hosts', () => {
  test('tug_run asserts both the run and shell permissions for an attached project', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'permission-'));
    const configDir = fs.mkdtempSync(path.join(root, 'permission-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'attached',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
    process.env.TUG_CONFIG_DIR = configDir;
    const actions = [];
    const { cleanup, tools } = await harness(
      directory,
      async () => ({ location: { directory } }),
      async (input) => {
        actions.push(input.action);
        if (input.action === 'shell') throw new Error('shell denied');
      },
    );
    try {
      await assert.rejects(
        () => tools.get('tug_run').execute({ argv: ['true'] }, context),
        /shell denied/,
      );
      assert.ok(actions.includes('tug.run'), 'tug.run was not asserted');
      assert.ok(actions.includes('shell'), 'shell was not asserted');
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });

  test('an attached background run refuses without the supervisor and never falls back', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'background-'));
    const configDir = fs.mkdtempSync(path.join(root, 'background-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'attached',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
    const previousConfig = process.env.TUG_CONFIG_DIR;
    const previousState = process.env.TUG_STATE_DIR;
    const previousSupervisor = process.env.TUG_SUPERVISOR;
    process.env.TUG_CONFIG_DIR = configDir;
    process.env.TUG_STATE_DIR = fs.mkdtempSync(path.join(root, 'background-state-'));
    process.env.TUG_SUPERVISOR = 'off';
    const { calls, cleanup, tools } = await harness(directory, async () => ({ location: { directory } }));
    try {
      await assert.rejects(
        () => tools.get('tug_run').execute({ argv: ['true'], background: true }, context),
        (error) => error.code === 'SUPERVISOR_UNAVAILABLE' && error.retryable === true,
      );
      assert.equal(calls.length, 0, 'no attached client or in-process job was started');
    } finally {
      await cleanup();
      if (previousConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = previousConfig;
      if (previousState === undefined) delete process.env.TUG_STATE_DIR;
      else process.env.TUG_STATE_DIR = previousState;
      if (previousSupervisor === undefined) delete process.env.TUG_SUPERVISOR;
      else process.env.TUG_SUPERVISOR = previousSupervisor;
    }
  });

  test('a session.get failure is rethrown for an attached project, not routed to native', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'session-failure-'));
    const configDir = fs.mkdtempSync(path.join(root, 'session-failure-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'attached',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
    process.env.TUG_CONFIG_DIR = configDir;
    const { calls, cleanup, tools } = await harness(directory, async () => { throw new Error('session store unavailable'); });
    try {
      await assert.rejects(
        () => tools.get('read').execute({ path: 'src/a.txt' }, context),
        /session store unavailable/,
      );
      assert.equal(calls.length, 0, 'native read was called after session.get failed');
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });

  test('a malformed project config is rethrown, not routed to native', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'config-failure-'));
    const configDir = fs.mkdtempSync(path.join(root, 'config-dir-'));
    writeProject(configDir, directory, '{');
    process.env.TUG_CONFIG_DIR = configDir;
    const { calls, cleanup, tools } = await harness(directory, async () => ({ location: { directory } }));
    try {
      await assert.rejects(
        () => tools.get('read').execute({ path: 'src/a.txt' }, context),
        /JSON|Unexpected end|config/i,
      );
      assert.equal(calls.length, 0, 'native read was called after a config parse error');
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });

  test('a clearly non-attached project delegates despite a malformed host registry', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'non-attached-'));
    const configDir = fs.mkdtempSync(path.join(root, 'non-attached-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'managed',
      env: {},
      shell: 'bash',
    }));
    fs.writeFileSync(path.join(configDir, 'hosts.json'), '{');
    process.env.TUG_CONFIG_DIR = configDir;
    const { calls, cleanup, tools } = await harness(directory, async () => ({ location: { directory } }));
    try {
      await tools.get('read').execute({ path: 'src/a.txt' }, context);
      assert.equal(calls.length, 1, 'native read was not used for a non-attached project');
      assert.equal(calls[0].name, 'read');
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });

  test('an absolute glob rewrites only the routed prefix before native', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'glob-'));
    const configDir = fs.mkdtempSync(path.join(root, 'glob-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'glob',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
    process.env.TUG_CONFIG_DIR = configDir;
    const { calls, cleanup, tools } = await harness(directory, async () => ({ location: { directory } }));
    try {
      await tools.get('glob').execute({ pattern: '/remote/tree/.opencode/**/*.md' }, context);
      assert.equal(calls[0].name, 'glob');
      assert.equal(calls[0].input.pattern, path.join(directory, '.opencode/**/*.md'));
      await tools.get('glob').execute({ pattern: '/usr/lib/**/*.so' }, context);
      assert.equal(calls[1].input.pattern, '/usr/lib/**/*.so');
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });

  test('a metadata exception rewrites R/AGENTS.md to D/AGENTS.md before native', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'metadata-'));
    const configDir = fs.mkdtempSync(path.join(root, 'metadata-config-'));
    writeProject(configDir, directory, JSON.stringify({
      version: 1,
      name: 'metadata',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
    process.env.TUG_CONFIG_DIR = configDir;
    const { calls, cleanup, tools } = await harness(directory, async () => ({ location: { directory } }));
    try {
      const result = await tools.get('read').execute({ path: '/remote/tree/AGENTS.md' }, context);
      assert.match(String(result.content), /local:read/);
      await tools.get('write').execute({ path: '/remote/tree/AGENTS.md', content: 'x' }, context);
      await tools.get('edit').execute({ path: '/remote/tree/AGENTS.md', oldString: 'x', newString: 'y' }, context);
      assert.equal(calls.length, 3);
      for (const call of calls) assert.equal(call.input.path, path.join(directory, 'AGENTS.md'), call.name);
    } finally {
      await cleanup();
      delete process.env.TUG_CONFIG_DIR;
    }
  });
});

