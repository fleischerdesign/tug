import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { JobStore } from '../../dist/jobs/store.js';
import { currentBootTime } from '../../dist/jobs/health.js';
import { SUPERVISOR_PROTOCOL } from '../../dist/jobs/protocol.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function root() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-job-store-'));
  roots.push(value);
  return value;
}

function request(overrides = {}) {
  return {
    version: 1,
    jobId: 'job-aaaaaaaaaaaaaaaaaaaaaaaa',
    sessionID: 'ses_store',
    workspace: 'store',
    directory: '/tmp',
    host: { alias: 'node', ssh: 'test@127.0.0.1', port: 22, root: '/tmp' },
    argv: ['true'],
    env: {},
    agentPath: 'tug-agent',
    requestedAt: 100,
    ...overrides,
  };
}

function record(overrides = {}) {
  return {
    version: 1,
    jobId: 'job-bbbbbbbbbbbbbbbbbbbbbbbb',
    sessionID: 'ses_store',
    workspace: 'store',
    directory: '/tmp',
    host: { alias: 'node', ssh: 'test@127.0.0.1', port: 22, root: '/tmp' },
    argv: ['true'],
    state: 'running',
    startedAt: 100,
    updatedAt: 100,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTail: '',
    stderrTail: '',
    supervisor: { pid: process.pid, instance: 'inst', startedAt: 1, version: 'test' },
    ...overrides,
  };
}

describe('detached job store', () => {
  test('creates private directories and round-trips requests and records', () => {
    const store = new JobStore(root());
    store.ensure();
    assert.equal(fs.statSync(store.root).mode & 0o777, 0o700);

    const value = request();
    store.createRequest(value);
    const claim = store.claimRequest(value.jobId);
    assert.equal(claim.claimed, true);
    assert.deepEqual(claim.value, value);
    assert.equal(store.abortRequest(value.jobId), false);
    store.deleteClaimed(value.jobId);
    assert.equal(store.hasClaimed(value.jobId), false);

    const job = record({ endedAt: 200, state: 'succeeded', exitCode: 0 });
    store.writeJob(job);
    assert.deepEqual(store.readJob(job.jobId), job);
    assert.equal(store.listJobs()[0].jobId, job.jobId);
    assert.equal(fs.statSync(path.join(store.root, 'jobs', `${job.jobId}.json`)).mode & 0o777, 0o600);
  });

  test('abortRequest removes only an unclaimed request', () => {
    const store = new JobStore(root());
    store.ensure();
    store.createRequest(request());
    assert.equal(store.abortRequest('job-aaaaaaaaaaaaaaaaaaaaaaaa'), true);
    assert.equal(store.abortRequest('job-aaaaaaaaaaaaaaaaaaaaaaaa'), false);
  });

  test('a lock is exclusive and carries the boot identity', () => {
    const store = new JobStore(root());
    store.ensure();
    const lock = {
      protocol: SUPERVISOR_PROTOCOL,
      version: 'test',
      instance: 'one',
      pid: process.pid,
      startedAt: 1,
      bootTime: currentBootTime(),
    };
    assert.equal(store.createLock(lock), true);
    assert.equal(store.createLock({ ...lock, instance: 'two' }), false);
    assert.deepEqual(store.readLock(), lock);
    store.releaseLock('not-the-owner');
    assert.deepEqual(store.readLock(), lock);
    store.clearLock('not-the-owner');
    assert.deepEqual(store.readLock(), lock);
    store.releaseLock('one');
    assert.equal(store.readLock(), null);
  });

  test('prunes terminal records after retention but keeps running work', () => {
    const store = new JobStore(root());
    store.ensure();
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    store.writeJob(record({ jobId: 'job-cccccccccccccccccccccccc', state: 'succeeded', startedAt: old, endedAt: old, updatedAt: old }));
    store.writeJob(record({ jobId: 'job-dddddddddddddddddddddddd', state: 'running', startedAt: old, updatedAt: old }));
    assert.equal(store.prune(Date.now()), 1);
    assert.equal(store.readJob('job-cccccccccccccccccccccccc'), null);
    assert.ok(store.readJob('job-dddddddddddddddddddddddd'));
  });

  test('reads log chunks by offset and reports eof', () => {
    const store = new JobStore(root());
    store.ensure();
    const jobId = 'job-ffffffffffffffffffffffff';
    fs.writeFileSync(store.logPath(jobId, 'stdout'), 'abcdefghij', { mode: 0o600 });
    const first = store.readLog(jobId, 'stdout', 0, 4);
    assert.deepEqual(first, { chunk: 'abcd', offset: 0, nextOffset: 4, eof: false, totalBytes: 10 });
    const last = store.readLog(jobId, 'stdout', 8, 4);
    assert.deepEqual(last, { chunk: 'ij', offset: 8, nextOffset: 10, eof: true, totalBytes: 10 });
    const past = store.readLog(jobId, 'stdout', 20, 4);
    assert.equal(past.chunk, '');
    assert.equal(past.eof, true);
    assert.equal(past.totalBytes, 10);
  });

  test('a UTF-8 boundary is skipped, never replaced', () => {
    const store = new JobStore(root());
    store.ensure();
    const jobId = 'job-555555555555555555555555';
    fs.writeFileSync(store.logPath(jobId, 'stdout'), Buffer.from('a€b'), { mode: 0o600 });
    const first = store.readLog(jobId, 'stdout', 0, 2);
    assert.equal(first.chunk, 'a');
    assert.equal(first.nextOffset, 1);
    const second = store.readLog(jobId, 'stdout', first.nextOffset, 4);
    assert.equal(second.chunk, '€b');
    assert.equal(second.nextOffset, 5);
    assert.equal(second.eof, true);
  });

  test('evicts oldest terminal logs to stay under the budget', () => {
    const store = new JobStore(root(), { logBudgetBytes: 5 });
    store.ensure();
    const ids = ['job-111111111111111111111111', 'job-222222222222222222222222', 'job-333333333333333333333333'];
    ids.forEach((jobId, index) => {
      store.writeJob(record({ jobId, state: 'succeeded', startedAt: 100 + index, endedAt: 100 + index }));
      fs.writeFileSync(store.logPath(jobId, 'stdout'), 'abc', { mode: 0o600 });
    });
    assert.equal(store.pruneLogs(200, 5), 2);
    assert.equal(fs.existsSync(store.logPath(ids[0], 'stdout')), false);
    assert.equal(fs.existsSync(store.logPath(ids[1], 'stdout')), false);
    assert.equal(fs.readFileSync(store.logPath(ids[2], 'stdout'), 'utf8'), 'abc');
  });

  test('expired records remove their logs', () => {
    const store = new JobStore(root());
    store.ensure();
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const jobId = 'job-444444444444444444444444';
    store.writeJob(record({ jobId, state: 'succeeded', startedAt: old, endedAt: old, updatedAt: old }));
    fs.writeFileSync(store.logPath(jobId, 'stderr'), 'gone', { mode: 0o600 });
    store.prune(Date.now());
    assert.equal(fs.existsSync(store.logPath(jobId, 'stderr')), false);
  });

  test('ignores malformed records and discovery files', () => {
    const store = new JobStore(root());
    store.ensure();
    fs.writeFileSync(path.join(store.root, 'jobs', 'job-eeeeeeeeeeeeeeeeeeeeeeee.json'), '{"version":1}');
    fs.writeFileSync(path.join(store.root, 'supervisor.json'), '{"protocol":1}');
    assert.deepEqual(store.listJobs(), []);
    assert.equal(store.readSupervisor(), null);
  });
});
