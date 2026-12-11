#!/usr/bin/env node
/**
 * Check the live OpenCode/OpenChamber contract Tug's attached routing depends on.
 *
 * Downloads the latest @openchamber/web tarball (its bundled OpenCode server), loads the built Tug
 * plugin and a probe plugin into that server, then compares the effective tool catalog with
 * NATIVE_TOOL_CONTRACT. No Nix and no OpenCode binary are required. Fails naming the missing tool,
 * input field, output shape or plugin API.
 *
 * Run after `npm run build`; `npm run check:contract`.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_START_TIMEOUT_MS = 60_000;
const REPORT_TIMEOUT_MS = 60_000;

function fail(message) {
  throw new Error(message);
}

function requireNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 14)) {
    fail(`Node ${process.versions.node} is too old; the bundled OpenCode server needs >=24.14`);
  }
}

/** One structural summary the check can validate without importing Effect. */
function outputShape(schema) {
  if (schema === undefined || schema === null) return { kind: 'none' };
  const value = schema.ast ?? schema;
  const describe = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 8) return { kind: 'unknown' };
    switch (node._tag) {
      case 'String':
        return { kind: 'string' };
      case 'Number':
        return { kind: 'number' };
      case 'Boolean':
        return { kind: 'boolean' };
      case 'Null':
        return { kind: 'null' };
      case 'Undefined':
      case 'Void':
        return { kind: 'undefined' };
      case 'Literal':
        return { kind: 'literal', value: node.literal };
      case 'Union':
        return { kind: 'union', options: (node.types ?? []).map((entry) => describe(entry, depth + 1)) };
      case 'Arrays':
        return { kind: 'array', element: describe(node.rest?.[0] ?? node.elements?.[0], depth + 1) };
      case 'Objects':
        return {
          kind: 'object',
          fields: (node.propertySignatures ?? []).map((property) => ({
            name: String(property.name),
            optional: property.context?.isOptional === true || property.type?.context?.isOptional === true,
            shape: describe(property.type, depth + 1),
          })),
        };
      default:
        if (node.type !== undefined) return describe(node.type, depth + 1);
        return { kind: 'unknown', tag: String(node._tag ?? '') };
    }
  };
  return describe(value, 0);
}

function accepts(shape, value) {
  switch (shape?.kind) {
    case 'any':
    case 'unknown':
      return false;
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'undefined':
      return value === undefined;
    case 'literal':
      return Object.is(value, shape.value);
    case 'union':
      return shape.options.some((option) => accepts(option, value));
    case 'array':
      return Array.isArray(value) && value.every((entry) => accepts(shape.element, entry));
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const declared = new Set(shape.fields.map((field) => field.name));
      if (!Object.keys(value).every((key) => declared.has(key))) return false;
      return shape.fields.every((field) => {
        const present = Object.prototype.hasOwnProperty.call(value, field.name) && value[field.name] !== undefined;
        if (!present) return field.optional;
        return accepts(field.shape, value[field.name]);
      });
    }
    default:
      return false;
  }
}

function packageVersion(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

function fetchServer(server, url, token, timeoutMs = 5_000) {
  return fetch(url, {
    headers: { authorization: `Basic ${Buffer.from(`opencode:${token}`).toString('base64')}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const PROBE_SOURCE = `import fs from 'node:fs'

const toolFields = (input) => {
  if (input === null || (typeof input !== 'object' && typeof input !== 'function')) return []
  const ast = input.ast ?? input
  if (Array.isArray(ast.propertySignatures)) {
    return ast.propertySignatures.map((entry) => String(entry?.name ?? '')).filter(Boolean)
  }
  if (ast.properties !== null && typeof ast.properties === 'object' && !Array.isArray(ast.properties)) {
    return Object.keys(ast.properties)
  }
  return []
}

const outputShape = (schema) => {
  if (schema === undefined || schema === null) return { kind: 'none' }
  const value = schema.ast ?? schema
  const describe = (node, depth) => {
    if (node === null || typeof node !== 'object' || depth > 8) return { kind: 'unknown' }
    switch (node._tag) {
      case 'String': return { kind: 'string' }
      case 'Number': return { kind: 'number' }
      case 'Boolean': return { kind: 'boolean' }
      case 'Null': return { kind: 'null' }
      case 'Undefined':
      case 'Void': return { kind: 'undefined' }
      case 'Literal': return { kind: 'literal', value: node.literal }
      case 'Union': return { kind: 'union', options: (node.types ?? []).map((entry) => describe(entry, depth + 1)) }
      case 'Arrays': return { kind: 'array', element: describe(node.rest?.[0] ?? node.elements?.[0], depth + 1) }
      case 'Objects':
        return {
          kind: 'object',
          fields: (node.propertySignatures ?? []).map((property) => ({
            name: String(property.name),
            optional: property.context?.isOptional === true || property.type?.context?.isOptional === true,
            shape: describe(property.type, depth + 1),
          })),
        }
      default:
        if (node.type !== undefined) return describe(node.type, depth + 1)
        return { kind: 'unknown', tag: String(node._tag ?? '') }
    }
  }
  return describe(value, 0)
}

export default {
  id: 'tug-contract-probe',
  async setup(ctx) {
    const report = {
      version: ctx.app?.version ?? null,
      tugLoaded: false,
      tools: {},
      apis: {},
      routing: null,
      errors: [],
    }
    const names = ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'patch']
    for (let attempt = 0; attempt < 300; attempt += 1) {
      try {
        const tools = await ctx.tool.list()
        if (tools.some((tool) => tool.id === 'tug_status') || attempt === 299) {
          report.tugLoaded = tools.some((tool) => tool.id === 'tug_status')
          for (const name of names) {
            const tool = tools.find((entry) => entry.id === name)
            if (tool) report.tools[name] = { fields: toolFields(tool.input), output: outputShape(tool.output) }
          }
          report.apis = {
            'session.instructions.entry.put': typeof ctx.session?.instructions?.entry?.put === 'function',
            'permission.assert': typeof ctx.permission?.assert === 'function',
            'session.synthetic': typeof ctx.session?.synthetic === 'function',
            'storage.get': typeof ctx.storage?.get === 'function',
            'event.subscribe': typeof ctx.event?.subscribe === 'function',
          }
          try {
            for (let routingAttempt = 0; routingAttempt < 100; routingAttempt += 1) {
              try {
                report.routing = JSON.parse(fs.readFileSync(process.env.TUG_ROUTING_FILE, 'utf8'))
                break
              } catch {
                await new Promise((resolve) => setTimeout(resolve, 50))
              }
            }
            if (report.routing === null) report.errors.push('routing: the plugin did not write ' + process.env.TUG_ROUTING_FILE)
          } catch (error) {
            report.errors.push('routing: ' + String(error?.message ?? error))
          }
          break
        }
      } catch (error) {
        report.errors.push(String(error?.stack ?? error))
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    fs.writeFileSync(process.env.CONTRACT_REPORT, JSON.stringify(report, null, 2))
  },
}
`;

async function main() {
  requireNode();

  const contractPath = path.join(root, 'dist/plugin/native-contract.js');
  if (!fs.existsSync(contractPath)) {
    fail('dist/plugin/native-contract.js is missing; run `npm run build` first');
  }
  const contract = await import(pathToFileURL(contractPath).href);
  const pluginDir = path.join(root, 'extensions/openchamber/plugin');
  if (!fs.existsSync(path.join(pluginDir, 'dist/plugin/index.js'))) {
    fail('extensions/openchamber/plugin/dist/plugin/index.js is missing; run `npm run build` first');
  }

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-contract-'));
  let server;
  try {
    const packed = JSON.parse(execFileSync('npm', [
      'pack',
      '@openchamber/web@latest',
      '--pack-destination',
      temporary,
      '--json',
    ], { cwd: temporary, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    const tarball = path.join(temporary, packed[0]?.filename ?? '');
    if (!packed[0]?.filename || !fs.existsSync(tarball)) fail('npm pack @openchamber/web@latest did not produce a tarball');
    const extracted = path.join(temporary, 'web');
    fs.mkdirSync(extracted, { recursive: true });
    execFileSync('tar', ['-xzf', tarball, '-C', extracted], { stdio: 'ignore' });
    const packageDir = path.join(extracted, 'package');
    const serverEntry = path.join(packageDir, 'build/opencode-server/serve.mjs');
    if (!fs.existsSync(serverEntry)) fail('the latest @openchamber/web no longer ships build/opencode-server/serve.mjs');
    const openchamberVersion = packageVersion(packageDir);

    const project = path.join(temporary, 'project');
    const home = path.join(temporary, 'home');
    const probe = path.join(temporary, 'probe');
    const state = path.join(temporary, 'state');
    const reportPath = path.join(temporary, 'report.json');
    for (const directory of [project, home, probe, state]) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(probe, 'package.json'), JSON.stringify({
      name: 'tug-contract-probe',
      version: '0.0.0',
      private: true,
      type: 'module',
      exports: { '.': './index.js' },
    }));
    fs.writeFileSync(path.join(probe, 'index.js'), PROBE_SOURCE);

    const port = await freePort();
    const token = crypto.randomBytes(24).toString('base64url');
    const config = {
      $schema: 'https://opencode.ai/config.json',
      plugins: [pluginDir, probe],
    };
    const environment = {
      ...process.env,
      HOME: home,
      OPENCODE_CONFIG_DIR: path.join(home, '.config', 'opencode'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DB: path.join(temporary, 'opencode.db'),
      OPENCODE_PASSWORD: token,
      OPENCODE_SERVER_PASSWORD: token,
      CONTRACT_REPORT: reportPath,
      TUG_STATE_DIR: state,
      TUG_ROUTING_FILE: path.join(state, 'routing.json'),
    };
    let stdout = '';
    let stderr = '';
    server = spawn(process.execPath, [serverEntry, 'serve', '--port', String(port)], {
      cwd: project,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-32_000); });
    server.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-32_000); });

    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
    let info = null;
    while (Date.now() < deadline) {
      try {
        const response = await fetchServer(server, `${origin}/api/info`, token, 2_000);
        if (response.ok) {
          info = await response.json();
          break;
        }
      } catch {
        // not listening yet
      }
      await sleep(250);
    }
    if (info === null) {
      fail(`the bundled OpenCode server did not start\n${stderr || stdout}`);
    }

    const reportDeadline = Date.now() + REPORT_TIMEOUT_MS;
    while (Date.now() < reportDeadline && !fs.existsSync(reportPath)) {
      try {
        await fetchServer(server, `${origin}/api/location?directory=${encodeURIComponent(project)}`, token);
      } catch {
        // the location request is retried until the report exists
      }
      await sleep(500);
    }
    if (!fs.existsSync(reportPath)) {
      fail(`the plugin did not report within ${REPORT_TIMEOUT_MS / 1000}s\n${stderr || stdout}`);
    }
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    if (report.errors?.length > 0) fail(`probe errors:\n${report.errors.join('\n')}`);
    if (!report.tugLoaded) fail('the Tug plugin did not load; tug_status is not registered');

    const problems = [];
    for (const [name, tool] of Object.entries(contract.NATIVE_TOOL_CONTRACT)) {
      const observed = report.tools[name];
      if (observed === undefined) {
        problems.push(`missing native tool "${name}"`);
        continue;
      }
      for (const field of tool.fields) {
        if (!observed.fields.includes(field)) problems.push(`native tool "${name}" lacks input "${field}"`);
      }
      if (tool.output !== undefined && !accepts(observed.output, tool.output)) {
        problems.push(`native tool "${name}" output schema rejects the attached result`);
      }
    }
    for (const api of contract.PLUGIN_API_PATHS) {
      if (report.apis[api] !== true) problems.push(`missing plugin API "${api}"`);
    }
    if (report.routing === null) {
      problems.push('the plugin did not write its routing status');
    } else if (report.routing.state !== 'ok') {
      problems.push(`routing is ${String(report.routing.state)}: ${(report.routing.missing ?? []).join(', ') || 'no detail'}`);
    }
    if (problems.length > 0) {
      fail(problems.join('\n'));
    }

    process.stdout.write(
      `contract ok: OpenChamber ${openchamberVersion}, OpenCode ${info.version ?? report.version}; `
      + `${Object.keys(contract.NATIVE_TOOL_CONTRACT).length} native tools, `
      + `${contract.PLUGIN_API_PATHS.length} plugin APIs, routing ok\n`,
    );
  } finally {
    if (server !== undefined && server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => server.once('exit', resolve)),
        sleep(5_000).then(() => { if (server.exitCode === null) server.kill('SIGKILL'); }),
      ]);
    }
    if (process.env.TUG_CONTRACT_KEEP === '1') {
      process.stderr.write(`contract workspace kept at ${temporary}\n`);
    } else {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`contract: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
