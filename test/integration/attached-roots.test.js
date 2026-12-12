import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  attachRoot,
  attachWorkspace,
  attachedTarget,
  readAttached,
  startAttachedExec,
  writeAttached,
} from '../../dist/attached.js';
import { connectProcess } from '../../dist/protocol/operations.js';
import { routePath } from '../../dist/plugin/route.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-roots-'));
const state = path.join(base, 'state');
process.env.TUG_AGENT_STATE_DIR = state;
fs.mkdirSync(state, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

function directory(name) {
  const value = path.join(base, name);
  fs.mkdirSync(value, { recursive: true });
  return value;
}

function hostFor(primary, secondary) {
  return {
    alias: 'local',
    transport: { kind: 'ssh', ssh: 'local', port: 0 },
    root: primary,
    tags: [],
    attachments: { aosp: { root: primary, roots: { out: secondary } } },
    maxReplicas: 4,
    replicaIdleHours: 168,
  };
}

describe('attached secondary roots', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('read, write and exec route to a named root with resolvedRoot retry', { timeout: 60_000 }, async () => {
    const primary = directory('primary');
    const secondary = directory('secondary');
    fs.writeFileSync(path.join(secondary, 'file.txt'), 'secondary\n');
    fs.symlinkSync(path.join(secondary, 'file.txt'), path.join(primary, 'link.txt'));
    fs.symlinkSync('/etc/hostname', path.join(primary, 'outside.txt'));
    const client = await connectProcess(binary);
    try {
      const initialHost = hostFor(primary, secondary);
      const empty = attachedTarget({ ...initialHost, attachments: { aosp: { root: primary } } }, 'aosp');
      // The primary registers while no secondary root exists yet; roots are a separate set.
      await attachWorkspace(client, empty, { register: true });
      const target = attachedTarget(hostFor(primary, secondary), 'aosp');
      await attachRoot(client, target, 'out', secondary);

      const file = await readAttached(client, target, 'file.txt', { root: 'out' });
      assert.equal(file.bytes.toString(), 'secondary\n');
      assert.equal(file.rootName, 'out');

      const unsafe = await client.request('transfer.get', {
        workspaceId: target.workspaceId,
        path: 'link.txt',
      }).catch((error) => error);
      assert.equal(unsafe.code, 'PATH_UNSAFE');
      assert.equal(unsafe.details.resolvedRoot, 'out');
      assert.equal(unsafe.details.resolved, 'file.txt');
      const permissions = [];
      const followed = await readAttached(client, target, 'link.txt', {
        onResolved: async (root, relative) => {
          permissions.push([root, relative]);
        },
      });
      assert.equal(followed.bytes.toString(), 'secondary\n');
      assert.equal(followed.rootName, 'out');
      assert.deepEqual(permissions, [['out', 'file.txt']]);

      const outside = await client.request('transfer.get', {
        workspaceId: target.workspaceId,
        path: 'outside.txt',
      }).catch((error) => error);
      assert.equal(outside.code, 'PATH_UNSAFE');
      assert.equal(outside.details.resolved, undefined);

      const written = await writeAttached(client, target, 'new.txt', Buffer.from('written\n'), {
        overwrite: false,
        createParents: true,
        root: 'out',
      });
      assert.equal(written.rootName, 'out');
      assert.equal(fs.readFileSync(path.join(secondary, 'new.txt'), 'utf8'), 'written\n');

      // A4 on a secondary root: the overwrite is bound to the digest and tuple that were read.
      fs.writeFileSync(path.join(secondary, 'new.txt'), 'foreign\n');
      await assert.rejects(writeAttached(client, target, 'new.txt', Buffer.from('replace\n'), {
        overwrite: true,
        expectedDigest: written.digest,
        root: 'out',
      }), (error) => error.code === 'CONTENT_CHANGED');
      assert.equal(fs.readFileSync(path.join(secondary, 'new.txt'), 'utf8'), 'foreign\n');

      const exec = await startAttachedExec(client, target, {
        argv: ['/bin/sh', '-c', 'read line < file.txt; printf "%s\\n" "$line"'],
        root: 'out',
        onStart: () => {},
      });
      const result = await exec.result;
      assert.equal(result.exitCode, 0, String(result.stderr.head));
      assert.match(String(result.stdout.head), /secondary/);
    } finally {
      client.close();
    }
  });

  test('routePath names the secondary root and keeps primary paths byte-compatible', () => {
    const target = attachedTarget(hostFor('/remote/primary', '/fast/out'), 'aosp');
    const secondary = routePath({
      path: '/fast/out/soong/build.log',
      directory: '/local/project',
      root: target.root,
      roots: target.roots,
    });
    assert.deepEqual(secondary, {
      target: 'remote',
      root: 'out',
      relative: 'soong/build.log',
      path: '/fast/out/soong/build.log',
    });
    const primary = routePath({
      path: '/remote/primary/src/a.java',
      directory: '/local/project',
      root: target.root,
      roots: target.roots,
    });
    assert.deepEqual(primary, {
      target: 'remote',
      relative: 'src/a.java',
      path: '/remote/primary/src/a.java',
    });
    assert.equal(primary.root, undefined);
    const local = routePath({
      path: '/etc/hosts',
      directory: '/local/project',
      root: target.root,
      roots: target.roots,
    });
    assert.equal(local.target, 'local');
    // A shared prefix that is not a component boundary is not a secondary root hit.
    assert.equal(routePath({
      path: '/fast/output/x',
      directory: '/local/project',
      root: target.root,
      roots: target.roots,
    }).target, 'local');
  });
});
