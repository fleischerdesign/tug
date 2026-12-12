import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { commandLabel, jobViewsForSessions, readJobRecords } from '../../dist/jobs/records.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function stateRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-records-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  return root;
}

function record(id, sessionID, state, overrides = {}) {
  return {
    version: 1,
    jobId: id,
    sessionID,
    workspace: 'demo',
    directory: '/repo',
    host: { alias: overrides.host ?? 'workstation', ssh: 'u@host', port: 22, root: '/srv/demo' },
    argv: overrides.argv ?? ['cargo', 'test'],
    state,
    startedAt: overrides.startedAt ?? 10,
    updatedAt: overrides.updatedAt ?? 10,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTail: '',
    stderrTail: '',
    supervisor: { pid: 1, instance: 'one', startedAt: 1, version: '0.21.0' },
  };
}

test('readJobRecords ignores unreadable and foreign files', () => {
  const root = stateRoot();
  fs.writeFileSync(path.join(root, 'jobs', 'ok.json'), JSON.stringify(record('a', 'ses_a', 'running')));
  fs.writeFileSync(path.join(root, 'jobs', 'bad.json'), '{not json');
  fs.writeFileSync(path.join(root, 'jobs', 'foreign.json'), JSON.stringify({ hello: 'world' }));
  const records = readJobRecords(root);
  assert.equal(records.length, 1);
  assert.equal(records[0].jobId, 'a');
});

test('job views filter by session and put live work first', () => {
  const root = stateRoot();
  fs.writeFileSync(path.join(root, 'jobs', 'old.json'), JSON.stringify(record('old', 'ses_a', 'succeeded', { updatedAt: 50 })));
  fs.writeFileSync(path.join(root, 'jobs', 'live.json'), JSON.stringify(record('live', 'ses_a', 'running', { updatedAt: 10 })));
  fs.writeFileSync(path.join(root, 'jobs', 'other.json'), JSON.stringify(record('other', 'ses_b', 'running')));
  const views = jobViewsForSessions(readJobRecords(root), ['ses_a']);
  assert.deepEqual(views.map((view) => view.jobId), ['live', 'old']);
  assert.equal(views[0].live, true);
  assert.equal(views[1].live, false);
  assert.equal(views[0].host, 'workstation');
  assert.equal(views[0].command, 'cargo test');
});

test('command labels stay one short line and never carry an environment', () => {
  assert.equal(commandLabel(['nix', 'develop', '-c', 'cargo', 'test']), 'nix develop -c cargo test');
  assert.equal(commandLabel(['']), '(no command)');
  assert.equal(commandLabel(['x'.repeat(500)]).length, 120);
  const view = jobViewsForSessions([record('a', 'ses_a', 'running')], ['ses_a'])[0];
  assert.equal(Object.hasOwn(view, 'env'), false);
  assert.equal(Object.hasOwn(view, 'argv'), false);
});

test('unknown session ids produce no rows', () => {
  assert.deepEqual(jobViewsForSessions([], ['ses_a']), []);
  assert.deepEqual(jobViewsForSessions([record('a', 'ses_a', 'running')], ['bad id']), []);
});
