/**
 * Codec and limits for the model-facing remote text tools.
 *
 * A text file is UTF-8 without NUL bytes. Decoding keeps a BOM in the text (offset 0) so an exact
 * replacement can only touch it when `oldString` names it. Encoding rejects text that cannot be
 * represented faithfully and text above the file cap.
 */

import { AgentError } from './protocol/errors.js';

/** One download credit window; a larger file is refused before it is collected. */
export const REMOTE_TEXT_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The text budget returned to the model in one tool result. */
export const MODEL_TEXT_MAX_CHARS = 64 * 1024;
export const REMOTE_READ_DEFAULT_LINES = 2000;
/** Permission cards show at most this much of the content they would write. */
export const PERMISSION_PREVIEW_CHARS = 2048;
/** An edit card shows this much of each side. */
export const EDIT_PREVIEW_CHARS = 1024;
/** The edit result shows the new region plus context, capped at this many characters. */
export const EDIT_SNIPPET_MAX_CHARS = 2 * 1024;

export type LineEnding = 'lf' | 'crlf' | 'mixed' | 'none';

export interface DecodedText {
  readonly text: string;
  readonly bom: boolean;
  readonly lineEnding: LineEnding;
}

/** A decoded file plus the facts a digest-verified read knows about its bytes. */
export interface TextFile extends DecodedText {
  readonly size: number;
  readonly digest: string;
}

function lineEndingOf(text: string): LineEnding {
  let crlf = 0;
  let lf = 0;
  let loneCr = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 10) {
      if (index > 0 && text.charCodeAt(index - 1) === 13) crlf += 1;
      else lf += 1;
    } else if (code === 13) {
      if (index + 1 >= text.length || text.charCodeAt(index + 1) !== 10) loneCr += 1;
    }
  }
  if (crlf === 0 && lf === 0 && loneCr === 0) return 'none';
  if (crlf > 0 && lf === 0 && loneCr === 0) return 'crlf';
  if (lf > 0 && crlf === 0 && loneCr === 0) return 'lf';
  return 'mixed';
}

export function decodeText(bytes: Buffer): DecodedText {
  if (bytes.includes(0)) {
    throw new AgentError('NOT_TEXT', 'the file contains NUL bytes and is not text', false, {
      size: bytes.length,
    });
  }
  let text: string;
  try {
    // `ignoreBOM` keeps U+FEFF in the text; without it the BOM would be silently dropped.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AgentError('NOT_TEXT', 'the file is not valid UTF-8 text', false, {
      size: bytes.length,
    });
  }
  return {
    text,
    bom: text.startsWith('\uFEFF'),
    lineEnding: lineEndingOf(text),
  };
}

/** True when a string contains a UTF-16 surrogate that is not part of a pair. */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Reject text that cannot be represented faithfully as UTF-8: NUL bytes and lone surrogates.
 * `encodeText` owns the rule and calls this; tools call it before asking for permission.
 */
export function assertEditableText(text: string): void {
  if (text.includes('\0')) {
    throw new AgentError('INVALID_REQUEST', 'text must not contain NUL bytes');
  }
  if (hasLoneSurrogate(text)) {
    throw new AgentError('INVALID_REQUEST', 'text must not contain lone surrogate code units');
  }
}

export function encodeText(text: string): Buffer {
  assertEditableText(text);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > REMOTE_TEXT_MAX_FILE_BYTES) {
    throw new AgentError(
      'TOO_LARGE',
      `the text is ${bytes.length} bytes; the limit is ${REMOTE_TEXT_MAX_FILE_BYTES} bytes`,
      false,
      { size: bytes.length, max: REMOTE_TEXT_MAX_FILE_BYTES },
    );
  }
  return bytes;
}

/** Number of `\n`-delimited lines. A trailing newline does not add an empty line. */
export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10 && index < text.length - 1) lines += 1;
  }
  return lines;
}

/** 1-based line number of the character at `index`. */
export function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function lineStarts(text: string): number[] {
  if (text.length === 0) return [];
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10 && index < text.length - 1) starts.push(index + 1);
  }
  return starts;
}

export interface LineWindow {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly nextOffset: number | null;
}

/**
 * A 1-based line window. The window ends at a line boundary unless the first selected line alone
 * exceeds `maxChars`; that line is then cut at `maxChars` and there is no line-aligned continuation
 * (`nextOffset` is null). `endLine` is `startLine - 1` when no line is included.
 */
export function lineWindow(
  text: string,
  offset = 1,
  limit = REMOTE_READ_DEFAULT_LINES,
  maxChars = MODEL_TEXT_MAX_CHARS,
): LineWindow {
  if (!Number.isInteger(offset) || offset < 1) {
    throw new AgentError('INVALID_REQUEST', 'offset must be a positive integer');
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AgentError('INVALID_REQUEST', 'limit must be a positive integer');
  }
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new AgentError('INVALID_REQUEST', 'maxChars must be a positive integer');
  }
  const starts = lineStarts(text);
  const totalLines = starts.length;
  if (offset > totalLines) {
    return {
      text: '',
      startLine: offset,
      endLine: offset - 1,
      totalLines,
      truncated: false,
      nextOffset: null,
    };
  }
  const first = offset - 1;
  const lastWanted = Math.min(totalLines, first + limit);
  let out = '';
  let last = -1;
  let nextOffset: number | null = null;
  let midLine = false;
  for (let index = first; index < lastWanted; index += 1) {
    const start = starts[index] ?? 0;
    const end = starts[index + 1] ?? text.length;
    const line = text.slice(start, end);
    if (out.length === 0 && line.length > maxChars) {
      out = line.slice(0, maxChars);
      last = index;
      midLine = true;
      break;
    }
    if (out.length + line.length > maxChars) {
      nextOffset = index + 1;
      break;
    }
    out += line;
    last = index;
  }
  if (!midLine && nextOffset === null && last >= 0 && last + 1 < totalLines && last + 1 >= lastWanted) {
    nextOffset = last + 2;
  }
  const endLine = last >= 0 ? last + 1 : offset - 1;
  return {
    text: out,
    startLine: offset,
    endLine,
    totalLines,
    truncated: midLine || nextOffset !== null,
    nextOffset,
  };
}

export interface Occurrences {
  readonly count: number;
  /** Start lines of the first occurrences, deduplicated and capped at `limit`. */
  readonly lines: number[];
}

/** Count occurrences including overlaps (one code unit per step) and report their start lines. */
export function findOccurrences(text: string, needle: string, limit = 10): Occurrences {
  if (needle.length === 0) return { count: 0, lines: [] };
  let count = 0;
  const lines: number[] = [];
  let line = 1;
  let scanned = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    if (lines.length < limit) {
      // Advance the line cursor only over the span since the previous match. This keeps the whole
      // scan linear even when every match sits on one very long line and dedup keeps the list short.
      for (let cursor = scanned; cursor < index; cursor += 1) {
        if (text.charCodeAt(cursor) === 10) line += 1;
      }
      scanned = index;
      if (!lines.includes(line)) lines.push(line);
    }
    index = text.indexOf(needle, index + 1);
  }
  return { count, lines };
}

function candidateLines(text: string, oldString: string): number[] {
  const firstLine = oldString.split('\n').find((line) => line.length > 0);
  if (firstLine === undefined) return [];
  const lines: number[] = [];
  let line = 1;
  let scanned = 0;
  let index = text.indexOf(firstLine);
  while (index !== -1 && lines.length < 5) {
    for (let cursor = scanned; cursor < index; cursor += 1) {
      if (text.charCodeAt(cursor) === 10) line += 1;
    }
    scanned = index;
    if (!lines.includes(line)) lines.push(line);
    index = text.indexOf(firstLine, index + 1);
  }
  return lines;
}

export interface AppliedEdit {
  readonly text: string;
  readonly lineEndingAdapted: boolean;
  /** Start of the inserted text in `text`. */
  readonly changedStart: number;
  /** End (exclusive) of the inserted text in `text`. */
  readonly changedEnd: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
}

/**
 * Replace exactly one occurrence of `oldString`. No fuzzy or whitespace matching. When the whole
 * file is uniformly CRLF and neither input contains `\r`, `\n` in both strings is adapted to
 * `\r\n`; mixed files and inputs with `\r` match literally.
 */
export function applyEdit(file: TextFile, oldString: string, newString: string): AppliedEdit {
  if (oldString.length === 0) {
    throw new AgentError('INVALID_REQUEST', 'oldString must not be empty');
  }
  if (oldString === newString) {
    throw new AgentError('INVALID_REQUEST', 'oldString and newString must differ');
  }
  const lineEndingAdapted = file.lineEnding === 'crlf'
    && !oldString.includes('\r')
    && !newString.includes('\r');
  const oldText = lineEndingAdapted ? oldString.replaceAll('\n', '\r\n') : oldString;
  const newText = lineEndingAdapted ? newString.replaceAll('\n', '\r\n') : newString;
  const occurrences = findOccurrences(file.text, oldText, 10);
  if (occurrences.count === 0) {
    throw new AgentError('NO_MATCH', 'oldString does not occur in the file', false, {
      lineEnding: file.lineEnding,
      bom: file.bom,
      size: file.size,
      digest: file.digest,
      candidates: candidateLines(file.text, oldString),
    });
  }
  if (occurrences.count > 1) {
    throw new AgentError(
      'AMBIGUOUS_MATCH',
      `oldString occurs ${occurrences.count} times in the file`,
      false,
      { count: occurrences.count, lines: occurrences.lines },
    );
  }
  const index = file.text.indexOf(oldText);
  const text = file.text.slice(0, index) + newText + file.text.slice(index + oldText.length);
  const startLine = lineNumberAt(text, index);
  const endLine = newText.length === 0 ? startLine : lineNumberAt(text, index + newText.length - 1);
  return {
    text,
    lineEndingAdapted,
    changedStart: index,
    changedEnd: index + newText.length,
    startLine,
    endLine,
    totalLines: countTextLines(text),
  };
}

export interface EditSnippetOptions {
  readonly contextLines?: number;
  readonly maxChars?: number;
  /** Start of the changed text in `text`; defaults to the start of `startLine`. */
  readonly changedStart?: number;
  /** End (exclusive) of the changed text in `text`; defaults to the end of `endLine`. */
  readonly changedEnd?: number;
}

/**
 * The changed text plus up to three lines of context on each side, capped at `maxChars`.
 * A changed line longer than the cap is shown as a window around the changed span and elided
 * with `…`; trailing context is never appended after a cut.
 */
export function editSnippet(
  text: string,
  startLine: number,
  endLine: number,
  options: EditSnippetOptions = {},
): string {
  const contextLines = options.contextLines ?? 3;
  const maxChars = options.maxChars ?? EDIT_SNIPPET_MAX_CHARS;
  const total = countTextLines(text);
  if (total === 0 || maxChars < 1) return '';
  const starts = lineStarts(text);
  const first = Math.min(Math.max(1, startLine), total);
  const last = Math.min(Math.max(first, endLine), total);
  const contextStart = Math.max(1, first - contextLines);
  const contextEnd = Math.min(total, last + contextLines);
  const rangeStart = starts[contextStart - 1] ?? 0;
  const rangeEnd = starts[contextEnd] ?? text.length;
  const full = text.slice(rangeStart, rangeEnd);
  if (full.length <= maxChars) return full;

  const lineStart = starts[first - 1] ?? 0;
  const lineEnd = starts[last] ?? text.length;
  const changedStart = Math.min(Math.max(rangeStart, options.changedStart ?? lineStart), rangeEnd);
  const changedEnd = Math.min(Math.max(changedStart, options.changedEnd ?? lineEnd), rangeEnd);
  const changed = text.slice(changedStart, changedEnd);
  if (changed.length >= maxChars) {
    return `${changed.slice(0, maxChars - 1)}…`;
  }
  let cutBefore = changedStart > rangeStart;
  let cutAfter = changedEnd < rangeEnd;
  let budget = maxChars - changed.length - (cutBefore ? 1 : 0) - (cutAfter ? 1 : 0);
  if (budget < 0) {
    cutAfter = false;
    budget = maxChars - changed.length - (cutBefore ? 1 : 0);
  }
  if (budget < 0) {
    cutBefore = false;
    budget = maxChars - changed.length;
  }
  const beforeAvailable = cutBefore ? changedStart - rangeStart : 0;
  const afterAvailable = cutAfter ? rangeEnd - changedEnd : 0;
  let before = Math.min(budget, 80, beforeAvailable);
  let after = Math.min(budget - before, 80, afterAvailable);
  let remaining = budget - before - after;
  const extraBefore = Math.min(remaining, beforeAvailable - before);
  before += extraBefore;
  remaining -= extraBefore;
  const extraAfter = Math.min(remaining, afterAvailable - after);
  after += extraAfter;
  return `${cutBefore ? '…' : ''}${text.slice(changedStart - before, changedEnd + after)}${cutAfter ? '…' : ''}`;
}
