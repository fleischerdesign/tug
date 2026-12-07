import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';
import {
  EDIT_PREVIEW_CHARS,
  EDIT_SNIPPET_MAX_CHARS,
  MODEL_TEXT_MAX_CHARS,
  PERMISSION_PREVIEW_CHARS,
  REMOTE_READ_DEFAULT_LINES,
  REMOTE_TEXT_MAX_FILE_BYTES,
  applyEdit,
  assertEditableText,
  countTextLines,
  decodeText,
  editSnippet,
  encodeText,
  findOccurrences,
  lineNumberAt,
  lineWindow,
} from '../../dist/remote-text.js';

function textFile(text) {
  const decoded = decodeText(Buffer.from(text, 'utf8'));
  return { ...decoded, size: Buffer.byteLength(text), digest: `sha256:${'a'.repeat(64)}` };
}

describe('decodeText', () => {
  test('keeps a BOM at offset 0 and reports it', () => {
    const decoded = decodeText(Buffer.from('\uFEFFhello\n', 'utf8'));
    assert.equal(decoded.text, '\uFEFFhello\n');
    assert.equal(decoded.bom, true);
    assert.equal(decoded.lineEnding, 'lf');
  });

  test('classifies lf, crlf, mixed and no newline', () => {
    assert.equal(decodeText(Buffer.from('a\nb\n')).lineEnding, 'lf');
    assert.equal(decodeText(Buffer.from('a\r\nb\r\n')).lineEnding, 'crlf');
    assert.equal(decodeText(Buffer.from('a\r\nb\n')).lineEnding, 'mixed');
    assert.equal(decodeText(Buffer.from('a\rb')).lineEnding, 'mixed');
    assert.equal(decodeText(Buffer.from('abc')).lineEnding, 'none');
  });

  test('rejects NUL bytes and invalid UTF-8 with NOT_TEXT', () => {
    assert.throws(
      () => decodeText(Buffer.from('a\0b')),
      (error) => error.code === 'NOT_TEXT' && error.details.size === 3,
    );
    assert.throws(
      () => decodeText(Buffer.from([0xff, 0xfe, 0xfd])),
      (error) => error.code === 'NOT_TEXT',
    );
  });
});

describe('encodeText', () => {
  test('round-trips text and rejects unrepresentable input', () => {
    const text = 'hello \u{1f600}\nworld\n';
    assert.equal(decodeText(encodeText(text)).text, text);
    assert.throws(
      () => encodeText('a\0b'),
      (error) => error.code === 'INVALID_REQUEST' && /NUL/.test(error.message),
    );
    assert.throws(
      () => encodeText('\uD800'),
      (error) => error.code === 'INVALID_REQUEST' && /surrogate/.test(error.message),
    );
    assert.throws(
      () => encodeText('\uDC00'),
      (error) => error.code === 'INVALID_REQUEST',
    );
  });

  test('accepts the cap and refuses one byte above it', () => {
    const atCap = 'a'.repeat(REMOTE_TEXT_MAX_FILE_BYTES);
    assert.equal(encodeText(atCap).length, REMOTE_TEXT_MAX_FILE_BYTES);
    assert.throws(
      () => encodeText(`${atCap}a`),
      (error) => error.code === 'TOO_LARGE'
        && error.details.size === REMOTE_TEXT_MAX_FILE_BYTES + 1
        && error.details.max === REMOTE_TEXT_MAX_FILE_BYTES,
    );
  });

  test('assertEditableText owns the NUL and lone-surrogate rule', () => {
    assert.doesNotThrow(() => assertEditableText('ok \u{1f600}\n'));
    assert.throws(
      () => assertEditableText('a\0b'),
      (error) => error.code === 'INVALID_REQUEST' && /NUL/.test(error.message),
    );
    assert.throws(
      () => assertEditableText('\uD800'),
      (error) => error.code === 'INVALID_REQUEST' && /surrogate/.test(error.message),
    );
    assert.throws(
      () => assertEditableText('\uDC00'),
      (error) => error.code === 'INVALID_REQUEST',
    );
  });
});

describe('line counting', () => {
  test('a trailing newline does not add an empty line', () => {
    assert.equal(countTextLines(''), 0);
    assert.equal(countTextLines('a'), 1);
    assert.equal(countTextLines('a\n'), 1);
    assert.equal(countTextLines('a\nb'), 2);
    assert.equal(countTextLines('\n'), 1);
    assert.equal(countTextLines('\n\n'), 2);
    assert.equal(countTextLines('a\n\n'), 2);
  });

  test('lineNumberAt is 1-based', () => {
    assert.equal(lineNumberAt('a\nb\nc', 0), 1);
    assert.equal(lineNumberAt('a\nb\nc', 2), 2);
    assert.equal(lineNumberAt('a\nb\nc', 4), 3);
  });
});

describe('lineWindow', () => {
  test('defaults to 2000 lines and reports the whole file', () => {
    const text = 'l1\nl2\nl3\nl4\nl5\n';
    const window = lineWindow(text);
    assert.equal(window.text, text);
    assert.equal(window.startLine, 1);
    assert.equal(window.endLine, 5);
    assert.equal(window.totalLines, 5);
    assert.equal(window.truncated, false);
    assert.equal(window.nextOffset, null);
    assert.equal(REMOTE_READ_DEFAULT_LINES, 2000);
  });

  test('selects a 1-based offset and limit with a continuation', () => {
    const window = lineWindow('l1\nl2\nl3\nl4\nl5\n', 2, 2);
    assert.equal(window.text, 'l2\nl3\n');
    assert.equal(window.startLine, 2);
    assert.equal(window.endLine, 3);
    assert.equal(window.totalLines, 5);
    assert.equal(window.truncated, true);
    assert.equal(window.nextOffset, 4);

    const tail = lineWindow('l1\nl2\nl3\nl4\nl5\n', 5, 2);
    assert.equal(tail.text, 'l5\n');
    assert.equal(tail.endLine, 5);
    assert.equal(tail.nextOffset, null);
    assert.equal(tail.truncated, false);
  });

  test('stops at a line boundary before the character budget', () => {
    const window = lineWindow('aaaa\nbbbb\ncccc\n', 1, 2000, 10);
    assert.equal(window.text, 'aaaa\nbbbb\n');
    assert.equal(window.endLine, 2);
    assert.equal(window.truncated, true);
    assert.equal(window.nextOffset, 3);
  });

  test('cuts a single over-budget line at the budget with no continuation', () => {
    const window = lineWindow('abcdefgh\nx\n', 1, 2000, 4);
    assert.equal(window.text, 'abcd');
    assert.equal(window.startLine, 1);
    assert.equal(window.endLine, 1);
    assert.equal(window.truncated, true);
    assert.equal(window.nextOffset, null);
  });

  test('handles empty files and offsets past the end', () => {
    const empty = lineWindow('');
    assert.equal(empty.text, '');
    assert.equal(empty.totalLines, 0);
    assert.equal(empty.startLine, 1);
    assert.equal(empty.endLine, 0);
    assert.equal(empty.nextOffset, null);

    const past = lineWindow('a\n', 5);
    assert.equal(past.text, '');
    assert.equal(past.startLine, 5);
    assert.equal(past.endLine, 4);
    assert.equal(past.truncated, false);
  });

  test('caps the default window at 2000 lines', () => {
    const text = Array.from({ length: 2500 }, (_, index) => `l${index + 1}`).join('\n');
    const window = lineWindow(text);
    assert.equal(window.endLine, 2000);
    assert.equal(window.nextOffset, 2001);
    assert.equal(window.truncated, true);
    assert.ok(window.text.length <= MODEL_TEXT_MAX_CHARS);
  });

  test('rejects a non-positive offset or limit', () => {
    assert.throws(() => lineWindow('a', 0), (error) => error.code === 'INVALID_REQUEST');
    assert.throws(() => lineWindow('a', 1, 0), (error) => error.code === 'INVALID_REQUEST');
  });
});

describe('findOccurrences', () => {
  test('counts overlaps and reports deduplicated start lines', () => {
    assert.deepEqual(findOccurrences('aaa', 'aa'), { count: 2, lines: [1] });
    assert.deepEqual(findOccurrences('a\na\na', 'a'), { count: 3, lines: [1, 2, 3] });
    assert.deepEqual(findOccurrences('a\na\na', 'a', 2), { count: 3, lines: [1, 2] });
    assert.deepEqual(findOccurrences('x\na\nx\na', 'a'), { count: 2, lines: [2, 4] });
    assert.deepEqual(findOccurrences('abc', ''), { count: 0, lines: [] });
  });

  test('stays linear on one very long line with many matches', () => {
    // The old implementation scanned from offset 0 for every match; 200 KiB on one line measured
    // ~79 s. Measure elapsed time here: node:test cannot interrupt a synchronous test.
    const text = 'a'.repeat(200 * 1024);
    const started = performance.now();
    const result = findOccurrences(text, 'a');
    const elapsed = performance.now() - started;
    assert.equal(result.count, 204800);
    assert.deepEqual(result.lines, [1]);
    assert.ok(elapsed < 5000, `findOccurrences took ${elapsed.toFixed(1)} ms; the old scan took ~79 s`);
  });
});

describe('applyEdit', () => {
  test('replaces exactly one occurrence', () => {
    const applied = applyEdit(textFile('hello world\n'), 'world', 'there');
    assert.equal(applied.text, 'hello there\n');
    assert.equal(applied.startLine, 1);
    assert.equal(applied.endLine, 1);
    assert.equal(applied.totalLines, 1);
    assert.equal(applied.lineEndingAdapted, false);
  });

  test('reports the new multi-line region', () => {
    const applied = applyEdit(textFile('a\nb\nc\n'), 'b\nc', 'B\nC\nD');
    assert.equal(applied.text, 'a\nB\nC\nD\n');
    assert.equal(applied.startLine, 2);
    assert.equal(applied.endLine, 4);
    assert.equal(applied.totalLines, 4);
  });

  test('NO_MATCH reports the file facts and candidate lines', () => {
    assert.throws(
      () => applyEdit(textFile('hello'), 'world', 'there'),
      (error) => {
        assert.equal(error.code, 'NO_MATCH');
        assert.equal(error.details.lineEnding, 'none');
        assert.equal(error.details.bom, false);
        assert.equal(error.details.size, 5);
        assert.equal(error.details.digest, `sha256:${'a'.repeat(64)}`);
        assert.deepEqual(error.details.candidates, []);
        return true;
      },
    );
    assert.throws(
      () => applyEdit(textFile('foo\nbar\nfoo\n'), 'foo\nbaz', 'qux'),
      (error) => error.code === 'NO_MATCH' && error.details.candidates.join(',') === '1,3',
    );
  });

  test('NO_MATCH candidates stay linear on one very long line', () => {
    // Same 200 KiB input as the findOccurrences test; the old candidate scan measured ~79 s.
    const text = `${'x'.repeat(200 * 1024)}\n`;
    const started = performance.now();
    assert.throws(
      () => applyEdit(textFile(text), 'x\nmissing', 'y'),
      (error) => error.code === 'NO_MATCH'
        && error.details.candidates.length === 1
        && error.details.candidates[0] === 1,
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5000, `NO_MATCH candidates took ${elapsed.toFixed(1)} ms; the old scan took ~79 s`);
  });

  test('AMBIGUOUS_MATCH reports the count and start lines', () => {
    assert.throws(
      () => applyEdit(textFile('x\ny\nx\n'), 'x', 'z'),
      (error) => {
        assert.equal(error.code, 'AMBIGUOUS_MATCH');
        assert.equal(error.details.count, 2);
        assert.deepEqual(error.details.lines, [1, 3]);
        return true;
      },
    );
  });

  test('adapts newlines only for a uniformly CRLF file with no CR in either input', () => {
    const crlf = applyEdit(textFile('a\r\nb\r\n'), 'b\n', 'B\n');
    assert.equal(crlf.text, 'a\r\nB\r\n');
    assert.equal(crlf.lineEndingAdapted, true);

    const noNewline = applyEdit(textFile('a\r\nb\r\n'), 'b', 'B');
    assert.equal(noNewline.text, 'a\r\nB\r\n');
    assert.equal(noNewline.lineEndingAdapted, true);

    const mixed = applyEdit(textFile('a\r\nb\n'), 'b\n', 'B\n');
    assert.equal(mixed.text, 'a\r\nB\n');
    assert.equal(mixed.lineEndingAdapted, false);

    const literalCr = applyEdit(textFile('a\r\nb\r\n'), 'b\r\n', 'B\r\n');
    assert.equal(literalCr.text, 'a\r\nB\r\n');
    assert.equal(literalCr.lineEndingAdapted, false);
  });

  test('leaves a BOM at offset 0 unless oldString names it', () => {
    const kept = applyEdit(textFile('\uFEFFhello\n'), 'hello', 'hi');
    assert.equal(kept.text, '\uFEFFhi\n');
    const removed = applyEdit(textFile('\uFEFFhello\n'), '\uFEFFhello', 'hi');
    assert.equal(removed.text, 'hi\n');
  });

  test('supports deletion and rejects invalid requests', () => {
    const applied = applyEdit(textFile('a\nb\nc\n'), 'b\n', '');
    assert.equal(applied.text, 'a\nc\n');
    assert.equal(applied.startLine, 2);
    assert.equal(applied.endLine, 2);
    assert.equal(applied.totalLines, 2);
    assert.throws(
      () => applyEdit(textFile('a'), '', 'b'),
      (error) => error.code === 'INVALID_REQUEST',
    );
    assert.throws(
      () => applyEdit(textFile('a'), 'a', 'a'),
      (error) => error.code === 'INVALID_REQUEST',
    );
  });
});

describe('editSnippet', () => {
  test('returns the new region with three lines of context', () => {
    const text = Array.from({ length: 10 }, (_, index) => `l${index + 1}`).join('\n');
    const snippet = editSnippet(text, 5, 5);
    assert.equal(snippet, 'l2\nl3\nl4\nl5\nl6\nl7\nl8\n');
  });

  test('caps the snippet at 2 KiB', () => {
    const snippet = editSnippet(`${'a'.repeat(3000)}\n`, 1, 1);
    assert.equal(snippet.length, 2048);
  });

  test('includes the edited line even when earlier context is huge', () => {
    const text = `${'x'.repeat(3000)}\nkeep1\nkeep2\nchanged\nkeep4\n`;
    const snippet = editSnippet(text, 4, 4);
    assert.ok(snippet.includes('changed'), 'the edited line must be in the snippet');
    assert.ok(snippet.length <= EDIT_SNIPPET_MAX_CHARS);
  });

  test('shows the changed text when the changed line is longer than the budget', () => {
    const text = `${'a'.repeat(5000)}NEW${'b'.repeat(2997)}\n`;
    const snippet = editSnippet(text, 1, 1, { changedStart: 5000, changedEnd: 5003 });
    assert.ok(snippet.includes('NEW'), 'the changed text must be in the snippet');
    assert.ok(snippet.includes('…'), 'the elided line must be marked');
    assert.ok(snippet.length <= EDIT_SNIPPET_MAX_CHARS);
  });

  test('does not append trailing context after a cut changed region', () => {
    const text = `line1\n${'X'.repeat(3000)}\nline3\n`;
    const snippet = editSnippet(text, 2, 2, { changedStart: 6, changedEnd: 3006 });
    assert.ok(snippet.includes('X'));
    assert.ok(snippet.endsWith('…'), 'the cut must be marked');
    assert.equal(snippet.includes('line3'), false, 'a cut changed region must not show line 3');
    assert.equal(snippet.length, EDIT_SNIPPET_MAX_CHARS);
  });
});

test('README documents the remote text limits', () => {
  const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const values = [
    `${REMOTE_TEXT_MAX_FILE_BYTES / (1024 * 1024)} MiB`,
    `${MODEL_TEXT_MAX_CHARS / 1024} Ki characters`,
    `${REMOTE_READ_DEFAULT_LINES} lines`,
    `${PERMISSION_PREVIEW_CHARS} characters`,
    `${EDIT_PREVIEW_CHARS} characters`,
    `${EDIT_SNIPPET_MAX_CHARS / 1024} KiB`,
  ];
  for (const value of values) {
    assert.ok(readme.includes(value), `README must state ${value}`);
  }
});
