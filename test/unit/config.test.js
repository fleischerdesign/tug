import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { makeProject, writeJson } from '../helpers/config.js';
import { selectHost } from '../../dist/hosts.js';
import {
  compileExcludes,
  configPaths,
  createProjectFromRegistry,
  defaultWorkspaceName,
  initProjectConfig,
  isOpenChamberInternalDirectory,
  loadConfig,
  loadConfigDocuments,
  loadDefaults,
  loadHostsOnlyConfig,
  loadHostRegistry,
  loadProjectConfig,
  loadSessionConfig,
  saveConfigDocuments,
  saveDefaults,
  saveHostAttachment,
  saveHostAttachmentRoot,
} from '../../dist/config.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-config-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeSplit(project = {}, hosts = { a: { ssh: 'u@h' } }) {
  return makeProject('cfg-', { ...project, hostEntries: hosts });
}

function projectDraft(overrides = {}) {
  return {
    version: 1,
    name: 'project',
    roots: {},
    excludes: [],
    env: {},
    shell: 'bash',
    ...overrides,
  };
}

function aliasesOf(workspace, configDir) {
  return Object.keys(loadConfig(workspace, { configDir }).hosts).sort();
}

describe('split configuration validation (CFG-01…CFG-08)', () => {
  test('rejects a missing file', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'missing-config-'));
    assert.throws(() => loadConfig(tmp, { configDir }), (error) => error.code === 'config-missing');
  });

  test('rejects unknown top-level keys', () => {
    const { paths } = writeSplit();
    const value = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    value.exclueds = [];
    writeJson(paths.projectFile, value);
    assert.throws(() => loadConfig(paths.workspaceRoot, { configDir: paths.configDir }), /unknown key/);
  });

  test('rejects an invalid workspace name', () => {
    const { directory, configDir } = writeSplit({ name: 'Bad Name' });
    assert.throws(() => loadConfig(directory, { configDir }), /workspace name/);
  });

  test('rejects a host without ssh', () => {
    const { directory, configDir } = writeSplit({}, { a: {} });
    assert.throws(() => loadConfig(directory, { configDir }), /ssh/);
  });

  test('rejects an invalid ssh target', () => {
    const { directory, configDir } = writeSplit({}, { a: { ssh: 'no-at-sign' } });
    assert.throws(() => loadConfig(directory, { configDir }), /user@host/);
  });

  test('rejects a relative root (CFG-05)', () => {
    const { directory, configDir } = writeSplit({ roots: { a: 'relative' } });
    assert.throws(() => loadConfig(directory, { configDir }), /absolute/);
  });

  test('rejects non-string env values (CFG-08)', () => {
    const { directory, configDir } = writeSplit({ env: { A: 1 } });
    assert.throws(() => loadConfig(directory, { configDir }), /must be a string/);
  });

  test('applies defaults and strips a trailing slash from root', () => {
    const { directory, configDir } = writeSplit({ roots: { a: '/srv/x/' } });
    const config = loadConfig(directory, { configDir });
    assert.equal(config.hosts.a.transport.port, 22);
    assert.equal(config.hosts.a.root, '/srv/x');
    assert.equal(config.shell, 'bash');
  });

  test('defaults the replica root from the workspace name', () => {
    const { directory, configDir } = writeSplit({ name: 'proj' });
    assert.equal(loadConfig(directory, { configDir }).hosts.a.root, '~/.cache/tug/proj');
  });

  test('accepts 1000 excludes', () => {
    const excludes = Array.from({ length: 1000 }, (_, index) => `dir-${index}/`);
    const { directory, configDir } = writeSplit({ excludes });
    assert.equal(loadConfig(directory, { configDir }).excludes.length, 1000);
  });

  test('normalizes only prefixes to sorted unique anchored literals', () => {
    const { directory, configDir } = writeSplit({ only: ['/b/', '/a', '/b', '/資料/ログ', '/a/'] });
    assert.deepEqual(loadConfig(directory, { configDir }).only, ['/a', '/b', '/資料/ログ']);
  });

  test('refuses every malformed only prefix before a config is accepted', () => {
    for (const entry of ['', 'relative', '/', '//a', '/a//b', '/a/./b', '/a/../b', '/a*b', '/a?b', '/a[b]', '/a\\b']) {
      const { directory, configDir } = writeSplit({ only: [entry] });
      assert.throws(
        () => loadConfig(directory, { configDir }),
        (error) => error.code === 'config-invalid' && /only|prefix/.test(error.message),
        `only prefix ${JSON.stringify(entry)} should be refused`,
      );
    }
    const { directory, configDir } = writeSplit({ only: ['/a', 1] });
    assert.throws(() => loadConfig(directory, { configDir }), /must be a non-empty string/);
  });
});

describe('shell argv prefix', () => {
  test('defaults to bash -c and maps every legacy shell value', () => {
    const fallback = writeSplit();
    assert.deepEqual(loadConfig(fallback.directory, { configDir: fallback.configDir }).shellArgv, ['bash', '-c']);
    for (const shell of ['bash', 'sh', 'dash', 'zsh']) {
      const { directory, configDir } = writeSplit({ shell });
      const config = loadConfig(directory, { configDir });
      assert.equal(config.shell, shell);
      assert.deepEqual(config.shellArgv, [shell, '-c']);
    }
  });

  test('accepts a custom prefix, including empty later arguments', () => {
    const { directory, configDir } = writeSplit({ shellArgv: ['bash', '-lc'] });
    const config = loadConfig(directory, { configDir });
    assert.equal(config.shell, 'bash');
    assert.deepEqual(config.shellArgv, ['bash', '-lc']);

    const empty = writeSplit({ shellArgv: ['bash', '-c', ''] });
    assert.deepEqual(loadConfig(empty.directory, { configDir: empty.configDir }).shellArgv, ['bash', '-c', '']);
  });

  test('refuses empty, NUL, empty-program and non-string argv, and shell plus shellArgv', () => {
    for (const shellArgv of [[], [''], ['bash', 1], ['bash', 'a\0b'], 'bash', null]) {
      const { directory, configDir } = writeSplit({ shellArgv });
      assert.throws(
        () => loadConfig(directory, { configDir }),
        (error) => error.code === 'config-invalid' && /shellArgv/.test(error.message),
        `shellArgv ${JSON.stringify(shellArgv)} must be refused`,
      );
    }
    const conflict = writeSplit({ shell: 'bash' });
    const raw = JSON.parse(fs.readFileSync(conflict.paths.projectFile, 'utf8'));
    raw.shellArgv = ['bash', '-c'];
    writeJson(conflict.paths.projectFile, raw);
    assert.throws(
      () => loadConfig(conflict.directory, { configDir: conflict.configDir }),
      (error) => error.code === 'config-invalid' && /mutually exclusive/.test(error.message),
    );
  });

  test('tug init still writes the legacy shell key and no shellArgv', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'shell-init-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'shell-init-config-'));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    const raw = JSON.parse(fs.readFileSync(configPaths(workspace, { configDir }).projectFile, 'utf8'));
    assert.equal(raw.shell, 'bash');
    assert.equal(Object.hasOwn(raw, 'shellArgv'), false);
  });
});

describe('attachment secondary roots', () => {
  test('parses named roots and preserves them when the primary root is re-added', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'attachment-roots-config-'));
    writeJson(path.join(configDir, 'hosts.json'), {
      version: 1,
      hosts: {
        worker: {
          ssh: 'u@h',
          allow: ['attach'],
          attachments: { aosp: { root: '/srv/aosp', roots: { out: '/fast/aosp-out' } } },
        },
      },
    });
    const host = loadHostsOnlyConfig(tmp, { configDir }).hosts.worker;
    assert.deepEqual(host.attachments.aosp, { root: '/srv/aosp', roots: { out: '/fast/aosp-out' } });
    saveHostAttachment('worker', 'aosp', '/srv/aosp', { configDir });
    assert.deepEqual(loadHostsOnlyConfig(tmp, { configDir }).hosts.worker.attachments.aosp.roots, { out: '/fast/aosp-out' });
    saveHostAttachmentRoot('worker', 'aosp', 'cache', '/fast/cache', { configDir });
    assert.deepEqual(loadHostsOnlyConfig(tmp, { configDir }).hosts.worker.attachments.aosp.roots, {
      out: '/fast/aosp-out',
      cache: '/fast/cache',
    });
    saveHostAttachmentRoot('worker', 'aosp', 'cache', null, { configDir });
    assert.deepEqual(loadHostsOnlyConfig(tmp, { configDir }).hosts.worker.attachments.aosp.roots, { out: '/fast/aosp-out' });
  });

  test('refuses a malformed root name or relative root', () => {
    for (const roots of [{ 'Bad Name': '/fast/out' }, { out: 'relative' }, { out: '' }]) {
      const configDir = fs.mkdtempSync(path.join(tmp, 'attachment-roots-bad-'));
      writeJson(path.join(configDir, 'hosts.json'), {
        version: 1,
        hosts: { worker: { ssh: 'u@h', allow: ['attach'], attachments: { aosp: { root: '/srv/aosp', roots } } } },
      });
      assert.throws(() => loadHostsOnlyConfig(tmp, { configDir }), /root name|absolute/);
    }
  });
});

describe('split host registry and project configuration', () => {
  test('init writes outside the workspace and resolves the selected host', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'project-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'config-'));
    const documents = initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'philipp@10.10.100.30',
      port: 2222,
      root: '/srv/nixfiles',
      name: 'nixfiles',
      configDir,
    });

    assert.equal(fs.existsSync(path.join(workspace, 'tug.json')), false);
    assert.equal(path.dirname(documents.hostsFile), configDir);
    assert.equal(path.dirname(documents.projectFile), path.join(configDir, 'workspaces'));

    const config = loadConfig(workspace, { configDir });
    assert.equal(config.name, 'nixfiles');
    assert.equal(config.hosts.mob.transport.ssh, 'philipp@10.10.100.30');
    assert.equal(config.hosts.mob.transport.port, 2222);
    assert.equal(config.hosts.mob.root, '/srv/nixfiles');
    assert.equal(config.source, 'project');
  });

  test('one host registry serves multiple projects', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'shared-'));
    const documents = initProjectConfig(first, {
      alias: 'mob',
      ssh: 'philipp@10.10.100.30',
      name: 'first',
      configDir,
    });
    saveConfigDocuments(second, documents.hosts, {
      ...documents.project,
      name: 'second',
      hosts: ['mob'],
      excludes: ['target/'],
    }, { configDir });

    assert.equal(loadConfig(first, { configDir }).hosts.mob.transport.ssh, 'philipp@10.10.100.30');
    const secondConfig = loadConfig(second, { configDir });
    assert.equal(secondConfig.label, path.basename(second).toLowerCase());
    assert.equal(secondConfig.source, 'project');
    assert.deepEqual(secondConfig.excludes, ['target/']);
  });

  test('a real project without a project file is CONFIG_MISSING until tug init', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'missing-project-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'missing-config-'));
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { node: { ssh: 'u@h' } },
    }));

    assert.throws(
      () => loadConfig(workspace, { configDir }),
      (error) => error.code === 'config-missing' && /tug init/.test(error.details?.hint ?? ''),
    );
    const documents = loadConfigDocuments(workspace, { configDir });
    assert.equal(documents.configMissing, true);
    assert.equal(documents.project.name, path.basename(workspace).toLowerCase());
    assert.deepEqual(Object.keys(documents.hosts.hosts), ['node']);

    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    const config = loadConfig(workspace, { configDir });
    assert.equal(config.source, 'project');
    assert.match(config.name, /^[a-z0-9._-]+-[0-9a-f]{10}$/);
  });

  test('checkout scope gives two checkouts distinct workspace identities', () => {
    const first = path.join(tmp, 'same-name', 'a', 'project');
    const second = path.join(tmp, 'same-name', 'b', 'project');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    const configDir = fs.mkdtempSync(path.join(tmp, 'same-name-config-'));

    initProjectConfig(first, { alias: 'node', ssh: 'u@h', name: 'project', scope: 'checkout', configDir });
    initProjectConfig(second, { alias: 'node', ssh: 'u@h', name: 'project', scope: 'checkout', configDir });
    const left = loadConfig(first, { configDir });
    const right = loadConfig(second, { configDir });
    assert.equal(left.label, 'project');
    assert.equal(right.label, 'project');
    assert.notEqual(left.name, right.name);
    assert.notEqual(left.hosts.node.root, right.hosts.node.root);
  });

  test('saving a project-less editor creates checkout scope per checkout', () => {
    const remote = 'https://example.invalid/team/shared.git';
    const first = path.join(tmp, 'scoped', 'first');
    const second = path.join(tmp, 'scoped', 'second');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    for (const checkout of [first, second]) {
      execFileSync('git', ['init', '-q', checkout]);
      execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', remote]);
    }
    const configDir = fs.mkdtempSync(path.join(tmp, 'scoped-config-'));
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { node: { ssh: 'u@h' } },
    }));

    const documents = loadConfigDocuments(first, { configDir });
    assert.equal(documents.configMissing, true);
    const saved = saveConfigDocuments(first, documents.hosts, documents.project, { configDir });
    assert.equal(saved.project.scope, 'checkout');

    const left = loadConfig(first, { configDir });
    const right = loadConfig(second, { configDir });
    assert.equal(left.label, 'first');
    assert.equal(right.label, 'second');
    assert.notEqual(left.name, right.name);
    assert.notEqual(left.hosts.node.root, right.hosts.node.root);
  });

  test('a real project without a project file does not borrow the default', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'missing-vs-default-'));
    const defaultProject = fs.mkdtempSync(path.join(tmp, 'missing-default-project-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'missing-default-config-'));
    initProjectConfig(defaultProject, { alias: 'node', ssh: 'u@h', name: 'default-project', configDir });
    saveDefaults(defaultProject, { configDir });

    assert.throws(
      () => loadSessionConfig(workspace, { configDir }),
      (error) => error.code === 'config-missing' && /tug init/.test(error.details?.hint ?? ''),
    );
  });

  test('an implicit project uses every registry host', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'implicit-all-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'implicit-all-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'implicit-all-config-'));
    initProjectConfig(first, { alias: 'mob', ssh: 'u@mob', name: 'first', configDir });
    initProjectConfig(second, { alias: 'work', ssh: 'u@work', name: 'second', configDir });

    assert.deepEqual(aliasesOf(first, configDir), ['mob', 'work']);
    assert.deepEqual(aliasesOf(second, configDir), ['mob', 'work']);
  });

  test('init keeps an implicit project implicit and extends an explicit allowlist', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'init-allowlist-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-allowlist-config-'));
    initProjectConfig(workspace, { alias: 'mob', ssh: 'u@mob', configDir });
    const implicit = initProjectConfig(workspace, { alias: 'work', ssh: 'u@work', configDir });
    assert.equal(implicit.project.hosts, undefined);

    saveConfigDocuments(workspace, implicit.hosts, projectDraft({ hosts: ['mob'] }), { configDir });
    const explicit = initProjectConfig(workspace, { alias: 'work', ssh: 'u@work', configDir });
    assert.deepEqual(explicit.project.hosts, ['mob', 'work']);
    assert.deepEqual(aliasesOf(workspace, configDir), ['mob', 'work']);
  });

  test('an explicit hosts allowlist restricts the registry', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'allowlist-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'allowlist-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'allowlist-config-'));
    initProjectConfig(first, { alias: 'mob', ssh: 'u@mob', name: 'first', configDir });
    const documents = initProjectConfig(second, {
      alias: 'work',
      ssh: 'u@work',
      name: 'second',
      configDir,
    });
    saveConfigDocuments(second, documents.hosts, projectDraft({
      name: 'second',
      hosts: ['mob'],
    }), { configDir });

    assert.deepEqual(aliasesOf(second, configDir), ['mob']);
    assert.deepEqual(aliasesOf(first, configDir), ['mob', 'work']);
  });

  test('requires filters hosts by every tag', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'requires-workspace-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'requires-config-'));
    initProjectConfig(workspace, { alias: 'gpu', ssh: 'u@gpu', tags: ['linux', 'gpu'], configDir });
    const documents = initProjectConfig(workspace, { alias: 'cpu', ssh: 'u@cpu', tags: ['linux'], configDir });
    assert.deepEqual(aliasesOf(workspace, configDir), ['cpu', 'gpu']);

    const linuxOnly = saveConfigDocuments(workspace, documents.hosts, projectDraft({
      name: 'linux-only',
      requires: ['linux'],
    }), { configDir });
    assert.deepEqual(aliasesOf(workspace, configDir), ['cpu', 'gpu']);

    saveConfigDocuments(workspace, linuxOnly.hosts, projectDraft({
      name: 'linux-gpu',
      requires: ['linux', 'gpu'],
    }), { configDir });
    assert.deepEqual(aliasesOf(workspace, configDir), ['gpu']);
  });

  test('a selected host must satisfy requires', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'requires-selected-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'requires-selected-config-'));
    initProjectConfig(workspace, { alias: 'linux', ssh: 'u@linux', tags: ['linux'], configDir });
    const documents = initProjectConfig(workspace, {
      alias: 'gpu',
      ssh: 'u@gpu',
      tags: ['gpu'],
      configDir,
    });

    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({
        hosts: ['linux', 'gpu'],
        requires: ['linux'],
      }), { configDir }),
      /do not satisfy project\.requires: gpu lacks linux/,
    );
  });

  test('an empty or duplicate allowlist is rejected', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'invalid-allowlist-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'invalid-allowlist-config-'));
    initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', configDir });
    const documents = loadConfigDocuments(workspace, { configDir });

    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({ hosts: [] }), { configDir }),
      /project\.hosts is an empty allowlist/,
    );
    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({ hosts: ['mob', 'mob'] }), { configDir }),
      /project\.hosts contains duplicate/,
    );
    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({
        requires: ['linux', 'linux'],
      }), { configDir }),
      /project\.requires contains duplicate/,
    );
  });

  test('an empty allowlist is repairable in the editor but refused when loading', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'repair-allowlist-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'repair-allowlist-config-'));
    const documents = initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', configDir });
    fs.writeFileSync(documents.projectFile, JSON.stringify({
      ...documents.project,
      hosts: [],
    }, null, 2));

    const editable = loadConfigDocuments(workspace, { configDir });
    assert.deepEqual(editable.project.hosts, []);
    assert.throws(() => loadConfig(workspace, { configDir }), /empty allowlist/);

    const repaired = saveConfigDocuments(workspace, editable.hosts, {
      ...editable.project,
      hosts: undefined,
    }, { configDir });
    assert.equal(repaired.project.hosts, undefined);
    assert.deepEqual(aliasesOf(workspace, configDir), ['mob']);
  });

  test('no host satisfying requires is a configuration error', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'requires-none-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'requires-none-config-'));
    initProjectConfig(workspace, { alias: 'cpu', ssh: 'u@cpu', tags: ['linux'], configDir });
    const documents = loadConfigDocuments(workspace, { configDir });

    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({
        requires: ['gpu'],
      }), { configDir }),
      /no configured host satisfies requires: gpu/,
    );
  });

  test('a replica root must target a selected host', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'root-selected-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'root-selected-config-'));
    initProjectConfig(workspace, { alias: 'linux', ssh: 'u@linux', tags: ['linux'], configDir });
    const documents = initProjectConfig(workspace, {
      alias: 'gpu',
      ssh: 'u@gpu',
      tags: ['gpu'],
      configDir,
    });

    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({
        requires: ['linux'],
        roots: { gpu: '/srv/gpu' },
      }), { configDir }),
      /roots for unselected host/,
    );
    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, projectDraft({
        hosts: ['linux'],
        roots: { gpu: '/srv/gpu' },
      }), { configDir }),
      /roots for unselected host/,
    );
  });

  test('rejects a project that selects an undefined host', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'missing-host-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'missing-host-config-'));
    assert.throws(
      () => saveConfigDocuments(workspace, {
        version: 1,
        hosts: { other: { ssh: 'u@h' } },
      }, {
        version: 1,
        name: 'proj',
        hosts: ['nope'],
        roots: {},
        excludes: [],
        env: {},
        shell: 'bash',
      }, { configDir }),
      /unknown host alias/,
    );
  });

  test('init ignores a stray legacy file and creates a split project', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'legacy-init-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'legacy-init-config-'));
    fs.writeFileSync(path.join(workspace, 'tug.json'), JSON.stringify({
      name: 'legacy',
      hosts: { old: { ssh: 'u@old', root: '/srv/old' } },
      excludes: ['secret/'],
      env: { TOKEN: 'token' },
      shell: 'zsh',
    }));

    assert.throws(
      () => loadConfig(workspace, { configDir }),
      (error) => error.code === 'config-legacy'
        && /tug\.json/.test(error.message)
        && /tug init --host old/.test(error.details?.hint ?? '')
        && /--ssh u@old/.test(error.details?.hint ?? '')
        && /--root \/srv\/old/.test(error.details?.hint ?? ''),
    );

    initProjectConfig(workspace, { alias: 'new', ssh: 'u@new', configDir });
    const created = loadConfig(workspace, { configDir });
    assert.equal(created.source, 'project');
    assert.equal(created.name, defaultWorkspaceName(workspace));
    assert.deepEqual(Object.keys(created.hosts), ['new']);
    assert.deepEqual(created.excludes, []);
    assert.deepEqual(created.env, {});
    assert.equal(created.shell, 'bash');
    assert.equal(fs.existsSync(path.join(workspace, 'tug.json')), true, 'the legacy file is not rewritten');
  });

  test('host operation allowances are parsed, enforced and round-tripped', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'allow-ops-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'allow-ops-config-'));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { scratch: { ssh: 'u@h', allow: ['scratch'] } },
    }));
    const config = loadConfig(workspace, { configDir });
    assert.deepEqual(config.hosts.scratch.allow, ['scratch']);
    assert.equal(selectHost(config, { operation: 'scratch' }).alias, 'scratch');
    assert.throws(
      () => selectHost(config, { operation: 'workspace' }),
      /not allowed|no configured host matches/,
    );
    const documents = loadConfigDocuments(workspace, { configDir });
    assert.deepEqual(documents.hosts.hosts.scratch.allow, ['scratch']);
  });

  test('invalid host operation allowances are refused', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'bad-allow-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'bad-allow-config-'));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { node: { ssh: 'u@h', allow: ['everything'] } },
    }));
    assert.throws(() => loadConfig(workspace, { configDir }), /allow entries must be one of/);
  });

  test('host tags round-trip through the split documents', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'tags-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'tags-config-'));
    const documents = initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'tagged',
      tags: ['linux', 'gpu'],
      configDir,
    });
    assert.deepEqual(documents.hosts.hosts.mob.tags, ['linux', 'gpu']);
    assert.deepEqual(loadConfig(workspace, { configDir }).hosts.mob.tags, ['linux', 'gpu']);

    const editable = loadConfigDocuments(workspace, { configDir });
    saveConfigDocuments(workspace, editable.hosts, editable.project, { configDir });
    assert.deepEqual(loadConfig(workspace, { configDir }).hosts.mob.tags, ['linux', 'gpu']);
  });

  test('rejects invalid host tags', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'bad-tag-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'bad-tag-config-'));
    assert.throws(
      () => initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', tags: ['Bad Tag'], configDir }),
      /host tag/,
    );
  });

  test('fleet.json is refused with the same actionable hint', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'legacy-fleet-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'legacy-fleet-config-'));
    fs.writeFileSync(path.join(workspace, 'fleet.json'), JSON.stringify({
      name: 'legacy-tags',
      hosts: { old: { ssh: 'u@h', tags: ['legacy'] } },
    }));
    assert.throws(
      () => loadConfig(workspace, { configDir }),
      (error) => error.code === 'config-legacy'
        && /fleet\.json/.test(error.message)
        && /tug init --host old/.test(error.details?.hint ?? ''),
    );
  });

  test('init selects an existing host without rebinding it', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'select-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'select-second-'));
    const third = fs.mkdtempSync(path.join(tmp, 'select-third-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'select-config-'));
    initProjectConfig(first, { alias: 'mob', ssh: 'u@h', name: 'first', configDir });

    const documents = initProjectConfig(second, { alias: 'mob', ssh: 'u@h', name: 'second', configDir });
    // A new project does not pin machines; it uses the global registry.
    assert.equal(documents.project.hosts, undefined);
    assert.equal(loadConfig(second, { configDir }).hosts.mob.transport.ssh, 'u@h');
    assert.throws(
      () => initProjectConfig(third, { alias: 'mob', ssh: 'u@other', configDir }),
      /different SSH target/,
    );
    const forced = initProjectConfig(third, { alias: 'mob', ssh: 'u@other', configDir, force: true });
    assert.equal(forced.hosts.hosts.mob.ssh, 'u@other');
  });

  test('init refuses the reserved managed-legacy suffix', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'reserved-name-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'reserved-name-config-'));
    assert.throws(
      () => initProjectConfig(workspace, {
        alias: 'mob',
        ssh: 'u@h',
        name: 'proj.managed-legacy',
        configDir,
      }),
      (error) => error.code === 'config-invalid' && /managed-legacy/.test(error.message),
    );
  });

  test('init refuses to change an existing project identity without --force', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'identity-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'identity-config-'));
    initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'first',
      scope: 'checkout',
      configDir,
    });

    // Adding and selecting hosts keeps working without --force.
    initProjectConfig(workspace, { alias: 'gpu', ssh: 'u@gpu', configDir });
    assert.equal(loadConfigDocuments(workspace, { configDir }).project.name, 'first');
    assert.deepEqual(loadHostRegistry(path.join(configDir, 'hosts.json')).hosts.gpu.ssh, 'u@gpu');

    assert.throws(
      () => initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', name: 'second', configDir }),
      (error) => error.code === 'config-invalid' && /--force/.test(error.details?.hint ?? ''),
    );
    assert.throws(
      () => initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', scope: 'name', configDir }),
      (error) => error.code === 'config-invalid' && /--force/.test(error.details?.hint ?? ''),
    );

    const forced = initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'second',
      scope: 'name',
      configDir,
      force: true,
    });
    assert.equal(forced.project.name, 'second');
    assert.equal(forced.project.scope, 'name');
    // Repeating the now-recorded identity needs no force.
    initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'second',
      scope: 'name',
      configDir,
    });
  });

  test('save rejects an invalid exclude instead of writing a broken project', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'invalid-exclude-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'invalid-exclude-config-'));
    initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', configDir });
    const documents = loadConfigDocuments(workspace, { configDir });
    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, {
        ...documents.project,
        excludes: ['../secret'],
      }, { configDir }),
      /must not contain/,
    );
  });

  test('save rejects a stale revision and accepts a fresh one', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'revision-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'revision-config-'));
    initProjectConfig(workspace, { alias: 'mob', ssh: 'u@h', configDir });
    const documents = loadConfigDocuments(workspace, { configDir });

    const hostsFile = path.join(configDir, 'hosts.json');
    const changed = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
    changed.hosts.other = { ssh: 'u@other' };
    fs.writeFileSync(hostsFile, JSON.stringify(changed, null, 2));

    assert.throws(
      () => saveConfigDocuments(workspace, documents.hosts, documents.project, {
        configDir,
        expectedRevision: documents.revision,
      }),
      /changed since it was loaded/,
    );

    const fresh = loadConfigDocuments(workspace, { configDir });
    const saved = saveConfigDocuments(workspace, fresh.hosts, {
      ...fresh.project,
      excludes: ['target/'],
    }, { configDir, expectedRevision: fresh.revision });
    assert.equal(saved.project.excludes[0], 'target/');
  });

  test('a split revision covers the project file', () => {
    const { directory, configDir, paths } = writeSplit({ name: 'revision' });
    const documents = loadConfigDocuments(directory, { configDir });
    const changed = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    changed.excludes = ['changed/'];
    writeJson(paths.projectFile, changed);
    assert.throws(
      () => saveConfigDocuments(directory, documents.hosts, documents.project, {
        configDir,
        expectedRevision: documents.revision,
      }),
      /changed since it was loaded/,
    );
  });

  test('save refuses to delete a host another project selects explicitly', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'shared-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'shared-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'shared-config-'));
    const firstDocuments = initProjectConfig(first, { alias: 'mob', ssh: 'u@h', name: 'first', configDir });
    saveConfigDocuments(first, firstDocuments.hosts, {
      ...firstDocuments.project,
      hosts: ['mob'],
    }, { configDir });
    const secondDocuments = initProjectConfig(second, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'second',
      configDir,
    });

    assert.throws(
      () => saveConfigDocuments(second, {
        version: 1,
        hosts: { other: { ssh: 'u@h' } },
      }, {
        ...secondDocuments.project,
        hosts: ['other'],
      }, { configDir }),
      /still referenced by another project/,
    );
  });

  test('save refuses to delete a host another project uses as a replica root', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'root-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'root-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'root-config-'));
    const firstDocuments = initProjectConfig(first, { alias: 'mob', ssh: 'u@h', name: 'first', configDir });
    saveConfigDocuments(first, firstDocuments.hosts, {
      ...firstDocuments.project,
      roots: { mob: '/srv/first' },
    }, { configDir });
    const secondDocuments = initProjectConfig(second, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'second',
      configDir,
    });

    assert.throws(
      () => saveConfigDocuments(second, {
        version: 1,
        hosts: { other: { ssh: 'u@h' } },
      }, {
        ...secondDocuments.project,
        hosts: ['other'],
      }, { configDir }),
      /still referenced by another project/,
    );
  });

  test('an implicit project follows host removal from the global registry', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'implicit-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'implicit-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'implicit-config-'));
    initProjectConfig(first, { alias: 'mob', ssh: 'u@mob', name: 'first', configDir });
    initProjectConfig(second, { alias: 'work', ssh: 'u@work', name: 'second', configDir });

    assert.deepEqual(Object.keys(loadConfig(first, { configDir }).hosts).sort(), ['mob', 'work']);

    const documents = loadConfigDocuments(second, { configDir });
    saveConfigDocuments(second, {
      version: 1,
      hosts: { work: { ssh: 'u@work' } },
    }, documents.project, { configDir });

    assert.deepEqual(Object.keys(loadConfig(first, { configDir }).hosts), ['work']);
  });

  test('a project-less editor view keeps the shared host registry', () => {
    const first = fs.mkdtempSync(path.join(tmp, 'editor-first-'));
    const second = fs.mkdtempSync(path.join(tmp, 'editor-second-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'editor-config-'));
    initProjectConfig(first, { alias: 'mob', ssh: 'u@h', name: 'first', configDir });

    const documents = loadConfigDocuments(second, { configDir });
    assert.equal(documents.configMissing, true);
    assert.deepEqual(Object.keys(documents.hosts.hosts), ['mob']);
    assert.equal(documents.project.hosts, undefined);

    // Saving the first-run form creates project b and must not drop the host registry that
    // project a uses implicitly.
    const saved = saveConfigDocuments(second, documents.hosts, {
      ...documents.project,
      hosts: ['mob'],
    }, { configDir });
    assert.equal(saved.configMissing, false);
    assert.deepEqual(Object.keys(loadConfig(first, { configDir }).hosts), ['mob']);
    assert.deepEqual(Object.keys(loadConfig(second, { configDir }).hosts), ['mob']);
  });

  test('an editor view still shows a project whose registry is missing', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'editor-missing-registry-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'editor-missing-registry-config-'));
    const documents = initProjectConfig(workspace, {
      alias: 'mob',
      ssh: 'u@h',
      name: 'kept',
      configDir,
    });
    fs.rmSync(documents.hostsFile);

    const editable = loadConfigDocuments(workspace, { configDir });
    assert.equal(editable.project.name, 'kept');
    assert.equal(editable.project.hosts, undefined);
    assert.deepEqual(editable.hosts.hosts, {});
  });

  test('a stray legacy file is ignored once a split project exists', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'editor-legacy-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'editor-legacy-config-'));
    initProjectConfig(workspace, { alias: 'new', ssh: 'u@h', name: 'kept', configDir });
    fs.writeFileSync(path.join(workspace, 'tug.json'), JSON.stringify({
      name: 'legacy',
      hosts: { old: { ssh: 'u@h' } },
    }));

    const documents = loadConfigDocuments(workspace, { configDir });
    assert.equal(documents.project.name, 'kept');
    assert.deepEqual(Object.keys(documents.hosts.hosts), ['new']);
    assert.equal(loadConfig(workspace, { configDir }).name, 'kept');
  });

  test('documents default cleanly and round-trip through save', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'docs-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'docs-config-'));
    const empty = loadConfigDocuments(workspace, { configDir });
    assert.equal(empty.configMissing, true);
    assert.equal(empty.project.hosts, undefined);
    assert.equal(empty.hosts.hosts && Object.keys(empty.hosts.hosts).length, 0);

    const saved = saveConfigDocuments(workspace, {
      version: 1,
      hosts: { build: { ssh: 'u@h' } },
    }, {
      ...empty.project,
      hosts: ['build'],
      excludes: ['.direnv/'],
    }, { configDir });
    assert.equal(saved.project.hosts[0], 'build');
    assert.equal(saved.project.scope, 'checkout');
    const loaded = loadConfig(workspace, { configDir });
    assert.equal(loaded.hosts.build.root, '~/.cache/tug/' + loaded.name);
  });
});

describe('projectless default workspace', () => {
  test('falls back only for OpenChamber chat directories, never for a real project', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'defaults-'));
    const project = fs.mkdtempSync(path.join(tmp, 'default-project-'));
    initProjectConfig(project, { alias: 'mob', ssh: 'u@h', name: 'default-project', configDir });
    const chat = path.join(tmp, '.config', 'openchamber', 'chats', 'session-1');
    fs.mkdirSync(chat, { recursive: true });
    const unconfigured = fs.mkdtempSync(path.join(tmp, 'unconfigured-'));

    assert.equal(isOpenChamberInternalDirectory(chat), true);
    assert.equal(isOpenChamberInternalDirectory(project), false);
    assert.throws(() => loadSessionConfig(chat, { configDir }), (error) => error.code === 'config-missing');
    assert.throws(
      () => loadSessionConfig(unconfigured, { configDir }),
      (error) => error.code === 'config-missing' && /tug init/.test(error.details?.hint ?? ''),
    );

    const saved = saveDefaults(project, { configDir });
    assert.equal(saved.directory, fs.realpathSync(project));
    assert.equal(loadDefaults({ configDir }).directory, fs.realpathSync(project));
    const resolved = loadSessionConfig(chat, { configDir });
    assert.equal(resolved.fallback, true);
    assert.equal(resolved.config.name, 'default-project');
    assert.equal(loadHostsOnlyConfig(chat, { configDir }).hosts.mob.transport.ssh, 'u@h');
    assert.throws(() => loadSessionConfig(unconfigured, { configDir }), (error) => error.code === 'config-missing');

    saveDefaults(null, { configDir });
    assert.throws(() => loadSessionConfig(chat, { configDir }), /no default workspace/);
  });

  test('rejects a default that is not an existing directory', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'defaults-invalid-'));
    assert.throws(() => saveDefaults(path.join(tmp, 'missing-directory'), { configDir }), /does not exist/);
  });
});

describe('exclude semantics (SYNC-35…SYNC-38)', () => {
  test('name/ matches a directory at any depth and its contents', () => {
    const matcher = compileExcludes(['target/']);
    assert.equal(matcher.matches('target', true), true);
    assert.equal(matcher.matches('a/target', true), true);
    assert.equal(matcher.matches('a/target/file', false), true);
    assert.equal(matcher.matches('target.txt', false), false);
    assert.equal(matcher.matches('target', false), false);
  });

  test('/dist is anchored', () => {
    const matcher = compileExcludes(['/dist']);
    assert.equal(matcher.matches('dist', true), true);
    assert.equal(matcher.matches('dist/app.bin', false), true);
    assert.equal(matcher.matches('pkg/dist', true), false);
  });

  test('*.log matches basenames at any depth', () => {
    const matcher = compileExcludes(['*.log']);
    assert.equal(matcher.matches('a/b.log', false), true);
    assert.equal(matcher.matches('b.log', false), true);
    assert.equal(matcher.matches('a/blog', false), false);
    assert.equal(matcher.matches('logs.log/x', false), true);
  });

  test('dir/** matches the subtree', () => {
    const matcher = compileExcludes(['build/**']);
    assert.equal(matcher.matches('build/a/b', false), true);
    assert.equal(matcher.matches('build', true), false);
    assert.equal(matcher.matches('pkg/build/a', false), true);
  });

  test('**/tmp/ matches at any depth', () => {
    const matcher = compileExcludes(['**/tmp/']);
    assert.equal(matcher.matches('a/b/tmp', true), true);
    assert.equal(matcher.matches('a/b/tmp/x', false), true);
    assert.equal(matcher.matches("tmp", true), true);
  });
});

describe('host policy and checkout identity', () => {
  test('an explicit empty allowlist denies every operation', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'allow-empty-'));
    fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
      version: 1,
      hosts: { node: { ssh: 'u@h', allow: [] } },
    }));
    const config = loadHostsOnlyConfig(tmp, { configDir });
    assert.deepEqual(config.hosts.node.allow, []);
    assert.throws(() => selectHost(config, { host: 'node', operation: 'workspace' }), /not allowed/);
    assert.throws(() => selectHost(config, { host: 'node', operation: 'scratch' }), /not allowed/);
    assert.equal(selectHost(config, { host: 'node' }).alias, 'node');
  });

  test('init keeps an existing allowlist when tags or a target change', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'allow-init-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'allow-init-config-'));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    const hostsFile = path.join(configDir, 'hosts.json');
    const hosts = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
    hosts.hosts.node.allow = ['scratch'];
    fs.writeFileSync(hostsFile, JSON.stringify(hosts));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', tags: ['linux'], configDir });
    const saved = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
    assert.deepEqual(saved.hosts.node.allow, ['scratch']);
    assert.deepEqual(saved.hosts.node.tags, ['linux']);
  });

  test('init over an existing host registry keeps the old checkout identity without default excludes', () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'checkout-init-config-'));
    const other = fs.mkdtempSync(path.join(tmp, 'checkout-init-other-'));
    initProjectConfig(other, { alias: 'node', ssh: 'u@h', configDir });
    const workspace = fs.mkdtempSync(path.join(tmp, 'checkout-init-'));
    const documents = initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    assert.equal(documents.project.scope, 'checkout');
    assert.deepEqual(documents.project.excludes, []);
    const paths = configPaths(workspace, { configDir });
    const base = defaultWorkspaceName(paths.workspaceRoot).slice(0, 48);
    const digest = crypto.createHash('sha256')
      .update(`${paths.projectId}\0${path.resolve(paths.workspaceRoot)}`)
      .digest('hex').slice(0, 10);
    const loaded = loadConfig(workspace, { configDir });
    assert.equal(loaded.source, 'project');
    assert.equal(loaded.name, `${base}-${digest}`);
  });

  test('a fresh init without hosts keeps the plain default scope and no excludes', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'fresh-init-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'fresh-init-config-'));
    const documents = initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', configDir });
    assert.equal(documents.project.scope, undefined);
    assert.deepEqual(documents.project.excludes, []);
    const loaded = loadConfig(workspace, { configDir });
    assert.equal(loaded.name, defaultWorkspaceName(workspace));
    const matcher = compileExcludes(loaded.excludes);
    assert.equal(matcher.matches('results.ts', false), false);
    assert.equal(matcher.matches('result_parser.go', false), false);
    assert.equal(matcher.matches('app/results/page.tsx', false), false);
  });

  test('checkout scope reproduces the old derived workspace name', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'checkout-name-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'checkout-name-config-'));
    initProjectConfig(workspace, { alias: 'node', ssh: 'u@h', scope: 'checkout', configDir });
    const paths = configPaths(workspace, { configDir });
    const base = defaultWorkspaceName(paths.workspaceRoot).slice(0, 48);
    const digest = crypto.createHash('sha256')
      .update(`${paths.projectId}\0${path.resolve(paths.workspaceRoot)}`)
      .digest('hex').slice(0, 10);
    assert.equal(loadConfig(workspace, { configDir }).name, `${base}-${digest}`);
  });

  test('a checkout-scoped root is a base, never a shared exact root', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'checkout-root-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'checkout-root-config-'));
    initProjectConfig(workspace, {
      alias: 'node',
      ssh: 'u@h',
      root: '/srv/tug',
      scope: 'checkout',
      configDir,
    });
    const loaded = loadConfig(workspace, { configDir });
    assert.equal(loaded.hosts.node.root, `/srv/tug/${loaded.name}`);
  });

  test('a split project follows the shared allowlist', () => {
    const { directory, configDir } = writeSplit({ name: 'allow', hosts: ['node'] }, {
      node: { ssh: 'u@h', allow: ['scratch'] },
    });
    const config = loadConfig(directory, { configDir });
    assert.deepEqual(config.hosts.node.allow, ['scratch']);
    assert.throws(() => selectHost(config, { host: 'node', operation: 'workspace' }), /not allowed/);
    assert.equal(selectHost(config, { host: 'node', operation: 'scratch' }).alias, 'node');
  });

  test('an explicit name scope survives a save', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'name-scope-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'name-scope-config-'));
    const saved = saveConfigDocuments(workspace, {
      version: 1,
      hosts: { node: { ssh: 'u@h' } },
    }, {
      ...projectDraft({ name: 'shared', scope: 'name' }),
      hosts: ['node'],
    }, { configDir });
    assert.equal(saved.project.scope, 'name');
    assert.equal(loadConfig(workspace, { configDir }).name, 'shared');
  });
});

describe('host replica pool policy (HOST-12)', () => {
  test('registry hosts default to 4 replicas and 168 idle hours', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'pool-defaults-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'pool-defaults-config-'));
    writeJson(path.join(configDir, 'hosts.json'), {
      version: 1,
      hosts: { node: { ssh: 'u@h' } },
    });
    const registry = loadHostsOnlyConfig(workspace, { configDir });
    assert.equal(registry.hosts.node.maxReplicas, 4);
    assert.equal(registry.hosts.node.replicaIdleHours, 168);
  });

  test('accepts the cap values for both keys', () => {
    const { directory, configDir } = writeSplit({ name: 'pool-caps' }, {
      node: { ssh: 'u@h', maxReplicas: 16, replicaIdleHours: 8760 },
    });
    const config = loadConfig(directory, { configDir });
    assert.equal(config.hosts.node.maxReplicas, 16);
    assert.equal(config.hosts.node.replicaIdleHours, 8760);
  });

  test('rejects out-of-range, zero, float and string values', () => {
    for (const value of [17, 0, -1, 4.5, '4']) {
      const { directory, configDir } = writeSplit({ name: 'pool-bad' }, {
        node: { ssh: 'u@h', maxReplicas: value },
      });
      assert.throws(() => loadConfig(directory, { configDir }), /maxReplicas must be an integer between 1 and 16/);
    }
    for (const value of [8761, 0, -1, 1.5, '168']) {
      const { directory, configDir } = writeSplit({ name: 'pool-bad-idle' }, {
        node: { ssh: 'u@h', replicaIdleHours: value },
      });
      assert.throws(() => loadConfig(directory, { configDir }), /replicaIdleHours must be an integer between 1 and 8760/);
    }
  });

  test('a saved registry keeps a non-default policy', () => {
    const workspace = fs.mkdtempSync(path.join(tmp, 'pool-save-'));
    const configDir = fs.mkdtempSync(path.join(tmp, 'pool-save-config-'));
    const saved = saveConfigDocuments(workspace, {
      version: 1,
      hosts: { node: { ssh: 'u@h', maxReplicas: 12, replicaIdleHours: 72 } },
    }, {
      ...projectDraft({ name: 'pool-save' }),
      hosts: ['node'],
    }, { configDir });
    assert.equal(saved.hosts.hosts.node.maxReplicas, 12);
    assert.equal(saved.hosts.hosts.node.replicaIdleHours, 72);
    const reloaded = loadConfig(workspace, { configDir });
    assert.equal(reloaded.hosts.node.maxReplicas, 12);
    assert.equal(reloaded.hosts.node.replicaIdleHours, 72);
  });
});

function gitRepository(remote) {
  const root = fs.mkdtempSync(path.join(tmp, 'init-repo-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
  return root;
}

function registryFor(configDir, hosts = { node: { ssh: 'u@h' } }) {
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({ version: 1, hosts }));
}

function projectFileOf(workspace, configDir) {
  return configPaths(workspace, { configDir }).projectFile;
}

function subtreeIdentity(remote, subpath) {
  return crypto
    .createHash('sha256')
    .update(`${remote.trim().replace(/\.git$/, '')}\0${subpath}`)
    .digest('hex')
    .slice(0, 32);
}

function bindingPathOf(configDir, directory) {
  const digest = crypto.createHash('sha256').update(fs.realpathSync(directory)).digest('hex');
  return path.join(configDir, 'bindings', digest);
}

function gitRepositoryWithoutRemote() {
  const root = fs.mkdtempSync(path.join(tmp, 'init-no-remote-'));
  execFileSync('git', ['init', '-q', root]);
  return root;
}

function rawProject(directory, configDir, overrides) {
  const paths = configPaths(directory, { configDir });
  const value = {
    version: 1,
    name: 'raw-project',
    scope: 'checkout',
    roots: {},
    excludes: [],
    env: {},
    shell: 'bash',
    ...overrides,
  };
  writeJson(paths.projectFile, value);
  return { paths, value };
}

describe('project subtree sources (PROJ-15…PROJ-20)', () => {
  test('a subtree project roots the workspace, excludes and only prefixes at the subtree', async () => {
    const remote = 'https://example.invalid/team/subtree.git';
    const repo = gitRepository(remote);
    const api = path.join(repo, 'services', 'api');
    fs.mkdirSync(path.join(api, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services', 'web'), { recursive: true });
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-config-'));
    registryFor(configDir);

    const created = await createProjectFromRegistry(repo, {
      configDir,
      subtree: 'services/api',
      excludes: ['target/'],
      only: ['/src'],
    });
    const expected = subtreeIdentity(remote, 'services/api');
    assert.equal(created.created, true);
    assert.equal(created.projectId, expected);
    assert.equal(created.projectFile, path.join(configDir, 'workspaces', `${expected}.json`));
    assert.equal(created.workspaceRoot, fs.realpathSync(api));
    assert.equal(created.config.dir, fs.realpathSync(api));
    assert.equal(created.config.subtree, 'services/api');
    assert.equal(created.config.projectId, expected);
    assert.match(created.config.name, /^api-[0-9a-f]{10}$/);
    assert.deepEqual(created.project.source, { kind: 'subtree', path: 'services/api' });
    assert.deepEqual(created.config.excludes, ['target/']);
    assert.deepEqual(created.config.only, ['/src']);

    const loaded = loadConfig(path.join(api, 'src'), { configDir });
    assert.equal(loaded.projectId, expected);
    assert.equal(loaded.file, created.projectFile);
    assert.equal(loaded.dir, fs.realpathSync(api));
    assert.equal(loaded.subtree, 'services/api');
    assert.deepEqual(loaded.excludes, ['target/']);
    assert.deepEqual(loaded.only, ['/src']);
    assert.notEqual(configPaths(path.join(repo, 'services', 'web'), { configDir }).projectId, expected);
    assert.notEqual(configPaths(repo, { configDir }).projectId, expected);
  });

  test('the subtree identity hashes the normalized remote and the canonical POSIX subpath', async () => {
    const remote = 'git@example.invalid:team/資料.git';
    const repo = gitRepository(remote);
    fs.mkdirSync(path.join(repo, '資料', 'ログ'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'bundle.git'), { recursive: true });
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-unicode-config-'));
    registryFor(configDir);

    const unicode = await createProjectFromRegistry(repo, {
      configDir,
      subtree: '資料/ログ',
      excludes: [],
    });
    assert.equal(unicode.projectId, subtreeIdentity(remote, '資料/ログ'));
    const literalGit = await createProjectFromRegistry(repo, {
      configDir,
      subtree: 'bundle.git',
      excludes: [],
    });
    assert.equal(literalGit.projectId, subtreeIdentity(remote, 'bundle.git'));
    assert.notEqual(literalGit.projectId, subtreeIdentity(remote, 'bundle'));

    const noRemote = gitRepositoryWithoutRemote();
    const nested = path.join(noRemote, 'nested');
    fs.mkdirSync(nested);
    const plain = await createProjectFromRegistry(noRemote, {
      configDir,
      subtree: 'nested',
      excludes: [],
    });
    assert.equal(
      plain.projectId,
      crypto.createHash('sha256').update(fs.realpathSync(nested)).digest('hex').slice(0, 32),
    );

    // Without git there is no upward search: the exact directory is the only project.
    const exact = fs.mkdtempSync(path.join(tmp, 'subtree-exact-'));
    fs.mkdirSync(path.join(exact, 'child'));
    const exactProject = await createProjectFromRegistry(exact, { configDir, excludes: [] });
    assert.equal(
      exactProject.projectId,
      crypto.createHash('sha256').update(fs.realpathSync(exact)).digest('hex').slice(0, 32),
    );
    assert.equal(loadConfig(exact, { configDir }).projectId, exactProject.projectId);
    assert.throws(
      () => loadConfig(path.join(exact, 'child'), { configDir }),
      (error) => error.code === 'config-missing',
    );
  });

  test('the nearest project file wins from a directory up to the repository root', async () => {
    const remote = 'https://example.invalid/team/search.git';
    const repo = gitRepository(remote);
    const api = path.join(repo, 'services', 'api');
    const deep = path.join(api, 'src');
    fs.mkdirSync(path.join(deep, 'nested'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services', 'web'), { recursive: true });
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-search-config-'));
    registryFor(configDir);

    const root = await createProjectFromRegistry(repo, { configDir, excludes: [] });
    const apiProject = await createProjectFromRegistry(repo, { configDir, subtree: 'services/api', excludes: [] });
    const deepProject = await createProjectFromRegistry(repo, { configDir, subtree: 'services/api/src', excludes: [] });

    assert.equal(loadConfig(repo, { configDir }).projectId, root.projectId);
    assert.equal(loadConfig(api, { configDir }).projectId, apiProject.projectId);
    assert.equal(loadConfig(deep, { configDir }).projectId, deepProject.projectId);
    assert.equal(loadConfig(path.join(deep, 'nested'), { configDir }).projectId, deepProject.projectId);
    assert.equal(loadConfig(path.join(repo, 'services', 'web'), { configDir }).projectId, root.projectId);

    const emptyRepo = gitRepository('https://example.invalid/team/empty.git');
    fs.mkdirSync(path.join(emptyRepo, 'child'));
    const paths = configPaths(path.join(emptyRepo, 'child'), { configDir });
    assert.equal(
      paths.projectId,
      crypto.createHash('sha256').update('https://example.invalid/team/empty').digest('hex').slice(0, 32),
    );
    assert.throws(
      () => loadConfig(path.join(emptyRepo, 'child'), { configDir }),
      (error) => error.code === 'config-missing' && error.details?.file === paths.projectFile,
    );
    assert.equal(fs.existsSync(paths.projectFile), false);
    // Without a subtree project, `tug init` still targets the repository root identity.
    const rootPaths = configPaths(emptyRepo, { configDir });
    assert.equal(
      rootPaths.projectId,
      crypto.createHash('sha256').update('https://example.invalid/team/empty').digest('hex').slice(0, 32),
    );
    assert.equal(paths.projectId, rootPaths.projectId);
  });

  test('explicit bindings are per directory, win over the computed id and refuse a conflict', async () => {
    const repo = gitRepository('https://example.invalid/team/bound.git');
    const nested = path.join(repo, 'nested');
    fs.mkdirSync(nested);
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-binding-config-'));
    registryFor(configDir);
    const id = '0123456789abcdef0123456789abcdef';

    const created = await createProjectFromRegistry(repo, { configDir, id, excludes: [] });
    assert.equal(created.projectId, id);
    const binding = bindingPathOf(configDir, repo);
    assert.deepEqual(JSON.parse(fs.readFileSync(binding, 'utf8')), { version: 1, projectId: id });
    assert.equal(loadConfig(nested, { configDir }).projectId, id);
    assert.equal(loadConfig(nested, { configDir }).dir, fs.realpathSync(repo));

    await assert.rejects(
      createProjectFromRegistry(repo, { configDir, id: 'fedcba9876543210fedcba9876543210', excludes: [] }),
      (error) => error.code === 'config-invalid' && /bound/.test(error.message),
    );

    const computedRepo = gitRepository('https://example.invalid/team/computed.git');
    const computed = await createProjectFromRegistry(computedRepo, { configDir, excludes: [] });
    await assert.rejects(
      createProjectFromRegistry(computedRepo, { configDir, id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', excludes: [] }),
      (error) => error.code === 'config-invalid' && /computed id/.test(error.message),
    );
    assert.equal(loadConfig(computedRepo, { configDir }).projectId, computed.projectId);

    // A human binding is consulted before the computed subtree id at the same directory.
    const rootProject = await createProjectFromRegistry(repo, { configDir, excludes: [] });
    const apiProject = await createProjectFromRegistry(repo, { configDir, subtree: 'nested', excludes: [] });
    writeJson(bindingPathOf(configDir, nested), { version: 1, projectId: rootProject.projectId });
    const bound = loadConfig(nested, { configDir });
    assert.equal(bound.projectId, rootProject.projectId);
    assert.equal(bound.subtree, undefined);
    assert.notEqual(bound.projectId, apiProject.projectId);
  });

  test('worktrees share a subtree project file and keep checkout or name workspace identities', async () => {
    const remote = 'https://example.invalid/team/worktree-subtree.git';
    const main = gitRepository(remote);
    fs.mkdirSync(path.join(main, 'services', 'api'), { recursive: true });
    fs.writeFileSync(path.join(main, 'services', 'api', 'keep.txt'), 'keep\n');
    execFileSync('git', ['-C', main, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', main, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', main, 'add', '.']);
    execFileSync('git', ['-C', main, 'commit', '-q', '-m', 'init']);
    const checkout = path.join(tmp, 'subtree-worktree-checkout');
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'w1', checkout]);
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-worktree-config-'));
    registryFor(configDir);

    const created = await createProjectFromRegistry(main, {
      configDir,
      subtree: 'services/api',
      excludes: [],
    });
    const mainConfig = loadConfig(path.join(main, 'services', 'api'), { configDir });
    const checkoutConfig = loadConfig(path.join(checkout, 'services', 'api'), { configDir });
    assert.equal(checkoutConfig.file, created.projectFile);
    assert.equal(checkoutConfig.projectId, created.projectId);
    assert.equal(checkoutConfig.dir, fs.realpathSync(path.join(checkout, 'services', 'api')));
    assert.notEqual(checkoutConfig.name, mainConfig.name);

    const project = JSON.parse(fs.readFileSync(created.projectFile, 'utf8'));
    writeJson(created.projectFile, { ...project, scope: 'name' });
    const namedMain = loadConfig(path.join(main, 'services', 'api'), { configDir });
    const namedCheckout = loadConfig(path.join(checkout, 'services', 'api'), { configDir });
    assert.equal(namedMain.name, namedCheckout.name);
    assert.equal(namedMain.name, project.name);
    assert.equal(namedMain.hosts.node.root, namedCheckout.hosts.node.root);
  });

  test('subtree source validation refuses bad paths, files, unknown kinds and non-git checkouts', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-invalid-config-'));
    registryFor(configDir);
    const plain = fs.mkdtempSync(path.join(tmp, 'subtree-no-git-'));
    fs.mkdirSync(path.join(plain, 'sub'));
    fs.writeFileSync(path.join(plain, 'plain.txt'), 'x\n');
    await assert.rejects(
      createProjectFromRegistry(plain, { configDir, subtree: 'sub', excludes: [] }),
      (error) => error.code === 'config-invalid' && /git checkout/.test(error.message),
    );

    const repo = gitRepository('https://example.invalid/team/invalid.git');
    fs.mkdirSync(path.join(repo, 'services', 'api'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services', 'other'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'services', 'file'), 'x\n');
    for (const bad of ['', '.', '..', '../api', '/abs', 'services/api/', 'services//api', 'services/./api', 'services/../api', 'services\\api']) {
      await assert.rejects(
        createProjectFromRegistry(repo, { configDir, subtree: bad, excludes: [] }),
        (error) => error.code === 'config-invalid',
        `subtree ${JSON.stringify(bad)} must be refused`,
      );
    }
    await assert.rejects(
      createProjectFromRegistry(repo, { configDir, subtree: 'services/file', excludes: [] }),
      (error) => error.code === 'config-invalid' && /not a directory/.test(error.message),
    );
    await assert.rejects(
      createProjectFromRegistry(repo, { configDir, subtree: 'services/missing', excludes: [] }),
      (error) => error.code === 'config-invalid' && /does not exist/.test(error.message),
    );
    const outside = fs.mkdtempSync(path.join(tmp, 'subtree-outside-'));
    fs.mkdirSync(path.join(outside, 'tree'));
    fs.symlinkSync(path.join(outside, 'tree'), path.join(repo, 'services', 'escape'));
    await assert.rejects(
      createProjectFromRegistry(repo, { configDir, subtree: 'services/escape', excludes: [] }),
      (error) => error.code === 'config-invalid' && /outside the repository/.test(error.message),
    );
    await assert.rejects(
      createProjectFromRegistry(repo, { configDir, subtree: 'services/api', from: 'https://example.invalid/x', excludes: [] }),
      (error) => error.code === 'usage' && /--from/.test(error.message),
    );

    for (const source of [
      { kind: 'other', path: 'services/api' },
      { kind: 'subtree', path: 'services/api', host: 'node', attachment: 'aosp' },
      { kind: 'subtree', path: '' },
      { kind: 'subtree', path: '../api' },
    ]) {
      const rawDir = fs.mkdtempSync(path.join(tmp, 'subtree-raw-'));
      rawProject(rawDir, configDir, { source });
      assert.throws(
        () => loadConfig(rawDir, { configDir }),
        (error) => error.code === 'config-invalid',
        `source ${JSON.stringify(source)} must be refused`,
      );
    }

    // A parsed path that points at a file, or was replaced after creation, fails on load.
    const fileProject = await createProjectFromRegistry(repo, { configDir, subtree: 'services/api', excludes: [] });
    const binding = bindingPathOf(configDir, repo);
    writeJson(binding, { version: 1, projectId: fileProject.projectId });
    fs.rmSync(path.join(repo, 'services', 'api'), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, 'services', 'api'), 'x\n');
    assert.throws(
      () => loadConfig(repo, { configDir }),
      (error) => error.code === 'config-invalid' && /not a directory/.test(error.message),
    );
  });

  test('the creation descriptor names the subtree source and the effective root', async () => {
    const remote = 'https://example.invalid/team/descriptor.git';
    const repo = gitRepository(remote);
    const api = path.join(repo, 'services', 'api');
    fs.mkdirSync(api, { recursive: true });
    const configDir = fs.mkdtempSync(path.join(tmp, 'subtree-descriptor-config-'));
    registryFor(configDir);
    let seen;
    const created = await createProjectFromRegistry(repo, {
      configDir,
      subtree: 'services/api',
      excludes: [],
      authorize: (descriptor) => { seen = descriptor; },
    });
    assert.ok(seen);
    assert.equal(seen.source, 'fresh');
    assert.equal(seen.subtree, 'services/api');
    assert.deepEqual(seen.projectSource, { kind: 'subtree', path: 'services/api' });
    assert.equal(seen.workspaceRoot, fs.realpathSync(api));
    assert.equal(seen.projectFile, created.projectFile);
  });
});

describe('project self-init (tug_init, PROJ-05…PROJ-14)', () => {
  test('a fresh project needs an explicit excludes list and writes nothing without one', async () => {
    const workspace = gitRepository('https://example.invalid/team/fresh');
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-fresh-config-'));
    registryFor(configDir);

    await assert.rejects(
      createProjectFromRegistry(workspace, { configDir }),
      (error) => error.code === 'config-invalid' && /excludes/.test(error.message),
    );
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), false);

    const created = await createProjectFromRegistry(workspace, { configDir, excludes: [] });
    assert.equal(created.created, true);
    assert.equal(created.descriptor.source, 'fresh');
    assert.equal(created.config.label, defaultWorkspaceName(workspace));
    assert.match(created.config.name, new RegExp(`^${defaultWorkspaceName(workspace)}-[0-9a-f]{10}$`));
    assert.equal(created.project.scope, 'checkout');
    assert.equal(created.followsRegistry, true);
    assert.equal(created.project.hosts, undefined);
    assert.deepEqual(created.project.excludes, []);
    assert.equal(fs.statSync(created.projectFile).mode & 0o777, 0o600);
    const raw = JSON.parse(fs.readFileSync(created.projectFile, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.scope, 'checkout');
    assert.equal(Object.hasOwn(raw, 'roots'), false);
    assert.equal(Object.hasOwn(raw, 'rootBase'), false);
  });

  test('a fresh project validates only before writing and stores normalized prefixes', async () => {
    const workspace = gitRepository('https://example.invalid/team/only');
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-only-config-'));
    registryFor(configDir);

    await assert.rejects(
      createProjectFromRegistry(workspace, { configDir, excludes: [], only: ['relative'] }),
      (error) => error.code === 'config-invalid' && /only/.test(error.message),
    );
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), false);

    const created = await createProjectFromRegistry(workspace, {
      configDir,
      excludes: [],
      only: ['/b/', '/a', '/b', '/資料/ログ'],
    });
    assert.deepEqual(created.project.only, ['/a', '/b', '/資料/ログ']);
    assert.deepEqual(created.descriptor.only, ['/a', '/b', '/資料/ログ']);
    assert.deepEqual(loadConfig(workspace, { configDir }).only, ['/a', '/b', '/資料/ログ']);
  });

  test('an HTTPS remote finds an SSH-spelled project and copies its settings', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-equivalent-config-'));
    registryFor(configDir);
    const source = gitRepository('git@example.invalid:team/shared.git');
    const sourceProject = await createProjectFromRegistry(source, {
      configDir,
      excludes: ['target/', '*.log'],
    });
    const target = gitRepository('https://example.invalid/team/shared.git');
    const targetProject = await createProjectFromRegistry(target, { configDir });

    assert.equal(targetProject.created, true);
    assert.equal(targetProject.descriptor.source, 'equivalent-remote');
    assert.equal(targetProject.descriptor.sourceId, sourceProject.projectId);
    assert.deepEqual(targetProject.project.excludes, ['target/', '*.log']);
    assert.notEqual(targetProject.projectId, sourceProject.projectId);
    assert.equal(fs.existsSync(sourceProject.projectFile), true);
  });

  test('an ambiguous equivalent match lists the ids and refuses', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-ambiguous-config-'));
    registryFor(configDir);
    const first = gitRepository('git@example.invalid:team/ambiguous.git');
    const second = gitRepository('ssh://git@example.invalid:22/team/ambiguous');
    const firstProject = await createProjectFromRegistry(first, { configDir, excludes: ['one/'] });
    const secondProject = await createProjectFromRegistry(second, { configDir, excludes: ['two/'] });
    const target = gitRepository('https://example.invalid/team/ambiguous.git');

    await assert.rejects(
      createProjectFromRegistry(target, { configDir }),
      (error) => error.code === 'config-invalid'
        && /more than one project/.test(error.message)
        && error.message.includes(firstProject.projectId)
        && error.message.includes(secondProject.projectId),
    );
    assert.equal(fs.existsSync(projectFileOf(target, configDir)), false);
  });

  test('from by URL and by id copies settings and leaves the source in place', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-from-config-'));
    registryFor(configDir);
    const sourceRemote = 'git@old.example.invalid:team/moved.git';
    const source = gitRepository(sourceRemote);
    const sourceProject = await createProjectFromRegistry(source, {
      configDir,
      excludes: ['dist/'],
    });
    const sourceBytes = fs.readFileSync(sourceProject.projectFile);
    const targetByUrl = gitRepository('https://new.example.invalid/team/moved.git');
    const copiedByUrl = await createProjectFromRegistry(targetByUrl, {
      configDir,
      from: sourceRemote,
    });
    assert.equal(copiedByUrl.created, true);
    assert.equal(copiedByUrl.descriptor.source, 'from');
    assert.equal(copiedByUrl.descriptor.sourceId, sourceProject.projectId);
    assert.deepEqual(copiedByUrl.project.excludes, ['dist/']);
    assert.deepEqual(fs.readFileSync(sourceProject.projectFile), sourceBytes);

    const targetById = gitRepository('ssh://git@else.example.invalid/team/moved');
    const copiedById = await createProjectFromRegistry(targetById, {
      configDir,
      from: sourceProject.projectId,
    });
    assert.equal(copiedById.created, true);
    assert.equal(copiedById.descriptor.sourceId, sourceProject.projectId);
    assert.deepEqual(copiedById.project.excludes, ['dist/']);
    assert.deepEqual(fs.readFileSync(sourceProject.projectFile), sourceBytes);
  });

  test('a name-scoped source is refused on the tool path, while the CLI force path may copy it', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-name-source-config-'));
    registryFor(configDir);
    const source = fs.mkdtempSync(path.join(tmp, 'init-name-source-'));
    const sourceDocuments = initProjectConfig(source, {
      alias: 'node',
      ssh: 'u@h',
      name: 'shared',
      scope: 'name',
      configDir,
    });
    const toolTarget = gitRepository('https://tool.example.invalid/team/name');
    await assert.rejects(
      createProjectFromRegistry(toolTarget, { configDir, from: sourceDocuments.projectId }),
      /name-scoped/,
    );
    assert.equal(fs.existsSync(projectFileOf(toolTarget, configDir)), false);

    const cliTarget = gitRepository('https://cli.example.invalid/team/name');
    const copied = await createProjectFromRegistry(cliTarget, {
      configDir,
      from: sourceDocuments.projectId,
      allowNameScope: true,
    });
    assert.equal(copied.created, true);
    assert.equal(copied.project.scope, 'checkout');
  });

  test('an unknown source is an error', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-unknown-source-config-'));
    registryFor(configDir);
    const workspace = gitRepository('https://example.invalid/team/unknown-source');
    await assert.rejects(
      createProjectFromRegistry(workspace, { configDir, from: 'https://missing.invalid/team/none' }),
      /unknown source project/,
    );
    await assert.rejects(
      createProjectFromRegistry(workspace, { configDir, from: '0123456789abcdef0123456789abcdef' }),
      /unknown source project/,
    );
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), false);
  });

  test('an existing project is returned byte-identically without a permission', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-existing-config-'));
    registryFor(configDir);
    const workspace = gitRepository('https://example.invalid/team/existing');
    const first = await createProjectFromRegistry(workspace, { configDir, excludes: ['build/'] });
    const before = fs.readFileSync(first.projectFile);
    let authorized = 0;
    const second = await createProjectFromRegistry(workspace, {
      configDir,
      excludes: ['different/'],
      authorize: () => { authorized += 1; },
    });
    assert.equal(second.created, false);
    assert.equal(authorized, 0);
    assert.deepEqual(fs.readFileSync(first.projectFile), before);
    assert.deepEqual(second.project.excludes, ['build/']);
  });

  test('a legacy tug.json does not block tug_init; loading refuses until the project exists', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-legacy-config-'));
    registryFor(configDir);
    const workspace = fs.mkdtempSync(path.join(tmp, 'init-legacy-'));
    fs.writeFileSync(path.join(workspace, 'tug.json'), JSON.stringify({
      name: 'legacy',
      hosts: { node: { ssh: 'u@h' } },
    }));
    await assert.rejects(
      () => Promise.resolve().then(() => loadConfig(workspace, { configDir })),
      (error) => error.code === 'config-legacy' && /tug init/.test(error.details?.hint ?? ''),
    );
    const created = await createProjectFromRegistry(workspace, { configDir, excludes: [] });
    assert.equal(created.created, true);
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), true);
    assert.equal(loadConfig(workspace, { configDir }).source, 'project');
    assert.equal(fs.existsSync(path.join(workspace, 'tug.json')), true);
  });

  test('an OpenChamber internal chat directory is refused and points to scratch', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-chat-config-'));
    registryFor(configDir);
    const chat = path.join(tmp, 'openchamber', 'chats', 'session-init');
    fs.mkdirSync(chat, { recursive: true });
    await assert.rejects(
      createProjectFromRegistry(chat, { configDir, excludes: [] }),
      (error) => error.code === 'config-invalid' && /internal chat/.test(error.message) && /scratch/.test(error.details?.hint ?? ''),
    );
  });

  test('invalid excludes write nothing and a denied permission leaves no file', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-denied-config-'));
    registryFor(configDir);
    const workspace = gitRepository('https://example.invalid/team/denied');
    await assert.rejects(
      createProjectFromRegistry(workspace, { configDir, excludes: ['../secret'] }),
      /must not contain/,
    );
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), false);

    await assert.rejects(
      createProjectFromRegistry(workspace, {
        configDir,
        excludes: [],
        authorize: () => { throw new Error('denied'); },
      }),
      /denied/,
    );
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), false);
  });

  test('the host registry is byte-identical after self-init', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-registry-config-'));
    registryFor(configDir, {
      node: { ssh: 'u@h', tags: ['linux'] },
      other: { ssh: 'u@other' },
    });
    const hostsFile = path.join(configDir, 'hosts.json');
    const before = fs.readFileSync(hostsFile);
    const workspace = gitRepository('https://example.invalid/team/registry');
    const created = await createProjectFromRegistry(workspace, {
      configDir,
      hosts: ['node'],
      requires: ['linux'],
      excludes: ['tmp/'],
    });
    assert.deepEqual(created.hosts.map((host) => host.alias), ['node']);
    assert.equal(created.followsRegistry, false);
    assert.deepEqual(created.project.hosts, ['node']);
    assert.deepEqual(created.project.requires, ['linux']);
    assert.deepEqual(fs.readFileSync(hostsFile), before);
  });

  test('parallel creates produce exactly one winner', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-race-config-'));
    registryFor(configDir);
    const workspace = gitRepository('https://example.invalid/team/race');
    const results = await Promise.all([
      createProjectFromRegistry(workspace, { configDir, excludes: ['race/'] }),
      createProjectFromRegistry(workspace, { configDir, excludes: ['race/'] }),
    ]);
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.equal(results.filter((result) => !result.created).length, 1);
    assert.equal(fs.existsSync(projectFileOf(workspace, configDir)), true);
  });

  test('a worktree resolves the same project file with a different workspaceId', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-worktree-config-'));
    registryFor(configDir);
    const main = gitRepository('https://example.invalid/team/worktree');
    execFileSync('git', ['-C', main, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', main, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', main, 'commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = path.join(tmp, 'init-worktree-checkout');
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'w1', worktree]);

    const mainProject = await createProjectFromRegistry(main, { configDir, excludes: ['out/'] });
    const worktreeProject = await createProjectFromRegistry(worktree, { configDir });
    assert.equal(worktreeProject.created, false);
    assert.equal(worktreeProject.projectFile, mainProject.projectFile);
    assert.notEqual(worktreeProject.config.name, mainProject.config.name);
  });

  test('an origin rename is repaired by tug_init from the previous URL', async () => {
    const configDir = fs.mkdtempSync(path.join(tmp, 'init-rename-config-'));
    registryFor(configDir);
    const workspace = gitRepository('git@old.example.invalid:team/renamed.git');
    const original = await createProjectFromRegistry(workspace, {
      configDir,
      excludes: ['target/', '.direnv/'],
    });
    const originalConfig = loadConfig(workspace, { configDir });
    assert.deepEqual(originalConfig.excludes, ['target/', '.direnv/']);

    execFileSync('git', ['-C', workspace, 'remote', 'set-url', 'origin', 'https://new.example.invalid/team/renamed.git']);
    assert.throws(
      () => loadConfig(workspace, { configDir }),
      (error) => error.code === 'config-missing' && /tug_init/.test(error.details?.hint ?? ''),
    );

    const restored = await createProjectFromRegistry(workspace, {
      configDir,
      from: 'git@old.example.invalid:team/renamed.git',
    });
    assert.equal(restored.created, true);
    assert.deepEqual(restored.project.excludes, ['target/', '.direnv/']);
    assert.notEqual(restored.config.name, originalConfig.name);
    assert.equal(fs.existsSync(original.projectFile), true, 'the previous project is never moved or deleted');
    assert.equal(loadConfig(workspace, { configDir }).name, restored.config.name);
  });
});
