import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

// Every code the agent constructs. Kept in one place so a new literal without a catalog entry
// fails here instead of surfacing as an unknown code in a controller.
const AGENT_CODES = [
  'BLOB_CORRUPT',
  'BLOB_MISSING',
  'CONTENT_CHANGED',
  'DEST_EXISTS',
  'DISK_FULL',
  'GENERATION_MISMATCH',
  'INTERNAL',
  'INVALID_FRAME',
  'INVALID_REQUEST',
  'LEASE_EXPIRED',
  'LEASE_MISMATCH',
  'LEASE_UNKNOWN',
  'MANIFEST_MISMATCH',
  'NAME_COLLISION',
  'NOT_FOUND',
  'NOT_INITIALIZED',
  'OPERATION_UNKNOWN',
  'OWNERSHIP_REQUIRED',
  'PATH_UNSAFE',
  'PERMISSION_DENIED',
  'PLAN_MISMATCH',
  'POLICY_MISMATCH',
  'RECOVERY_REQUIRED',
  'REPLICA_POOL_EXHAUSTED',
  'REPLICA_UNKNOWN',
  'RESOURCE_EXHAUSTED',
  'ROOT_MISMATCH',
  'STATE_TOO_NEW',
  'STATE_TOO_OLD',
  'STORE_CORRUPT',
  'UNSUPPORTED_CAPABILITY',
  'UNSUPPORTED_METADATA',
  'UNSUPPORTED_PROTOCOL',
  'WORKSPACE_ATTACHED',
  'WORKSPACE_BUSY',
  'WORKSPACE_MANAGED',
  'WORKSPACE_ROOT_CONFLICT',
  'WORKSPACE_UNKNOWN',
  'WORKSPACE_UNMANAGED',
];

describe('protocol error catalog', () => {
  test('every code the agent emits is catalogued', () => {
    const catalog = JSON.parse(fs.readFileSync(new URL('../../protocol/errors.json', import.meta.url), 'utf8'));
    const known = new Set(catalog.codes.map((entry) => entry.code));
    const missing = AGENT_CODES.filter((code) => !known.has(code));
    assert.deepEqual(missing, [], `codes missing from protocol/errors.json: ${missing.join(', ')}`);
  });

  test('the catalog has one entry per code and no duplicate', () => {
    const catalog = JSON.parse(fs.readFileSync(new URL('../../protocol/errors.json', import.meta.url), 'utf8'));
    const codes = catalog.codes.map((entry) => entry.code);
    assert.equal(new Set(codes).size, codes.length);
    for (const entry of catalog.codes) {
      assert.equal(typeof entry.retryable, 'boolean', entry.code);
      assert.equal(typeof entry.meaning, 'string', entry.code);
    }
  });
});
