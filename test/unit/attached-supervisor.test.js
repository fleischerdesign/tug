/**
 * End-to-end attached background job through the detached supervisor, against the real agent.
 *
 * The test starts a local agent over the SSH wrapper, registers a temporary attached root,
 * starts the job through `SupervisedJobRegistry`, reads its full log, simulates a plugin reload
 * with a second registry, and cancels a second job through the supervisor.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { JobStore } from '../../dist/jobs/store.js';
import { currentBootTime } from '../../dist/jobs/health.js';
import { SUPERVISOR_PROTOCOL } from '../../dist/jobs/protocol.js';
import { SupervisorCore } from '../../dist/supervisor/core.js';
import { SupervisedJobRegistry } from '../../dist/plugin/supervised.js';
import { attachWorkspace, attachedTarget, connectAttached } from '../../dist/attached.js';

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

function hostConfig(root) {
  return {
    alias: 'local',
    transport: { kind: 'ssh', ssh: 'u@local', port: 22 },
    root,
    tags: [],
    maxReplicas: 4,
    replicaIdleHours: 168,
    attachments: { aosp: { root } },
  };
}

function projectConfig(directory) {
  return {
    name: 'attached-project',
    dir: directory,
    file: path.join(directory, 'project.json'),
    hosts: {},
    excludes: [],
    env: {},
    shell: 'bash',
  };
}

function harness() {
  const notifications = [];
  const storage = new Map();
  const ctx = {
    location: { directory: '/tmp/attached-project' },
    session: {
      get: async () => ({ location: { directory: '/tmp/attached-project' } }),
      synthetic: async (input) => {
        notifications.push(input);
        return {};
      },
    },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => { storage.set(key, value); },
      remove: async (key) => { storage.delete(key); },
      scan: async () => ({ entries: [] }),
    },
  };
  return { ctx, notifications };
}

describe('attached background supervisor', { skip: !available && `agent binary not built at ${agent}`, timeout: 60_000 }, () => {
  test('starts, logs, reads after a reload and cancels through the supervisor', async () => {
    const root = temp('tug-attached-supervisor-root-');
    const project = temp('tug-attached-supervisor-project-');
    const state = temp('tug-attached-supervisor-state-');
    const wrapperDir = temp('tug-attached-supervisor-wrapper-');
    const wrapper = path.join(wrapperDir, 'ssh-local');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$TUG_AGENT_BIN" stdio\n');
    fs.chmodSync(wrapper, 0o755);
    fs.mkdirSync(path.join(project, '.opencode'), { recursive: true });

    const previous = {
      config: process.env.TUG_CONFIG_DIR,
      state: process.env.TUG_STATE_DIR,
      agentState: process.env.TUG_AGENT_STATE_DIR,
      agent: process.env.TUG_AGENT_BIN,
      ssh: process.env.TUG_SSH_PATH,
      supervisor: process.env.TUG_SUPERVISOR,
    };
    process.env.TUG_STATE_DIR = state;
    process.env.TUG_AGENT_STATE_DIR = state;
    process.env.TUG_AGENT_BIN = agent;
    process.env.TUG_SSH_PATH = wrapper;
    delete process.env.TUG_SUPERVISOR;

    const host = hostConfig(root);
    const target = attachedTarget(host, 'aosp');
    const registration = await connectAttached(target, { agentPath: 'tug-agent' });
    await attachWorkspace(registration, target, { register: true });
    registration.close();

    const store = new JobStore(state);
    store.ensure();
    store.writeSupervisor({
      protocol: SUPERVISOR_PROTOCOL,
      version: 'test',
      instance: 'sup',
      pid: process.pid,
      startedAt: 1,
      bootTime: currentBootTime(),
      updatedAt: Date.now(),
      stateRoot: store.root,
      activeJobs: 0,
    });
    const core = new SupervisorCore({ store, instance: 'sup', startedAt: 1, version: 'test' });
    const timer = setInterval(() => { void core.tick(); }, 20);
    const { ctx, notifications } = harness();
    const registry = new SupervisedJobRegistry(ctx, {
      store,
      pollMs: 20,
      startupWaitMs: 0,
      startTimeoutMs: 5000,
    });
    const input = (argv) => ({
      config: projectConfig(project),
      host,
      target: 'attached',
      attachment: 'aosp',
      attachedRoot: root,
      workspaceId: target.workspaceId,
      sessionID: 'ses_attached_supervisor',
      argv,
      env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
      agentPath: 'tug-agent',
    });

    try {
      const started = await registry.start(input(['sh', '-c', 'sleep 0.5; printf attached-output']));
      assert.ok(started);
      assert.equal(started.target, 'attached');
      assert.equal(started.supervised, true);
      const record = await waitFor(() => {
        const current = store.readJob(started.jobId);
        return current && ['succeeded', 'failed', 'cancelled', 'unknown', 'interrupted'].includes(current.state)
          ? current
          : null;
      }, 20_000, 'attached job terminal');
      assert.equal(record.state, 'succeeded');
      assert.equal(record.stdoutBytes, 'attached-output'.length);
      assert.equal(record.stdoutLog, 'complete');
      const log = await registry.readLog(started.jobId, 'ses_attached_supervisor', 'stdout', 0, 64 * 1024);
      assert.equal(log.chunk, 'attached-output');
      assert.equal(log.eof, true);

      await waitFor(() => notifications.find((entry) => entry.metadata?.jobId === started.jobId), 5000, 'attached notification');
      assert.equal(notifications.filter((entry) => entry.metadata?.jobId === started.jobId).length, 1);

      // Simulated plugin/extension reload: same durable spool, new registry instance.
      registry.cleanup();
      const reloaded = new SupervisedJobRegistry(ctx, {
        store,
        pollMs: 20,
        startupWaitMs: 0,
        startTimeoutMs: 5000,
      });
      const afterReload = await reloaded.status(started.jobId, 'ses_attached_supervisor');
      assert.ok(afterReload);
      assert.equal(afterReload.state, 'succeeded');
      assert.equal(afterReload.target, 'attached');
      const logAfterReload = await reloaded.readLog(started.jobId, 'ses_attached_supervisor', 'stdout', 0, 64 * 1024);
      assert.equal(logAfterReload.chunk, 'attached-output');

      const long = await reloaded.start(input(['sh', '-c', 'sleep 30']));
      assert.ok(long);
      const cancelled = await reloaded.cancel(long.jobId, 'ses_attached_supervisor');
      assert.ok(cancelled.state === 'cancel-requested' || cancelled.state === 'cancelled');
      const final = await waitFor(() => {
        const current = store.readJob(long.jobId);
        return current && current.state === 'cancelled' ? current : null;
      }, 20_000, 'attached cancellation');
      assert.equal(final.state, 'cancelled');
      reloaded.cleanup();
    } finally {
      clearInterval(timer);
      registry.cleanup();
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
