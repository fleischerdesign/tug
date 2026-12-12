import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { connectProcess, syncWorkspace } from '../../dist/protocol/operations.js';
import { createProjectFromRegistry, loadConfig } from '../../dist/config.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-subtree-'));
process.env.TUG_AGENT_STATE_DIR = path.join(base, 'state');
fs.mkdirSync(process.env.TUG_AGENT_STATE_DIR, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('subtree workspace root', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('config lookup roots scan, excludes, only and sync at the subtree', { timeout: 60_000 }, async () => {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.invalid/team/subtree-sync.git']);
    const api = path.join(repo, 'services', 'api');
    fs.mkdirSync(path.join(api, 'src'), { recursive: true });
    fs.mkdirSync(path.join(api, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(api, 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(api, 'src', 'app.ts'), 'inside\n');
    fs.writeFileSync(path.join(api, 'docs', 'readme.md'), 'only excludes this\n');
    fs.writeFileSync(path.join(api, 'ignored', 'skip.txt'), 'excluded\n');
    fs.writeFileSync(path.join(repo, 'outside.txt'), 'outside the subtree\n');
    const configDir = path.join(base, 'config');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { node: { ssh: 'u@h' } },
    }));

    const created = await createProjectFromRegistry(repo, {
      configDir,
      subtree: 'services/api',
      excludes: ['ignored/'],
      only: ['/src'],
    });
    const config = loadConfig(path.join(api, 'src'), { configDir });
    assert.equal(config.dir, fs.realpathSync(api));
    assert.equal(config.projectId, created.projectId);

    const root = path.join(base, 'root');
    const client = await connectProcess(binary);
    try {
      const applied = await syncWorkspace(client, {
        workspaceId: config.name,
        source: config.dir,
        root,
        excludes: config.excludes,
        only: config.only,
        mode: 'apply',
      });
      assert.ok(applied.generation >= 1, JSON.stringify(applied));
      const entries = [];
      const walk = (directory, prefix = '') => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          entries.push(relative);
          if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
        }
      };
      walk(root);
      assert.deepEqual(entries.sort(), ['src', 'src/app.ts']);
      assert.equal(fs.readFileSync(path.join(root, 'src', 'app.ts'), 'utf8'), 'inside\n');
      assert.equal(fs.existsSync(path.join(root, 'outside.txt')), false);
      assert.equal(fs.existsSync(path.join(root, 'services')), false);
      assert.equal(fs.existsSync(path.join(root, 'docs')), false);
      assert.equal(fs.existsSync(path.join(root, 'ignored')), false);
    } finally {
      client.close();
    }
  });
});
