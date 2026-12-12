import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { readConfigPointer, writeConfigPointer } from '../../dist/jobs/paths.js';

const previous = process.env.TMPDIR;
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-pointer-'));
process.env.TMPDIR = temporary;

after(() => {
  if (previous === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previous;
  fs.rmSync(temporary, { recursive: true, force: true });
});

test('the plugin config pointer round-trips an absolute directory', () => {
  writeConfigPointer('/tmp/tug-config');
  assert.equal(readConfigPointer(), '/tmp/tug-config');
});

test('a missing or malformed pointer is null', () => {
  fs.rmSync(path.join(temporary, `tug-${typeof process.getuid === 'function' ? process.getuid() : ''}`, 'config.json'), { force: true });
  assert.equal(readConfigPointer(), null);
});
