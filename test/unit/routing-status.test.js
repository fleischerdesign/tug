import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readRoutingStatus, routingStatusPath, writeRoutingStatus } from '../../dist/plugin/routing-status.js';

test('routing status round-trips through the shared state root and clears on ok', () => {
  const previous = process.env.TUG_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-routing-status-'));
  process.env.TUG_STATE_DIR = state;
  try {
    assert.equal(readRoutingStatus(), null);
    writeRoutingStatus({ state: 'degraded', missing: ['patch', 'read.offset'] });
    assert.equal(routingStatusPath(), path.join(state, 'routing.json'));
    assert.deepEqual(readRoutingStatus(), { state: 'degraded', missing: ['patch', 'read.offset'] });
    writeRoutingStatus({ state: 'ok', missing: [] });
    assert.deepEqual(readRoutingStatus(), { state: 'ok', missing: [] });
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
    if (previous === undefined) delete process.env.TUG_STATE_DIR;
    else process.env.TUG_STATE_DIR = previous;
  }
});

test('a malformed routing status is ignored', () => {
  const previous = process.env.TUG_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-routing-bad-'));
  process.env.TUG_STATE_DIR = state;
  try {
    fs.writeFileSync(path.join(state, 'routing.json'), '{"state":"unknown"}\n');
    assert.equal(readRoutingStatus(), null);
    fs.writeFileSync(path.join(state, 'routing.json'), 'not json');
    assert.equal(readRoutingStatus(), null);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
    if (previous === undefined) delete process.env.TUG_STATE_DIR;
    else process.env.TUG_STATE_DIR = previous;
  }
});
