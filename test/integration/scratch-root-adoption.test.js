import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  connectProcess,
  openWorkspaceUnmanaged,
  resetScratchRootWarningsForTest,
} from '../../dist/protocol/operations.js';
import { canonicalPath } from '../helpers/paths.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'tug-scratch-root-')));
const state = path.join(base, 'agent-state');
process.env.TUG_AGENT_STATE_DIR = state;
fs.mkdirSync(state, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('pre-0.16 scratch root adoption', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('a 0.16 controller adopts the registered pre-0.16 root and keeps scratch.json', { timeout: 60_000 }, async () => {
    resetScratchRootWarningsForTest();
    const digest = '0123456789abcdef';
    const workspaceId = `scratch-${digest}`;
    const legacyRoot = path.join(base, 'openchamber-fleet', 'scratch', digest);
    const newRoot = path.join(base, 'tug', 'scratch', digest);

    // The exact pre-0.16 state: the agent registered the old root for this scratch id.
    const first = await connectProcess(binary);
    try {
      const opened = await first.request('workspace.open', {
        workspaceId,
        root: legacyRoot,
        unmanaged: true,
      });
      assert.equal(opened.root, legacyRoot);
    } finally {
      first.close();
    }

    // A 0.16 controller sends the renamed root; the agent reports WORKSPACE_ROOT_CONFLICT and the
    // controller adopts the root the agent registered.
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const second = await connectProcess(binary);
      try {
        const opened = await openWorkspaceUnmanaged(second, workspaceId, newRoot);
        assert.equal(opened.root, legacyRoot);
      } finally {
        second.close();
      }
    } finally {
      console.warn = warn;
    }

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /pre-0\.16 scratch root/);
    const scratch = JSON.parse(fs.readFileSync(path.join(state, workspaceId, 'scratch.json'), 'utf8'));
    assert.equal(scratch.root, legacyRoot, 'the on-disk scratch entry must still name the legacy root');
  });

  test('a managed scratch entry converts once at its registered legacy root', { timeout: 60_000 }, async () => {
    resetScratchRootWarningsForTest();
    const digest = 'fedcba9876543210';
    const workspaceId = `scratch-${digest}`;
    const legacyRoot = path.join(base, 'openchamber-fleet', 'scratch', digest);
    const newRoot = path.join(base, 'tug', 'scratch', digest);

    // The pre-0.13 state: the agent opened this scratch id as a managed workspace at the old root.
    const first = await connectProcess(binary);
    try {
      const opened = await first.request('workspace.open', { workspaceId, root: legacyRoot });
      assert.equal(opened.root, legacyRoot);
    } finally {
      first.close();
    }
    assert.equal(fs.existsSync(path.join(state, workspaceId, 'state.json')), true);

    // A 0.16 controller sends the renamed root; the agent reports WORKSPACE_MANAGED, the controller
    // adopts the registered root, and that retry converts the managed state to unmanaged.
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const second = await connectProcess(binary);
      try {
        const opened = await openWorkspaceUnmanaged(second, workspaceId, newRoot);
        assert.equal(opened.root, legacyRoot);
        assert.equal(opened.state, 'UNMANAGED');
      } finally {
        second.close();
      }
    } finally {
      console.warn = warn;
    }

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /pre-0\.16 scratch root/);
    const scratch = JSON.parse(fs.readFileSync(path.join(state, workspaceId, 'scratch.json'), 'utf8'));
    assert.equal(scratch.root, legacyRoot, 'the converted scratch entry must name the legacy root');
    assert.equal(
      fs.existsSync(path.join(state, workspaceId, 'state.json')),
      false,
      'the managed state marker must be gone after the conversion',
    );
    const backup = path.join(state, `${workspaceId}.managed-legacy`);
    assert.equal(fs.existsSync(backup), true, 'the conversion backup must exist');
    assert.equal(
      fs.existsSync(path.join(backup, 'state.json')),
      false,
      'the backup must not keep a managed state marker',
    );
  });
});
