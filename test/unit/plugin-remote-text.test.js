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

function readFd(fd) {
  const size = fs.fstatSync(fd).size;
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = fs.readSync(fd, buffer, offset, size - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer;
}

function fakeAgent(initial = {}) {
  const files = new Map(Object.entries(initial).map(([name, content]) => [name, Buffer.from(content)]));
  const streams = new Map();
  const calls = { connect: 0, get: 0, put: 0, collect: 0, upload: 0, close: 0 };
  const stats = { active: 0, maxActive: 0 };
  let nextStream = 1;
  let getDelayMs = 0;
  let putDelayMs = 0;
  let failGet;
  const completeUpload = (streamId, bytes) => {
    const stream = streams.get(streamId);
    if (!stream || stream.kind !== 'write') throw new Error(`unknown write stream ${streamId}`);
    files.set(stream.path, Buffer.from(bytes));
    return { digest: digestOf(bytes), size: bytes.length, path: stream.path };
  };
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
        await new Promise((resolve) => setTimeout(resolve, getDelayMs));
        const bytes = files.get(params.path);
        if (bytes === undefined) throw new AgentError('NOT_FOUND', params.path);
        const streamId = nextStream++;
        streams.set(streamId, { kind: 'read', bytes });
        return { streamId, size: bytes.length, digest: digestOf(bytes) };
      }
      if (method === 'transfer.put') {
        calls.put += 1;
        stats.active += 1;
        stats.maxActive = Math.max(stats.maxActive, stats.active);
        await new Promise((resolve) => setTimeout(resolve, putDelayMs));
        if (files.has(params.path) && params.overwrite !== true) {
          stats.active -= 1;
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
      try {
        return completeUpload(streamId, bytes);
      } finally {
        stats.active -= 1;
      }
    },
    uploadFd: async (streamId, fd) => {
      calls.upload += 1;
      try {
        return completeUpload(streamId, readFd(fd));
      } finally {
        stats.active -= 1;
      }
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
    stats,
    setGetDelay(ms) {
      getDelayMs = ms;
    },
    setPutDelay(ms) {
      putDelayMs = ms;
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
    fake.setGetDelay(30);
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
    fake.setGetDelay(40);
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

  test('two parallel writes to one path serialize', async () => {
    const fake = fakeAgent();
    fake.setPutDelay(30);
    const { tools, cleanup } = await register(fake);
    try {
      const write = tool(tools, 'tug_write');
      const first = write.execute({
        host: 'node',
        path: 'notes.txt',
        content: 'one\n',
        overwrite: true,
      }, context);
      const second = write.execute({
        host: 'node',
        path: 'notes.txt',
        content: 'two\n',
        overwrite: true,
      }, context);
      await Promise.all([first, second]);
      assert.equal(fake.calls.put, 2);
      assert.equal(fake.stats.maxActive, 1, 'writes to one path must not overlap');
      assert.ok(['one\n', 'two\n'].includes(fake.files.get('notes.txt').toString()));
    } finally {
      await cleanup();
    }
  });

  test('a write and an edit on one path serialize', async () => {
    const fake = fakeAgent({ 'notes.txt': 'alpha\n' });
    fake.setGetDelay(5);
    fake.setPutDelay(30);
    const { tools, cleanup } = await register(fake);
    try {
      const edit = tool(tools, 'tug_edit');
      const write = tool(tools, 'tug_write');
      const edited = edit.execute({
        host: 'node',
        path: 'notes.txt',
        oldString: 'alpha',
        newString: 'ALPHA',
      }, context);
      await waitFor(() => fake.calls.get === 1);
      const written = write.execute({
        host: 'node',
        path: 'notes.txt',
        content: 'write\n',
        overwrite: true,
      }, context);
      const [editResult, writeResult] = await Promise.all([edited, written]);
      assert.equal(editResult.output.replacements, 1);
      assert.equal(writeResult.output.overwrite, true);
      assert.equal(fake.calls.put, 2);
      assert.equal(fake.stats.maxActive, 1, 'a write and an edit on one path must not overlap');
      assert.equal(fake.files.get('notes.txt').toString(), 'write\n');
    } finally {
      await cleanup();
    }
  });

  test('an upload and a write on one path serialize', async () => {
    fs.writeFileSync(path.join(workspace, 'source.txt'), 'upload\n');
    const fake = fakeAgent();
    fake.setPutDelay(30);
    const { tools, cleanup } = await register(fake);
    try {
      const write = tool(tools, 'tug_write');
      const upload = tool(tools, 'tug_upload');
      const written = write.execute({
        host: 'node',
        path: 'notes.txt',
        content: 'write\n',
        overwrite: true,
      }, context);
      await waitFor(() => fake.calls.put === 1);
      const uploaded = upload.execute({
        host: 'node',
        localPath: 'source.txt',
        remotePath: 'notes.txt',
        overwrite: true,
      }, context);
      const [writeResult, uploadResult] = await Promise.all([written, uploaded]);
      assert.equal(writeResult.output.bytes, 6);
      assert.equal(uploadResult.output.bytes, 7);
      assert.equal(fake.calls.put, 2);
      assert.equal(fake.stats.maxActive, 1, 'an upload and a write on one path must not overlap');
      assert.equal(fake.files.get('notes.txt').toString(), 'upload\n');
    } finally {
      await cleanup();
    }
  });

  test('writes to different paths overlap', async () => {
    const fake = fakeAgent();
    fake.setPutDelay(30);
    const { tools, cleanup } = await register(fake);
    try {
      const write = tool(tools, 'tug_write');
      const first = write.execute({
        host: 'node',
        path: 'a.txt',
        content: 'a\n',
        overwrite: true,
      }, context);
      const second = write.execute({
        host: 'node',
        path: 'b.txt',
        content: 'b\n',
        overwrite: true,
      }, context);
      await waitFor(() => fake.calls.put === 2);
      assert.equal(fake.calls.put, 2, 'different paths must not block each other');
      assert.equal(fake.stats.maxActive, 2);
      await Promise.all([first, second]);
      assert.equal(fake.files.get('a.txt').toString(), 'a\n');
      assert.equal(fake.files.get('b.txt').toString(), 'b\n');
    } finally {
      await cleanup();
    }
  });
});
