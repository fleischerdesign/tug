import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guestStatusViewSchema } from '@openchamber/sdk/schemas';
import { statusView } from '../../dist/status-view.js';
import { attachedState } from '../../dist/status.js';

/** The one contract check: OpenChamber parses the section with this schema and drops it on failure. */
function assertContract(view) {
  const parsed = guestStatusViewSchema.safeParse(view);
  assert.equal(
    parsed.success,
    true,
    parsed.success ? undefined : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
  );
  return view;
}

const state = {
  label: 'Ready',
  tone: 'success',
  nextStep: 'No action needed.',
  tooltip: 'Workspace replica is ready. Local changes may still need a sync.',
};

const ready = (alias, pool = '2 replicas · 0 held · 1.0 MB store') => ({ alias, ok: true, state, pool });
const failed = (alias, message = 'agent connection failed: connector closed the session') => ({
  alias,
  ok: false,
  label: 'INVALID_FRAME',
  message,
});

const lineIds = (view) => view.rows.filter((row) => row.kind === 'line').map((row) => row.id);

test('aliases that slug alike, or hit a fixed id, still get unique schema-valid ids', () => {
  const aliases = [
    'a:b', 'a-b', 'A.B', 'a_b', 'a-b-2', 'policy', 'default', 'limited',
    '9box', 'x'.repeat(80), `${'x'.repeat(80)}y`, 'pool-x',
  ];
  const view = assertContract(statusView({
    kind: 'hosts',
    fallbackLabel: 'a workspace with a long name',
    probes: aliases.map((alias) => ready(alias)),
    hidden: 0,
  }));
  assert.ok(view.rows.length <= 16);
  assert.equal(new Set(view.rows.map((row) => row.id)).size, view.rows.length);
  assert.ok(lineIds(view).every((id) => id.startsWith('host-')));
  // `policy` shares its slug with the fixed host-policy note; the alias key yields.
  assert.ok(lineIds(view).includes('host-policy-2'));
});

test('ids stay put when a host turns unreachable', () => {
  const aliases = ['mob-nb-01', 'hom-wrk-01', 'cld-ops-01'];
  const before = assertContract(statusView({
    kind: 'hosts', fallbackLabel: null, probes: aliases.map((alias) => ready(alias)), hidden: 0,
  }));
  const after = assertContract(statusView({
    kind: 'hosts', fallbackLabel: null, probes: [ready(aliases[0]), failed(aliases[1]), ready(aliases[2])], hidden: 0,
  }));
  assert.deepEqual(lineIds(after), lineIds(before));
  assert.equal(lineIds(before)[0], 'host-mob-nb-01');
});

test('long, empty and unknown error text fit the schema limits', () => {
  const view = assertContract(statusView({
    kind: 'hosts',
    fallbackLabel: null,
    probes: [
      failed('long', 'x'.repeat(1_000)),
      failed('empty', ''),
      { alias: 'code', ok: false, label: 'E'.repeat(200), message: 'detail' },
    ],
    hidden: 0,
  }));
  for (const row of view.rows) {
    assert.ok(row.kind === 'line');
    assert.ok(row.value.length <= 80);
    if (row.tooltip !== undefined) assert.ok(row.tooltip.length <= 200);
  }
  assert.ok(!('tooltip' in view.rows[1]));
});

test('a long workspace label and a long config failure fit the note limit', () => {
  const fallback = assertContract(statusView({
    kind: 'hosts', fallbackLabel: 'w'.repeat(400), probes: [ready('host')], hidden: 0,
  }));
  assert.equal(fallback.rows[0].id, 'default');
  assert.ok(fallback.rows[0].text.length <= 300);
  const failure = assertContract(statusView({ kind: 'config-failure', text: 'f'.repeat(1_000), tone: 'warning' }));
  assert.equal(failure.rows[0].id, 'config');
  assert.ok(failure.rows[0].text.length <= 300);
});

test('the truncation note fits inside the row budget', () => {
  const view = assertContract(statusView({
    kind: 'hosts',
    fallbackLabel: null,
    probes: Array.from({ length: 12 }, (_, index) => ready(`host-${index}`)),
    hidden: 8,
    routing: { state: 'degraded', missing: ['read'] },
  }));
  assert.ok(view.rows.length <= 16);
  assert.ok(view.rows.some((row) => row.id === 'routing'));
  const last = view.rows.at(-1);
  assert.equal(last.id, 'limited');
  assert.match(last.text, /Showing 12 of 20 hosts/);
});

test('a policy with no allowed host and a view without a directory stay valid', () => {
  const policy = assertContract(statusView({ kind: 'hosts', fallbackLabel: null, probes: [], hidden: 0 }));
  assert.deepEqual(policy.rows.map((row) => row.id), ['host-policy']);
  const noDirectory = assertContract(statusView({ kind: 'no-directory' }));
  assert.deepEqual(noDirectory.rows.map((row) => row.id), ['project']);
});

test('an attached probe row passes the SDK schema for every identity', () => {
  for (const [identity, label] of [
    ['same', 'Attached'],
    ['renumbered', 'Attached'],
    ['unverifiable', 'Attached'],
    ['replaced', 'Root replaced'],
    ['missing', 'Root missing'],
  ]) {
    const state = attachedState(identity);
    const view = assertContract(statusView({
      kind: 'hosts',
      fallbackLabel: null,
      probes: [{ alias: 'worker', ok: true, state: { ...state, tooltip: state.nextStep }, pool: '' }],
      hidden: 0,
    }));
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0].kind, 'line');
    assert.equal(view.rows[0].id, 'host-worker');
    assert.equal(view.rows[0].value, label);
    assert.equal(view.rows[0].dot, state.tone);
  }
});

test('a degraded routing status adds one warning note', () => {
  const view = assertContract(statusView({
    kind: 'hosts',
    fallbackLabel: null,
    probes: [ready('worker')],
    hidden: 0,
    routing: { state: 'degraded', missing: ['read', 'shell.timeout'] },
  }));
  const note = view.rows.find((row) => row.id === 'routing');
  assert.ok(note);
  assert.equal(note.kind, 'note');
  assert.equal(note.tone, 'warning');
  assert.match(note.text, /Routing degraded: read, shell\.timeout missing/);

  const ok = assertContract(statusView({
    kind: 'hosts',
    fallbackLabel: null,
    probes: [ready('worker')],
    hidden: 0,
    routing: { state: 'ok', missing: [] },
  }));
  assert.equal(ok.rows.some((row) => row.id === 'routing'), false);
});
