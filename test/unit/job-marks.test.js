import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MARK_TEXT_MAX, marksFromRecords } from '../../dist/jobs/marks.js';

function record(sessionID, state, host, argv = ['cargo', 'test']) {
  return {
    version: 1,
    jobId: `${sessionID}-${state}-${host}`,
    sessionID,
    workspace: 'demo',
    directory: '/repo',
    host: { alias: host, ssh: 'u@host', port: 22, root: '/srv/demo' },
    argv,
    state,
    startedAt: 1,
    updatedAt: 1,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTail: '',
    stderrTail: '',
    supervisor: { pid: 1, instance: 'one', startedAt: 1, version: '0.21.0' },
  };
}

test('live jobs become one mark per session; terminal jobs do not', () => {
  const marks = marksFromRecords([
    record('ses_a', 'running', 'workstation'),
    record('ses_b', 'succeeded', 'workstation'),
    record('ses_c', 'queued', 'laptop'),
  ]);
  assert.deepEqual([...marks.keys()].sort(), ['ses_a', 'ses_c']);
  assert.equal(marks.get('ses_a').text, 'Tug: cargo test · workstation');
});

test('several jobs in one session name the count and the hosts', () => {
  const marks = marksFromRecords([
    record('ses_a', 'running', 'workstation'),
    record('ses_a', 'starting', 'laptop', ['nix', 'build']),
  ]);
  assert.equal(marks.get('ses_a').text, 'Tug: 2 jobs · workstation, laptop');
});

test('the tooltip is bounded', () => {
  const marks = marksFromRecords([record('ses_a', 'running', 'host', ['x'.repeat(500)])]);
  assert.ok(marks.get('ses_a').text.length <= MARK_TEXT_MAX);
});
