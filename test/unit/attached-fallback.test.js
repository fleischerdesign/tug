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

async function harness(directory, sessionGet) {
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
    permission: { assert: async () => {} },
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
  test('a session.get failure is rethrown, not routed to native', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'session-failure-'));
    const { calls, cleanup, tools } = await harness(directory, async () => { throw new Error('session store unavailable'); });
    try {
      await assert.rejects(
        () => tools.get('read').execute({ path: 'src/a.txt' }, context),
        /session store unavailable/,
      );
      assert.equal(calls.length, 0, 'native read was called after session.get failed');
    } finally {
      await cleanup();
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

