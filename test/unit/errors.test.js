import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TugError, friendlyErrorMessage } from '../../dist/errors.js';
import { AgentError, exitCodeFor } from '../../dist/protocol/errors.js';

describe('friendly errors', () => {
  test('explains a busy workspace and a missing protocol match', () => {
    assert.match(
      friendlyErrorMessage(new AgentError('WORKSPACE_BUSY', 'WORKSPACE_BUSY {}', true)),
      /Another Tug operation/,
    );
    assert.match(
      friendlyErrorMessage(new AgentError('INVALID_FRAME', 'frame payload 1048588 exceeds 1048576')),
      /same version/,
    );
  });

  test('includes a configuration hint', () => {
    assert.match(
      friendlyErrorMessage(new TugError('config-missing', 'no Tug project configuration', {
        hint: 'run `tug init`',
      })),
      /run `tug init`/,
    );
  });

  test('explains the controller-only remote text errors', () => {
    assert.match(
      friendlyErrorMessage(new AgentError('TOO_LARGE', 'too large', false, { size: 9, max: 8 })),
      /tug_run with head\/tail\/grep/,
    );
    assert.match(
      friendlyErrorMessage(new AgentError('NOT_TEXT', 'not text')),
      /UTF-8/,
    );
    assert.match(
      friendlyErrorMessage(new AgentError('NO_MATCH', 'missing', false, { candidates: [3] })),
      /line 3/,
    );
    assert.match(
      friendlyErrorMessage(new AgentError('AMBIGUOUS_MATCH', 'ambiguous', false, { count: 2, lines: [1, 4] })),
      /2 times \(lines 1, 4\)/,
    );
    assert.match(
      friendlyErrorMessage(new AgentError('CONTENT_CHANGED', 'changed', false, {
        expected: 'sha256:a',
        actual: 'sha256:b',
      })),
      /nothing was written/,
    );
    assert.equal(
      friendlyErrorMessage(new AgentError(
        'PATH_UNSAFE',
        'path "a/b.txt" is not accessible below the root: No such file or directory (os error 2)',
      )),
      'path "a/b.txt" is not accessible below the root: No such file or directory (os error 2)',
      'the generic reader path must not add a mkdir hint',
    );
  });

  test('explains DEST_EXISTS from the agent and from the controller pre-check', () => {
    const expected = 'remote-text-check/note.txt already exists and was not overwritten. Remove it first, or use an overwrite option where the tool offers one.';
    assert.equal(
      friendlyErrorMessage(new AgentError('DEST_EXISTS', 'remote-text-check/note.txt')),
      expected,
    );
    assert.equal(
      friendlyErrorMessage(new AgentError('DEST_EXISTS', 'remote-text-check/note.txt exists; pass overwrite')),
      expected,
      'the controller message must not be repeated into a double "exists"',
    );
    assert.doesNotMatch(expected, /pass overwrite/);
    assert.doesNotMatch(expected, /tug_edit/, 'the advice must fit upload, download and fetch alike');
  });
});

test('new agent error codes have stable exit codes', () => {
  assert.equal(exitCodeFor('REPLICA_POOL_EXHAUSTED'), 5);
  assert.equal(exitCodeFor('REPLICA_REQUIRED'), 6);
  assert.equal(exitCodeFor('REPLICA_UNKNOWN'), 6);
  assert.equal(exitCodeFor('MANIFEST_MISMATCH'), 6);
  assert.equal(exitCodeFor('STORE_CORRUPT'), 6);
  assert.equal(exitCodeFor('SYNC_REQUIRED'), 6);
  assert.equal(exitCodeFor('WORKSPACE_MANAGED'), 6);
  assert.equal(exitCodeFor('OWNERSHIP_REQUIRED'), 6);
  assert.equal(exitCodeFor('NAME_COLLISION'), 6);
  assert.equal(exitCodeFor('ROOT_MISMATCH'), 6);
});
