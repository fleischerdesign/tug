import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import plugin from '../../dist/plugin/index.js';
import { JobStore } from '../../dist/jobs/store.js';
import { configPaths } from '../../dist/config.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-job-status-'));
const stateDir = path.join(tmp, 'state');
const configDir = path.join(tmp, 'config');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
process.env.TUG_STATE_DIR = stateDir;
process.env.TUG_CONFIG_DIR = configDir;
fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
  version: 1,
  hosts: { node: { ssh: 'test@127.0.0.1', port: 1 } },
}));
const paths = configPaths(workspace, { configDir });
fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
fs.writeFileSync(paths.projectFile, JSON.stringify({
  version: 1,
  name: 'job-status',
  scope: 'name',
  roots: {},
  excludes: [],
  env: {},
  shell: 'bash',
}));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const jobId = 'job-aaaaaaaaaaaaaaaaaaaaaaaa';

function record() {
  return {
    version: 1,
    jobId,
    sessionID: 'ses_status',
    workspace: 'job-status',
    directory: workspace,
    host: { alias: 'node', ssh: 'test@127.0.0.1', port: 1, root: '/tmp' },
    argv: ['true'],
    state: 'succeeded',
    startedAt: Date.now() - 1000,
    updatedAt: Date.now() - 500,
    endedAt: Date.now() - 500,
    stdoutBytes: 10,
    stderrBytes: 0,
    stdoutTail: 'abcdefghij',
    stderrTail: '',
    stdoutLog: 'complete',
    stderrLog: 'complete',
    supervisor: { pid: process.pid, instance: 'inst', startedAt: 1, version: 'test' },
  };
}

async function harness() {
  const tools = [];
  const storage = new Map();
  const ctx = {
    location: { directory: workspace },
    tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
    session: { get: async () => ({ location: { directory: workspace } }) },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async (key) => storage.delete(key),
      scan: async () => ({ entries: [] }),
    },
  };
  const cleanup = await plugin.setup(ctx);
  return { tools, cleanup };
}

describe('tug_job_status log stream', () => {
  test('reads a bounded log chunk while keeping the status fields', async () => {
    const store = new JobStore(stateDir);
    store.ensure();
    store.writeJob(record());
    fs.writeFileSync(store.logPath(jobId, 'stdout'), 'abcdefghij', { mode: 0o600 });
    const { tools, cleanup } = await harness();
    const tool = tools.find((entry) => entry.name === 'tug_job_status');
    try {
      const status = await tool.execute({ jobId }, { sessionID: 'ses_status' });
      assert.equal(status.output.state, 'succeeded');
      assert.equal(status.output.stdoutTail, 'abcdefghij');
      const first = await tool.execute(
        { jobId, stream: 'stdout', offset: 0, limit: 4 },
        { sessionID: 'ses_status' },
      );
      assert.equal(first.output.chunk, 'abcd');
      assert.equal(first.output.nextOffset, 4);
      assert.equal(first.output.eof, false);
      assert.equal(first.output.totalBytes, 10);
      const last = await tool.execute(
        { jobId, stream: 'stdout', offset: 8, limit: 4 },
        { sessionID: 'ses_status' },
      );
      assert.equal(last.output.chunk, 'ij');
      assert.equal(last.output.eof, true);
    } finally {
      await cleanup();
    }
  });
});
