/**
 * TUG_SLOW=1: controller memory stays bounded under a 200 MB flood, and the supervisor log
 * contains exactly the bytes the command wrote.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { JobStore } from '../../dist/jobs/store.js';
import { SupervisorCore } from '../../dist/supervisor/core.js';
import { connectProcess, execCommand, startExecCommand } from '../../dist/protocol/operations.js';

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

const BYTES = 200 * 1024 * 1024;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'unknown']);

function withAgentState(state, run) {
  const previous = process.env.TUG_AGENT_STATE_DIR;
  process.env.TUG_AGENT_STATE_DIR = state;
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete process.env.TUG_AGENT_STATE_DIR;
    else process.env.TUG_AGENT_STATE_DIR = previous;
  });
}

function hashedZeros() {
  const hash = crypto.createHash('sha256');
  const block = Buffer.alloc(1024 * 1024);
  for (let index = 0; index < BYTES / block.length; index += 1) hash.update(block);
  return `sha256:${hash.digest('hex')}`;
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
  });
}

function rss() {
  return process.memoryUsage().rss;
}

describe('slow output flood', { skip: !available && 'set TUG_SLOW=1 and build tug-agent', timeout: 300_000 }, () => {
  test('200 MB foreground is bounded and keeps only head and tail', async () => {
    const state = temp('tug-slow-fg-state-');
    const root = temp('tug-slow-fg-root-');
    await withAgentState(state, async () => {
      const client = await connectProcess(agent);
      try {
        const before = rss();
        const result = await execCommand(client, {
          workspaceId: 'slow-flood-fg',
          root,
          argv: ['head', '-c', String(BYTES), '/dev/zero'],
          env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
          unmanaged: true,
        });
        const delta = rss() - before;
        assert.equal(result.state, 'succeeded');
        assert.equal(result.stdout.totalBytes, BYTES);
        assert.equal(Buffer.byteLength(result.stdout.head), 32 * 1024);
        assert.equal(Buffer.byteLength(result.stdout.tail), 96 * 1024);
        assert.equal(result.stdout.omittedBytes, BYTES - 32 * 1024 - 96 * 1024);
        assert.ok(delta < 64 * 1024 * 1024, `controller RSS grew by ${delta} bytes`);
        console.log(`slow output flood foreground: rss delta ${delta} bytes`);
      } finally {
        client.close();
      }
    });
  });

  test('200 MB background is spooled to the job log and matches sha256', async () => {
    const state = temp('tug-slow-bg-state-');
    const root = temp('tug-slow-bg-root-');
    await withAgentState(state, async () => {
      const client = await connectProcess(agent);
      const store = new JobStore(state);
      store.ensure();
      const executor = {
        connect: async () => client,
        start: (active, options) => startExecCommand(active, { ...options, unmanaged: true }),
      };
      const core = new SupervisorCore({ store, instance: 'slow', startedAt: 1, version: 'test', executor });
      const jobId = `job-${'a'.repeat(24)}`;
      store.createRequest({
        version: 1,
        jobId,
        sessionID: 'ses_slow',
        workspace: 'slow-flood-bg',
        directory: root,
        target: 'scratch',
        host: { alias: 'local', ssh: 'local', port: 22, root },
        argv: ['head', '-c', String(BYTES), '/dev/zero'],
        env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
        agentPath: 'tug-agent',
        requestedAt: Date.now(),
      });
      try {
        const before = rss();
        await core.tick();
        const deadline = Date.now() + 180_000;
        while (!TERMINAL.has(store.readJob(jobId)?.state ?? 'unknown') && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          await core.tick();
        }
        const delta = rss() - before;
        const record = store.readJob(jobId);
        assert.equal(record.state, 'succeeded');
        assert.equal(record.stdoutBytes, BYTES);
        assert.equal(record.stdoutLog, 'complete');
        const log = store.logPath(jobId, 'stdout');
        assert.equal(fs.statSync(log).size, BYTES);
        assert.equal(await hashFile(log), hashedZeros());
        assert.ok(delta < 64 * 1024 * 1024, `supervisor RSS grew by ${delta} bytes`);
        console.log(`slow output flood background: rss delta ${delta} bytes`);
      } finally {
        await core.shutdown(0);
        client.close();
      }
    });
  });
});
