import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { connectProcess, syncWorkspace } from '../../dist/protocol/operations.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-only-'));
const state = path.join(base, 'state');
process.env.TUG_AGENT_STATE_DIR = state;
fs.mkdirSync(state, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

function sourceTree(name, files) {
  const dir = path.join(base, 'sources', name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function rootFor(name) {
  return path.join(base, 'roots', name);
}

function stateOf(workspaceId) {
  return JSON.parse(fs.readFileSync(path.join(state, workspaceId, 'state.json'), 'utf8'));
}

function manifestOf(workspaceId) {
  return JSON.parse(fs.readFileSync(path.join(state, workspaceId, 'manifest.json'), 'utf8'));
}

function sync(client, workspaceId, source, root, options) {
  return syncWorkspace(client, {
    workspaceId,
    source,
    root,
    excludes: [],
    only: [],
    ...options,
  });
}

describe('include policy', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('I4 a path outside only is never written, deleted or entered', { timeout: 60_000 }, async () => {
    const workspaceId = 'only-untouched';
    const root = rootFor(workspaceId);
    const source = sourceTree(workspaceId, {
      'services/api/app.ts': 'api\n',
      'services/api/secret/key.pem': 'source secret\n',
      'services/web/web.ts': 'web\n',
      'docs/public/index.html': 'docs\n',
      'docs/private/notes.md': 'private\n',
      'README.md': 'readme\n',
    });
    const only = ['/services/api', '/docs/public/'];
    const excludes = ['services/api/secret/'];
    const client = await connectProcess(binary);
    try {
      const applied = await sync(client, workspaceId, source, root, { only, excludes, mode: 'apply' });
      assert.ok(applied.generation >= 1, JSON.stringify(applied));
      assert.equal(fs.readFileSync(path.join(root, 'services/api/app.ts'), 'utf8'), 'api\n');
      assert.equal(fs.readFileSync(path.join(root, 'docs/public/index.html'), 'utf8'), 'docs\n');
      for (const absent of ['services/web/web.ts', 'docs/private/notes.md', 'README.md', 'services/api/secret/key.pem']) {
        assert.equal(fs.existsSync(path.join(root, absent)), false, `${absent} is outside the managed set`);
      }
      // The committed policy keeps the prefixes, so a later exec/sync can classify the tree
      // without the source. The agent compiles them to the sorted, trailing-slash-free set.
      assert.deepEqual(
        [...new Set(stateOf(workspaceId).policy.only.map((prefix) => prefix.replace(/\/+$/, '')))].sort(),
        ['/docs/public', '/services/api'],
      );
      assert.deepEqual(manifestOf(workspaceId).entries.map((entry) => entry.path).sort(), [
        'docs',
        'docs/public',
        'docs/public/index.html',
        'services',
        'services/api',
        'services/api/app.ts',
      ]);

      // Untracked content outside only, and under an exclude inside only, must survive a plan and
      // an apply: the scan never enters either subtree and never reports it as foreign.
      fs.writeFileSync(path.join(root, 'outside.txt'), 'local\n');
      fs.mkdirSync(path.join(root, 'services/web'), { recursive: true });
      fs.writeFileSync(path.join(root, 'services/web/local.txt'), 'local\n');
      fs.mkdirSync(path.join(root, 'docs/private'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs/private/local.md'), 'local\n');
      fs.mkdirSync(path.join(root, 'services/api/secret'), { recursive: true });
      fs.writeFileSync(path.join(root, 'services/api/secret/key.pem'), 'local\n');

      const plan = await sync(client, workspaceId, source, root, { only, excludes, mode: 'plan' });
      assert.deepEqual(plan.changes, []);
      assert.deepEqual(plan.foreign, []);
      assert.equal(plan.ownershipRequired, false);
      await sync(client, workspaceId, source, root, {
        only,
        excludes,
        mode: 'apply',
        planToken: plan.planToken,
      });
      for (const kept of [
        'outside.txt',
        'services/web/local.txt',
        'docs/private/local.md',
        'services/api/secret/key.pem',
      ]) {
        assert.equal(fs.existsSync(path.join(root, kept)), true, `${kept} stays untouched`);
      }
    } finally {
      client.close();
    }
  });

  test('INV-04 narrowing drops paths without deleting them; widening needs a grant', { timeout: 60_000 }, async () => {
    const workspaceId = 'only-grant';
    const root = rootFor(workspaceId);
    const source = sourceTree(workspaceId, {
      'services/app.ts': 'services\n',
      'docs/index.html': 'docs\n',
    });
    const wide = ['/services', '/docs'];
    const narrow = ['/services'];
    const client = await connectProcess(binary);
    try {
      await sync(client, workspaceId, source, root, { only: wide, mode: 'apply' });
      assert.equal(fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8'), 'docs\n');
      assert.deepEqual(manifestOf(workspaceId).entries.map((entry) => entry.path).sort(), [
        'docs',
        'docs/index.html',
        'services',
        'services/app.ts',
      ]);

      // Narrowing acts like a new exclusion: the path leaves the manifest but is not deleted and
      // the next apply does not enter it.
      const narrowed = await sync(client, workspaceId, source, root, { only: narrow, mode: 'plan' });
      assert.equal(narrowed.changes.some((change) => change.path === 'docs/index.html'), false);
      assert.deepEqual(narrowed.foreign, []);
      await sync(client, workspaceId, source, root, {
        only: narrow,
        mode: 'apply',
        planToken: narrowed.planToken,
      });
      assert.equal(fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8'), 'docs\n');
      assert.deepEqual(stateOf(workspaceId).policy.only, ['/services']);
      assert.equal(manifestOf(workspaceId).entries.some((entry) => entry.path === 'docs/index.html'), false);

      // The local copy changed while outside the include set. Widening exposes it as an overwrite:
      // the plan reports it, an ungranted apply refuses and touches nothing, a granted apply writes.
      fs.writeFileSync(path.join(root, 'docs/index.html'), 'local edit\n');
      const widened = await sync(client, workspaceId, source, root, { only: wide, mode: 'plan' });
      assert.equal(widened.ownershipRequired, true);
      assert.ok(widened.foreign.some((entry) => entry.path === 'docs' && entry.action === 'overwrite'));
      assert.ok(widened.foreign.some((entry) => entry.path === 'docs/index.html' && entry.action === 'overwrite'));
      assert.equal(widened.metrics.exposed, 2);
      assert.ok(widened.changes.some((change) => change.path === 'docs/index.html' && change.action === 'add'));

      await assert.rejects(sync(client, workspaceId, source, root, {
        only: wide,
        mode: 'apply',
        planToken: widened.planToken,
      }), (error) => error.code === 'OWNERSHIP_REQUIRED');
      assert.equal(fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8'), 'local edit\n');

      await sync(client, workspaceId, source, root, {
        only: wide,
        mode: 'apply',
        planToken: widened.planToken,
        grantOwnership: true,
      });
      assert.equal(fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8'), 'docs\n');
      assert.deepEqual([...stateOf(workspaceId).policy.only].sort(), ['/docs', '/services']);
      assert.equal(manifestOf(workspaceId).entries.some((entry) => entry.path === 'docs/index.html'), true);
    } finally {
      client.close();
    }
  });
});
