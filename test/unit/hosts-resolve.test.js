import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HostUnreachableError, candidateHosts, probeHost, resolveHost } from '../../dist/hosts.js';

function host(alias, overrides = {}) {
  return {
    alias,
    transport: { kind: 'ssh', ssh: `u@${alias}.example.invalid`, port: 22 },
    root: `/srv/${alias}`,
    tags: overrides.tags ?? [],
    maxReplicas: 4,
    replicaIdleHours: 168,
    ...(overrides.allow === undefined ? {} : { allow: overrides.allow }),
  };
}

function workspace() {
  return {
    name: 'facts',
    label: 'facts',
    dir: '/local/facts',
    file: '/config/facts.json',
    hosts: {
      a: host('a', { tags: ['linux'] }),
      b: host('b', { tags: ['linux', 'gpu'] }),
      c: host('c', { tags: ['linux'] }),
    },
    excludes: [],
    only: [],
    env: {},
    shell: 'bash',
    source: 'project',
  };
}

function reachable(alias, freeBytes, warm) {
  return {
    alias,
    reachable: true,
    reason: null,
    agent: { version: '0.20.0', os: 'linux', arch: 'x86_64' },
    state: { fsType: 'ext4', network: false },
    space: { freeBytes, totalBytes: 1000 },
    ...(warm === undefined ? {} : { warm }),
  };
}

function offline(alias, reason) {
  return { alias, reachable: false, reason, agent: null, state: null, space: null };
}

function doctorPayload(workspaceFree = 999_999) {
  return {
    protocol: { major: 1, minor: 4 },
    agent: { version: '0.20.0' },
    os: 'linux',
    arch: 'x86_64',
    stateDir: '/state',
    workspaceStateDir: '/workspaces',
    state: { path: '/state', fsType: 'ext4', network: false, writable: true, freeBytes: workspaceFree, totalBytes: 1_000_000 },
    workspaceState: { path: '/workspaces', fsType: 'ext4', network: false, writable: true, freeBytes: workspaceFree, totalBytes: 1_000_000 },
    warnings: [],
    capabilities: {},
  };
}

function poolOf(replicas) {
  return { replicas, store: { blobs: 0, bytes: 0, manifests: 0 }, maxReplicas: 4, idleMs: 1000 };
}

function replica(id, rootFreeBytes, manifestDigest = 'sha256:x', capacity = true) {
  return {
    replicaId: id,
    root: `/replica/${id}`,
    state: 'FREE',
    generation: 1,
    manifestDigest,
    lastUsedAt: 1,
    entries: 0,
    ...(capacity ? { capacity: { storeFreeBytes: 77, rootFreeBytes } } : {}),
  };
}

function probeClient(pool) {
  return {
    request: async (method) => {
      if (method === 'doctor') return doctorPayload();
      if (method === 'replica.list') {
        if (pool instanceof Error) throw pool;
        return pool;
      }
      throw new Error(`unexpected ${method}`);
    },
    close: () => {},
  };
}

describe('replica-root capacity probe', () => {
  test('the largest replica rootFreeBytes wins over the state-root free space', async () => {
    const probe = await probeHost(host('a'), {
      workspaceId: 'workspace',
      connect: async () => probeClient(poolOf([replica(0, 100), replica(1, 500)])),
    });
    assert.equal(probe.reachable, true);
    assert.deepEqual(probe.space, { freeBytes: 500, totalBytes: 0 });
    assert.deepEqual(probe.state, { fsType: 'ext4', network: false });
  });

  test('a digest match is warm while the space still comes from replica capacity', async () => {
    const probe = await probeHost(host('a'), {
      workspaceId: 'workspace',
      desiredManifestDigest: 'sha256:desired',
      connect: async () => probeClient(poolOf([replica(0, 10, 'sha256:desired'), replica(1, 20)])),
    });
    assert.equal(probe.warm, true);
    assert.equal(probe.space.freeBytes, 20);
  });

  test('no replicas, no capacity or a failed replica.list fall back to doctor facts', async () => {
    for (const pool of [poolOf([]), poolOf([replica(0, 0, 'sha256:x', false)]), new Error('replica.list unavailable')]) {
      const probe = await probeHost(host('a'), {
        workspaceId: 'workspace',
        connect: async () => probeClient(pool),
      });
      assert.equal(probe.reachable, true);
      assert.deepEqual(probe.space, { freeBytes: 999_999, totalBytes: 1_000_000 });
    }
  });
});

describe('host=auto derives from facts', () => {
  test('an explicit alias is returned unchanged without a probe', async () => {
    let probes = 0;
    const selected = await resolveHost(workspace(), { host: 'b' }, {
      probe: async () => {
        probes += 1;
        return reachable('b', 1);
      },
    });
    assert.equal(selected.alias, 'b');
    assert.equal(probes, 0);
  });

  test('skips an unreachable candidate and keeps registry order', async () => {
    const selected = await resolveHost(workspace(), { host: 'auto' }, {
      probe: async (candidate) => candidate.alias === 'a'
        ? offline('a', 'offline: connect timeout')
        : reachable(candidate.alias, 10),
    });
    assert.equal(selected.alias, 'b');
  });

  test('a warm replica wins before free space and ties keep registry order', async () => {
    const warm = await resolveHost(workspace(), { host: 'auto' }, {
      desiredManifestDigest: 'sha256:desired',
      probe: async (candidate) => {
        if (candidate.alias === 'a') return reachable('a', 900, false);
        if (candidate.alias === 'b') return reachable('b', 10, true);
        return reachable('c', 500, true);
      },
    });
    assert.equal(warm.alias, 'c');

    const space = await resolveHost(workspace(), { host: 'auto' }, {
      desiredManifestDigest: 'sha256:other',
      probe: async (candidate) => reachable(candidate.alias, candidate.alias === 'a' ? 5 : candidate.alias === 'b' ? 50 : 20),
    });
    assert.equal(space.alias, 'b');

    const tie = await resolveHost(workspace(), { host: 'auto' }, {
      probe: async (candidate) => reachable(candidate.alias, 7),
    });
    assert.equal(tie.alias, 'a');
  });

  test('reports every unreachable candidate with its reason', async () => {
    await assert.rejects(
      resolveHost(workspace(), { host: 'auto' }, {
        probe: async (candidate) => offline(candidate.alias, candidate.alias === 'a' ? 'auth: denied' : 'protocol mismatch: 1.3'),
      }),
      (error) => {
        assert.ok(error instanceof HostUnreachableError);
        assert.match(error.message, /a \(auth: denied\)/);
        assert.match(error.message, /b \(protocol mismatch: 1.3\)/);
        assert.deepEqual(error.probes.map((entry) => entry.alias), ['a', 'b', 'c']);
        return true;
      },
    );
  });

  test('probes in parallel and bounds each probe with the same timeout', async () => {
    const started = Date.now();
    await assert.rejects(
      resolveHost(workspace(), { host: 'auto' }, {
        timeoutMs: 30,
        probe: async (candidate) => {
          if (candidate.alias === 'a') {
            await new Promise((resolve) => setTimeout(resolve, 200));
            return reachable('a', 1);
          }
          throw new Error('connection refused');
        },
      }),
      HostUnreachableError,
    );
    assert.ok(Date.now() - started < 160, 'a stalled candidate does not serialize the others');
  });

  test('filters candidates by tags and operation without changing the explicit path', () => {
    const config = workspace();
    assert.deepEqual(candidateHosts(config, { tags: ['gpu'] }).map((entry) => entry.alias), ['b']);
    assert.deepEqual(candidateHosts(config, { operation: 'transfer' }).map((entry) => entry.alias), ['a', 'b', 'c']);
    const blocked = workspace();
    blocked.hosts.a.allow = [];
    assert.deepEqual(candidateHosts(blocked, { operation: 'workspace' }).map((entry) => entry.alias), ['b', 'c']);
    assert.throws(() => candidateHosts(blocked, { host: 'a', operation: 'workspace' }), /not allowed/);
    assert.throws(() => candidateHosts(config, { tags: ['windows'] }), /no configured host matches/);
  });
});
