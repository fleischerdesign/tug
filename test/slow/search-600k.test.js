/**
 * TUG_SLOW=1: a 600k-entry attached tree is searched by streaming; glob, grep and a directory
 * listing stop at their caps, cancel the remote job, and keep controller memory bounded.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { configPaths, loadConfig } from '../../dist/config.js';
import { attachWorkspace, attachedTarget, connectAttached } from '../../dist/attached.js';
import { installAttachedTools } from '../../dist/plugin/attached-tools.js';

const slow = process.env.TUG_SLOW === '1';
const agent = path.resolve(process.env.TUG_AGENT_BIN ?? 'agent/target/debug/tug-agent');
const available = slow && fs.existsSync(agent);
const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function temp(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function makeTree(count) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, 'tug-slow-search-tree-'));
  roots.push(root);
  const entries = path.join(root, 'entries');
  fs.mkdirSync(entries);
  const perSeed = Math.ceil(count / 10);
  const seeds = [];
  for (let index = 0; index < 10; index += 1) {
    const seed = path.join(entries, `needle-${index}.txt`);
    fs.writeFileSync(seed, 'needle\n');
    seeds.push(seed);
  }
  const started = Date.now();
  for (let index = 0; index < count; index += 1) {
    const seed = seeds[Math.floor(index / perSeed)] ?? seeds[0];
    fs.linkSync(seed, path.join(entries, `f${String(index).padStart(7, '0')}.txt`));
  }
  console.log(`slow search: created ${count} links in ${Date.now() - started} ms`);
  return root;
}

function projectWith(root) {
  const project = temp('tug-slow-search-project-');
  const configDir = temp('tug-slow-search-config-');
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: {
      worker: {
        ssh: 'u@local',
        port: 22,
        allow: ['attach'],
        attachments: { big: { root } },
      },
    },
  }));
  const paths = configPaths(project, { configDir });
  fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
  fs.writeFileSync(paths.projectFile, JSON.stringify({
    version: 1,
    name: 'big',
    env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
    shell: 'bash',
    source: { kind: 'attached', host: 'worker', attachment: 'big' },
    search: {
      glob: { argv: ['find', '{path}', '-maxdepth', '1', '-print0'] },
      list: { argv: ['find', '{path}', '-mindepth', '1', '-maxdepth', '1', '-print0'] },
      grep: {
        argv: ['rg', '--null', '--line-number', '--no-heading', '-e', '{pattern}'],
        path: ['--', '{path}'],
        noMatchExit: 1,
      },
    },
  }));
  return { project, configDir };
}

async function harness(project, configDir, agentState, wrapper) {
  const natives = new Map();
  for (const name of ['read', 'glob', 'grep']) {
    natives.set(name, { name, output: { type: 'object' }, execute: async () => ({ content: `local:${name}` }) });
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
  const previous = {
    config: process.env.TUG_CONFIG_DIR,
    state: process.env.TUG_AGENT_STATE_DIR,
    agent: process.env.TUG_AGENT_BIN,
    ssh: process.env.TUG_SSH_PATH,
  };
  process.env.TUG_CONFIG_DIR = configDir;
  process.env.TUG_AGENT_STATE_DIR = agentState;
  process.env.TUG_AGENT_BIN = agent;
  process.env.TUG_SSH_PATH = wrapper;
  const cleanup = await installAttachedTools(ctx, { assertPermission: async () => {} });
  return {
    tools: natives,
    cleanup: async () => {
      await cleanup();
      for (const [key, value] of Object.entries(previous)) {
        const name = key === 'config' ? 'TUG_CONFIG_DIR'
          : key === 'state' ? 'TUG_AGENT_STATE_DIR'
            : key === 'agent' ? 'TUG_AGENT_BIN' : 'TUG_SSH_PATH';
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

function wrapperFor() {
  const root = temp('tug-slow-search-wrapper-');
  const wrapper = path.join(root, 'ssh-local');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}

function rss() {
  return process.memoryUsage().rss;
}

describe('slow 600k attached search', { skip: !available && 'set TUG_SLOW=1 and build tug-agent', timeout: 600_000 }, () => {
  test('glob, grep and a directory listing are capped and cancelled', async () => {
    const root = makeTree(600_000);
    const { project, configDir } = projectWith(root);
    const agentState = temp('tug-slow-search-agent-');
    const { tools, cleanup } = await harness(project, configDir, agentState, wrapperFor());
    const context = { sessionID: 'ses_slow_search' };
    const config = loadConfig(project, { configDir });
    const target = attachedTarget(config.hosts.worker, 'big');
    const registration = await connectAttached(target, { agentPath: agent });
    await attachWorkspace(registration, target, { register: true });
    registration.close();
    try {
      const before = rss();
      const globStarted = Date.now();
      const glob = await tools.get('glob').execute({ pattern: '*', limit: 1000, path: 'entries' }, context);
      const globMs = Date.now() - globStarted;
      assert.equal(glob.output.length, 1000);
      assert.equal(glob.metadata.truncated, true);
      assert.equal(glob.metadata.reason, 'cap');
      assert.ok(globMs < 30_000, `glob took ${globMs} ms`);

      const listStarted = Date.now();
      const list = await tools.get('read').execute({ path: 'entries' }, context);
      const listMs = Date.now() - listStarted;
      assert.equal(list.output.entries.length, 1000);
      assert.equal(list.metadata.truncated, true);
      assert.ok(listMs < 30_000, `listing took ${listMs} ms`);

      const grepStarted = Date.now();
      const grep = await tools.get('grep').execute({ pattern: 'needle', path: 'entries' }, context);
      const grepMs = Date.now() - grepStarted;
      assert.equal(grep.output.length, 100);
      assert.equal(grep.metadata.truncated, true);
      assert.equal(grep.metadata.reason, 'cap');
      assert.ok(grepMs < 30_000, `grep took ${grepMs} ms`);

      const delta = rss() - before;
      assert.ok(delta < 64 * 1024 * 1024, `controller RSS grew by ${delta} bytes`);
      console.log(`slow search: glob ${globMs} ms, listing ${listMs} ms, grep ${grepMs} ms, rss delta ${delta} bytes`);
    } finally {
      await cleanup();
    }
  });
});
