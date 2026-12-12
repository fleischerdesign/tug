import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { canonicalArtifactTarget, canonicalTransferSource, canonicalTransferTarget, checkScratchSpace, doctor, DOWNLOAD_IDLE_TIMEOUT_MS, DOWNLOAD_TOTAL_TIMEOUT_MS, downloadFile, ensureReplica, evictReplica, getRemoteBytes, listWorkspaces, MIN_SCRATCH_FREE_BYTES, openWorkspaceUnmanaged, ownershipDigest, putRemoteBytes, recoverWorkspace, removeWorkspace, resetScratchRootWarningsForTest, startExecCommand, syncPlanToken, syncWorkspace } from '../../dist/protocol/operations.js';
import { acquireClaim, processOwner } from '../../dist/protocol/claim.js';
import { AgentError } from '../../dist/protocol/errors.js';
import { canonicalPath } from '../helpers/paths.js';

const base = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'tug-operations-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('admin request timeouts', () => {
  test('remove and evict allow long synchronous measurements', async () => {
    const calls = [];
    const client = {
      request: async (method, params, timeoutMs) => {
        calls.push([method, params, timeoutMs]);
        if (method === 'workspace.remove') return { workspaceId: 'w', dryRun: true, removed: false };
        if (method === 'replica.evict') {
          return { workspaceId: 'w', replicaId: 1, dryRun: true, evicted: false, wouldEvict: true, root: '/r' };
        }
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    await removeWorkspace(client, 'w', '/replica', true, false);
    await evictReplica(client, 'w', '/replica', 1, true);
    assert.deepEqual(calls.map(([method]) => method), ['workspace.remove', 'replica.evict']);
    assert.deepEqual(calls.map(([, , timeout]) => timeout), [1_800_000, 1_800_000]);
  });
});

describe('doctor additive facts', () => {
  test('parses both state roots and warnings, and tolerates an older payload', async () => {
    const client = {
      request: async (method, params) => {
        assert.equal(method, 'doctor');
        assert.deepEqual(params, {});
        return {
          protocol: { major: 1, minor: 4 },
          agent: { version: '0.20.0' },
          os: 'linux',
          arch: 'x86_64',
          stateDir: '/state',
          workspaceStateDir: '/workspaces',
          state: { path: '/state', fsType: 'tmpfs', network: false, writable: true, freeBytes: 10, totalBytes: 20 },
          workspaceState: { path: '/workspaces', fsType: 'ext4', network: false, writable: true, freeBytes: 30, totalBytes: 40 },
          warnings: [{ code: 'STATE_FS_NETWORK', path: '/state', fsType: 'nfs', message: 'network' }],
          capabilities: { 'workspace.sync': 1 },
        };
      },
    };
    const report = await doctor(client);
    assert.equal(report.protocol.major, 1);
    assert.equal(report.agent.version, '0.20.0');
    assert.equal(report.state.fsType, 'tmpfs');
    assert.equal(report.workspaceState.freeBytes, 30);
    assert.deepEqual(report.warnings, [{ code: 'STATE_FS_NETWORK', path: '/state', fsType: 'nfs', message: 'network' }]);

    const older = await doctor({
      request: async () => ({
        protocol: { major: 1, minor: 4 },
        agent: { version: '0.20.0' },
        os: 'linux',
        arch: 'x86_64',
        stateDir: '/state',
        workspaceStateDir: '/workspaces',
        capabilities: {},
      }),
    });
    assert.equal(older.state, undefined);
    assert.equal(older.workspaceState, undefined);
    assert.deepEqual(older.warnings, []);
  });
});

describe('scratch space preflight', () => {
  test('refuses below 1 GiB and accepts a healthy filesystem', () => {
    assert.throws(
      () => checkScratchSpace({ freeBytes: MIN_SCRATCH_FREE_BYTES - 1, totalBytes: 10 * MIN_SCRATCH_FREE_BYTES }),
      (error) => error.code === 'DISK_FULL' && /at least 1 GiB/.test(error.message),
    );
    assert.doesNotThrow(() => checkScratchSpace({ freeBytes: MIN_SCRATCH_FREE_BYTES, totalBytes: 10 * MIN_SCRATCH_FREE_BYTES }));
    // A download keeps the warning but is not refused on a full node.
    assert.doesNotThrow(() => checkScratchSpace(
      { freeBytes: MIN_SCRATCH_FREE_BYTES - 1, totalBytes: 10 * MIN_SCRATCH_FREE_BYTES },
      { refuseLowSpace: false },
    ));
    assert.doesNotThrow(() => checkScratchSpace(undefined));
  });
});

describe('pre-0.16 scratch root adoption', () => {
  const workspaceId = 'scratch-abc123';
  const configured = '/home/user/.cache/tug/scratch/abc123';
  const registered = '/home/user/.cache/openchamber-fleet/scratch/abc123';
  const opened = (root) => ({ generation: 0, manifestDigest: '', recovery: false, root, state: 'UNMANAGED' });
  const conflict = (oldRoot, newRoot) => new AgentError(
    'WORKSPACE_ROOT_CONFLICT',
    `scratch workspace ${workspaceId} is registered at ${oldRoot} not ${newRoot}`,
  );
  const managedConflict = (oldRoot, newRoot) => new AgentError(
    'WORKSPACE_MANAGED',
    `scratch workspace ${workspaceId} is registered at ${oldRoot} not ${newRoot}`,
  );

  function scripted(handler) {
    const calls = [];
    const client = {
      request: async (method, params) => {
        calls.push([method, params]);
        return handler(method, params, calls);
      },
    };
    return { client, calls };
  }

  function warnOnce(run) {
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    return run().finally(() => { console.warn = warn; }).then((result) => ({ result, warnings }));
  }

  test('adopts the registered scratch root after a conflict', async () => {
    resetScratchRootWarningsForTest();
    const { client, calls } = scripted((method, params, seen) => {
      if (method === 'workspace.open') {
        if (params.root === configured) throw conflict(registered, configured);
        return opened(params.root);
      }
      if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: registered, kind: 'scratch' }] };
      throw new Error(`unexpected ${method}`);
    });
    const { result, warnings } = await warnOnce(
      () => openWorkspaceUnmanaged(client, workspaceId, configured),
    );
    assert.equal(result.root, registered);
    const opens = calls.filter(([method]) => method === 'workspace.open');
    assert.deepEqual(opens.map(([, params]) => params.root), [configured, registered]);
    assert.deepEqual(opens.map(([, params]) => params.unmanaged), [true, true]);
    assert.equal(calls.filter(([method]) => method === 'workspace.list').length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /pre-0\.16 scratch root/);
  });

  test('adopts the registered root of an old managed scratch entry and retries', async () => {
    resetScratchRootWarningsForTest();
    const { client, calls } = scripted((method, params) => {
      if (method === 'workspace.open') {
        if (params.root === configured) throw managedConflict(registered, configured);
        return opened(params.root);
      }
      if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: registered, kind: 'managed' }] };
      throw new Error(`unexpected ${method}`);
    });
    const { result, warnings } = await warnOnce(
      () => openWorkspaceUnmanaged(client, workspaceId, configured),
    );
    assert.equal(result.root, registered);
    const opens = calls.filter(([method]) => method === 'workspace.open');
    assert.deepEqual(opens.map(([, params]) => params.root), [configured, registered]);
    assert.deepEqual(opens.map(([, params]) => params.unmanaged), [true, true]);
    assert.equal(calls.filter(([method]) => method === 'workspace.list').length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /pre-0\.16 scratch root/);
  });

  test('a non-scratch managed workspace keeps the original error and calls no list', async () => {
    const managedId = 'project';
    const { client, calls } = scripted((method) => {
      if (method === 'workspace.open') {
        throw new AgentError(
          'WORKSPACE_MANAGED',
          `workspace ${managedId} is already managed; refusing to make it unmanaged`,
        );
      }
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, managedId, configured),
      (error) => error.code === 'WORKSPACE_MANAGED' && /is already managed/.test(error.message),
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open']);
  });

  test('warns once per workspace id across repeated opens', async () => {
    resetScratchRootWarningsForTest();
    const call = () => {
      const { client } = scripted((method, params) => {
        if (method === 'workspace.open') {
          if (params.root === configured) throw conflict(registered, configured);
          return opened(params.root);
        }
        if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: registered, kind: 'scratch' }] };
        throw new Error(`unexpected ${method}`);
      });
      return openWorkspaceUnmanaged(client, workspaceId, configured);
    };
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await call();
      await call();
    } finally {
      console.warn = warn;
    }
    assert.equal(warnings.length, 1);
  });

  test('keeps the conflict for a registered root with a different digest', async () => {
    const other = '/home/user/.cache/openchamber-fleet/scratch/other456';
    const { client, calls } = scripted((method, params) => {
      if (method === 'workspace.open') throw conflict(other, configured);
      if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: other, kind: 'scratch' }] };
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'WORKSPACE_ROOT_CONFLICT'
        && error.message.includes(`registered at ${other} not ${configured}`),
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open', 'workspace.list']);
  });

  test('keeps the conflict for a registered root outside a scratch directory', async () => {
    const other = '/home/user/.cache/openchamber-fleet/cache/abc123';
    const { client, calls } = scripted((method, params) => {
      if (method === 'workspace.open') throw conflict(other, configured);
      if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: other, kind: 'scratch' }] };
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'WORKSPACE_ROOT_CONFLICT',
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open', 'workspace.list']);
  });

  test('keeps the conflict when the list has no entry for the id', async () => {
    const { client, calls } = scripted((method) => {
      if (method === 'workspace.open') throw conflict(registered, configured);
      if (method === 'workspace.list') return { workspaces: [{ workspaceId: 'scratch-other', root: registered, kind: 'scratch' }] };
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'WORKSPACE_ROOT_CONFLICT',
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open', 'workspace.list']);
  });

  test('keeps the conflict when the list call fails', async () => {
    const { client, calls } = scripted((method) => {
      if (method === 'workspace.open') throw conflict(registered, configured);
      if (method === 'workspace.list') throw new AgentError('INTERNAL', 'list unavailable');
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'WORKSPACE_ROOT_CONFLICT',
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open', 'workspace.list']);
  });

  test('a different error code does not call the list', async () => {
    const { client, calls } = scripted((method) => {
      if (method === 'workspace.open') throw new AgentError('WORKSPACE_BUSY', 'busy');
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'WORKSPACE_BUSY',
    );
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open']);
  });

  test('a successful first open calls no list', async () => {
    const { client, calls } = scripted((method, params) => {
      if (method === 'workspace.open') return opened(params.root);
      throw new Error(`unexpected ${method}`);
    });
    const result = await openWorkspaceUnmanaged(client, workspaceId, configured);
    assert.equal(result.root, configured);
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open']);
  });

  test('the adopted open still runs the scratch space preflight', async () => {
    const { client } = scripted((method, params) => {
      if (method === 'workspace.open') {
        if (params.root === configured) throw conflict(registered, configured);
        return { ...opened(params.root), space: { freeBytes: 0, totalBytes: 10 ** 12 } };
      }
      if (method === 'workspace.list') return { workspaces: [{ workspaceId, root: registered, kind: 'scratch' }] };
      throw new Error(`unexpected ${method}`);
    });
    await assert.rejects(
      openWorkspaceUnmanaged(client, workspaceId, configured),
      (error) => error.code === 'DISK_FULL',
    );
  });
});

describe('local artifact targets', () => {
  test('resolves destination symlinks before authorization and writing', () => {
    const workspace = path.join(base, 'workspace');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    assert.equal(canonicalArtifactTarget(path.join(workspace, 'link'), 'out.txt'), path.join(outside, 'out.txt'));
  });

  test('rejects a dangling destination symlink', () => {
    const workspace = path.join(base, 'dangling');
    fs.mkdirSync(workspace);
    fs.symlinkSync(path.join(base, 'missing'), path.join(workspace, 'link'));
    assert.throws(() => canonicalArtifactTarget(path.join(workspace, 'link'), 'out.txt'), /dangling symlink/);
  });
});

describe('sync cancellation cleanup', () => {
  test('abort during sync.begin waits for the transaction id and aborts it', async () => {
    // The operation compiles the matcher and scans the source before sync.begin, so waiting a fixed
    // number of event-loop turns is not enough under load. Poll on a real deadline instead.
    const waitFor = async (predicate, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const source = path.join(base, 'sync-source');
    fs.mkdirSync(source);
    const controller = new AbortController();
    let beginResolve;
    const begin = new Promise((resolve) => { beginResolve = resolve; });
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.probe': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.replicas': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'workspace.open') return { generation: 1, manifestDigest: 'sha256:x', recovery: false };
        if (method === 'replica.claim') return { claimId: 'claim', replicaId: 0, root: '/replica', generation: 1, manifestDigest: 'sha256:x', matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return begin;
        if (method === 'sync.abort') return { ok: true };
        if (method === 'replica.release') return { released: true };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const operation = syncWorkspace(client, {
      workspaceId: 'workspace',
      source,
      root: '/replica',
      excludes: [],
      mode: 'apply',
      signal: controller.signal,
    });
    await waitFor(() => calls.some(([method]) => method === 'sync.begin'));
    assert.ok(calls.some(([method]) => method === 'sync.begin'));
    controller.abort();
    beginResolve({ txnId: 'txn-1' });
    await assert.rejects(operation, /cancelled/);
    await waitFor(() => calls.some(([method]) => method === 'sync.abort'));
    assert.ok(calls.some(([method, params]) => method === 'sync.abort' && params.txnId === 'txn-1' && params.claimId === 'claim'));
  });
});

describe('root consent claim parameters', () => {
  test('acquireClaim sends prefer and acceptRoot together', async () => {
    const calls = [];
    const digest = `sha256:${'0'.repeat(64)}`;
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'replica.claim') {
          return {
            claimId: 'claim',
            replicaId: 1,
            root: '/replica',
            generation: 1,
            manifestDigest: digest,
            matcherDigest: digest,
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    await acquireClaim(client, {
      workspaceId: 'workspace',
      root: '/replica',
      matcherDigest: digest,
      excludes: [],
      only: ['/src'],
      prefer: 1,
      acceptRoot: { replicaId: 1, consentDigest: digest },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'replica.claim');
    assert.equal(calls[0][1].prefer, 1);
    assert.deepEqual(calls[0][1].only, ['/src']);
    assert.deepEqual(calls[0][1].acceptRoot, { replicaId: 1, consentDigest: digest });
  });

  test('syncWorkspace refuses acceptRoot with a conflicting preferReplica', async () => {
    await assert.rejects(
      syncWorkspace({}, {
        workspaceId: 'workspace',
        source: base,
        root: '/replica',
        excludes: [],
        mode: 'apply',
        acceptRoot: { replicaId: 1, consentDigest: `sha256:${'0'.repeat(64)}` },
        preferReplica: 0,
      }),
      (error) => error.code === 'INVALID_REQUEST',
    );
  });

  test('syncWorkspace rejects acceptRoot with a plan or planToken', async () => {
    const digest = `sha256:${'0'.repeat(64)}`;
    for (const options of [
      { mode: 'plan', acceptRoot: { replicaId: 1, consentDigest: digest } },
      { mode: 'apply', planToken: 'token', acceptRoot: { replicaId: 1, consentDigest: digest } },
    ]) {
      await assert.rejects(
        syncWorkspace({}, {
          workspaceId: 'workspace',
          source: base,
          root: '/replica',
          excludes: [],
          ...options,
        }),
        (error) => error.code === 'INVALID_REQUEST' && /re-accept the root first/.test(error.message),
      );
    }
  });
});

describe('recover accept-root without a journal', () => {
  test('names the sync form instead of silently dropping consent', async () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test-agent' } },
      request: async (method) => {
        if (method === 'sync.inspect') return { state: 'RECOVERY' };
        if (method === 'replica.list') {
          return {
            replicas: [{
              replicaId: 0,
              root: '/replica',
              state: 'FREE',
              generation: 0,
              manifestDigest: `sha256:${'0'.repeat(64)}`,
              lastUsedAt: 0,
              recovery: {
                code: 'ROOT_MISMATCH',
                message: 'unverifiable',
                data: { reaccept: true, consentDigest: digest },
              },
              entries: 0,
            }],
            store: { blobs: 0, bytes: 0, manifests: 0 },
            maxReplicas: 4,
            idleMs: 1,
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    await assert.rejects(
      recoverWorkspace(client, 'workspace', '/replica', 'recover', undefined, digest),
      (error) => error.code === 'INVALID_REQUEST'
        && error.message.includes(`tug sync --apply --accept-root 0:${digest}`),
    );
  });
});

describe('admin workspace operations', () => {
  test('list defaults to including retained workspaces and can opt out', async () => {
    const calls = [];
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'workspace.list') return { workspaces: [] };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    assert.deepEqual(await listWorkspaces(client), { workspaces: [] });
    await listWorkspaces(client, { includeRetained: false });
    assert.deepEqual(calls[0], ['workspace.list', {}]);
    assert.deepEqual(calls[1], ['workspace.list', { includeRetained: false }]);
  });

  test('remove defaults to a dry run and only executes when told to', async () => {
    const calls = [];
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'workspace.remove') return { workspaceId: 'ws', dryRun: params.dryRun, removed: false };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    await removeWorkspace(client, 'ws', '/replica');
    await removeWorkspace(client, 'ws', '/replica', false);
    await removeWorkspace(client, 'ghost', undefined, true, true);
    assert.deepEqual(calls[0], ['workspace.remove', { workspaceId: 'ws', root: '/replica', dryRun: true }]);
    assert.deepEqual(calls[1], ['workspace.remove', { workspaceId: 'ws', root: '/replica', dryRun: false }]);
    assert.deepEqual(calls[2], ['workspace.remove', { workspaceId: 'ghost', dryRun: true, expectUnknown: true }]);
  });
});

describe('transfer path policy', () => {
  test('resolves a symlinked source and destination parent, and refuses a symlinked leaf', () => {
    const real = path.join(base, 'real-file.txt');
    const link = path.join(base, 'link-file.txt');
    fs.writeFileSync(real, 'payload');
    fs.symlinkSync(real, link);
    const source = canonicalTransferSource(link);
    assert.equal(source, real);
    assert.notEqual(source, link);

    const outside = path.join(base, 'outside-dir');
    fs.mkdirSync(outside, { recursive: true });
    const parent = path.join(base, 'linked-parent');
    fs.symlinkSync(outside, parent);
    const target = canonicalTransferTarget(path.join(parent, 'out.txt'));
    assert.equal(target, path.join(outside, 'out.txt'));
    // The resolved path, not the lexical one, is what the caller writes.
    fs.writeFileSync(target, 'written through the resolved parent');
    assert.equal(fs.readFileSync(path.join(outside, 'out.txt'), 'utf8'), 'written through the resolved parent');

    const leaf = path.join(base, 'leaf.txt');
    fs.writeFileSync(leaf, 'leaf');
    const leafLink = path.join(base, 'leaf-link.txt');
    fs.symlinkSync(leaf, leafLink);
    assert.throws(() => canonicalTransferTarget(leafLink), /symlink/);
  });
});

describe('plan approval binding', () => {
  const baseToken = {
    workspaceId: 'workspace',
    root: '/replica',
    excludes: ['.git', 'target/'],
    hostIdentity: 'u@host:22',
    desiredManifestDigest: 'sha256:desired',
  };

  test('binds host, root, policy and desired state', () => {
    const token = syncPlanToken(baseToken);
    assert.match(token, /^tug-plan-v3:/);
    assert.notEqual(syncPlanToken({ ...baseToken, hostIdentity: 'u@other:22' }), token);
    assert.notEqual(syncPlanToken({ ...baseToken, workspaceId: 'other' }), token);
    assert.notEqual(syncPlanToken({ ...baseToken, root: '/srv/other' }), token);
    assert.notEqual(syncPlanToken({ ...baseToken, desiredManifestDigest: 'sha256:other' }), token);
    assert.notEqual(syncPlanToken({ ...baseToken, excludes: ['.git'] }), token);
    assert.notEqual(syncPlanToken({ ...baseToken, only: ['/src'] }), token);
    assert.equal(syncPlanToken({ ...baseToken, only: ['/b', '/a', '/a'] }), syncPlanToken({ ...baseToken, only: ['/a', '/b'] }));
    // Policy order and duplicates do not change the desired state.
    assert.equal(syncPlanToken({ ...baseToken, excludes: ['target/', '.git', '.git'] }), token);
  });

  test('binds the foreign ownership digest when the plan reports one', () => {
    const token = syncPlanToken({ ...baseToken, foreignDigest: 'sha256:foreign' });
    assert.notEqual(syncPlanToken(baseToken), token);
    assert.notEqual(syncPlanToken({ ...baseToken, foreignDigest: 'sha256:other' }), token);
  });

  test('a v2 token is stale for a v3 controller before any provisioning', async () => {
    const source = path.join(base, 'v2-token-source');
    fs.mkdirSync(source);
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.probe': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.replicas': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.previewBegin') return { txnId: 'preview-v2', generation: 0, state: 'ABSENT', replicaId: 0, manifestDigest: '' };
        if (method === 'sync.previewPlan') return { planDigest: 'sha256:plan', changes: 0, needed: 0, foreign: 0, foreignDigest: `sha256:${'1'.repeat(64)}` };
        if (method === 'sync.previewPage') return { items: [], total: 0, offset: 0 };
        if (method === 'sync.previewEnd') return { ok: true };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const plan = await syncWorkspace(client, {
      workspaceId: 'v2-token',
      source,
      root: '/replica',
      excludes: [],
      only: [],
      mode: 'plan',
    });
    assert.match(plan.planToken, /^tug-plan-v3:/);
    calls.length = 0;
    await assert.rejects(syncWorkspace(client, {
      workspaceId: 'v2-token',
      source,
      root: '/replica',
      excludes: [],
      only: [],
      mode: 'apply',
      planToken: plan.planToken.replace('tug-plan-v3:', 'tug-plan-v2:'),
    }), (error) => error.code === 'PLAN_STALE');
    assert.equal(calls.some(([method, params]) => method === 'workspace.open' && params?.readOnly !== true), false);
    assert.equal(calls.some(([method]) => method === 'replica.claim'), false);
  });

  test('the canonical ownership digest matches the protocol fixture', () => {
    const fixture = JSON.parse(fs.readFileSync(path.resolve('protocol/fixtures/ownership.json'), 'utf8'));
    assert.equal(ownershipDigest(fixture.entries), fixture.digest);
  });
});

describe('read-only planning', () => {
  test('plan on an absent replica previews without provisioning or a journal', async () => {
    const source = path.join(base, 'empty-source');
    fs.mkdirSync(source);
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.probe': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.replicas': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'workspace.open') return { generation: 0, manifestDigest: 'sha256:x', recovery: false, state: 'ABSENT' };
        if (method === 'replica.list') return { replicas: [], store: { blobs: 0, bytes: 0, manifests: 0 }, maxReplicas: 4, idleMs: 1 };
        if (method === 'sync.previewBegin') return { txnId: 'preview-1', generation: 0, state: 'ABSENT' };
        if (method === 'sync.previewEntries') return { accepted: true };
        if (method === 'sync.previewPlan') {
          return {
            planDigest: 'sha256:plan',
            changes: 0,
            needed: 0,
            metrics: { bytes: { desired: 3, changed: 1, needed: 2 }, topPrefixes: [], exposed: null },
          };
        }
        if (method === 'sync.previewPage') return { items: [], total: 0, offset: 0 };
        if (method === 'sync.previewEnd') return { ok: true };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const result = await syncWorkspace(client, {
      workspaceId: 'absent-plan',
      source,
      root: '/replica',
      excludes: [],
      mode: 'plan',
    });
    assert.equal(result.changes.length, 0);
    assert.ok(result.planToken);
    assert.deepEqual(result.metrics, {
      bytes: { desired: 3, changed: 1, needed: 2 },
      topPrefixes: [],
      exposed: null,
    });
    const methods = calls.map(([method]) => method);
    assert.deepEqual(methods, [
      'policy.compile',
      'workspace.open',
      'replica.list',
      'sync.previewBegin',
      'sync.previewPlan',
      'sync.previewPage',
      'sync.previewPage',
      'sync.previewPage',
      'sync.previewEnd',
    ]);
    assert.equal(calls.some(([method, params]) => method === 'workspace.open' && params.readOnly !== true), false);
    assert.equal(methods.includes('sync.begin'), false);
  });

  test('a token for another desired state is stale before any open', async () => {
    const source = path.join(base, 'token-source');
    fs.mkdirSync(source);
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.probe': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.replicas': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method) => {
        calls.push(method);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'workspace.open') return { generation: 0, manifestDigest: 'sha256:x', recovery: false, state: 'ABSENT' };
        if (method === 'replica.list') return { replicas: [], store: {}, maxReplicas: 4, idleMs: 1 };
        if (method === 'sync.previewBegin') return { txnId: 'preview-token', generation: 0, state: 'ABSENT' };
        if (method === 'sync.previewEntries') return { accepted: true };
        if (method === 'sync.previewPlan') return { planDigest: 'sha256:plan', changes: 0, needed: 0 };
        if (method === 'sync.previewPage') return { items: [], total: 0, offset: 0 };
        if (method === 'sync.previewEnd') return { ok: true };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const token = syncPlanToken({
      workspaceId: 'root-token',
      root: '/configured-root',
      excludes: [],
      desiredManifestDigest: 'sha256:a-different-desired-state',
    });
    await assert.rejects(syncWorkspace(client, {
      workspaceId: 'root-token',
      source,
      root: '/configured-root',
      excludes: [],
      mode: 'apply',
      planToken: token,
    }), (error) => error.code === 'PLAN_STALE');
    assert.equal(calls.includes('replica.claim'), false);
    assert.equal(calls.includes('sync.begin'), false);
  });

  test('a stale apply is refused before workspace.open can provision', async () => {
    const source = path.join(base, 'stale-source');
    fs.mkdirSync(source);
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.probe': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.replicas': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.previewBegin') return { txnId: 'preview-stale', generation: 0, state: 'ABSENT' };
        if (method === 'sync.previewEntries') return { accepted: true };
        if (method === 'sync.previewPlan') return { planDigest: 'sha256:plan', changes: 0, needed: 0 };
        if (method === 'sync.previewPage') return { items: [], total: 0, offset: 0 };
        if (method === 'sync.previewEnd') return { ok: true };
        if (method === 'workspace.open') return { generation: 0, manifestDigest: '', recovery: false };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    await assert.rejects(syncWorkspace(client, {
      workspaceId: 'stale-apply',
      source,
      root: '/replica',
      excludes: [],
      mode: 'apply',
      planToken: 'sha256:not-the-plan',
    }), (error) => error.code === 'PLAN_STALE');
    assert.equal(calls.some(([method, params]) => method === 'workspace.open' && params.readOnly !== true), false);
  });
});

describe('supplied claim lifecycle', () => {
  function claim() {
    return {
      id: 'claim-1',
      replicaId: 1,
      root: '/replica',
      generation: 0,
      manifestDigest: '',
      created: false,
      verified: false,
      matcherDigest: `sha256:${'0'.repeat(64)}`,
      synced: false,
      markSynced(generation, manifestDigest) {
        this.generation = generation;
        this.manifestDigest = manifestDigest;
        this.synced = true;
      },
      async release() {
        throw new Error('a supplied claim must not be released by sync');
      },
    };
  }

  test('does not open, claim or release when a claim is supplied', async () => {
    const source = path.join(base, 'supplied-claim-source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'file.txt'), 'payload');
    const calls = [];
    const active = claim();
    const client = {
      info: { capabilities: { 'workspace.replicas': 1, 'workspace.preview': 1, 'workspace.policy': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { txnId: 'txn-1', mode: 'entries' };
        if (method === 'sync.entries') return { accepted: true };
        if (method === 'sync.plan') {
          return {
            planDigest: 'sha256:plan',
            changes: 0,
            needed: 0,
            metrics: { bytes: { desired: 9, changed: 0, needed: 0 }, topPrefixes: [], exposed: 0 },
          };
        }
        if (method === 'sync.planPage') return { items: [], more: false };
        if (method === 'sync.commit') return { generation: 1, manifestDigest: 'sha256:committed' };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const result = await syncWorkspace(client, {
      workspaceId: 'supplied',
      source,
      root: '/replica',
      excludes: [],
      mode: 'apply',
      claim: active,
    });
    assert.equal(result.mode, 'entries');
    assert.equal(result.replicaId, 1);
    assert.equal(result.manifestDigest, 'sha256:committed');
    assert.deepEqual(result.metrics, {
      bytes: { desired: 9, changed: 0, needed: 0 },
      topPrefixes: [],
      exposed: 0,
    });
    assert.equal(active.synced, true);
    assert.equal(active.generation, 1);
    const methods = calls.map(([method]) => method);
    assert.equal(methods.includes('workspace.open'), false);
    assert.equal(methods.includes('workspace.lease'), false);
    assert.equal(methods.includes('replica.claim'), false);
    assert.equal(methods.includes('workspace.release'), false);
    assert.equal(methods.includes('replica.release'), false);
    const begin = calls.find(([method]) => method === 'sync.begin')[1];
    assert.equal(begin.claimId, 'claim-1');
    assert.equal(begin.leaseId, undefined);
    assert.equal(begin.verifyOnly, undefined);
    assert.equal(typeof begin.desiredManifestDigest, 'string');
    for (const method of ['sync.entries', 'sync.plan', 'sync.planPage', 'sync.commit']) {
      const entry = calls.find(([name]) => name === method);
      assert.equal(entry[1].claimId, 'claim-1', method);
    }
  });

  test('noop begin creates no transaction and marks the claim synced', async () => {
    const source = path.join(base, 'supplied-noop-source');
    fs.mkdirSync(source);
    const active = claim();
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.replicas': 1, 'workspace.policy': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method) => {
        calls.push(method);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'noop', generation: 4, manifestDigest: 'sha256:current' };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const result = await syncWorkspace(client, {
      workspaceId: 'supplied-noop',
      source,
      root: '/replica',
      excludes: [],
      mode: 'apply',
      claim: active,
    });
    assert.equal(result.mode, 'noop');
    assert.equal(result.generation, 4);
    assert.equal(result.manifestDigest, 'sha256:current');
    assert.deepEqual(calls, ['policy.compile', 'sync.begin']);
    assert.equal(active.synced, true);
    assert.equal(active.generation, 4);
  });

  test('known begin skips entries and commits through the same plan path', async () => {
    const source = path.join(base, 'supplied-known-source');
    fs.mkdirSync(source);
    const active = claim();
    const calls = [];
    const client = {
      info: { capabilities: { 'workspace.replicas': 1, 'workspace.policy': 1, 'workspace.invariant': 1 }, agent: { installationId: 'test-agent' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { txnId: 'txn-known', mode: 'known' };
        if (method === 'sync.plan') return { planDigest: 'sha256:plan', changes: 0, needed: 0 };
        if (method === 'sync.planPage') return { items: [], more: false };
        if (method === 'sync.commit') return { generation: 2, manifestDigest: 'sha256:known' };
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    };
    const result = await syncWorkspace(client, {
      workspaceId: 'supplied-known',
      source,
      root: '/replica',
      excludes: [],
      mode: 'apply',
      claim: active,
    });
    assert.equal(result.mode, 'known');
    const methods = calls.map(([method]) => method);
    assert.equal(methods.includes('sync.entries'), false);
    assert.equal(methods.includes('blob.put'), false);
    assert.equal(result.manifestDigest, 'sha256:known');
  });
});

describe('ensureReplica', () => {
  function claim(overrides = {}) {
    return {
      id: 'claim-ensure',
      replicaId: 1,
      root: '/replica',
      generation: 3,
      manifestDigest: 'sha256:current',
      created: false,
      verified: false,
      matcherDigest: `sha256:${'0'.repeat(64)}`,
      synced: false,
      markSynced(generation, manifestDigest) {
        this.generation = generation;
        this.manifestDigest = manifestDigest;
        this.synced = true;
      },
      async release() {
        throw new Error('ensureReplica must not release');
      },
      ...overrides,
    };
  }

  test('noop marks the claim without a transaction', async () => {
    const calls = [];
    const active = claim();
    const client = {
      request: async (method) => {
        calls.push(method);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'noop', generation: 4, manifestDigest: 'sha256:desired' };
        throw new Error(`unexpected ${method}`);
      },
    };
    const materialized = await ensureReplica(client, active, 'sha256:desired', { excludes: [] });
    assert.deepEqual(calls, ['sync.begin']);
    assert.equal(materialized.generation, 4);
    assert.equal(materialized.manifestDigest, 'sha256:desired');
    assert.equal(active.generation, 4);
    assert.equal(active.manifestDigest, 'sha256:desired');
    assert.equal(active.synced, true);
  });

  test('sends the preparing sync policy with the desired manifest', async () => {
    const calls = [];
    const active = claim();
    const client = {
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'noop', generation: 4, manifestDigest: 'sha256:desired' };
        throw new Error(`unexpected ${method}`);
      },
    };
    const policy = { excludes: ['secret/'], only: [] };
    await ensureReplica(client, active, 'sha256:desired', policy);
    assert.deepEqual(calls[0][1].policy, policy);
    assert.equal(calls[0][1].verifyOnly, true);
  });

  test('known plans and commits from the store', async () => {
    const calls = [];
    const active = claim();
    const client = {
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'known', txnId: 'txn-known' };
        if (method === 'sync.plan') return { planDigest: 'sha256:plan' };
        if (method === 'sync.commit') return { generation: 5, manifestDigest: 'sha256:desired' };
        throw new Error(`unexpected ${method}`);
      },
    };
    const materialized = await ensureReplica(client, active, 'sha256:desired', { excludes: [] });
    const methods = calls.map(([method]) => method);
    assert.deepEqual(methods, ['sync.begin', 'sync.plan', 'sync.commit']);
    assert.equal(materialized.generation, 5);
    assert.equal(materialized.manifestDigest, 'sha256:desired');
    assert.equal(calls[1][1].claimId, 'claim-ensure');
    assert.equal(calls[2][1].claimId, 'claim-ensure');
    assert.equal(active.generation, 5);
    assert.equal(active.manifestDigest, 'sha256:desired');
    assert.equal(active.synced, true);
  });

  test('entries mode is SYNC_REQUIRED and aborts its transaction', async () => {
    const calls = [];
    const active = claim();
    const client = {
      request: async (method) => {
        calls.push(method);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'entries', txnId: 'txn-entries' };
        if (method === 'sync.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      },
    };
    await assert.rejects(
      ensureReplica(client, active, 'sha256:missing', { excludes: [] }),
      (error) => error.code === 'SYNC_REQUIRED' && error.details.replicaId === 1,
    );
    assert.deepEqual(calls, ['sync.begin', 'sync.abort']);
    assert.equal(active.synced, false);
  });

  test('a successful release is idempotent', async () => {
    const calls = [];
    const client = {
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'replica.claim') return {
          claimId: 'claim-release', replicaId: 0, root: '/replica', generation: 0,
          manifestDigest: 'sha256:x', matcherDigest: `sha256:${'0'.repeat(64)}`,
        };
        if (method === 'replica.release') return { released: true };
        throw new Error(`unexpected ${method}`);
      },
    };
    const claim = await acquireClaim(client, {
      workspaceId: 'release', root: '/replica', excludes: [],
      matcherDigest: `sha256:${'0'.repeat(64)}`,
    });
    await claim.release();
    await claim.release();
    assert.equal(calls.filter(([method]) => method === 'replica.release').length, 1);
  });

  test('the CLI owner is stable across invocations', () => {
    assert.equal(processOwner(), processOwner());
    assert.match(processOwner(), /^cli@[^:]+$/);
  });
});

describe('exec materialization policy', () => {
  function activeClaim(manifestDigest) {
    return {
      id: 'claim-exec-policy',
      replicaId: 1,
      root: '/replica',
      generation: 3,
      manifestDigest,
      created: false,
      verified: false,
      matcherDigest: `sha256:${'0'.repeat(64)}`,
      synced: false,
      markSynced(generation, digest) {
        this.generation = generation;
        this.manifestDigest = digest;
        this.synced = true;
      },
      async release() {},
    };
  }

  const digest = `sha256:${'a'.repeat(64)}`;

  function client(calls) {
    return {
      info: { capabilities: { 'workspace.replicas': 1 }, agent: { installationId: 'test' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'policy.compile') return { ast: { version: 1, patterns: [] }, matcherDigest: `sha256:${'0'.repeat(64)}` };
        if (method === 'sync.begin') return { mode: 'noop', generation: 3, manifestDigest: digest };
        if (method === 'exec.start') return { jobId: 'job-policy', stdoutStream: 1, stderrStream: 2 };
        if (method === 'exec.status') return { state: 'succeeded', exitCode: 0, signal: null };
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => Buffer.alloc(0),
      close() {},
    };
  }

  test('a supplied policy materializes even when the claim digest already matches', async () => {
    const calls = [];
    const handle = await startExecCommand(client(calls), {
      workspaceId: 'policy',
      root: '/replica',
      argv: ['true'],
      claim: activeClaim(digest),
      expectedManifestDigest: digest,
      syncPolicy: { excludes: ['.env'] },
    });
    await handle.result;
    const begin = calls.find(([method]) => method === 'sync.begin');
    assert.ok(begin, 'sync.begin must run for a supplied policy');
    assert.deepEqual(begin[1].policy, { excludes: ['.env'], only: [] });
    assert.equal(begin[1].desiredManifestDigest, digest);
  });

  test('without a policy the conditional materialization behavior is unchanged', async () => {
    const calls = [];
    const handle = await startExecCommand(client(calls), {
      workspaceId: 'policy',
      root: '/replica',
      argv: ['true'],
      claim: activeClaim(digest),
      expectedManifestDigest: digest,
    });
    await handle.result;
    assert.equal(calls.some(([method]) => method === 'sync.begin'), false);
  });

  test('an empty manifest digest skips materialization and is not sent to exec.start', async () => {
    const calls = [];
    const handle = await startExecCommand(client(calls), {
      workspaceId: 'policy',
      root: '/replica',
      argv: ['true'],
      claim: activeClaim(''),
      syncPolicy: { excludes: ['.env'] },
    });
    await handle.result;
    assert.equal(calls.some(([method]) => method === 'sync.begin'), false);
    const start = calls.find(([method]) => method === 'exec.start');
    assert.ok(start);
    assert.equal(Object.hasOwn(start[1], 'expectedManifestDigest'), false);
  });

  test('a managed exec without a claim or policy is refused before open or claim', async () => {
    const calls = [];
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test' } },
      request: async (method, params) => {
        calls.push([method, params]);
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => Buffer.alloc(0),
      close() {},
    };
    await assert.rejects(
      startExecCommand(client, { workspaceId: 'guard', root: '/replica', argv: ['true'] }),
      (error) => error.code === 'INVALID_REQUEST' && /sync policy/.test(error.message),
    );
    assert.deepEqual(calls, []);
  });

  test('an OWNERSHIP_REQUIRED from exec.start is mapped to a non-grantable exec error', async () => {
    const calls = [];
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'exec.start') {
          throw new AgentError('OWNERSHIP_REQUIRED', '3 foreign path(s)', false, {
            count: 3,
            replicaId: 2,
            paths: [{ path: 'late.txt' }],
            truncated: false,
          });
        }
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => Buffer.alloc(0),
      close() {},
    };
    await assert.rejects(
      startExecCommand(client, {
        workspaceId: 'policy',
        root: '/replica',
        argv: ['true'],
        claim: activeClaim(digest),
        expectedManifestDigest: digest,
      }),
      (error) => {
        assert.equal(error.code, 'OWNERSHIP_REQUIRED');
        assert.equal(error.details.grantable, false);
        assert.equal(error.details.operation, 'exec');
        assert.equal(error.details.count, 3);
        assert.equal(error.details.replicaId, 2);
        assert.match(error.message, /3 path\(s\) in replica 2/);
        assert.match(error.message, /never grants ownership/);
        return true;
      },
    );
  });

  test('an OWNERSHIP_REQUIRED from sync.plan during materialization is mapped', async () => {
    const calls = [];
    const client = {
      info: { capabilities: {}, agent: { installationId: 'test' } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'sync.begin') return { mode: 'known', txnId: 'txn-policy' };
        if (method === 'sync.plan') {
          throw new AgentError('OWNERSHIP_REQUIRED', '1 foreign path', false, {
            count: 1,
            replicaId: 1,
            paths: [],
          });
        }
        if (method === 'sync.abort') return { ok: true };
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => Buffer.alloc(0),
      close() {},
    };
    await assert.rejects(
      startExecCommand(client, {
        workspaceId: 'policy',
        root: '/replica',
        argv: ['true'],
        claim: activeClaim(digest),
        expectedManifestDigest: digest,
        syncPolicy: { excludes: ['.env'] },
      }),
      (error) => {
        assert.equal(error.code, 'OWNERSHIP_REQUIRED');
        assert.equal(error.details.grantable, false);
        assert.equal(error.details.operation, 'exec');
        assert.match(error.message, /1 path\(s\) in replica 1/);
        return true;
      },
    );
    assert.deepEqual(calls.map(([method]) => method), ['sync.begin', 'sync.plan', 'sync.abort']);
  });
});

describe('remote text bytes', () => {
  const digestOf = (bytes) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

  test('putRemoteBytes opens scratch, sends the exact bytes and returns the agent digest', async () => {
    const calls = [];
    const uploads = [];
    const client = {
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.put') return { streamId: 7 };
        throw new Error(`unexpected ${method}`);
      },
      upload: async (streamId, bytes) => {
        uploads.push([streamId, bytes]);
        return { digest: digestOf(bytes), size: bytes.length, path: 'a.txt' };
      },
    };
    const bytes = Buffer.from('hello\n');
    const result = await putRemoteBytes(client, {
      workspaceId: 'w',
      root: '/scratch',
      path: 'a.txt',
      bytes,
    });
    assert.deepEqual(calls.map(([method]) => method), ['workspace.open', 'transfer.put']);
    assert.equal(calls[0][1].unmanaged, true);
    assert.equal(calls[1][1].overwrite, false);
    assert.equal(calls[1][1].size, bytes.length);
    assert.equal(calls[1][1].digest, digestOf(bytes));
    assert.deepEqual(uploads, [[7, bytes]]);
    assert.equal(result.digest, digestOf(bytes));
    assert.equal(result.bytes, bytes.length);
    assert.equal(result.path, 'a.txt');
  });

  test('getRemoteBytes refuses an over-cap size before collecting', async () => {
    let collected = false;
    const client = {
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.get') return { streamId: 3, size: 10, digest: digestOf(Buffer.alloc(10)) };
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => {
        collected = true;
        return Buffer.alloc(10);
      },
    };
    await assert.rejects(
      getRemoteBytes(client, {
        workspaceId: 'w',
        root: '/scratch',
        path: 'big.txt',
        unmanaged: true,
        maxBytes: 4,
      }),
      (error) => error.code === 'TOO_LARGE'
        && error.details.size === 10
        && error.details.max === 4,
    );
    assert.equal(collected, false, 'an over-cap file must not be collected');
  });

  test('getRemoteBytes verifies the collected bytes', async () => {
    const expected = Buffer.from('hello\n');
    const makeClient = (returned) => ({
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.get') return { streamId: 3, size: expected.length, digest: digestOf(expected) };
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => returned,
    });
    const ok = await getRemoteBytes(makeClient(expected), {
      workspaceId: 'w',
      root: '/scratch',
      path: 'a.txt',
      unmanaged: true,
      maxBytes: 1024,
    });
    assert.equal(ok.digest, digestOf(expected));
    assert.equal(ok.size, expected.length);
    assert.deepEqual(ok.bytes, expected);
    await assert.rejects(
      getRemoteBytes(makeClient(Buffer.from('HELLO\n')), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'a.txt',
        unmanaged: true,
        maxBytes: 1024,
      }),
      (error) => error.code === 'BLOB_CORRUPT',
    );
  });

  test('a missing read is NOT_FOUND, while a symlink stays PATH_UNSAFE', async () => {
    const makeClient = (message) => ({
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.get') throw new AgentError('PATH_UNSAFE', message);
        throw new Error(`unexpected ${method}`);
      },
      collect: async () => {
        throw new Error('a failed open must not collect');
      },
    });
    await assert.rejects(
      getRemoteBytes(makeClient('path "missing.txt" is not accessible below the root: No such file or directory (os error 2)'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'missing.txt',
        unmanaged: true,
        maxBytes: 1024,
      }),
      (error) => error.code === 'NOT_FOUND' && error.details.path === 'missing.txt',
    );
    await assert.rejects(
      getRemoteBytes(makeClient('path "file/child" is not accessible below the root: Not a directory (os error 20)'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'file/child',
        unmanaged: true,
        maxBytes: 1024,
      }),
      (error) => error.code === 'NOT_FOUND' && error.details.path === 'file/child',
    );
    await assert.rejects(
      getRemoteBytes(makeClient('path "secret.txt" is not accessible below the root: Permission denied (os error 13)'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'secret.txt',
        unmanaged: true,
        maxBytes: 1024,
      }),
      (error) => error.code === 'PATH_UNSAFE',
    );
    await assert.rejects(
      getRemoteBytes(makeClient('path "link.txt" contains a symlink'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'link.txt',
        unmanaged: true,
        maxBytes: 1024,
      }),
      (error) => error.code === 'PATH_UNSAFE',
    );
  });

  test('a write with a missing parent keeps PATH_UNSAFE and the mkdir hint', async () => {
    const makeClient = (message) => ({
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.put') throw new AgentError('PATH_UNSAFE', message);
        throw new Error(`unexpected ${method}`);
      },
      upload: async () => {
        throw new Error('a failed put must not upload');
      },
    });
    await assert.rejects(
      putRemoteBytes(makeClient('path "missing/dir/file.txt" is not accessible below the root: No such file or directory (os error 2)'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'missing/dir/file.txt',
        bytes: Buffer.from('x'),
      }),
      (error) => error.code === 'PATH_UNSAFE' && /mkdir/.test(error.message),
    );
    await assert.rejects(
      putRemoteBytes(makeClient('path "secret/file.txt" is not accessible below the root: Permission denied (os error 13)'), {
        workspaceId: 'w',
        root: '/scratch',
        path: 'secret/file.txt',
        bytes: Buffer.from('x'),
      }),
      (error) => error.code === 'PATH_UNSAFE' && !/mkdir/.test(error.message),
    );
  });

  test('downloadFile uses the download watchdogs and still verifies size and digest', async () => {
    const expected = Buffer.from('download payload\n');
    const destination = fs.mkdtempSync(path.join(base, 'download-'));
    const collects = [];
    const makeClient = (bytes, size = bytes.length, digest = digestOf(bytes)) => ({
      info: { capabilities: { transfer: 1 } },
      request: async (method, params) => {
        if (method === 'workspace.open') {
          return { generation: 0, manifestDigest: '', recovery: false, root: params.root, state: 'UNMANAGED' };
        }
        if (method === 'transfer.get') return { streamId: 4, size, digest };
        throw new Error(`unexpected ${method}`);
      },
      collectToFile: async (streamId, file, options) => {
        collects.push({ streamId, options });
        fs.writeFileSync(file, bytes);
        return Buffer.alloc(0);
      },
    });
    const downloaded = await downloadFile(makeClient(expected), {
      workspaceId: 'w',
      root: '/scratch',
      path: 'a.txt',
      dest: path.join(destination, 'a.txt'),
      unmanaged: true,
    });
    assert.equal(fs.readFileSync(downloaded.file, 'utf8'), 'download payload\n');
    assert.equal(downloaded.digest, digestOf(expected));
    assert.deepEqual(
      collects.map(({ options }) => [options.timeoutMs, options.idleTimeoutMs]),
      [[DOWNLOAD_TOTAL_TIMEOUT_MS, DOWNLOAD_IDLE_TIMEOUT_MS]],
    );
    assert.ok(DOWNLOAD_IDLE_TIMEOUT_MS < DOWNLOAD_TOTAL_TIMEOUT_MS);

    await assert.rejects(downloadFile(makeClient(expected, expected.length, digestOf(Buffer.from('other'))), {
      workspaceId: 'w',
      root: '/scratch',
      path: 'a.txt',
      dest: path.join(destination, 'digest.txt'),
      unmanaged: true,
    }), (error) => error.code === 'BLOB_CORRUPT');
    await assert.rejects(downloadFile(makeClient(expected, expected.length + 1), {
      workspaceId: 'w',
      root: '/scratch',
      path: 'a.txt',
      dest: path.join(destination, 'size.txt'),
      unmanaged: true,
    }), (error) => error.code === 'BLOB_CORRUPT');
    assert.equal(fs.existsSync(path.join(destination, 'digest.txt')), false);
    assert.equal(fs.existsSync(path.join(destination, 'size.txt')), false);
  });
});
