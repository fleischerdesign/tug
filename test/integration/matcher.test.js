import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { acquireClaim } from '../../dist/protocol/claim.js';
import { compileMatcherDigest } from '../../dist/protocol/operations.js';
import {
  compileMatcherAst,
  isManaged,
  matcherDigestOf,
  parseMatcherAst,
} from '../../dist/protocol/matcher.js';
import { connectProcess, openWorkspace } from '../../dist/protocol/operations.js';

const binary = process.env.TUG_AGENT_BIN ?? path.resolve('agent/target/debug/tug-agent');
const available = fs.existsSync(binary);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-matcher-'));
const state = path.join(base, 'state');
process.env.TUG_AGENT_STATE_DIR = state;
fs.mkdirSync(state, { recursive: true });

let client;

before(async () => {
  if (!available) return;
  client = await connectProcess(binary);
});

after(async () => {
  client?.close();
  fs.rmSync(base, { recursive: true, force: true });
});

function rng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let result = value;
    result = Math.imul(result ^ (result >>> 15), result | 1);
    result ^= result + Math.imul(result ^ (result >>> 7), result | 61);
    return ((result ^ (result >>> 14)) >>> 0) / 0x100000000;
  };
}

describe('agent matcher is the controller oracle', { skip: !available && `agent binary not built at ${binary}` }, () => {
  test('policy.compile returns the canonical AST and digest', async () => {
    const compiled = await client.request('policy.compile', { excludes: ['build/**', '/dist', '*.log'] });
    assert.equal(compiled.ast.only, undefined);
    assert.equal(compiled.ast.version, 1);
    const ast = parseMatcherAst(compiled.ast);
    assert.equal(ast.version, 1);
    assert.equal(compiled.matcherDigest, matcherDigestOf(ast));
    // JSON object key order is not semantic on the wire; the digest's canonical order is
    // documented separately and checked by matcherDigestOf above.
    assert.deepEqual(compiled.ast.patterns, [
      {
        anchored: false,
        dirOnly: false,
        hasSlash: true,
        segments: [{ kind: 'glob', glob: 'build' }, { kind: 'any-depth' }],
      },
      { anchored: true, dirOnly: false, hasSlash: false, segments: [{ kind: 'glob', glob: 'dist' }] },
      { anchored: false, dirOnly: false, hasSlash: false, segments: [{ kind: 'glob', glob: '*.log' }] },
    ]);
  });

  test('policy.compile normalizes only and emits matcher v2', async () => {
    const compiled = await client.request('policy.compile', {
      excludes: ['*.log'],
      only: ['/资料/logs/', '/docs/public', '/资料/logs', '/docs/public/'],
    });
    assert.equal(compiled.ast.version, 2);
    assert.deepEqual(compiled.ast.only, ['/docs/public', '/资料/logs']);
    const ast = parseMatcherAst(compiled.ast);
    assert.equal(compiled.matcherDigest, matcherDigestOf(ast));
    const matcher = compileMatcherAst(ast);
    assert.equal(matcher.matches('docs/public/index.html', false), false);
    assert.equal(matcher.matches('docs/private/notes.md', false), true);
    assert.equal(matcher.matches('资料/logs/app.txt', false), false);
  });

  test('policy.compile and policy.classify enforce describe bounds', async () => {
    await assert.rejects(
      client.request('policy.compile', { excludes: ['..'] }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      client.request('policy.compile', { excludes: ['x'.repeat(4097)] }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      client.request('policy.compile', { excludes: [Array(65).fill('a').join('/')] }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      client.request('policy.compile', { excludes: Array(4097).fill('a') }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    for (const only of [
      ['relative'],
      ['/'],
      ['//a'],
      ['/a//b'],
      ['/a/./b'],
      ['/a/../b'],
      ['/a*b'],
      ['/a?b'],
      ['/a[b]'],
      ['/a\\b'],
      ['/a\u0000b'],
      ['/' + 'x'.repeat(4096)],
    ]) {
      await assert.rejects(
        client.request('policy.compile', { excludes: [], only }),
        (error) => error.code === 'INVALID_REQUEST',
        `only ${JSON.stringify(only)} should be refused`,
      );
    }
    await assert.rejects(
      client.request('policy.compile', { excludes: [], only: Array.from({ length: 4097 }, (_, index) => `/p${index}`) }),
      (error) => error.code === 'INVALID_REQUEST',
    );

    const compiled = await client.request('policy.compile', { excludes: ['*.log'] });
    await assert.rejects(
      client.request('policy.classify', {
        excludes: ['*.log'],
        matcherDigest: `sha256:${'0'.repeat(64)}`,
        entries: [{ path: 'a.log', isDir: false }],
      }),
      (error) => error.code === 'POLICY_MISMATCH',
    );
    await assert.rejects(
      client.request('policy.classify', {
        excludes: ['*.log'],
        matcherDigest: compiled.matcherDigest,
        entries: Array.from({ length: 10001 }, (_, index) => ({ path: `p${index}`, isDir: false })),
      }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      client.request('policy.classify', {
        excludes: ['*.log'],
        matcherDigest: compiled.matcherDigest,
        entries: [{ path: 'x'.repeat(4097), isDir: false }],
      }),
      (error) => error.code === 'INVALID_REQUEST',
    );
  });

  test('seeded random policies agree between the TS evaluator and policy.classify', { timeout: 120_000 }, async () => {
    const random = rng(0x5eed1234);
    const patternNames = ['build', 'dist', 'tmp', 'src', 'result', 'a', 'b', '*.log', 'x*', '?', 'é', '資料', '[ab]', '**', 'app.log'];
    const pathNames = ['build', 'dist', 'tmp', 'src', 'x', 'y', 'results.ts', 'app.log', 'é', '資料', '[ab]', 'a b', 'build.log', 'tmp.txt'];
    // Include prefixes are literal: no glob metacharacters and no empty segments.
    const onlyNames = ['a', 'b', 'c', 'src', 'docs', 'x', 'y', 'z', 'services', 'api', 'public', '資料', 'ログ', 'é', 'deep'];
    const pick = (values) => values[Math.floor(random() * values.length)];
    const strip = (prefix) => prefix.replace(/\/+$/, '');
    const byteSort = (left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

    const pattern = () => {
      const depth = 1 + Math.floor(random() * 4);
      let value = Array.from({ length: depth }, () => pick(patternNames)).join('/');
      if (random() < 0.3) value = `/${value}`;
      if (random() < 0.3) value = `${value}/`;
      return value;
    };
    const only = () => {
      const count = Math.floor(random() * 4);
      const entries = [];
      for (let index = 0; index < count; index += 1) {
        const depth = 1 + Math.floor(random() * 3);
        let prefix = `/${Array.from({ length: depth }, () => pick(onlyNames)).join('/')}`;
        if (random() < 0.25) prefix = `${prefix}/`;
        entries.push(prefix);
        if (random() < 0.2) entries.push(prefix);
      }
      if (entries.length > 1 && random() < 0.5) entries.reverse();
      return entries;
    };
    const path = () => {
      const roll = random();
      if (roll < 0.08) return '';
      const depth = roll < 0.4
        ? 1 + Math.floor(random() * 3)
        : roll < 0.9
          ? 1 + Math.floor(random() * 8)
          : 20 + Math.floor(random() * 45);
      return Array.from({ length: depth }, () => pick(pathNames)).join('/');
    };

    let cases = 0;
    for (let round = 0; round < 250; round += 1) {
      const excludes = Array.from({ length: Math.floor(random() * 4) }, pattern);
      const requestedOnly = only();
      const compiled = await client.request('policy.compile', { excludes, only: requestedOnly });
      const ast = parseMatcherAst(compiled.ast);
      const expectedOnly = [...new Set(requestedOnly.map(strip))].sort(byteSort);
      assert.equal(ast.version, expectedOnly.length === 0 ? 1 : 2, `round ${round}`);
      assert.deepEqual(ast.only ?? [], expectedOnly, `round ${round}: ${JSON.stringify(requestedOnly)}`);
      assert.equal(compiled.matcherDigest, matcherDigestOf(ast), `round ${round}: digest`);

      const entries = [];
      for (let index = 0; index < 4; index += 1) {
        entries.push({ path: path(), isDir: random() < 0.5 });
      }
      // Every prefix, a descendant and a sibling: the ancestor/include boundary is explicit
      // rather than left to chance.
      for (const prefix of expectedOnly) {
        const relative = prefix.slice(1);
        entries.push({ path: relative, isDir: true });
        entries.push({ path: `${relative}/child`, isDir: false });
        entries.push({ path: `${relative}/child/deep.txt`, isDir: false });
      }
      const classified = await client.request('policy.classify', {
        excludes,
        only: requestedOnly,
        matcherDigest: compiled.matcherDigest,
        entries,
      });
      assert.equal(classified.excluded.length, entries.length);
      const matcher = compileMatcherAst(ast);
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        cases += 1;
        assert.equal(
          classified.excluded[index],
          matcher.matches(entry.path, entry.isDir),
          `round ${round}, excludes ${JSON.stringify(excludes)}, path ${JSON.stringify(entry.path)} isDir=${entry.isDir}`,
        );
        assert.equal(
          classified.excluded[index],
          !isManaged(ast.patterns, ast.only ?? [], entry.path, entry.isDir),
          `round ${round}, only ${JSON.stringify(expectedOnly)}, path ${JSON.stringify(entry.path)} isDir=${entry.isDir}`,
        );
      }
    }
    assert.ok(cases >= 1000, `expected at least 1000 differential cases, ran ${cases}`);
  });

  test('sync.begin rejects a mismatched matcher digest before a journal', async () => {
    const workspaceId = `matcher-begin-${process.pid}`;
    const root = path.join(base, 'roots', workspaceId);
    await openWorkspace(client, workspaceId, root, true);
    const claim = await acquireClaim(client, {
      workspaceId,
      root,
      operationId: 'matcher-begin',
      createDerived: false,
      excludes: [],
      matcherDigest: await compileMatcherDigest(client, []),
    });
    try {
      const compiled = await client.request('policy.compile', { excludes: ['build/**'] });
      await assert.rejects(
        client.request('sync.begin', {
          workspaceId,
          claimId: claim.id,
          baseGeneration: claim.generation,
          policy: { excludes: ['build/**'] },
          matcherDigest: `sha256:${'1'.repeat(64)}`,
        }),
        (error) => error.code === 'POLICY_MISMATCH',
      );
      assert.equal(fs.existsSync(path.join(state, workspaceId, 'journal.json')), false);
      assert.equal(typeof compiled.matcherDigest, 'string');
    } finally {
      await claim.release();
    }
  });

  test('streamed entries under a verified digest are rejected, not filtered', async () => {
    const workspaceId = `matcher-stream-${process.pid}`;
    const root = path.join(base, 'roots', workspaceId);
    const compiled = await client.request('policy.compile', { excludes: ['build/**'] });
    const begin = await client.request('sync.previewBegin', {
      workspaceId,
      root,
      policy: { excludes: ['build/**'] },
      matcherDigest: compiled.matcherDigest,
    });
    try {
      await assert.rejects(
        client.request('sync.previewEntries', {
          txnId: begin.txnId,
          entries: [{ path: 'build', type: 'dir', mode: '0755', size: 0, mtimeMs: 0 }],
        }),
        (error) => error.code === 'INVALID_REQUEST',
      );
      await assert.rejects(
        client.request('sync.previewEntries', {
          txnId: begin.txnId,
          entries: [{ path: 'build/x', type: 'file', mode: '0644', size: 1, mtimeMs: 0, digest: `sha256:${'2'.repeat(64)}` }],
        }),
        (error) => error.code === 'INVALID_REQUEST',
      );
    } finally {
      await client.request('sync.previewEnd', { txnId: begin.txnId });
    }
  });
});
