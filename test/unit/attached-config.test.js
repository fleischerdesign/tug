import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { configPaths, initAttachedProject, loadConfig, loadHostRegistry, saveHostAttachment } from '../../dist/config.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-config-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function setup(options = {}) {
  const configDir = fs.mkdtempSync(path.join(tmp, 'config-'));
  const project = fs.mkdtempSync(path.join(tmp, 'project-'));
  fs.mkdirSync(path.join(configDir, 'workspaces'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: {
      worker: {
        ssh: 'user@10.0.0.1',
        allow: ['workspace', 'transfer', 'attach'],
        attachments: { aosp: { root: '/srv/aosp' } },
      },
    },
  }));
  const paths = configPaths(project, { configDir });
  fs.writeFileSync(paths.projectFile, JSON.stringify({
    version: 1,
    name: 'aosp',
    env: {},
    shell: 'bash',
    source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    ...options,
  }));
  return { configDir, project, paths };
}

describe('attached project configuration', () => {
  test('resolves the source, root and search clauses', () => {
    const { configDir, project } = setup({
      search: {
        grep: { argv: ['rg', '--null', '-e', '{pattern}'], path: ['--', '{path}'], noMatchExit: 1,
          literal: ['-F'], caseInsensitive: ['-i'] },
        glob: { argv: ['rg', '--files', '--null'], pattern: ['--glob', '{pattern}'], hidden: ['--hidden'] },
      },
    });
    const config = loadConfig(project, { configDir });
    assert.equal(config.attached.host, 'worker');
    assert.equal(config.attached.attachment, 'aosp');
    assert.equal(config.attached.root, '/srv/aosp');
    assert.equal(config.search.grep.argv[3], '{pattern}');
    assert.deepEqual(config.search.grep.literal, ['-F']);
    assert.deepEqual(config.search.grep.caseInsensitive, ['-i']);
    assert.deepEqual(config.search.glob.hidden, ['--hidden']);
  });

  test('search flags cannot carry a placeholder', () => {
    const { configDir, project, paths } = setup({
      search: { grep: { argv: ['rg', '-e', '{pattern}'], literal: ['-F', '{path}'] } },
    });
    assert.throws(() => loadConfig(project, { configDir }), /must not carry a placeholder/);
  });

  test('refuses excludes and roots on an attached project', () => {
    const { configDir, project } = setup({ excludes: ['build/'] });
    assert.throws(() => loadConfig(project, { configDir }), /refuses excludes/);
  });

  test('refuses a non-empty only on an attached project and accepts an empty one', () => {
    const refused = setup({ only: ['/src'] });
    assert.throws(() => loadConfig(refused.project, { configDir: refused.configDir }), /refuses only/);
    const empty = setup({ only: [] });
    assert.deepEqual(loadConfig(empty.project, { configDir: empty.configDir }).only, []);
  });

  test('refuses an unknown attachment', () => {
    const { configDir, project, paths } = setup();
    const value = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    value.source.attachment = 'missing';
    fs.writeFileSync(paths.projectFile, JSON.stringify(value));
    assert.throws(() => loadConfig(project, { configDir }), /no attachment/);
  });

  test('invalid search tokens are refused', () => {
    const { configDir, project, paths } = setup({
      search: { grep: { argv: ['rg', '--prefix={pattern}'] } },
    });
    assert.throws(() => loadConfig(project, { configDir }), /exactly/);
  });

  test('init --attach resolves a symlinked project directory before the root guard', () => {
    const { configDir } = setup();
    const link = path.join(tmp, 'root-link');
    fs.symlinkSync('/', link);
    assert.throws(
      () => initAttachedProject(link, { host: 'worker', attachment: 'aosp', configDir }),
      /filesystem root or the home directory/,
    );
  });

  test('init --attach refuses a non-empty project directory', () => {
    const { configDir, project } = setup();
    fs.writeFileSync(path.join(project, 'README.md'), 'not empty');
    assert.throws(() => initAttachedProject(project, { host: 'worker', attachment: 'aosp', configDir }), /empty/);
  });

  test('saveHostAttachment adds and removes a named tree', () => {
    const { configDir } = setup();
    saveHostAttachment('worker', 'second', '/srv/second', { configDir });
    const registry = loadHostRegistry(configPaths(process.cwd(), { configDir }).hostsFile);
    assert.equal(registry.hosts.worker.attachments.second.root, '/srv/second');
    saveHostAttachment('worker', 'second', null, { configDir });
    const after = loadHostRegistry(configPaths(process.cwd(), { configDir }).hostsFile);
    assert.equal(after.hosts.worker.attachments.second, undefined);
  });
});
