#!/usr/bin/env node
/** Validate the edge-case ledger without hand-maintained counts.
 *
 * - Every edge-case ID is unique.
 * - Every edge-case ID appears in docs/test-coverage.md (including ranges such as `PROJ-05…PROJ-14`).
 * - Every test file and Rust test/function reference in both documents exists.
 *
 * The check is intentionally lexical. Prose references (`planned`, `same test`, an explanatory
 * phrase) are not test names and are skipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const edgeFile = path.join(root, 'docs/edge-cases.md');
const coverageFile = path.join(root, 'docs/test-coverage.md');
const errors = [];

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    errors.push(`cannot read ${path.relative(root, file)}: ${error.message}`);
    return '';
  }
}

function tableCells(line) {
  if (!line.trim().startsWith('|')) return null;
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

const edge = read(edgeFile);
const coverage = read(coverageFile);

const edgeIds = [];
for (const line of edge.split('\n')) {
  const cells = tableCells(line);
  const id = cells?.[0];
  if (id !== undefined && /^[A-Z]+-\d+$/.test(id)) edgeIds.push(id);
}

const seen = new Set();
for (const id of edgeIds) {
  if (seen.has(id)) errors.push(`docs/edge-cases.md declares ${id} more than once`);
  seen.add(id);
}

/** Expand `AAAA-01…AAAA-12` and collect plain IDs from every table cell. */
const coverageIds = new Set();
for (const line of coverage.split('\n')) {
  const cells = tableCells(line);
  if (cells === null) continue;
  for (const cell of cells) {
    for (const part of cell.split(',').map((entry) => entry.trim())) {
      const range = /^([A-Z]+)-(\d+)\s*…\s*([A-Z]+)-(\d+)$/.exec(part);
      if (range !== null && range[1] === range[3]) {
        for (let index = Number(range[2]); index <= Number(range[4]); index += 1) {
          coverageIds.add(`${range[1]}-${String(index).padStart(2, '0')}`);
        }
        continue;
      }
      if (/^[A-Z]+-\d+$/.test(part)) coverageIds.add(part);
    }
  }
}

for (const id of edgeIds) {
  if (!coverageIds.has(id)) errors.push(`${id} is in docs/edge-cases.md but not in docs/test-coverage.md`);
}

const rustFiles = new Map();
function rustSource(module) {
  if (rustFiles.has(module)) return rustFiles.get(module);
  const candidates = [
    path.join(root, 'agent/src', `${module}.rs`),
    path.join(root, 'agent/src', module, 'mod.rs'),
  ];
  const found = candidates.find((file) => fs.existsSync(file)) ?? null;
  rustFiles.set(module, found);
  return found;
}

function checkPath(relative, where) {
  if (relative.includes('*')) return;
  if (!fs.existsSync(path.join(root, relative))) {
    errors.push(`${where} references missing file ${relative}`);
  }
}

const PATH_PATTERN = /^(?:test|agent|src|docs|bench|protocol)\//;
const RUST_PATTERN = /^([a-z_][a-z0-9_]*)(?:::[a-z_][a-z0-9_]*)+$/;

function checkReference(raw, where) {
  const token = raw.trim();
  if (token === '' || token.includes('(') && token.includes(')')) return;
  if (token.startsWith('test/') || token.startsWith('agent/src/') || token.startsWith('src/')
    || token.startsWith('docs/') || token.startsWith('bench/') || token.startsWith('protocol/')) {
    checkPath(token, where);
    return;
  }
  const rust = RUST_PATTERN.exec(token);
  if (rust !== null) {
    const module = rust[1];
    const file = rustSource(module);
    if (file === null) {
      errors.push(`${where} references missing Rust module ${module}`);
      return;
    }
    const nested = token.split('::');
    const name = nested.at(-1);
    if (nested.length >= 2 && name !== undefined && name !== 'tests') {
      const source = fs.readFileSync(file, 'utf8');
      if (!new RegExp(`\\b(?:pub\\s+)?fn\\s+${name}\\b`).test(source)) {
        errors.push(`${where} references missing Rust function ${token}`);
      }
    }
    return;
  }
  if (/^[a-z_][a-z0-9_]*\.rs$/.test(token)) {
    checkPath(path.join('agent/src', token), where);
  }
}

function checkDocument(text, file) {
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const cells = tableCells(lines[index]);
    if (cells === null) continue;
    const where = `${path.relative(root, file)}:${index + 1}`;
    for (const cell of cells) {
      const backticks = cell.match(/`[^`]+`/g) ?? [];
      for (const raw of backticks) checkReference(raw.slice(1, -1), where);
    }
  }
}

checkDocument(edge, edgeFile);
checkDocument(coverage, coverageFile);

if (errors.length > 0) {
  process.stderr.write(`ledger check failed:\n${errors.map((entry) => `  ${entry}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`ledger check: ${edgeIds.length} edge-case IDs, all referenced\n`);
}
