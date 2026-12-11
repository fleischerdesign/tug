import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  BoundedCapture,
  FileSpool,
  outputTailText,
  renderOutput,
  tee,
} from '../../dist/protocol/output.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-output-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function capture(chunks, headBytes = 4, tailBytes = 4) {
  const value = new BoundedCapture({ headBytes, tailBytes });
  for (const chunk of chunks) value.push(Buffer.from(chunk));
  return value.finish();
}

describe('bounded capture', () => {
  test('exact head and tail bytes, with no overlap', () => {
    const out = capture(['abcdefghij']);
    assert.equal(out.head, 'abcd');
    assert.equal(out.tail, 'ghij');
    assert.equal(out.totalBytes, 10);
    assert.equal(out.omittedBytes, 2);
  });

  test('a short stream is all head and no tail', () => {
    const out = capture(['abcde'], 10, 10);
    assert.equal(out.head, 'abcde');
    assert.equal(out.tail, '');
    assert.equal(out.omittedBytes, 0);
    assert.equal(renderOutput(out), 'abcde');
  });

  test('a stream between the caps keeps every byte exactly once', () => {
    const value = 'x'.repeat(100 * 1024);
    const out = capture([value], 32 * 1024, 96 * 1024);
    assert.equal(Buffer.byteLength(out.head), 32 * 1024);
    assert.equal(Buffer.byteLength(out.tail), 100 * 1024 - 32 * 1024);
    assert.equal(out.omittedBytes, 0);
    assert.equal(out.head + out.tail, value);
  });

  test('the caps are exact and omission is counted once', () => {
    const out = capture(['0123456789'.repeat(10)], 10, 20);
    assert.equal(Buffer.byteLength(out.head), 10);
    assert.equal(Buffer.byteLength(out.tail), 20);
    assert.equal(out.head, '0123456789');
    assert.equal(out.tail, '01234567890123456789');
    assert.equal(out.totalBytes, 100);
    assert.equal(out.omittedBytes, 70);
  });

  test('a code point split at the head cap is omitted, never replaced', () => {
    const out = capture(['aa€bbbb'], 4, 4);
    assert.equal(out.head, 'aa');
    assert.equal(out.tail, 'bbbb');
    assert.equal(out.omittedBytes, 3);
    assert.equal(out.head.includes('\uFFFD'), false);
    assert.equal(out.tail.startsWith('\uFFFD'), false);
    assert.match(renderOutput(out), /^aa…\[tug: 3 bytes omitted\]…bbbb$/);
  });

  test('a code point split across chunks decodes once', () => {
    const euro = Buffer.from('€');
    const out = capture([Buffer.concat([Buffer.from('a'), euro.subarray(0, 1)]), euro.subarray(1), Buffer.from('b')], 10, 10);
    assert.equal(out.head, 'a€b');
    assert.equal(out.omittedBytes, 0);
  });

  test('the marker names the job log only when one exists', () => {
    const out = capture(['abcdefghij']);
    const plain = renderOutput(out);
    assert.match(plain, /…\[tug: 2 bytes omitted\]…/);
    const pointed = renderOutput(out, { jobId: 'job-abc', stream: 'stdout', offset: 4 });
    assert.match(pointed, /tug_job_status jobId=job-abc stream=stdout offset=4/);
  });

  test('tail text is taken from the captured portion', () => {
    const out = capture(['abcdefghij']);
    assert.equal(outputTailText(out, 4), 'ghij');
  });
});

describe('file spool', () => {
  test('writes to the cap, then counts and keeps draining', () => {
    const file = path.join(tmp, 'cap.log');
    const spool = new FileSpool(file, { capBytes: 4 });
    spool.write(Buffer.from('abcdef'));
    spool.write(Buffer.from('gh'));
    assert.equal(spool.totalBytes, 8);
    assert.equal(spool.state, 'capped');
    assert.equal(spool.finish(), 'capped');
    assert.equal(fs.readFileSync(file, 'utf8'), 'abcd');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  test('a disk error is sticky and never thrown', () => {
    const parent = path.join(tmp, 'not-a-directory');
    fs.writeFileSync(parent, 'x');
    const spool = new FileSpool(path.join(parent, 'log'), { capBytes: 4 });
    assert.equal(spool.state, 'error');
    assert.doesNotThrow(() => spool.write(Buffer.from('abcdef')));
    assert.equal(spool.totalBytes, 6);
    assert.equal(spool.finish(), 'error');
  });

  test('tee feeds capture and spool from one callback', () => {
    const file = path.join(tmp, 'tee.log');
    const captureValue = new BoundedCapture({ headBytes: 20, tailBytes: 20 });
    const spool = new FileSpool(file, { capBytes: 10 });
    const sink = tee((chunk) => captureValue.push(chunk), (chunk) => spool.write(chunk));
    sink(Buffer.from('hello '));
    sink(Buffer.from('world'));
    spool.finish();
    assert.equal(captureValue.finish().head, 'hello world');
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello worl');
  });
});
