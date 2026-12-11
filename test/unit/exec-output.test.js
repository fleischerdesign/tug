import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { startExecCommand } from '../../dist/protocol/operations.js';
import { renderOutput } from '../../dist/protocol/output.js';

function fakeClient(stdoutBytes, { status = 'succeeded', exitCode = 0 } = {}) {
  const stdoutStream = 1;
  const stderrStream = 2;
  const seen = [];
  const writes = [];
  return {
    seen,
    writes,
    async request(method) {
      if (method === 'workspace.open') return { state: 'UNMANAGED' };
      if (method === 'exec.start') return { jobId: 'job-output', stdoutStream, stderrStream };
      if (method === 'exec.status') return { state: status, exitCode, signal: null, startedAt: 1, endedAt: 2 };
      if (method === 'exec.cancel') return {};
      throw new Error(`unexpected ${method}`);
    },
    collect(streamId, options = {}) {
      seen.push({ streamId, options });
      if (streamId === stdoutStream && stdoutBytes.length > 0) {
        options.sink?.(stdoutBytes);
        options.onData?.(stdoutBytes);
      }
      return Promise.resolve(Buffer.alloc(0));
    },
    close() {},
  };
}

describe('executable output capture', () => {
  test('collects through the sink and renders a bounded head/tail', async () => {
    const bytes = Buffer.alloc(200 * 1024, 0x61);
    const client = fakeClient(bytes);
    const sink = [];
    const handle = await startExecCommand(client, {
      workspaceId: 'output',
      root: '/tmp/output',
      argv: ['true'],
      unmanaged: true,
      stdoutSink: (chunk) => sink.push(chunk),
    });
    const result = await handle.result;
    assert.equal(result.stdout.totalBytes, bytes.length);
    assert.equal(Buffer.byteLength(result.stdout.head), 32 * 1024);
    assert.equal(Buffer.byteLength(result.stdout.tail), 96 * 1024);
    assert.equal(result.stdout.omittedBytes, bytes.length - 32 * 1024 - 96 * 1024);
    assert.match(renderOutput(result.stdout), /…\[tug: 73728 bytes omitted\]…/);
    assert.equal(Buffer.concat(sink).length, bytes.length);
    assert.equal(client.seen[0].options.sink instanceof Function, true);
  });

  test('a short stream has no marker and no duplication', async () => {
    const client = fakeClient(Buffer.from('short output\n'));
    const handle = await startExecCommand(client, {
      workspaceId: 'output',
      root: '/tmp/output',
      argv: ['true'],
      unmanaged: true,
    });
    const result = await handle.result;
    assert.equal(result.stdout.head, 'short output\n');
    assert.equal(result.stdout.tail, '');
    assert.equal(result.stdout.omittedBytes, 0);
    assert.equal(renderOutput(result.stdout), 'short output\n');
  });
});
