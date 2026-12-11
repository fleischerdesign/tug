/**
 * The 0.20 clean break, proven with a real 0.19 binary.
 *
 * Protocol 1.4 pins minor 4 exactly on both sides and keys every capability to one exact
 * version with one spelling. There is no fallback, no reconnect and no workspace work before the
 * refusal:
 *
 * - a 0.20 controller refuses a 0.19 agent with `UNSUPPORTED_PROTOCOL` after exactly one
 *   connection;
 * - a 0.20 agent refuses the 0.19 handshake (minor 3) with `UNSUPPORTED_PROTOCOL`.
 *
 * The pair test is gated on `TUG_AGENT_PREV_BIN` naming a 0.19 agent, the same way the 0.12
 * migration suite is gated. CI downloads the v0.19.0 agent and runs this file with that variable.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, describe, test } from 'node:test';
import { connectProcess } from '../../dist/protocol/operations.js';
import { encodeControl, FrameDecoder } from '../../dist/protocol/frame.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const previousBinary = process.env.TUG_AGENT_PREV_BIN;
const available = fs.existsSync(binary);
const previousAvailable = typeof previousBinary === 'string' && fs.existsSync(previousBinary);
let previousVersion = null;
if (previousAvailable) {
  try {
    previousVersion = execFileSync(previousBinary, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    previousVersion = null;
  }
}
const previousIs019 = previousVersion !== null && previousVersion.includes('0.19.');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-protocol-1.4-'));
const stateRoot = path.join(base, 'state');
process.env.TUG_AGENT_STATE_DIR = stateRoot;
fs.mkdirSync(stateRoot, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

/** Byte-level snapshot of a directory tree; installation identity is per agent, not workspace state. */
function snapshot(dir) {
  const entries = [];
  const walk = (current, relative) => {
    let names;
    try {
      names = fs.readdirSync(current, { withFileTypes: true })
        .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const child of names) {
      if (relative === '' && (child.name === 'installation-id' || child.name === '.registry.lock')) continue;
      const absolute = path.join(current, child.name);
      const key = relative === '' ? child.name : `${relative}/${child.name}`;
      const metadata = fs.lstatSync(absolute);
      if (metadata.isSymbolicLink()) {
        entries.push([key, 'symlink', fs.readlinkSync(absolute)]);
      } else if (metadata.isDirectory()) {
        entries.push([key, 'dir', metadata.mode & 0o777]);
        walk(absolute, key);
      } else {
        entries.push([key, 'file', metadata.mode & 0o777, crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')]);
      }
    }
  };
  walk(dir, '');
  return JSON.stringify(entries);
}

async function raceWithTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Send one session.initialize and return the first error, then wait for the agent to close. */
async function handshake(bin, minor, capabilities) {
  const child = spawn(bin, ['stdio'], { env: process.env });
  try {
    const decoder = new FrameDecoder();
    let settleError;
    const errorSeen = new Promise((resolve) => { settleError = resolve; });
    const exited = once(child, 'exit');
    child.stdout.on('data', (chunk) => {
      for (const frame of decoder.feed(chunk)) {
        if (frame.kind !== 1) continue;
        const message = JSON.parse(frame.payload.toString('utf8'));
        if (message.error) settleError(message.error);
      }
    });
    child.stdin.write(encodeControl({
      jsonrpc: '2.0',
      id: '1',
      method: 'session.initialize',
      params: {
        protocol: { major: 1, minor },
        client: { name: 'tug', version: '0.19.0', instance: 'previous-controller' },
        capabilities,
      },
    }));
    const error = await raceWithTimeout(errorSeen, 5_000, 'the agent did not answer');
    await raceWithTimeout(exited, 5_000, 'the agent did not close');
    return error;
  } finally {
    try { child.stdin.destroy(); } catch { /* already closed */ }
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

const OLD_CONTROLLER_CAPABILITIES = [
  'workspace.sync@1',
  'workspace.replicas@1',
  'workspace.policy@1',
  'workspace.invariant@1',
  'exec@1',
  'artifact@1',
  'transfer@1',
];

describe('protocol 1.4 clean break across 0.19 and 0.20', {
  skip: (!available || !previousIs019)
    && `set TUG_AGENT_PREV_BIN to a 0.19 agent and build ${binary}`,
}, () => {
  test('a 0.20 controller refuses a 0.19 agent after exactly one connection', { timeout: 60_000 }, async () => {
    const counter = path.join(base, 'connects');
    fs.writeFileSync(counter, '');
    const wrapper = path.join(base, 'old-agent-wrapper.sh');
    fs.writeFileSync(wrapper, `#!/bin/sh\nprintf x >> '${counter}'\nexec '${previousBinary}' "$@"\n`);
    fs.chmodSync(wrapper, 0o700);
    const before = snapshot(stateRoot);
    // A 0.19 agent writes its own installation id on any start; keep it out of the managed state.
    const oldState = path.join(base, 'old-agent-state');
    fs.mkdirSync(oldState, { recursive: true });
    const previousState = process.env.TUG_AGENT_STATE_DIR;
    process.env.TUG_AGENT_STATE_DIR = oldState;
    try {
      await assert.rejects(
        connectProcess(wrapper),
        (error) => error.code === 'UNSUPPORTED_PROTOCOL',
      );
    } finally {
      process.env.TUG_AGENT_STATE_DIR = previousState;
    }
    assert.equal(fs.readFileSync(counter, 'utf8'), 'x', 'exactly one connection attempt');
    assert.equal(snapshot(stateRoot), before, 'a refused handshake writes no state');
  });

  test('a 0.20 agent refuses the 0.19 handshake and closes before a workspace', { timeout: 30_000 }, async () => {
    const before = snapshot(stateRoot);
    const error = await handshake(binary, 3, OLD_CONTROLLER_CAPABILITIES);
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL');
    assert.equal(snapshot(stateRoot), before, 'a refused handshake writes no workspace state');
  });
});

describe('protocol 1.4 capability versions', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('a 1.4 handshake with workspace.policy@1 is refused, not served by the versioned name', { timeout: 30_000 }, async () => {
    const before = snapshot(stateRoot);
    const error = await handshake(binary, 4, ['workspace.replicas@1', 'workspace.policy@1', 'workspace.invariant@1']);
    assert.equal(error.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(snapshot(stateRoot), before);
  });

  test('a bare capability name is not a second spelling', { timeout: 30_000 }, async () => {
    const error = await handshake(binary, 4, ['workspace.policy']);
    assert.equal(error.code, 'UNSUPPORTED_CAPABILITY');
  });

  test('the exact 1.4 required list is accepted', { timeout: 30_000 }, async () => {
    const client = await connectProcess(binary);
    try {
      assert.equal(client.info.protocol.minor, 4);
      assert.equal(client.info.capabilities['workspace.policy'], 2);
    } finally {
      client.close();
    }
  });
});
