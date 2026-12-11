import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { execAttached } from '../../dist/attached.js';

function fakeClient(collects, pollsBeforeTerminal = 0) {
  let polls = 0;
  return {
    collects,
    info: { capabilities: { 'workspace.attach@1': 1 } },
    async request(method, params) {
      if (method === 'workspace.attach') return { workspaceId: params.workspaceId, root: params.root, kind: 'attached', state: 'ATTACHED' };
      if (method === 'exec.start') return { jobId: 'job-timeout', stdoutStream: 1, stderrStream: 2 };
      if (method === 'exec.status') {
        polls += 1;
        const running = polls <= pollsBeforeTerminal;
        return { state: running ? 'running' : 'succeeded', exitCode: running ? null : 0, signal: null };
      }
      if (method === 'exec.cancel') return {};
      throw new Error(`unexpected ${method}`);
    },
    collect(streamId, options) {
      collects.push({ streamId, timeoutMs: options.timeoutMs });
      return Promise.resolve(Buffer.alloc(0));
    },
    close() {},
  };
}

const target = { workspaceId: 'attached-test', root: '/remote', attachment: 'aosp' };

describe('attached exec deadline', () => {
  test('no timeout means no controller stream deadline', async () => {
    const collects = [];
    const result = await execAttached(fakeClient(collects), target, { argv: ['true'] });
    assert.equal(result.state, 'succeeded');
    assert.deepEqual(collects.map((entry) => entry.timeoutMs), [null, null]);
  });

  test('a timeout waits the agent timeout plus 60 seconds of grace', async () => {
    const collects = [];
    await execAttached(fakeClient(collects), target, { argv: ['true'], timeoutMs: 5000 });
    assert.deepEqual(collects.map((entry) => entry.timeoutMs), [65_000, 65_000]);
  });

  test('a job running past 180 s is not cut when no timeout is set', async () => {
    const realNow = Date.now;
    let fakeNow = 300_000;
    Date.now = () => fakeNow;
    try {
      const result = await execAttached(fakeClient([], 4), target, { argv: ['sleep', '400'] });
      assert.equal(result.state, 'succeeded');
    } finally {
      Date.now = realNow;
    }
  });
});
