import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { JobStore } from '../../dist/jobs/store.js';
import { currentBootTime } from '../../dist/jobs/health.js';
import { SUPERVISOR_PROTOCOL } from '../../dist/jobs/protocol.js';
import { SupervisedJobRegistry } from '../../dist/plugin/supervised.js';
import { BackgroundJobs } from '../../dist/plugin/background.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-registry-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function storeFor(name) {
  const store = new JobStore(path.join(tmp, name));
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
  return store;
}

function ctx() {
  return {
    location: { directory: '/tmp/project' },
    session: { get: async () => ({ location: { directory: '/tmp/project' } }) },
    storage: {
      get: async () => undefined,
      set: async () => {},
      scan: async () => ({ entries: [] }),
    },
  };
}

function host(root) {
  return {
    alias: 'worker',
    transport: { kind: 'ssh', ssh: 'u@worker', port: 22 },
    root,
    tags: [],
    maxReplicas: 4,
    replicaIdleHours: 168,
  };
}

function config() {
  return {
    name: 'project',
    dir: '/tmp/project',
    file: '/tmp/project/project.json',
    hosts: {},
    excludes: [],
    env: {},
    shell: 'bash',
  };
}

function attachedInput(store) {
  return {
    config: config(),
    host: host('/srv/aosp'),
    target: 'attached',
    attachment: 'aosp',
    attachedRoot: '/srv/aosp',
    workspaceId: 'attached-worker-aosp',
    sessionID: 'ses_attached',
    argv: ['true'],
    env: {},
    agentPath: 'tug-agent',
  };
}

describe('attached supervisor requests', () => {
  test('builds the attach workspace id and no claim/sync fields', async () => {
    const store = storeFor('request');
    let captured;
    store.createRequest = (request) => {
      captured = request;
      throw new Error('stop');
    };
    const registry = new SupervisedJobRegistry(ctx(), {
      store,
      pollMs: 10,
      startupWaitMs: 0,
      startTimeoutMs: 10,
    });
    const result = await registry.start(attachedInput(store));
    assert.equal(result, null);
    assert.equal(captured.workspace, 'attached-worker-aosp');
    assert.equal(captured.target, 'attached');
    assert.equal(captured.attachment, 'aosp');
    assert.equal(captured.attachedRoot, '/srv/aosp');
    assert.equal(captured.pinId, undefined);
    assert.equal(captured.pinExpiresAt, undefined);
    assert.equal(captured.expectedGeneration, undefined);
    assert.equal(captured.expectedManifestDigest, undefined);
    assert.equal(captured.owner, undefined);
    assert.equal(captured.syncPolicy, undefined);
    assert.equal(captured.maxReplicas, undefined);
    assert.equal(captured.agentPath, 'tug-agent');
  });

  test('supervisor unavailability is retryable and never falls back in-process', async () => {
    let inProcessCalls = 0;
    const background = new BackgroundJobs(ctx(), 'tug-agent', {
      supervised: { start: async () => null },
      inProcess: { start: async () => { inProcessCalls += 1; throw new Error('should not run'); } },
    });
    await assert.rejects(
      background.start(attachedInput()),
      (error) => error.code === 'SUPERVISOR_UNAVAILABLE' && error.retryable === true,
    );
    assert.equal(inProcessCalls, 0);
  });
});
