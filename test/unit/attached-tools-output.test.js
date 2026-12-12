import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { installAttachedTools } from '../../dist/plugin/attached-tools.js';
import { NATIVE_TOOL_CONTRACT } from '../../dist/plugin/native-contract.js';
import { configPaths } from '../../dist/config.js';
import { AgentError } from '../../dist/protocol/errors.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-attached-tools-output-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const context = { sessionID: 'ses_attached_tools' };
const digest = (bytes) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

function attachedProject() {
  const project = fs.mkdtempSync(path.join(tmp, 'project-'));
  const configDir = fs.mkdtempSync(path.join(tmp, 'config-'));
  fs.writeFileSync(path.join(configDir, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: {
      worker: {
        ssh: 'test@127.0.0.1',
        port: 1,
        allow: ['attach'],
        attachments: { aosp: { root: '/remote/tree', roots: { out: '/fast/out' } } },
      },
    },
  }));
  const paths = configPaths(project, { configDir });
  fs.mkdirSync(path.dirname(paths.projectFile), { recursive: true });
  fs.writeFileSync(paths.projectFile, JSON.stringify({
    version: 1,
    name: 'aosp',
    env: { PATH: '/usr/bin:/bin' },
    shell: 'bash',
    source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    search: {
      grep: {
        argv: ['rg', '--null', '--line-number', '--no-heading', '-e', '{pattern}'],
        path: ['--', '{path}'],
        noMatchExit: 1,
      },
      glob: {
        argv: ['rg', '--files', '--null'],
        pattern: ['--glob', '{pattern}'],
        path: ['--', '{path}'],
        noMatchExit: 1,
      },
      list: { argv: ['find', '{path}', '-maxdepth', '1', '-print0'] },
    },
  }));
  return { project, configDir };
}

function fakeClient({ files = new Map(), directories = new Set(), exec = [], resolved = new Map() } = {}) {
  let nextStream = 100;
  const buffers = new Map();
  const jobs = new Map();
  const uploads = [];
  const uploadPaths = new Map();
  return {
    info: { capabilities: { 'workspace.attach': 2 } },
    uploads,
    files,
    async request(method, params) {
      switch (method) {
        case 'workspace.attach':
          return {
            workspaceId: params.workspaceId,
            root: params.root,
            kind: 'attached',
            state: 'ATTACHED',
            space: { freeBytes: 1, totalBytes: 2 },
          };
        case 'transfer.get': {
          const redirect = resolved.get(params.path);
          if (redirect !== undefined && params.root !== redirect.root) {
            throw new AgentError('PATH_UNSAFE', `symlink ${params.path}`, false, {
              reason: 'symlink',
              path: params.path,
              target: redirect.path,
              resolved: redirect.relative,
              resolvedRoot: redirect.root,
            });
          }
          if (directories.has(params.path)) {
            throw new AgentError('PATH_UNSAFE', `not a regular file: ${params.path}`, false, {
              path: params.path,
              reason: 'not-regular',
            });
          }
          if (!files.has(params.path)) {
            const parent = path.posix.dirname(params.path);
            const parentKnown = parent === '.'
              || directories.has(parent)
              || [...files.keys()].some((value) => path.posix.dirname(value) === parent);
            if (!parentKnown) {
              throw new AgentError('PATH_UNSAFE', `a parent of ${params.path} does not exist`, false, {
                path: params.path,
                reason: 'missing-parent',
              });
            }
            throw new AgentError('NOT_FOUND', `missing ${params.path}`);
          }
          const bytes = files.get(params.path);
          const streamId = nextStream++;
          buffers.set(streamId, bytes);
          return { streamId, size: bytes.length, digest: digest(bytes), path: params.path, mode: '100644', ...(params.root === undefined ? {} : { rootName: params.root }) };
        }
        case 'transfer.put': {
          if (params.createParents === true) {
            let parent = path.posix.dirname(params.path);
            while (parent !== '.' && parent !== '/' && !directories.has(parent)) {
              directories.add(parent);
              parent = path.posix.dirname(parent);
            }
          }
          const streamId = nextStream++;
          uploadPaths.set(streamId, params.path);
          buffers.set(streamId, Buffer.alloc(0));
          return { streamId };
        }
        case 'exec.start': {
          const next = exec.shift();
          if (next === undefined) throw new Error('no exec queued');
          const jobId = `job-${jobs.size + 1}`;
          const stdoutStream = nextStream++;
          const stderrStream = nextStream++;
          buffers.set(stdoutStream, Buffer.from(next.stdout ?? ''));
          buffers.set(stderrStream, Buffer.from(next.stderr ?? ''));
          jobs.set(jobId, { ...next, stdoutStream, stderrStream });
          return { jobId, stdoutStream, stderrStream };
        }
        case 'exec.status': {
          const job = jobs.get(params.jobId);
          return { state: 'succeeded', exitCode: job?.exitCode ?? 0, signal: null };
        }
        case 'exec.cancel':
          return {};
        default:
          throw new Error(`unexpected method ${method}`);
      }
    },
    async collect(streamId, options = {}) {
      const bytes = buffers.get(streamId) ?? Buffer.alloc(0);
      if (bytes.length > 0) {
        options.sink?.(bytes);
        options.onData?.(bytes);
      }
      return bytes;
    },
    async upload(streamId, bytes) {
      uploads.push(bytes);
      const target = uploadPaths.get(streamId);
      files.set(target, bytes);
      return { digest: digest(bytes), size: bytes.length, path: target };
    },
    close() {},
  };
}

const NATIVE_NAMES = ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'patch'];

async function harness(project, client, declared, startBackground) {
  const natives = new Map();
  const local = [];
  for (const name of NATIVE_NAMES) {
    natives.set(name, {
      name,
      ...(declared.has(name) ? { output: { type: 'object' } } : {}),
      execute: async (input) => {
        local.push({ name, input });
        return { content: `local:${name}`, output: { local: true } };
      },
    });
  }
  const editor = {
    get: (name) => natives.get(name),
    update: (name, change) => { const tool = natives.get(name); if (tool) change(tool); },
    add: (tool) => natives.set(tool.name, tool),
    remove: (name) => natives.delete(name),
  };
  const permissions = [];
  const ctx = {
    location: { directory: project },
    tool: { transform: async (edit) => edit(editor) },
    session: { get: async () => ({ location: { directory: project } }) },
  };
  const cleanup = await installAttachedTools(ctx, {
    connect: async () => client,
    assertPermission: async (...args) => { permissions.push(args); },
    startBackground: startBackground ?? (async ({ session, argv }) => ({
      key: 'attached:job-1',
      jobId: 'job-1',
      sessionID: 'ses_attached_tools',
      workspace: session.config.name,
      directory: session.directory,
      target: 'attached',
      host: session.host.alias,
      argv: [...argv],
      state: 'running',
      supervised: true,
      notificationID: 'attached:job-1',
      startedAt: Date.now(),
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTail: '',
      stderrTail: '',
    })),
  });
  return { tools: natives, local, permissions, cleanup };
}

function assertString(value, where) {
  assert.equal(typeof value, 'string', where);
}

function assertDirectory(value, where) {
  assert.equal(value.type, 'directory', where);
  assert.ok(Array.isArray(value.entries), `${where}.entries`);
  for (const entry of value.entries) assert.equal(typeof entry, 'string', `${where}.entries[]`);
}

function assertGlob(entries, where) {
  assert.ok(Array.isArray(entries), where);
  for (const entry of entries) {
    assert.equal(typeof entry.path, 'string', `${where}[].path`);
    assert.equal(entry.type, 'file', `${where}[].type`);
  }
}

function assertGrep(matches, where) {
  assert.ok(Array.isArray(matches), where);
  for (const match of matches) {
    assert.equal(match.entry.type, 'file', `${where}[].entry.type`);
    assert.equal(typeof match.entry.path, 'string', `${where}[].entry.path`);
    assert.equal(typeof match.line, 'number', `${where}[].line`);
    assert.ok(match.line > 0, `${where}[].line must be positive`);
    assert.equal(match.offset, 0, `${where}[].offset`);
    assert.equal(typeof match.text, 'string', `${where}[].text`);
    assert.deepEqual(match.submatches, [], `${where}[].submatches`);
  }
}

function assertShell(value, where) {
  assert.equal(typeof value.output, 'string', `${where}.output`);
  assert.equal(value.exitCode, null, `${where}.exitCode`);
  assert.equal(typeof value.wallTimeSeconds, 'number', `${where}.wallTimeSeconds`);
}

async function exercise(project, configDir, client, declared) {
  const oldConfigDir = process.env.TUG_CONFIG_DIR;
  process.env.TUG_CONFIG_DIR = configDir;
  const { tools, local, permissions, cleanup } = await harness(project, client, declared);
  try {
    const results = {};
    results.read = await tools.get('read').execute({ path: 'dir' }, context);
    results.writeNew = await tools.get('write').execute({ path: 'new.txt', content: 'hello\n' }, context);
    results.writeExisting = await tools.get('write').execute({ path: 'existing.txt', content: 'hello world\n' }, context);
    results.edit = await tools.get('edit').execute({ path: 'existing.txt', oldString: 'hello world', newString: 'hello there' }, context);
    results.glob = await tools.get('glob').execute({ pattern: '**/*.ts', limit: 1 }, context);
    results.globEmpty = await tools.get('glob').execute({ pattern: '**/*.none' }, context);
    results.grep = await tools.get('grep').execute({ pattern: 'const', path: '.' }, context);
    results.grepEmpty = await tools.get('grep').execute({ pattern: 'nothing', path: '.' }, context);
    results.shell = await tools.get('shell').execute({ command: 'sleep 1', background: true }, context);
    return { results, local, permissions };
  } finally {
    await cleanup();
    if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
    else process.env.TUG_CONFIG_DIR = oldConfigDir;
  }
}

describe('attached native wrapper outputs', () => {
  test('a native output schema receives a matching value and an omitted schema receives none', async () => {
    const { project, configDir } = attachedProject();
    const initial = Buffer.from('hello world\n');
    const files = new Map([
      ['existing.txt', initial],
    ]);
    const directories = new Set(['dir']);
    const exec = [
      { stdout: './dir\0./foo.txt\0./bar\0' },
      { stdout: './src/a.ts\0src/b.ts\0' },
      { stdout: '', exitCode: 1 },
      { stdout: './src/a.ts\u00003:const x = 1\nsrc/b.ts\u000010:const y = 2\n' },
      { stdout: '', exitCode: 1 },
      { stdout: '' },
    ];

    const declared = new Set(['read', 'write', 'edit', 'glob', 'grep', 'shell']);
    const withOutput = await exercise(project, configDir, fakeClient({ files: new Map(files), directories, exec: [...exec] }), declared);
    const { results, local, permissions } = withOutput;
    assert.deepEqual(local, [], 'no attached wrapper delegated to the native tool');

    assertDirectory(results.read.output, 'read.output');
    assert.deepEqual(results.read.output.entries, ['foo.txt', 'bar']);
    assert.match(String(results.read.content), /foo\.txt/);

    assertString(results.writeNew.output, 'writeNew.output');
    assert.equal(results.writeNew.output, 'Created file successfully: new.txt');
    assert.match(String(results.writeNew.content), /Created file successfully: new\.txt/);
    assertString(results.writeExisting.output, 'writeExisting.output');
    assert.equal(results.writeExisting.output, 'Wrote file successfully: existing.txt');
    assert.match(String(results.writeExisting.content), /Wrote file successfully: existing\.txt/);

    assertString(results.edit.output, 'edit.output');
    assert.equal(results.edit.output, 'Edited existing.txt (1 replacement)');
    assert.equal(Array.isArray(results.edit.metadata.files), true);
    assert.equal(results.edit.metadata.files[0].file, 'existing.txt');

    assertGlob(results.glob.output, 'glob.output');
    assert.deepEqual(results.glob.output, [{ path: 'src/a.ts', type: 'file' }]);
    assert.equal(results.glob.metadata.truncated, true);
    assert.match(String(results.glob.content), /Results are truncated/);
    assert.deepEqual(results.globEmpty.output, []);
    assert.match(String(results.globEmpty.content), /No files found/);

    assertGrep(results.grep.output, 'grep.output');
    assert.deepEqual(results.grep.output.map((match) => [match.entry.path, match.line, match.text]), [
      ['src/a.ts', 3, 'const x = 1'],
      ['src/b.ts', 10, 'const y = 2'],
    ]);
    assert.match(String(results.grep.content), /^.*Found 2 matches/);
    assert.match(String(results.grep.content), /src\/a\.ts:\n  Line 3: const x = 1/);
    assert.deepEqual(results.grepEmpty.output, []);
    assert.match(String(results.grepEmpty.content), /No matches found/);

    assertShell(results.shell.output, 'shell.output');
    assert.match(results.shell.output.output, /Background job job-\d+ started/);
    assert.ok(permissions.length > 0, 'the remote wrappers asked for permission');

    const withoutOutput = await exercise(
      project,
      configDir,
      fakeClient({ files: new Map(files), directories, exec: [...exec] }),
      new Set(),
    );
    for (const [name, result] of Object.entries(withoutOutput.results)) {
      assert.equal(Object.hasOwn(result, 'output'), false, `${name} must omit output when the native tool does`);
    }
  });

  test('shellArgv is the argv prefix in permissions and background start', async () => {
    const { project, configDir } = attachedProject();
    const paths = configPaths(project, { configDir });
    const raw = JSON.parse(fs.readFileSync(paths.projectFile, 'utf8'));
    delete raw.shell;
    raw.shellArgv = ['bash', '-lc'];
    fs.writeFileSync(paths.projectFile, JSON.stringify(raw));
    const starts = [];
    const job = (session, argv) => ({
      key: 'attached:job-1', jobId: 'job-1', sessionID: 'ses_attached_tools',
      workspace: session.config.name, directory: session.directory, target: 'attached',
      host: session.host.alias, argv: [...argv], state: 'running', supervised: true,
      notificationID: 'attached:job-1', startedAt: Date.now(),
      stdoutBytes: 0, stderrBytes: 0, stdoutTail: '', stderrTail: '',
    });
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const { tools, permissions, cleanup } = await harness(
      project,
      fakeClient({}),
      new Set(['shell']),
      async (input) => { starts.push(input); return job(input.session, input.argv); },
    );
    try {
      await tools.get('shell').execute({ command: 'echo custom', background: true }, context);
      assert.deepEqual(starts[0].argv, ['bash', '-lc', 'echo custom']);
      const run = permissions.find((entry) => entry[2] === 'tug.run');
      assert.deepEqual(run[4].argv, ['bash', '-lc', 'echo custom']);
      const shell = permissions.find((entry) => entry[2] === 'shell');
      assert.deepEqual(shell[4].argv, ['bash', '-lc', 'echo custom']);
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });

  test('background shell retries one cross-root workdir and keeps a second error', async () => {
    const { project, configDir } = attachedProject();
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const job = (session, argv) => ({
      key: 'attached:job-1', jobId: 'job-1', sessionID: 'ses_attached_tools',
      workspace: session.config.name, directory: session.directory, target: 'attached',
      host: session.host.alias, argv: [...argv], state: 'running', supervised: true,
      notificationID: 'attached:job-1', startedAt: Date.now(),
      stdoutBytes: 0, stderrBytes: 0, stdoutTail: '', stderrTail: '',
    });
    const starts = [];
    const { tools, permissions, cleanup } = await harness(
      project,
      fakeClient({}),
      new Set(['shell']),
      async (input) => {
        starts.push(input);
        if (starts.length === 1) {
          throw new AgentError('PATH_UNSAFE', 'cross-root workdir', false, {
            reason: 'symlink',
            resolved: 'soong/build.log',
            resolvedRoot: 'out',
          });
        }
        return job(input.session, input.argv);
      },
    );
    try {
      const result = await tools.get('shell').execute({ command: 'cat build.log', workdir: 'nested', background: true }, context);
      assert.match(String(result.content), /Background job job-1 started/);
      assert.equal(starts.length, 2);
      assert.equal(starts[0].cwd, 'nested');
      assert.equal(starts[1].root, 'out');
      assert.equal(starts[1].cwd, 'soong/build.log');
      const shell = permissions.filter((entry) => entry[2] === 'shell');
      assert.equal(shell.length, 2);
      assert.equal(shell.at(-1)[4].root, 'out');
      assert.equal(shell.at(-1)[4].cwd, 'soong/build.log');
      const run = permissions.filter((entry) => entry[2] === 'tug.run');
      assert.equal(run.length, 2);
      assert.equal(run.at(-1)[4].root, 'out');
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }

    process.env.TUG_CONFIG_DIR = configDir;
    let attempts = 0;
    const failing = await harness(
      project,
      fakeClient({}),
      new Set(['shell']),
      async () => {
        attempts += 1;
        throw new AgentError('PATH_UNSAFE', 'still unsafe', false, {
          reason: 'symlink',
          resolved: 'soong/build.log',
          resolvedRoot: 'out',
        });
      },
    );
    try {
      await assert.rejects(
        () => failing.tools.get('shell').execute({ command: 'true', workdir: 'nested', background: true }, context),
        (error) => error.code === 'PATH_UNSAFE',
      );
      assert.equal(attempts, 2, 'exactly one retry, no third attempt');
    } finally {
      await failing.cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }

    process.env.TUG_CONFIG_DIR = configDir;
    let unresolved = 0;
    const noResolved = await harness(
      project,
      fakeClient({}),
      new Set(['shell']),
      async () => {
        unresolved += 1;
        throw new AgentError('PATH_UNSAFE', 'missing parent', false, { reason: 'missing-parent' });
      },
    );
    try {
      await assert.rejects(
        () => noResolved.tools.get('shell').execute({ command: 'true', workdir: 'nested', background: true }, context),
        (error) => error.code === 'PATH_UNSAFE',
      );
      assert.equal(unresolved, 1, 'no retry without resolved');
    } finally {
      await noResolved.cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });

  test('a background shell refuses an empty session id before starting a job', async () => {
    const { project, configDir } = attachedProject();
    const client = fakeClient({});
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const { tools, cleanup } = await harness(project, client, new Set(['shell']));
    try {
      await assert.rejects(
        () => tools.get('shell').execute({ command: 'true', background: true }, { sessionID: '' }),
        (error) => error instanceof AgentError
          && error.code === 'INVALID_REQUEST'
          && /session id/i.test(error.message),
      );
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });

  test('secondary roots use attachment@root permission keys and retry once', async () => {
    const { project, configDir } = attachedProject();
    const client = fakeClient({ files: new Map([['soong/build.log', Buffer.from('log\n')]]) });
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const { tools, permissions, cleanup } = await harness(project, client, new Set(['read']));
    try {
      const result = await tools.get('read').execute({ path: '/fast/out/soong/build.log' }, context);
      assert.match(String(result.content), /\[worker:attached@out\] /);
      assert.equal(permissions.at(-1)[2], 'tug.read');
      assert.deepEqual(permissions.at(-1)[3], ['tug:worker/aosp@out/soong/build.log']);
      assert.equal(permissions.at(-1)[4].root, 'out');
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });

  test('a cross-root resolved asks with the secondary key and retries once', async () => {
    const { project, configDir } = attachedProject();
    const client = fakeClient({
      files: new Map([['file.txt', Buffer.from('value\n')]]),
      resolved: new Map([['link.txt', { root: 'out', relative: 'file.txt', path: '/fast/out/file.txt' }]]),
    });
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const { tools, permissions, cleanup } = await harness(project, client, new Set(['read']));
    try {
      const result = await tools.get('read').execute({ path: 'link.txt' }, context);
      assert.match(String(result.content), /\[worker:attached@out\] /);
      assert.deepEqual(permissions.map((entry) => entry[3][0]), [
        'tug:worker/aosp/link.txt',
        'tug:worker/aosp@out/file.txt',
      ]);
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });

  test('write creates missing parent directories like the native tool', async () => {
    const { project, configDir } = attachedProject();
    const client = fakeClient({});
    const oldConfigDir = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const { tools, cleanup } = await harness(project, client, new Set(['write']));
    try {
      const result = await tools.get('write').execute({ path: 'nested/deeper/probe.txt', content: 'hello\n' }, context);
      assert.equal(result.output, 'Created file successfully: nested/deeper/probe.txt');
      assert.match(String(result.content), /Created file successfully: nested\/deeper\/probe\.txt/);
      assert.equal(client.files.has('nested/deeper/probe.txt'), true);
      assert.equal(client.files.get('nested/deeper/probe.txt').toString(), 'hello\n');
    } finally {
      await cleanup();
      if (oldConfigDir === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfigDir;
    }
  });
});

describe('attached routing status', () => {
  async function routing(editor) {
    let status = null;
    const cleanup = await installAttachedTools(
      { tool: { transform: async (edit) => edit(editor) } },
      { onRouting: (value) => { status = value; } },
    );
    await cleanup();
    return status;
  }

  function editor({ omit = null, without = new Map() } = {}) {
    const tools = new Map();
    for (const [name, contract] of Object.entries(NATIVE_TOOL_CONTRACT)) {
      if (name === omit) continue;
      const fields = (without.get(name) ?? contract.fields);
      tools.set(name, {
        name,
        input: { ast: { propertySignatures: fields.map((field) => ({ name: field })) } },
        execute: async () => ({ content: '' }),
      });
    }
    return {
      get: (name) => tools.get(name),
      update: (name, change) => {
        const entry = tools.get(name);
        if (entry !== undefined) change(entry);
      },
    };
  }

  test('every native override and input field reports ok', async () => {
    assert.deepEqual(await routing(editor()), { state: 'ok', missing: [] });
  });

  test('a missing override and a missing input field report degraded', async () => {
    const status = await routing(editor({ omit: 'patch', without: new Map([['read', ['path', 'limit']]]) }));
    assert.deepEqual(status, { state: 'degraded', missing: ['patch', 'read.offset'] });
  });

  test('a JSON-schema input reports the same field names', async () => {
    const tools = new Map();
    for (const [name, contract] of Object.entries(NATIVE_TOOL_CONTRACT)) {
      tools.set(name, {
        name,
        input: { type: 'object', properties: Object.fromEntries(contract.fields.map((field) => [field, { type: 'string' }])) },
        execute: async () => ({ content: '' }),
      });
    }
    const status = await routing({
      get: (name) => tools.get(name),
      update: (name, change) => { const entry = tools.get(name); if (entry !== undefined) change(entry); },
    });
    assert.deepEqual(status, { state: 'ok', missing: [] });
  });
});
