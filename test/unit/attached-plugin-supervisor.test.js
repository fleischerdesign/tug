/** The whole plugin tool path for an attached background job plus a simulated plugin reload. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import plugin from '../../dist/plugin/index.js';
import { JobStore } from '../../dist/jobs/store.js';
import { currentBootTime } from '../../dist/jobs/health.js';
import { SUPERVISOR_PROTOCOL } from '../../dist/jobs/protocol.js';
import { SupervisorCore } from '../../dist/supervisor/core.js';
import { attachWorkspace, attachedTarget, connectAttached } from '../../dist/attached.js';
import { configPaths } from '../../dist/config.js';

const agent = path.resolve(process.env.TUG_AGENT_BIN ?? 'agent/target/debug/tug-agent');
const available = fs.existsSync(agent);
const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function temp(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(50);
  }
}

function attachedFixture() {
  const root = temp('tug-plugin-attached-root-');
  const project = temp('tug-plugin-attached-project-');
  const configDir = temp('tug-plugin-attached-config-');
  const wrapperDir = temp('tug-plugin-attached-wrapper-');
  const wrapper = path.join(wrapperDir, 'ssh-local');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
  fs.chmodSync(wrapper, 0o755);
  fs.mkdirSync(path.join(configDir, 'workspaces'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: {
      worker: {
        ssh: 'u@local',
        port: 22,
        allow: ['workspace', 'attach'],
        attachments: { aosp: { root } },
      },
    },
  }));
  const paths = configPaths(project, { configDir });
  fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
  fs.writeFileSync(paths.projectFile, JSON.stringify({
    version: 1,
    name: 'attached-plugin-project',
    env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
    shell: 'bash',
    source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
  }));
  return { root, project, configDir, wrapper };
}

function context(project, notifications) {
  const tools = [];
  const storage = new Map();
  return {
    tools,
    ctx: {
      location: { directory: project },
      tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
      session: {
        get: async () => ({ location: { directory: project } }),
        synthetic: async (input) => { notifications.push(input); return {}; },
      },
      permission: { assert: async () => {} },
      storage: {
        get: async (key) => storage.get(key),
        set: async (key, value) => { storage.set(key, value); },
        remove: async (key) => { storage.delete(key); },
        scan: async () => ({ entries: [] }),
      },
    },
  };
}

describe('plugin attached background path', { skip: !available && `agent binary not built at ${agent}`, timeout: 60_000 }, () => {
  test('runs, reads the log after a plugin reload and cancels through the supervisor', async () => {
    const fixture = attachedFixture();
    const state = temp('tug-plugin-attached-state-');
    const previous = {
      config: process.env.TUG_CONFIG_DIR,
      state: process.env.TUG_STATE_DIR,
      agentState: process.env.TUG_AGENT_STATE_DIR,
      agent: process.env.TUG_AGENT_BIN,
      ssh: process.env.TUG_SSH_PATH,
      supervisor: process.env.TUG_SUPERVISOR,
    };
    process.env.TUG_CONFIG_DIR = fixture.configDir;
    process.env.TUG_STATE_DIR = state;
    process.env.TUG_AGENT_STATE_DIR = state;
    process.env.TUG_AGENT_BIN = agent;
    process.env.TUG_SSH_PATH = fixture.wrapper;
    delete process.env.TUG_SUPERVISOR;

    const host = {
      alias: 'worker',
      transport: { kind: 'ssh', ssh: 'u@local', port: 22 },
      root: fixture.root,
      tags: [],
      maxReplicas: 4,
      replicaIdleHours: 168,
      attachments: { aosp: { root: fixture.root } },
    };
    const target = attachedTarget(host, 'aosp');
    const registration = await connectAttached(target, { agentPath: 'tug-agent' });
    await attachWorkspace(registration, target, { register: true });
    registration.close();

    const store = new JobStore(state);
    store.ensure();
    store.writeSupervisor({
      protocol: SUPERVISOR_PROTOCOL,
      version: 'test',
      instance: 'plugin-sup',
      pid: process.pid,
      startedAt: 1,
      bootTime: currentBootTime(),
      updatedAt: Date.now(),
      stateRoot: store.root,
      activeJobs: 0,
    });
    const core = new SupervisorCore({ store, instance: 'plugin-sup', startedAt: 1, version: 'test' });
    const timer = setInterval(() => { void core.tick(); }, 20);
    const notifications = [];
    const first = context(fixture.project, notifications);
    let cleanup = await plugin.setup(first.ctx);
    try {
      const run = await first.tools.find((tool) => tool.name === 'tug_run').execute(
        { argv: ['sh', '-c', 'sleep 0.5; printf plugin-attached'], background: true },
        { sessionID: 'ses_plugin_attached' },
      );
      assert.equal(run.output.target, 'attached');
      assert.equal(run.output.targetLabel, 'Attached');
      assert.equal(run.output.supervised, true);
      const jobId = run.output.jobId;
      const record = await waitFor(() => {
        const current = store.readJob(jobId);
        return current && current.state === 'succeeded' ? current : null;
      }, 20_000, 'plugin attached job terminal');
      assert.equal(record.target, 'attached');
      assert.equal(record.attachment, 'aosp');
      assert.equal(record.attachedRoot, fixture.root);
      await waitFor(() => notifications.find((entry) => entry.metadata?.jobId === jobId), 5000, 'plugin attached notification');
      assert.equal(notifications.filter((entry) => entry.metadata?.jobId === jobId).length, 1);

      const statusTool = first.tools.find((tool) => tool.name === 'tug_job_status');
      const chunk = await statusTool.execute(
        { jobId, stream: 'stdout', offset: 0, limit: 64 * 1024 },
        { sessionID: 'ses_plugin_attached' },
      );
      assert.equal(chunk.output.chunk, 'plugin-attached');
      assert.equal(chunk.output.eof, true);

      await cleanup();
      const second = context(fixture.project, notifications);
      cleanup = await plugin.setup(second.ctx);
      const reloadedStatus = await second.tools.find((tool) => tool.name === 'tug_job_status').execute(
        { jobId },
        { sessionID: 'ses_plugin_attached' },
      );
      assert.equal(reloadedStatus.output.state, 'succeeded');
      assert.equal(reloadedStatus.output.targetLabel, 'Attached');

      const long = await second.tools.find((tool) => tool.name === 'tug_run').execute(
        { argv: ['sh', '-c', 'sleep 30'], background: true },
        { sessionID: 'ses_plugin_attached' },
      );
      const cancelled = await second.tools.find((tool) => tool.name === 'tug_job_cancel').execute(
        { jobId: long.output.jobId },
        { sessionID: 'ses_plugin_attached' },
      );
      assert.ok(cancelled.output.state === 'cancel-requested' || cancelled.output.state === 'cancelled');
      const final = await waitFor(() => {
        const current = store.readJob(long.output.jobId);
        return current && current.state === 'cancelled' ? current : null;
      }, 20_000, 'plugin attached cancellation');
      assert.equal(final.state, 'cancelled');
    } finally {
      clearInterval(timer);
      await cleanup();
      await core.shutdown(0);
      for (const [key, value] of Object.entries(previous)) {
        const name = key === 'config' ? 'TUG_CONFIG_DIR'
          : key === 'state' ? 'TUG_STATE_DIR'
            : key === 'agentState' ? 'TUG_AGENT_STATE_DIR'
              : key === 'agent' ? 'TUG_AGENT_BIN'
                : key === 'ssh' ? 'TUG_SSH_PATH' : 'TUG_SUPERVISOR';
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
