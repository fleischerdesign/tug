import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import {
  MATCHER_VERSION,
  MATCHER_VERSION_ONLY,
  compileMatcherAst,
  isManaged,
  matcherDigestOf,
  matcherEnvelopeJson,
  matchesWithAncestors,
  parseMatcherAst,
} from '../../dist/protocol/matcher.js';

const fixture = JSON.parse(fs.readFileSync(
  new URL('../../protocol/fixtures/matcher.json', import.meta.url),
  'utf8',
));

/**
 * Test-only mirror of the agent's `compile_pattern`. Production code never compiles patterns on
 * the controller; this exists so the normative fixture can drive the evaluator without a binary.
 * The differential test compares the real agent's AST and the same evaluator.
 */
function fixtureAst(patterns, only = []) {
  return {
    version: only.length === 0 ? MATCHER_VERSION : MATCHER_VERSION_ONLY,
    patterns: patterns.map((pattern) => {
      const anchored = pattern.startsWith('/');
      const dirOnly = pattern.endsWith('/');
      const body = pattern.replace(/^\/+/, '').replace(/\/+$/, '');
      return {
        anchored,
        dirOnly,
        hasSlash: body.includes('/'),
        segments: body.split('/').map((segment) => (segment === '**'
          ? { kind: 'any-depth' }
          : { kind: 'glob', glob: segment })),
      };
    }),
    ...(only.length === 0 ? {} : { only: [...only].sort() }),
  };
}

describe('portable matcher fixture', () => {
  for (const matcherCase of fixture.cases) {
    test(matcherCase.name, () => {
      const ast = fixtureAst(matcherCase.patterns, matcherCase.only ?? []);
      const matcher = compileMatcherAst(ast);
      for (const entry of matcherCase.paths) {
        assert.equal(
          matcher.matches(entry.path, entry.isDir),
          entry.excluded,
          `${entry.path} isDir=${entry.isDir}`,
        );
      }
    });
  }

  test('directory glob matches the directory itself', () => {
    const ast = fixtureAst(['build/**']);
    assert.equal(matchesWithAncestors(ast.patterns, 'build', true), true);
    assert.equal(matchesWithAncestors(ast.patterns, 'build/x', false), true);
    assert.equal(matchesWithAncestors(ast.patterns, 'buildx', true), false);
  });

  test('question mark consumes one Unicode scalar value', () => {
    const ast = fixtureAst(['?.txt']);
    assert.equal(matchesWithAncestors(ast.patterns, '😀.txt', false), true);
    assert.equal(matchesWithAncestors(ast.patterns, 'ab.txt', false), false);
  });

  test('empty path never matches', () => {
    const ast = fixtureAst(['**', '*.log', '**/tmp/']);
    assert.equal(matchesWithAncestors(ast.patterns, '', false), false);
    assert.equal(matchesWithAncestors(ast.patterns, '', true), false);
  });

  test('canonical envelope and digest', () => {
    const ast = fixtureAst(['build/**', '/dist']);
    assert.equal(
      matcherEnvelopeJson(ast),
      '{"version":1,"patterns":[{"anchored":false,"dirOnly":false,"hasSlash":true,"segments":[{"kind":"glob","glob":"build"},{"kind":"any-depth"}]},{"anchored":true,"dirOnly":false,"hasSlash":false,"segments":[{"kind":"glob","glob":"dist"}]}]}',
    );
    assert.match(matcherDigestOf(ast), /^sha256:[0-9a-f]{64}$/);
  });

  test('a v2 envelope appends only after patterns and keeps a stable digest', () => {
    const ast = fixtureAst(['build/**', '/dist'], ['/services/api', '/docs/public']);
    assert.equal(
      matcherEnvelopeJson(ast),
      '{"version":2,"patterns":[{"anchored":false,"dirOnly":false,"hasSlash":true,"segments":[{"kind":"glob","glob":"build"},{"kind":"any-depth"}]},{"anchored":true,"dirOnly":false,"hasSlash":false,"segments":[{"kind":"glob","glob":"dist"}]}],"only":["/docs/public","/services/api"]}',
    );
    assert.equal(matcherDigestOf(ast), matcherDigestOf(fixtureAst(['build/**', '/dist'], ['/services/api', '/docs/public'])));
  });

  test('only classification matches the include semantics', () => {
    const ast = fixtureAst(['*.log'], ['/services/api', '/docs/public']);
    const matcher = compileMatcherAst(ast);
    assert.equal(matcher.matches('services', true), false);
    assert.equal(matcher.matches('services/api/app.rs', false), false);
    assert.equal(matcher.matches('services/api/app.log', false), true);
    assert.equal(matcher.matches('services/web', true), true);
    assert.equal(matcher.matches('docs/private', true), true);
    assert.equal(matcher.matches('', true), false);
    assert.equal(isManaged(ast.patterns, ast.only, 'services', true), true);
    assert.equal(isManaged(ast.patterns, ast.only, 'services/web', true), false);
  });

  test('rejects a malformed agent AST', () => {
    assert.throws(() => parseMatcherAst({ version: 2, patterns: [] }), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(() => parseMatcherAst({ version: 3, patterns: [], only: ['/a'] }), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(() => parseMatcherAst({ version: 1, patterns: [], only: ['/a'] }), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(() => parseMatcherAst({ version: 1, patterns: [], only: [] }), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(() => parseMatcherAst({ version: 1, patterns: [{ anchored: false }] }), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(
      () => parseMatcherAst({ version: 1, patterns: [{ anchored: false, dirOnly: false, hasSlash: false, segments: [{ kind: 'regex' }] }] }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    assert.equal(parseMatcherAst({ version: 2, patterns: [], only: ['/a'] }).version, 2);
  });
});
