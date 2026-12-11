/**
 * TUG_SLOW=1: the shipped 120 s DATA idle watchdog, not a short test override. A local fake agent
 * accepts the unmanaged open and `transfer.get`, sends one DATA chunk and then goes silent. The
 * real `DOWNLOAD_IDLE_TIMEOUT_MS` must fire, `downloadFile` must remove its temporary file, and the
 * caller-owned client must close cleanly.
 *
 * The fake endpoint speaks only the frames the unit client harness uses (`session.initialize`,
 * `workspace.open`, `transfer.get`, `stream.credit`) through the shipped frame codec; it is not a
 * second protocol implementation.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';
import { AgentClient } from '../../dist/protocol/client.js';
import { CONTROL, DATA, FrameDecoder, encodeControl, encodeData } from '../../dist/protocol/frame.js';
import { DOWNLOAD_IDLE_TIMEOUT_MS, downloadFile } from '../../dist/protocol/operations.js';

const slow = process.env.TUG_SLOW === '1';
const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function temp(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

const STREAM_ID = 7;
const FIRST_CHUNK = Buffer.from('partial transfer bytes\n');
const FULL_SIZE = 4 * 1024 * 1024;
const FULL_DIGEST = `sha256:${crypto.createHash('sha256').update('never delivered').digest('hex')}`;

/** A local TCP agent endpoint; the client side is one socket used as stdin and stdout. */
async function fakeAgent() {
  const state = { transferGets: 0, firstChunkSent: false, socketClosed: false, errors: [] };
  const sockets = new Set();
  const server = net.createServer();
  server.on('connection', (socket) => {
    sockets.add(socket);
    const decoder = new FrameDecoder();
    const reply = (message, result) => {
      if (!socket.destroyed) socket.write(encodeControl({ jsonrpc: '2.0', id: message.id, result }));
    };
    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = decoder.feed(chunk);
      } catch (error) {
        state.errors.push(String(error));
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.kind === DATA) continue;
        if (frame.kind !== CONTROL) continue;
        let message;
        try {
          message = JSON.parse(frame.payload.toString('utf8'));
        } catch (error) {
          state.errors.push(String(error));
          socket.destroy();
          return;
        }
        switch (message.method) {
          case 'session.initialize':
            reply(message, {
              protocol: { major: 1, minor: 3 },
              agent: {
                version: 'slow-download-stall',
                installationId: 'slow-download-stall',
                os: process.platform,
                arch: process.arch,
              },
              capabilities: {
                'workspace.replicas@1': 1,
                'workspace.policy@1': 1,
                'workspace.invariant@1': 1,
                transfer: 1,
              },
              limits: { maxControl: 1024 * 1024, maxData: 1024 * 1024, maxStreams: 32 },
            });
            break;
          case 'workspace.open':
            reply(message, {
              generation: 0,
              manifestDigest: '',
              recovery: false,
              root: message.params.root,
              state: 'UNMANAGED',
            });
            break;
          case 'transfer.get':
            state.transferGets += 1;
            reply(message, {
              streamId: STREAM_ID,
              size: FULL_SIZE,
              digest: FULL_DIGEST,
              path: message.params.path,
            });
            setImmediate(() => {
              if (socket.destroyed) return;
              socket.write(encodeData(STREAM_ID, 0n, FIRST_CHUNK));
              state.firstChunkSent = true;
            });
            break;
          case 'stream.credit':
          case 'stream.end':
            reply(message, { ok: true });
            break;
          default:
            state.errors.push(`unexpected method ${String(message.method)}`);
            break;
        }
      }
    });
    socket.on('error', (error) => state.errors.push(String(error)));
    socket.on('close', () => {
      sockets.delete(socket);
      state.socketClosed = sockets.size === 0;
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address !== 'object') throw new Error('the fake agent has no TCP address');
  const socket = net.createConnection({ host: '127.0.0.1', port: address.port });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const transport = {
    stdin: socket,
    stdout: socket,
    stderr: new PassThrough(),
    kill() {
      socket.destroy();
      for (const peer of sockets) peer.destroy();
      server.close();
    },
  };
  return {
    transport,
    state,
    async close() {
      for (const peer of sockets) peer.destroy();
      await new Promise((resolve) => server.close(resolve));
      for (let attempt = 0; attempt < 100 && sockets.size > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

describe('slow download stall', { skip: !slow && 'set TUG_SLOW=1', timeout: 150_000 }, () => {
  test('the real 120 s idle watchdog aborts a silent transfer and removes the temporary file', {
    timeout: 145_000,
  }, async () => {
    const destination = temp('tug-slow-download-');
    const fake = await fakeAgent();
    let client = null;
    try {
      client = await AgentClient.connect(fake.transport);
      const started = Date.now();
      await assert.rejects(downloadFile(client, {
        workspaceId: 'slow-download',
        root: '/remote/tree',
        path: 'file.bin',
        dest: path.join(destination, 'file.bin'),
        unmanaged: true,
      }), (error) => {
        assert.equal(error.code, 'TRANSFER_STALLED');
        assert.equal(error.retryable, true);
        assert.match(error.message, new RegExp(`received no data for ${DOWNLOAD_IDLE_TIMEOUT_MS}ms`));
        return true;
      });
      const elapsed = Date.now() - started;
      assert.equal(DOWNLOAD_IDLE_TIMEOUT_MS, 120_000);
      assert.ok(elapsed >= DOWNLOAD_IDLE_TIMEOUT_MS - 2_000, `the stall fired after only ${elapsed} ms`);
      assert.ok(elapsed < 145_000, `the stall took ${elapsed} ms`);
      assert.equal(fake.state.transferGets, 1);
      assert.equal(fake.state.firstChunkSent, true, 'the fake agent sent the first DATA chunk');
      assert.deepEqual(fake.state.errors, []);
      assert.deepEqual(
        fs.readdirSync(destination).filter((name) => name.startsWith('.tug-download-')),
        [],
        'the partial temporary file was removed',
      );
      assert.equal(fs.existsSync(path.join(destination, 'file.bin')), false);
      console.log(`slow download stall: TRANSFER_STALLED after ${elapsed} ms`);
    } finally {
      if (client !== null) {
        client.close();
        assert.equal(client.closed, true, 'the client is closed');
      }
      await fake.close();
      assert.equal(fake.state.socketClosed, true, 'the fake agent socket is closed');
    }
  });
});
