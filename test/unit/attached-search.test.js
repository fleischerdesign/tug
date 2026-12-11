import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { configPaths } from '../../dist/config.js';
import { AgentError } from '../../dist/protocol/errors.js';
import { installAttachedTools } from '../../dist/plugin/attached-tools.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-search-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function attachedProject() {
  const project = fs.mkdtempSync(path.join(tmp, 'project-'));
  const configDir = fs.mkdtempSync(path.join(tmp, 'config-'));
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: {
      worker: {
        ssh: 'test@127.0.0.1',
        port: 1,
        allow: ['attach'],
        attachments: { aosp: { root: '/remote/tree' } },
      },
    },
  }));
  const paths = configPaths(project, { configDir });
  fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
  fs.writeFileSync(paths.projectFile, JSON.stringify({
    version: 1,
    name: 'aosp',
    env: { PATH: '/usr/bin:/bin' },
    shell: 'bash',
    source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    search: {
      grep: {
        argv: ['rg', '--null', '--line-number', '--no-heading', '-e', '{pattern}'],
        path: ['--', '{path}'],
        noMatchExit: 1,
      },
      glob: {
        argv: ['rg', '--files', '--null'],
        pattern: ['--glob', '{pattern}'],
        path: ['--', '{path}'],
        noMatchExit: 1,
      },
      list: { argv: ['find', '{path}', '-maxdepth', '1', '-print0'] },
    },
  }));
  return { project, configDir };
}

function fakeClient({ stdout = Buffer.alloc(0), exitCode = 0, hang = false } = {}) {
  let cancelled = false;
  const pending = [];
  let nextStream = 1;
  const stdoutStream = nextStream++;
  const stderrStream = nextStream++;
  return {
    cancelled: () => cancelled,
    info: { capabilities: { 'workspace.attach@1': 1 } },
    async request(method, params) {
      if (method === 'workspace.attach') {
        return { workspaceId: params.workspaceId, root: params.root, kind: 'attached', state: 'ATTACHED' };
      }
      if (method === 'exec.start') {
        return { jobId: 'job-search', stdoutStream, stderrStream };
      }
      if (method === 'exec.status') {
        return {
          state: cancelled ? 'cancelled' : 'succeeded',
          exitCode: cancelled ? null : exitCode,
          signal: null,
        };
      }
      if (method === 'exec.cancel') {
        cancelled = true;
        for (const resolve of pending.splice(0)) resolve();
        return {};
      }
      if (method === 'transfer.get') {
        throw new AgentError('PATH_UNSAFE', 'directory', false, { path: params.path, reason: 'not-regular' });
      }
      throw new Error(`unexpected ${method}`);
    },
    collect(streamId, options = {}) {
      if (streamId === stderrStream) return Promise.resolve(Buffer.alloc(0));
      assert.equal(streamId, stdoutStream);
      if (stdout.length > 0) {
        options.sink?.(stdout);
        options.onData?.(stdout);
      }
      if (!hang) return Promise.resolve(Buffer.alloc(0));
      return new Promise((resolve) => pending.push(() => resolve(Buffer.alloc(0))));
    },
    close() {},
  };
}

async function harness(project, configDir, client, searchTimeoutMs = 50) {
  const natives = new Map();
  for (const name of ['read', 'glob', 'grep']) {
    natives.set(name, {
      name,
      output: { type: 'object' },
      execute: async () => ({ content: `local:${name}` }),
    });
  }
  const ctx = {
    location: { directory: project },
    tool: {
      transform: async (edit) => edit({
        get: (name) => natives.get(name),
        update: (name, change) => { const tool = natives.get(name); if (tool) change(tool); },
        add: (tool) => natives.set(tool.name, tool),
        remove: (name) => natives.delete(name),
      }),
    },
    session: { get: async () => ({ location: { directory: project } }) },
  };
  const oldConfigDir = process.env.TUG_CONFIG_DIR;
  process.env.TUG_CONFIG_DIR = configDir;
  const cleanup = await installAttachedTools(ctx, {
    connect: async () => client,
    assertPermission: async () => {},
    searchTimeoutMs,
  });
  return {
    tools: natives,
    cleanup: async () => {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    },
  };
}

const context = { sessionID: 'ses_search' };

describe('attached search streams', () => {
  test('glob stops at cap+1, cancels and reports the partial result', async () => {
    const { project, configDir } = attachedProject();
    const output = Buffer.from(Array.from({ length: 150 }, (_, index) => `f${index}\0`).join(''));
    const client = fakeClient({ stdout: output });
    const { tools, cleanup } = await harness(project, configDir, client, 1000);
    try {
      const result = await tools.get('glob').execute({ pattern: '**/*', limit: 100 }, context);
      assert.equal(result.output.length, 100);
      assert.equal(result.metadata.truncated, true);
      assert.equal(result.metadata.reason, 'cap');
      assert.equal(client.cancelled(), true);
    } finally {
      await cleanup();
    }
  });

  test('grep returns partial matches when the search timeout fires', async () => {
    const { project, configDir } = attachedProject();
    const output = Buffer.from('src/a.ts\u00007:const value = 1\n');
    const client = fakeClient({ stdout: output, hang: true });
    const { tools, cleanup } = await harness(project, configDir, client, 10);
    try {
      const result = await tools.get('grep').execute({ pattern: 'const', path: '.' }, context);
      assert.equal(result.output.length, 1);
      assert.equal(result.output[0].line, 7);
      assert.equal(result.metadata.truncated, true);
      assert.equal(result.metadata.reason, 'timeout');
      assert.equal(client.cancelled(), true);
    } finally {
      await cleanup();
    }
  });

  test('the 16 MiB byte backstop cancels a stream with no NUL record', async () => {
    const { project, configDir } = attachedProject();
    const output = Buffer.alloc(16 * 1024 * 1024 + 1, 0x78);
    const client = fakeClient({ stdout: output });
    const { tools, cleanup } = await harness(project, configDir, client, 1000);
    try {
      const result = await tools.get('glob').execute({ pattern: '**/*' }, context);
      assert.equal(result.output.length, 0);
      assert.equal(result.metadata.truncated, true);
      assert.equal(result.metadata.reason, 'cap');
      assert.equal(client.cancelled(), true);
    } finally {
      await cleanup();
    }
  });

  test('a directory listing uses the same stream cap', async () => {
    const { project, configDir } = attachedProject();
    const output = Buffer.from(Array.from({ length: 1002 }, (_, index) => `./f${index}\0`).join(''));
    const client = fakeClient({ stdout: output });
    const { tools, cleanup } = await harness(project, configDir, client, 1000);
    try {
      const result = await tools.get('read').execute({ path: 'dir' }, context);
      assert.equal(result.output.type, 'directory');
      assert.equal(result.output.entries.length, 1000);
      assert.equal(result.metadata.truncated, true);
      assert.equal(result.metadata.reason, 'cap');
      assert.equal(client.cancelled(), true);
    } finally {
      await cleanup();
    }
  });
});
