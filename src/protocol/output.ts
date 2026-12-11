/** Bounded output capture, controller-side log spool and their UTF-8 rendering.
 *
 * These primitives are the one place that decides how many bytes of a command's output the
 * controller keeps. The agent's own 8 MiB credit spool is unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const FOREGROUND_HEAD_BYTES = 32 * 1024;
export const FOREGROUND_TAIL_BYTES = 96 * 1024;
/** The largest foreground capture retained per stream. */
export const MAX_CAPTURE_BYTES = FOREGROUND_HEAD_BYTES + FOREGROUND_TAIL_BYTES;
/** One supervisor log file never grows beyond this. */
export const DEFAULT_LOG_CAP_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_LOG_BUDGET_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_LOG_READ_BYTES = 64 * 1024;

export type SpoolState = 'complete' | 'capped' | 'error';
export type OutputStream = 'stdout' | 'stderr';

/** What a command's stream becomes after capture: an exact prefix, an exact suffix and counts. */
export interface CapturedOutput {
  /** UTF-8 text from the first bytes of the stream; never ends in a partial code point. */
  readonly head: string;
  /** UTF-8 text from the last bytes of the stream; never starts in a partial code point. */
  readonly tail: string;
  readonly totalBytes: number;
  /** Bytes not represented by head+tail (including a code point cut at a cap). */
  readonly omittedBytes: number;
}

export interface CaptureOptions {
  readonly headBytes?: number;
  readonly tailBytes?: number;
}

export interface OutputLogPointer {
  readonly jobId: string;
  readonly stream: OutputStream;
  /** Byte offset of the first omitted byte; defaults to the head byte length. */
  readonly offset?: number;
}

/** Decode complete UTF-8 only; trim up to three bytes of an incomplete trailing code point. */
function trimIncompleteEnd(value: Buffer): Buffer {
  if (value.length === 0) return value;
  let lead = -1;
  for (let index = Math.max(0, value.length - 4); index < value.length; index += 1) {
    if ((value[index]! & 0xc0) !== 0x80) lead = index;
  }
  if (lead < 0) return value;
  const first = value[lead]!;
  const expected = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf8 ? 4 : 1;
  return lead + expected > value.length ? value.subarray(0, lead) : value;
}

/** Skip continuation bytes so a tail slice starts on a code-point boundary. */
function trimIncompleteStart(value: Buffer): Buffer {
  let index = 0;
  while (index < value.length && (value[index]! & 0xc0) === 0x80) index += 1;
  return index === 0 ? value : value.subarray(index);
}

function decode(value: Buffer): string {
  const decoder = new StringDecoder('utf8');
  return decoder.write(value) + decoder.end();
}

/**
 * Keep at most `headBytes` from the start and `tailBytes` from the end of one stream.
 *
 * Head and tail never share a byte. A short stream keeps everything in `head`; a stream longer
 * than the head cap puts its remainder in `tail` only when it fits in the tail cap. Bytes cut by
 * a UTF-8 boundary are counted as omitted so no replacement character is rendered.
 */
export class BoundedCapture {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly headChunks: Buffer<ArrayBufferLike>[] = [];
  private headLength = 0;
  private tail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private total = 0;

  constructor(options: CaptureOptions = {}) {
    this.headLimit = options.headBytes ?? FOREGROUND_HEAD_BYTES;
    this.tailLimit = options.tailBytes ?? FOREGROUND_TAIL_BYTES;
  }

  get totalBytes(): number {
    return this.total;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    if (this.headLength < this.headLimit) {
      const take = Math.min(this.headLimit - this.headLength, chunk.length);
      this.headChunks.push(chunk.subarray(0, take));
      this.headLength += take;
    }
    if (this.tailLimit <= 0) return;
    const joined = this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
    this.tail = joined.length <= this.tailLimit ? joined : joined.subarray(joined.length - this.tailLimit);
  }

  finish(): CapturedOutput {
    const headBuffer = this.headChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.headChunks, this.headLength);
    let tailBuffer: Buffer;
    if (this.total <= headBuffer.length) {
      tailBuffer = Buffer.alloc(0);
    } else {
      const tailStart = Math.max(headBuffer.length, this.total - this.tailLimit);
      const tailOffset = Math.max(0, tailStart - (this.total - this.tail.length));
      tailBuffer = this.tail.subarray(tailOffset);
    }
    const head = trimIncompleteEnd(headBuffer);
    const tail = trimIncompleteStart(tailBuffer);
    const omittedBytes = Math.max(0, this.total - head.length - tail.length);
    return {
      head: decode(head),
      tail: decode(tail),
      totalBytes: this.total,
      omittedBytes,
    };
  }
}

export interface FileSpoolOptions {
  readonly capBytes?: number;
  readonly mode?: number;
}

/**
 * Append one stream to a file without retaining it in memory. Once the cap is reached the writer
 * stops writing but keeps counting; every error is sticky and never thrown to the caller.
 */
export class FileSpool {
  private readonly cap: number;
  private readonly mode: number;
  private fd: number | undefined;
  private status: SpoolState = 'complete';
  private written = 0;
  private received = 0;
  private closed = false;

  constructor(readonly file: string, options: FileSpoolOptions = {}) {
    this.cap = Math.max(0, options.capBytes ?? DEFAULT_LOG_CAP_BYTES);
    this.mode = options.mode ?? 0o600;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      this.fd = fs.openSync(file, 'w', this.mode);
      try { fs.chmodSync(file, this.mode); } catch { /* Windows */ }
    } catch {
      this.status = 'error';
    }
  }

  get state(): SpoolState {
    return this.status;
  }

  get totalBytes(): number {
    return this.received;
  }

  get writtenBytes(): number {
    return this.written;
  }

  write(chunk: Buffer): void {
    this.received += chunk.length;
    if (this.closed || this.status === 'error' || this.fd === undefined) return;
    if (this.written >= this.cap) {
      this.status = 'capped';
      return;
    }
    const remaining = this.cap - this.written;
    const value = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    try {
      let offset = 0;
      while (offset < value.length) offset += fs.writeSync(this.fd, value, offset);
      this.written += value.length;
      if (chunk.length > remaining) this.status = 'capped';
    } catch {
      this.status = 'error';
      this.close();
    }
  }

  finish(): SpoolState {
    if (!this.closed) {
      try {
        if (this.fd !== undefined) fs.closeSync(this.fd);
      } catch {
        this.status = 'error';
      }
      this.fd = undefined;
      this.closed = true;
    }
    if (this.status === 'complete' && this.received > this.cap) this.status = 'capped';
    return this.status;
  }

  close(): void {
    if (this.closed) return;
    try {
      if (this.fd !== undefined) fs.closeSync(this.fd);
    } catch {
      this.status = 'error';
    }
    this.fd = undefined;
    this.closed = true;
  }
}

/** One `onData` callback feeding several bounded sinks; a failing sink cannot break the stream. */
export function tee(...sinks: ReadonlyArray<(chunk: Buffer) => void>): (chunk: Buffer) => void {
  return (chunk: Buffer): void => {
    for (const sink of sinks) {
      try {
        sink(chunk);
      } catch {
        // Output handling must never break the stream.
      }
    }
  };
}

/** Render a captured stream, with the exact marker only when bytes were omitted. */
export function renderOutput(output: CapturedOutput, log?: OutputLogPointer): string {
  if (output.omittedBytes === 0) return output.head + output.tail;
  const offset = log?.offset ?? Buffer.byteLength(output.head);
  const pointer = log === undefined
    ? ''
    : `; read with tug_job_status jobId=${log.jobId} stream=${log.stream} offset=${offset}`;
  return `${output.head}…[tug: ${output.omittedBytes} bytes omitted${pointer}]…${output.tail}`;
}

/** Full text when it fits; useful for short stderr and tests. */
export function outputText(output: CapturedOutput): string {
  return output.head + output.tail;
}

/** Last `chars` characters of the captured stream, suitable for an existing 4 KiB tail field. */
export function outputTailText(output: CapturedOutput, chars = 4096): string {
  const text = output.head + output.tail;
  return text.length <= chars ? text : text.slice(-chars);
}
