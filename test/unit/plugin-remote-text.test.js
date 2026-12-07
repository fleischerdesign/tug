import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import plugin from '../../dist/plugin/index.js';
import { AgentError } from '../../dist/protocol/errors.js';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-plugin-text-'));
fs.writeFileSync(path.join(workspace, 'tug.json'), JSON.stringify({
  name: 'plugin-text-tests',
  hosts: { node: { ssh: 'test@127.0.0.1', port: 1 } },
  excludes: [],
}));
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-plugin-text-config-'));
fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
  version: 1,
  hosts: { node: { ssh: 'test@127.0.0.1', port: 1 } },
}));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-plugin-text-state-'));
process.env.TUG_CONFIG_DIR = configDir;
process.env.TUG_STATE_DIR = stateDir;
after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const context = { sessionID: 'ses_test', agent: 'build', messageID: 'msg_test', id: 'call_test' };
const digestOf = (bytes) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

function fakeAgent(initial = {}) {
  const files = new Map(Object.entries(initial).map(([name, content]) => [name, Buffer.from(content)]));
  const streams = new Map();
  const calls = { connect: 0, get: 0, put: 0, collect: 0, upload: 0, close: 0 };
  let nextStream = 1;
  let delayMs = 0;
  let failGet;
  const client = {
    info: { capabilities: { transfer: 1 } },
    request: async (method, params) => {
      if (method === 'workspace.open') {
        return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
      }
      if (method === 'transfer.get') {
        calls.get += 1;
        if (failGet) {
          const error = failGet;
          failGet = undefined;
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const bytes = files.get(params.path);
        if (bytes === undefined) throw new AgentError('NOT_FOUND', params.path);
        const streamId = nextStream++;
        streams.set(streamId, { kind: 'read', bytes });
        return { streamId, size: bytes.length, digest: digestOf(bytes) };
      }
      if (method === 'transfer.put') {
        calls.put += 1;
        if (files.has(params.path) && params.overwrite !== true) {
          throw new AgentError('DEST_EXISTS', params.path);
        }
        const streamId = nextStream++;
        streams.set(streamId, { kind: 'write', path: params.path });
        return { streamId };
      }
      throw new Error(`unexpected ${method}`);
    },
    collect: async (streamId) => {
      calls.collect += 1;
      const stream = streams.get(streamId);
      if (!stream || stream.kind !== 'read') throw new Error(`unknown read stream ${streamId}`);
      return Buffer.from(stream.bytes);
    },
    upload: async (streamId, bytes) => {
      calls.upload += 1;
      const stream = streams.get(streamId);
      if (!stream || stream.kind !== 'write') throw new Error(`unknown write stream ${streamId}`);
      files.set(stream.path, Buffer.from(bytes));
      return { digest: digestOf(bytes), size: bytes.length, path: stream.path };
    },
    close: () => {
      calls.close += 1;
    },
  };
  const connect = async () => {
    calls.connect += 1;
    return client;
  };
  return {
    connect,
    files,
    calls,
    setDelay(ms) {
      delayMs = ms;
    },
    failNextGet(error) {
      failGet = error;
    },
  };
}

async function register(fake) {
  const tools = [];
  const permissions = [];
  const storage = new Map();
  const ctx = {
    location: { directory: '/different-server-directory' },
    tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
    session: {
      get: async () => ({ location: { directory: workspace } }),
      synthetic: async () => ({}),
    },
    permission: { assert: async (input) => permissions.push(input) },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
      scan: async ({ prefix }) => ({
        entries: [...storage]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
  };
  const cleanup = await plugin.setup(ctx, { connect: fake.connect });
  return { tools, cleanup, ctx, permissions };
}

function tool(tools, name) {
  const found = tools.find((entry) => entry.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

async function waitFor(predicate, timeout = 1000) {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('remote text tools with a fake client', () => {
  test('two parallel edits on one path apply sequentially and keep both edits', async () => {
    const fake = fakeAgent({ 'notes.txt': 'alpha\nbeta\n' });
    fake.setDelay(30);
    const { tools, cleanup } = await register(fake);
    try {
      const edit = tool(tools, 'tug_edit');
      const first = edit.execute({
        host: 'node',
        path: 'notes.txt',
        oldString: 'alpha',
        newString: 'ALPHA',
      }, context);
      const second = edit.execute({
        host: 'node',
        path: 'notes.txt',
        oldString: 'beta',
        newString: 'BETA',
      }, context);
      await waitFor(() => fake.calls.connect === 1);
      assert.equal(fake.calls.connect, 1, 'the queued edit must not open a connection');
      const results = await Promise.all([first, second]);
      assert.equal(fake.calls.connect, 2);
      assert.equal(fake.files.get('notes.txt').toString(), 'ALPHA\nBETA\n');
      assert.deepEqual(results.map((result) => result.output.replacements), [1, 1]);
    } finally {
      await cleanup();
    }
  });

  test('edits on different paths overlap', async () => {
    const fake = fakeAgent({ 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
    fake.setDelay(40);
    const { tools, cleanup } = await register(fake);
    try {
      const edit = tool(tools, 'tug_edit');
      const first = edit.execute({
        host: 'node',
        path: 'a.txt',
        oldString: 'alpha',
        newString: 'ALPHA',
      }, context);
      const second = edit.execute({
        host: 'node',
        path: 'b.txt',
        oldString: 'beta',
        newString: 'BETA',
      }, context);
      await waitFor(() => fake.calls.get === 2);
      assert.equal(fake.calls.get, 2, 'both gets start before either finishes');
      await Promise.all([first, second]);
      assert.equal(fake.files.get('a.txt').toString(), 'ALPHA\n');
      assert.equal(fake.files.get('b.txt').toString(), 'BETA\n');
    } finally {
      await cleanup();
    }
  });

  test('CONTENT_CHANGED reaches the caller, writes nothing and releases the lock', async () => {
    const fake = fakeAgent({ 'notes.txt': 'alpha\n' });
    const { tools, cleanup } = await register(fake);
    try {
      const edit = tool(tools, 'tug_edit');
      const actual = digestOf(Buffer.from('alpha\n'));
      const expected = `sha256:${'0'.repeat(64)}`;
      await assert.rejects(
        edit.execute({
          host: 'node',
          path: 'notes.txt',
          oldString: 'alpha',
          newString: 'ALPHA',
          expectedDigest: expected,
        }, context),
        (error) => error.code === 'CONTENT_CHANGED'
          && error.details.expected === expected
          && error.details.actual === actual,
      );
      assert.equal(fake.calls.put, 0);
      assert.equal(fake.files.get('notes.txt').toString(), 'alpha\n');
      const ok = await edit.execute({
        host: 'node',
        path: 'notes.txt',
        oldString: 'alpha',
        newString: 'ALPHA',
        expectedDigest: actual,
      }, context);
      assert.equal(ok.output.replacements, 1);
      assert.equal(fake.files.get('notes.txt').toString(), 'ALPHA\n');
    } finally {
      await cleanup();
    }
  });

  test('a failed edit releases the lock for the next edit', async () => {
    const fake = fakeAgent({ 'notes.txt': 'alpha\n' });
    const { tools, cleanup } = await register(fake);
    try {
      const edit = tool(tools, 'tug_edit');
      fake.failNextGet(new AgentError('CANCELLED', 'cancelled'));
      await assert.rejects(
        edit.execute({
          host: 'node',
          path: 'notes.txt',
          oldString: 'alpha',
          newString: 'ALPHA',
        }, context),
        (error) => error.code === 'CANCELLED',
      );
      const ok = await edit.execute({
        host: 'node',
        path: 'notes.txt',
        oldString: 'alpha',
        newString: 'ALPHA',
      }, context);
      assert.equal(ok.output.replacements, 1);
      assert.equal(fake.files.get('notes.txt').toString(), 'ALPHA\n');
    } finally {
      await cleanup();
    }
  });

  test('a denied permission opens no connection', async () => {
    const fake = fakeAgent({ 'notes.txt': 'alpha\n' });
    const { tools, cleanup, ctx } = await register(fake);
    try {
      ctx.permission.assert = async () => {
        throw new Error('denied by policy');
      };
      await assert.rejects(
        tool(tools, 'tug_edit').execute({
          host: 'node',
          path: 'notes.txt',
          oldString: 'alpha',
          newString: 'ALPHA',
        }, context),
        /denied by policy/,
      );
      assert.equal(fake.calls.connect, 0);
      assert.equal(fake.calls.get, 0);
      assert.equal(fake.calls.put, 0);
    } finally {
      await cleanup();
    }
  });
});
