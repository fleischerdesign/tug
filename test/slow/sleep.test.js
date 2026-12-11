/**
 * TUG_SLOW=1: a 400 s command without a timeout is never cut by a controller wall clock, in the
 * foreground or as a supervisor job. The agent is the only deadline owner.
 */
import assert from 'node:assert/strict';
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

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'unknown']);
const SLEEP_MS = 400_000;

function withAgentState(state, run) {
  const previous = process.env.TUG_AGENT_STATE_DIR;
  process.env.TUG_AGENT_STATE_DIR = state;
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete process.env.TUG_AGENT_STATE_DIR;
    else process.env.TUG_AGENT_STATE_DIR = previous;
  });
}

describe('slow no-wall-clock command', { skip: !available && 'set TUG_SLOW=1 and build tug-agent', timeout: 600_000 }, () => {
  test('a real 400 s sleep survives foreground and background without a timeout', async () => {
    const state = temp('tug-slow-sleep-state-');
    const root = temp('tug-slow-sleep-bg-root-');
    const foregroundRoot = temp('tug-slow-sleep-fg-root-');
    await withAgentState(state, async () => {
      const client = await connectProcess(agent);
      const store = new JobStore(state);
      store.ensure();
      const executor = {
        connect: async () => client,
        start: (active, options) => startExecCommand(active, { ...options, unmanaged: true }),
      };
      const core = new SupervisorCore({ store, instance: 'slow', startedAt: 1, version: 'test', executor });
      const jobId = `job-${'b'.repeat(24)}`;
      store.createRequest({
        version: 1,
        jobId,
        sessionID: 'ses_slow_sleep',
        workspace: 'slow-sleep-bg',
        directory: root,
        target: 'scratch',
        host: { alias: 'local', ssh: 'local', port: 22, root },
        argv: ['sleep', '400'],
        env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
        agentPath: 'tug-agent',
        requestedAt: Date.now(),
      });
      const started = Date.now();
      try {
        const foreground = execCommand(client, {
          workspaceId: 'slow-sleep-fg',
          root: foregroundRoot,
          argv: ['sleep', '400'],
          env: { PATH: process.env.PATH ?? '/run/current-system/sw/bin:/usr/bin:/bin' },
          unmanaged: true,
        });
        await core.tick();
        const background = (async () => {
          const deadline = Date.now() + SLEEP_MS + 120_000;
          while (!TERMINAL.has(store.readJob(jobId)?.state ?? 'unknown') && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            await core.tick();
          }
          return store.readJob(jobId);
        })();
        const [foregroundResult, backgroundRecord] = await Promise.all([foreground, background]);
        const elapsed = Date.now() - started;
        assert.equal(foregroundResult.state, 'succeeded');
        assert.equal(backgroundRecord.state, 'succeeded');
        assert.ok(elapsed >= SLEEP_MS - 5000, `commands finished after ${elapsed} ms`);
        console.log(`slow no-wall-clock sleep: ${elapsed} ms`);
      } finally {
        await core.shutdown(0);
        client.close();
      }
    });
  });
});
