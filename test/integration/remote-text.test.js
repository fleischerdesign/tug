import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { acquireClaim } from '../../dist/protocol/claim.js';
import {
  compileMatcherDigest,
  connectProcess,
  getRemoteBytes,
  putRemoteBytes,
  syncWorkspace,
} from '../../dist/protocol/operations.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-remote-text-'));
const state = path.join(base, 'agent-state');
process.env.TUG_AGENT_STATE_DIR = state;
fs.mkdirSync(state, { recursive: true });

let client;
let counter = 0;

before(async () => {
  if (!available) return;
  client = await connectProcess(binary);
});
after(async () => {
  client?.close();
  fs.rmSync(base, { recursive: true, force: true });
});

function scratch(prefix) {
  counter += 1;
  const root = path.join(base, `${prefix}-${counter}`);
  fs.mkdirSync(root, { recursive: true });
  return { workspaceId: `remote-text-${prefix}-${counter}`, root };
}

describe('remote text bytes over the agent protocol', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('round-trips bytes and publishes 0600 with DEST_EXISTS and overwrite', async () => {
    const { workspaceId, root } = scratch('roundtrip');
    const first = await putRemoteBytes(client, {
      workspaceId,
      root,
      path: 'a.txt',
      bytes: Buffer.from('hello\n'),
    });
    assert.match(first.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello\n');
    assert.equal(fs.statSync(path.join(root, 'a.txt')).mode & 0o777, 0o600);

    await assert.rejects(
      putRemoteBytes(client, {
        workspaceId,
        root,
        path: 'a.txt',
        bytes: Buffer.from('second\n'),
      }),
      (error) => error.code === 'DEST_EXISTS',
    );
    const second = await putRemoteBytes(client, {
      workspaceId,
      root,
      path: 'a.txt',
      bytes: Buffer.from('replaced\n'),
      overwrite: true,
    });
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'replaced\n');
    assert.equal(fs.statSync(path.join(root, 'a.txt')).mode & 0o777, 0o600);

    const read = await getRemoteBytes(client, {
      workspaceId,
      root,
      path: 'a.txt',
      unmanaged: true,
      maxBytes: 1024,
    });
    assert.equal(read.bytes.toString(), 'replaced\n');
    assert.equal(read.digest, second.digest);
    assert.equal(read.size, Buffer.byteLength('replaced\n'));
  });

  test('an abort leaves the target and no temporary file', async () => {
    const { workspaceId, root } = scratch('abort');
    const target = path.join(root, 'target.txt');
    fs.writeFileSync(target, 'original\n');
    const controller = new AbortController();
    const upload = putRemoteBytes(client, {
      workspaceId,
      root,
      path: 'target.txt',
      bytes: Buffer.alloc(4 * 1024 * 1024, 0x61),
      overwrite: true,
      signal: controller.signal,
    });
    controller.abort();
    await upload.catch(() => {});
    // The plugin closes the connection on abort; the agent drops every upload temporary with it.
    client.close();
    client = await connectProcess(binary);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(
      content === 'original\n' || content === 'a'.repeat(4 * 1024 * 1024),
      'the target is either untouched or fully published',
    );
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.tug-upload-')),
      [],
    );
  });

  test('a symlink target is PATH_UNSAFE', async () => {
    const { workspaceId, root } = scratch('symlink');
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'outside\n');
    fs.symlinkSync(outside, path.join(root, 'link.txt'));
    await assert.rejects(
      putRemoteBytes(client, {
        workspaceId,
        root,
        path: 'link.txt',
        bytes: Buffer.from('x'),
      }),
      (error) => error.code === 'PATH_UNSAFE',
    );
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
  });

  test('a missing parent is PATH_UNSAFE and is not created', async () => {
    const { workspaceId, root } = scratch('missing-parent');
    await assert.rejects(
      putRemoteBytes(client, {
        workspaceId,
        root,
        path: 'missing/dir/file.txt',
        bytes: Buffer.from('x'),
      }),
      (error) => error.code === 'PATH_UNSAFE' && /below the root/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(root, 'missing')), false);
  });

  test('an over-cap read is TOO_LARGE before any bytes are collected', async () => {
    const { workspaceId, root } = scratch('too-large');
    fs.writeFileSync(path.join(root, 'big.txt'), '0123456789');
    await assert.rejects(
      getRemoteBytes(client, {
        workspaceId,
        root,
        path: 'big.txt',
        unmanaged: true,
        maxBytes: 4,
      }),
      (error) => error.code === 'TOO_LARGE'
        && error.details.size === 10
        && error.details.max === 4,
    );
  });

  test('a managed read while a claim is held is WORKSPACE_BUSY', async () => {
    const source = path.join(base, 'managed-source');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'a.txt'), 'managed\n');
    const root = path.join(base, 'managed-root');
    const workspaceId = 'remote-text-managed';
    await syncWorkspace(client, {
      workspaceId,
      source,
      root,
      excludes: [],
      mode: 'apply',
    });
    const matcherDigest = await compileMatcherDigest(client, []);
    const claim = await acquireClaim(client, {
      workspaceId,
      root,
      matcherDigest,
      excludes: [],
    });
    try {
      await assert.rejects(
        getRemoteBytes(client, {
          workspaceId,
          root,
          path: 'a.txt',
          unmanaged: false,
          replicaId: claim.replicaId,
          maxBytes: 1024,
        }),
        (error) => error.code === 'WORKSPACE_BUSY',
      );
    } finally {
      await claim.release();
    }
    const read = await getRemoteBytes(client, {
      workspaceId,
      root,
      path: 'a.txt',
      unmanaged: false,
      replicaId: claim.replicaId,
      maxBytes: 1024,
    });
    assert.equal(read.bytes.toString(), 'managed\n');
    assert.equal(read.replicaId, claim.replicaId);
  });
});
