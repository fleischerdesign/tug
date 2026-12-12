import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import plugin from '../../dist/plugin/index.js';
import { configPaths } from '../../dist/config.js';
import { writeHosts, writeProject } from '../helpers/config.js';
import {
  SURFACE_ROWS,
  SURFACE_TOOL_NAMES,
  attachedSurfaceInstruction,
  evaluateSurface,
  surfaceInstruction,
  surfaceStatus,
  surfaceSummary,
} from '../../dist/plugin/surface.js';
import { AgentError } from '../../dist/protocol/errors.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function temp(prefix) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(value);
  return value;
}

/** Controller codes used by the surface table; none of them is new in this slice. */
const CONTROLLER_CODES = new Set([
  'CONFIG_MISSING',
  'HOST_NOT_ALLOWED',
  'INVALID_REQUEST',
  'ROUTE_UNSUPPORTED',
  'TARGET_REQUIRED',
]);

function knownAgentCodes() {
  const catalog = JSON.parse(fs.readFileSync(new URL('../../protocol/errors.json', import.meta.url), 'utf8'));
  return new Set(catalog.codes.map((entry) => entry.code));
}

const AGENT_CODES = knownAgentCodes();

describe('surface table integrity', () => {
  test('every row has a unique key and every tool has rows', () => {
    const keys = new Set();
    for (const row of SURFACE_ROWS) {
      const key = [row.tool, row.rootKind, row.target, row.hostAllow, row.capability].join('/');
      assert.equal(keys.has(key), false, `duplicate row ${key}`);
      keys.add(key);
    }
    for (const name of SURFACE_TOOL_NAMES) {
      assert.ok(SURFACE_ROWS.some((row) => row.tool === name), `no row for ${name}`);
    }
    assert.deepEqual(
      [...new Set(SURFACE_ROWS.map((row) => row.tool))].sort(),
      [...SURFACE_TOOL_NAMES].sort(),
      'the table and the tool list agree',
    );
    assert.ok(SURFACE_ROWS.some((row) => row.rootKind === 'attached-root'), 'secondary roots have surface rows');
  });

  test('dimensions and codes are from the existing vocabulary', () => {
    const rootKinds = new Set(['managed', 'attached', 'scratch', 'projectless', 'attached-root']);
    const targets = new Set(['workspace', 'scratch', '-']);
    const hostAllow = new Set(['allowed', 'not-allowed', '-']);
    const capability = new Set(['present', 'missing', '-']);
    for (const row of SURFACE_ROWS) {
      assert.ok(rootKinds.has(row.rootKind), row.rootKind);
      assert.ok(targets.has(row.target), row.target);
      assert.ok(hostAllow.has(row.hostAllow), row.hostAllow);
      assert.ok(capability.has(row.capability), row.capability);
      if (row.verdict === 'refused') {
        assert.equal(typeof row.code, 'string', `${row.tool} has no code`);
        assert.equal(typeof row.alternative, 'string', `${row.tool} has no alternative`);
        assert.ok(
          AGENT_CODES.has(row.code) || CONTROLLER_CODES.has(row.code),
          `${row.tool} uses an unknown code ${row.code}`,
        );
      } else {
        assert.equal(row.code, undefined, `${row.tool} ok row carries a code`);
      }
    }
  });

  test('every row evaluates to its declared verdict', () => {
    for (const row of SURFACE_ROWS) {
      const result = evaluateSurface(row.tool, row);
      if (row.verdict === 'ok') {
        assert.deepEqual(result, { verdict: 'ok' }, `${row.tool} ${row.rootKind}/${row.target}`);
      } else {
        assert.deepEqual(result, {
          verdict: 'refused',
          code: row.code,
          alternative: row.alternative,
        }, `${row.tool} ${row.rootKind}/${row.target}`);
      }
    }
  });

  test('an unknown combination is a table bug, never a fallback', () => {
    assert.throws(
      () => evaluateSurface('tug_status', {
        rootKind: 'attached-root',
        target: 'workspace',
        hostAllow: '-',
        capability: '-',
      }),
      /no surface row/,
    );
  });

  test('status is the full list, stably sorted, with the declared shape', () => {
    const first = surfaceStatus();
    const second = surfaceStatus();
    assert.deepEqual(first, second);
    assert.equal(first.length, SURFACE_ROWS.length);
    for (const row of first) {
      assert.equal(typeof row.tool, 'string');
      assert.equal(typeof row.rootKind, 'string');
      assert.equal(typeof row.target, 'string');
      assert.equal(typeof row.hostAllow, 'string');
      assert.equal(typeof row.capability, 'string');
      assert.ok(row.verdict === 'ok' || row.verdict === 'refused');
      if (row.verdict === 'refused') {
        assert.equal(typeof row.code, 'string');
        assert.equal(typeof row.alternative, 'string');
      } else {
        assert.equal('code' in row, false);
        assert.equal('alternative' in row, false);
      }
    }
    const index = (row) => [
      SURFACE_TOOL_NAMES.indexOf(row.tool),
      ['managed', 'attached', 'scratch', 'projectless', 'attached-root'].indexOf(row.rootKind),
      ['workspace', 'scratch', '-'].indexOf(row.target),
      ['allowed', 'not-allowed', '-'].indexOf(row.hostAllow),
      ['present', 'missing', '-'].indexOf(row.capability),
    ];
    for (let i = 1; i < first.length; i += 1) {
      const left = index(first[i - 1]);
      const right = index(first[i]);
      const order = left.findIndex((value, position) => value !== right[position]);
      assert.ok(order === -1 || left[order] < right[order], `${first[i - 1].tool} sorts before ${first[i].tool}`);
    }
  });

  test('tug_status includes the full surface list on the managed path', async () => {
    const directory = temp('tug-surface-managed-status-');
    const configDir = temp('tug-surface-managed-status-config-');
    const stateDir = temp('tug-surface-managed-status-state-');
    writeHosts(configDir, { node: { ssh: 'test@127.0.0.1', port: 22, allow: ['workspace'] } });
    writeProject(directory, configDir, { name: 'surface-managed-status', excludes: [] });
    const oldConfig = process.env.TUG_CONFIG_DIR;
    const oldState = process.env.TUG_STATE_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    process.env.TUG_STATE_DIR = stateDir;
    const tools = [];
    const ctx = {
      location: { directory },
      tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
      session: { get: async () => ({ location: { directory } }) },
    };
    const client = {
      info: { capabilities: { 'workspace.probe': 1 } },
      request: async (method) => {
        if (method === 'workspace.probe') {
          return { state: 'READY', generation: 1, manifestDigest: '', recovery: false };
        }
        if (method === 'workspace.open') {
          return { root: '/srv/surface', generation: 1, manifestDigest: '', recovery: false, state: 'READY' };
        }
        throw new AgentError('SURFACE_STUB_REACHED', method);
      },
      close() {},
    };
    const cleanup = await plugin.setup(ctx, { connect: async () => client });
    try {
      const result = await tools.find((entry) => entry.name === 'tug_status').execute({ host: 'node' }, { sessionID: 'ses_status' });
      assert.deepEqual(result.output.surface, surfaceStatus());
      assert.ok(result.output.surface.length > 0);
    } finally {
      await cleanup();
      if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfig;
      if (oldState === undefined) delete process.env.TUG_STATE_DIR;
      else process.env.TUG_STATE_DIR = oldState;
    }
  });

  test('every tool description carries its generated Surface line', async () => {
    const directory = temp('tug-surface-description-');
    const configDir = temp('tug-surface-description-config-');
    writeHosts(configDir);
    writeProject(directory, configDir, { name: 'surface-description', excludes: [] });
    const oldConfig = process.env.TUG_CONFIG_DIR;
    process.env.TUG_CONFIG_DIR = configDir;
    const tools = [];
    const ctx = {
      location: { directory },
      tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
      session: { get: async () => ({ location: { directory } }) },
    };
    const cleanup = await plugin.setup(ctx);
    try {
      for (const tool of tools) {
        assert.ok(
          tool.description.endsWith(` ${surfaceSummary(tool.name)}`),
          `${tool.name} description lacks its surface summary`,
        );
        assert.match(tool.description, /(?:^| )Surface: /);
      }
    } finally {
      await cleanup();
      if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfig;
    }
  });

  test('the attached instruction is generated from the table and bounded', () => {
    const values = { host: 'worker', root: '/remote/tree', directory: '/workspace/project' };
    const instruction = attachedSurfaceInstruction(values);
    assert.ok(instruction.length <= 2000, `instruction is ${instruction.length} characters`);
    assert.equal(surfaceInstruction('managed', values), null);
    assert.equal(surfaceInstruction('projectless', values), null);
    assert.equal(surfaceInstruction('attached', values), instruction);

    const attachedRows = SURFACE_ROWS.filter((row) => row.rootKind === 'attached');
    const remoteNative = attachedRows
      .filter((row) => row.verdict === 'ok' && row.tool !== 'patch' && !row.tool.startsWith('tug_'))
      .map((row) => row.tool);
    for (const tool of remoteNative) {
      assert.ok(instruction.includes(tool), `instruction does not name native ${tool}`);
    }
    for (const row of attachedRows.filter((entry) => entry.verdict === 'refused' && entry.capability !== 'missing')) {
      assert.ok(instruction.includes(row.tool), `instruction does not name ${row.tool}`);
      assert.ok(instruction.includes(row.code), `instruction does not name ${row.code}`);
    }
    assert.ok(instruction.includes('workspace.attach@2'));
    assert.ok(instruction.includes('UNSUPPORTED_CAPABILITY'));
  });

  test('the attached instruction names the shell argv prefix', () => {
    const values = {
      host: 'worker',
      root: '/remote/tree',
      directory: '/workspace/project',
      shellArgv: ['bash', '-lc'],
    };
    const instruction = attachedSurfaceInstruction(values);
    assert.ok(instruction.length <= 2000, `instruction is ${instruction.length} characters`);
    assert.match(instruction, /shell runs as bash -lc plus the command/);
  });

  test('the attached instruction names secondary roots and their permission keys', () => {
    const values = {
      host: 'worker',
      root: '/remote/tree',
      directory: '/workspace/project',
      attachment: 'aosp',
      roots: [{ name: 'out', root: '/fast/aosp-out' }, { name: 'ccache', root: '/fast/ccache' }],
    };
    const instruction = attachedSurfaceInstruction(values);
    assert.ok(instruction.length <= 2000, `instruction is ${instruction.length} characters`);
    assert.match(instruction, /Seconda(?:ry|ries) roots/);
    assert.match(instruction, /tug:worker\/aosp@out\//);
    assert.match(instruction, /tug:worker\/aosp@ccache\//);
    assert.match(instruction, /\/fast\/aosp-out/);
    assert.ok(SURFACE_ROWS.some((row) => row.rootKind === 'attached-root' && row.tool === 'read'));
    assert.ok(SURFACE_ROWS.some((row) => row.rootKind === 'attached-root' && row.tool === 'shell'));
    assert.ok(SURFACE_ROWS.some((row) => row.rootKind === 'attached-root' && row.tool === 'patch' && row.code === 'ROUTE_UNSUPPORTED'));
  });
});

// ---------------------------------------------------------------------------
// Runtime drift: every plugin-enforced refusal row is executed against the real
// tool handler with a stubbed session, host registry and agent. A row that
// declares a code must produce that code before any workspace work.
// ---------------------------------------------------------------------------

const SENTINEL = 'SURFACE_STUB_REACHED';

function stubClient(capabilities) {
  return {
    info: { capabilities },
    request: async (method, params) => {
      if (method === 'workspace.attach') {
        return {
          workspaceId: params.workspaceId,
          root: '/remote/tree',
          kind: 'attached',
          state: 'ATTACHED',
          rootIdentity: { dev: 1, ino: 2 },
        };
      }
      if (method === 'workspace.status') {
        return {
          workspaceId: params.workspaceId,
          root: '/remote/tree',
          kind: 'attached',
          state: 'ATTACHED',
          generation: 0,
          manifestDigest: '',
          rootIdentity: { dev: 1, ino: 2 },
          identity: 'same',
          recovery: false,
        };
      }
      throw new AgentError(SENTINEL, `surface stub reached ${method}`);
    },
    close() {},
  };
}

function operationOf(row) {
  if (row.tool === 'tug_status') return row.rootKind === 'scratch' ? 'scratch' : 'workspace';
  if (row.tool === 'tug_run') return row.target === 'scratch' ? 'scratch' : 'workspace';
  if (row.tool === 'tug_sync' || row.tool === 'tug_recover' || row.tool === 'tug_gc') return 'workspace';
  return 'transfer';
}

function hostEntries(row) {
  const operation = operationOf(row);
  const allow = row.hostAllow === 'not-allowed' ? [] : [operation];
  if (row.rootKind === 'attached') {
    return {
      worker: {
        ssh: 'test@127.0.0.1',
        port: 22,
        allow: ['attach', ...allow],
        attachments: { aosp: { root: '/remote/tree' } },
      },
    };
  }
  return { node: { ssh: 'test@127.0.0.1', port: 22, allow } };
}

function setupCase(row) {
  const base = temp(`tug-surface-${row.tool}-`);
  const directory = path.join(base, 'project');
  const configDir = path.join(base, 'config');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.join(directory, 'out'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  writeHosts(configDir, hostEntries(row));
  if (row.rootKind === 'attached') {
    const projectFile = configPaths(directory, { configDir }).projectFile;
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(projectFile, JSON.stringify({
      version: 1,
      name: 'surface-attached',
      env: {},
      shell: 'bash',
      source: { kind: 'attached', host: 'worker', attachment: 'aosp' },
    }));
  } else if (row.rootKind !== 'projectless') {
    writeProject(directory, configDir, { name: 'surface-managed', excludes: [] });
  }
  return { base, directory, configDir, stateDir };
}

function inputFor(row) {
  const attached = row.rootKind === 'attached';
  const host = attached ? 'worker' : 'node';
  const target = row.target === '-' ? undefined : row.target;
  switch (row.tool) {
    case 'tug_status':
      return { host, ...(target === undefined ? {} : { target }) };
    case 'tug_sync':
      return { host, mode: 'plan' };
    case 'tug_run':
      return { host, argv: ['true'], ...(target === undefined ? {} : { target }) };
    case 'tug_recover':
      return { host };
    case 'tug_read':
      return { host, target: target ?? 'workspace', path: 'a.txt' };
    case 'tug_write':
      return { host, path: 'a.txt', content: 'x', ...(target === undefined ? {} : { target }) };
    case 'tug_edit':
      return { host, path: 'a.txt', oldString: 'a', newString: 'b' };
    case 'tug_upload':
      return { host, localPath: 'a.txt', remotePath: 'b.txt' };
    case 'tug_download':
      return { host, remotePath: 'a.txt', localPath: 'out.txt', ...(target === undefined ? {} : { target }) };
    case 'tug_fetch':
      return { host, artifact: 'a.txt', dest: 'out', ...(target === undefined ? {} : { target }) };
    case 'tug_gc':
      return { host };
    default:
      return {};
  }
}

async function invoke(row) {
  const fixture = setupCase(row);
  const oldConfig = process.env.TUG_CONFIG_DIR;
  const oldState = process.env.TUG_STATE_DIR;
  process.env.TUG_CONFIG_DIR = fixture.configDir;
  process.env.TUG_STATE_DIR = fixture.stateDir;
  const tools = [];
  const ctx = {
    location: { directory: '/different-server-directory' },
    tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
    session: { get: async () => ({ location: { directory: fixture.directory } }) },
    permission: { assert: async () => {} },
  };
  const capabilities = row.capability === 'missing' ? {} : { 'workspace.attach': 1 };
  const cleanup = await plugin.setup(ctx, {
    connect: async () => stubClient(capabilities),
    connectAttached: async () => stubClient(capabilities),
  });
  try {
    const definition = tools.find((tool) => tool.name === row.tool);
    assert.ok(definition, `missing tool ${row.tool}`);
    return await definition.execute(inputFor(row), { sessionID: `ses_${row.tool}` });
  } finally {
    await cleanup();
    if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
    else process.env.TUG_CONFIG_DIR = oldConfig;
    if (oldState === undefined) delete process.env.TUG_STATE_DIR;
    else process.env.TUG_STATE_DIR = oldState;
  }
}

describe('surface drift against the real tool handlers', () => {
  for (const row of SURFACE_ROWS.filter((entry) => entry.enforcedBy === 'plugin' && entry.tool.startsWith('tug_'))) {
    test(`${row.tool} ${row.rootKind}/${row.target}/${row.hostAllow}/${row.capability} -> ${row.code}`, async () => {
      await assert.rejects(invoke(row), (error) => {
        assert.equal(error.code, row.code, error.message);
        return true;
      });
    });
  }

  test('an agent-deep gc refusal stays declared without a plugin pre-emption', async () => {
    const row = SURFACE_ROWS.find((entry) => entry.tool === 'tug_gc' && entry.rootKind === 'attached');
    assert.equal(row?.enforcedBy, 'agent');
    assert.equal(row?.code, 'WORKSPACE_UNKNOWN');
    const fixture = setupCase({
      tool: 'tug_gc',
      rootKind: 'attached',
      target: '-',
      hostAllow: 'allowed',
      capability: '-',
    });
    const oldConfig = process.env.TUG_CONFIG_DIR;
    const oldState = process.env.TUG_STATE_DIR;
    process.env.TUG_CONFIG_DIR = fixture.configDir;
    process.env.TUG_STATE_DIR = fixture.stateDir;
    const tools = [];
    const ctx = {
      location: { directory: fixture.directory },
      tool: { transform: async (edit) => edit({ add: (tool) => tools.push(tool) }) },
      session: { get: async () => ({ location: { directory: fixture.directory } }) },
      permission: { assert: async () => {} },
    };
    const client = {
      request: async (method) => {
        if (method === 'store.gc') throw new AgentError('WORKSPACE_UNKNOWN', 'attached store');
        throw new AgentError(SENTINEL, method);
      },
      close() {},
    };
    const cleanup = await plugin.setup(ctx, { connect: async () => client });
    try {
      await assert.rejects(
        tools.find((entry) => entry.name === 'tug_gc').execute({ host: 'worker' }, { sessionID: 'ses_gc' }),
        (error) => error.code === 'WORKSPACE_UNKNOWN',
      );
    } finally {
      await cleanup();
      if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfig;
      if (oldState === undefined) delete process.env.TUG_STATE_DIR;
      else process.env.TUG_STATE_DIR = oldState;
    }
  });

  test('an attached native tool without workspace.attach fails with its declared code', async () => {
    const fixture = setupCase({
      tool: 'read',
      rootKind: 'attached',
      target: '-',
      hostAllow: '-',
      capability: 'missing',
    });
    const oldConfig = process.env.TUG_CONFIG_DIR;
    const oldState = process.env.TUG_STATE_DIR;
    process.env.TUG_CONFIG_DIR = fixture.configDir;
    process.env.TUG_STATE_DIR = fixture.stateDir;
    const native = new Map();
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'patch']) {
      native.set(name, {
        name,
        input: { type: 'object', properties: {} },
        execute: async () => ({ content: `local:${name}` }),
      });
    }
    const editor = {
      get: (name) => native.get(name),
      update: (name, change) => { const tool = native.get(name); if (tool) change(tool); },
      add: (tool) => native.set(tool.name, tool),
      remove: (name) => native.delete(name),
    };
    const ctx = {
      location: { directory: fixture.directory },
      tool: { transform: async (edit) => edit(editor) },
      session: { get: async () => ({ location: { directory: fixture.directory } }) },
      permission: { assert: async () => {} },
    };
    const cleanup = await plugin.setup(ctx, { connectAttached: async () => stubClient({}) });
    try {
      await assert.rejects(
        native.get('read').execute(
          { path: path.join(fixture.directory, 'src', 'a.txt') },
          { sessionID: 'ses_native_missing' },
        ),
        (error) => error.code === 'UNSUPPORTED_CAPABILITY',
      );
    } finally {
      await cleanup();
      if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfig;
      if (oldState === undefined) delete process.env.TUG_STATE_DIR;
      else process.env.TUG_STATE_DIR = oldState;
    }
  });

  test('a remote attached patch is ROUTE_UNSUPPORTED as the table declares', async () => {
    const fixture = setupCase({
      tool: 'patch',
      rootKind: 'attached',
      target: '-',
      hostAllow: '-',
      capability: '-',
    });
    const oldConfig = process.env.TUG_CONFIG_DIR;
    const oldState = process.env.TUG_STATE_DIR;
    process.env.TUG_CONFIG_DIR = fixture.configDir;
    process.env.TUG_STATE_DIR = fixture.stateDir;
    const native = new Map();
    for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'patch']) {
      native.set(name, {
        name,
        input: { type: 'object', properties: {} },
        execute: async () => ({ content: `local:${name}` }),
      });
    }
    const editor = {
      get: (name) => native.get(name),
      update: (name, change) => { const tool = native.get(name); if (tool) change(tool); },
      add: (tool) => native.set(tool.name, tool),
      remove: (name) => native.delete(name),
    };
    const ctx = {
      location: { directory: fixture.directory },
      tool: { transform: async (edit) => edit(editor) },
      session: { get: async () => ({ location: { directory: fixture.directory } }) },
      permission: { assert: async () => {} },
    };
    const cleanup = await plugin.setup(ctx, { connectAttached: async () => stubClient({ 'workspace.attach': 1 }) });
    try {
      await assert.rejects(
        native.get('patch').execute(
          { patchText: `*** Update File: ${path.join(fixture.directory, 'src', 'a.txt')}\n@@\n-a\n+b\n` },
          { sessionID: 'ses_native_patch' },
        ),
        (error) => error.code === 'ROUTE_UNSUPPORTED',
      );
    } finally {
      await cleanup();
      if (oldConfig === undefined) delete process.env.TUG_CONFIG_DIR;
      else process.env.TUG_CONFIG_DIR = oldConfig;
      if (oldState === undefined) delete process.env.TUG_STATE_DIR;
      else process.env.TUG_STATE_DIR = oldState;
    }
  });
});
