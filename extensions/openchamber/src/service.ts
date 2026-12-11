import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hostAllows,
  isOpenChamberInternalDirectory,
  loadConfigDocuments,
  loadDefaults,
  loadSessionConfig,
  saveConfigDocuments,
  saveDefaults,
  workspaceLabel,
} from '../../../src/config.js';
import type { HostConfig, HostOperation, WorkspaceConfig } from '../../../src/config.js';
import { TugError, friendlyErrorMessage } from '../../../src/errors.js';
import { agentPathOverride, assertNoRemovedEnvironment } from '../../../src/env.js';
import {
  configuredStateRoot,
  removeServiceHeartbeat,
  writeRuntimePointer,
  writeServiceHeartbeat,
} from '../../../src/jobs/paths.js';
import { poolSummary, replicaState, attachedState } from '../../../src/status.js';
import { AgentError } from '../../../src/protocol/errors.js';
import { endpointIdentity, connectionOptionsFor } from '../../../src/protocol/transport.js';
import { connectAttached, attachedTarget, probeAttached } from '../../../src/attached.js';
import { ensureSupervisor, type SupervisorState } from './supervisor-launch.js';
import {
  connectSsh,
  inspectRecovery,
  openWorkspaceReadOnly,
  poolStatus,
  status,
  syncWorkspace,
} from '../../../src/protocol/operations.js';
import type { GuestStatusView } from '@openchamber/sdk';
import { statusView, type HostProbe } from '../../../src/status-view.js';
import { readRoutingStatus } from '../../../src/plugin/routing-status.js';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || '';
const MAX_BODY = 1024 * 1024;

if (!port || !token || !dataDir) {
  process.stderr.write('tug service: missing service environment\n');
  process.exit(1);
}

interface CacheEntry {
  at: number;
  view: GuestStatusView;
}

const cache = new Map<string, CacheEntry>();
let lastDirectory: string | null = null;

function reply(response: http.ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function errorFields(error: unknown): { code: string; message: string } {
  if (error instanceof AgentError) return { code: error.code, message: friendlyErrorMessage(error) };
  if (error instanceof TugError) return { code: error.code, message: friendlyErrorMessage(error) };
  if (error instanceof Error) return { code: 'INTERNAL', message: friendlyErrorMessage(error) };
  return { code: 'INTERNAL', message: String(error) };
}

function errorLabel(error: unknown): string {
  const code = error instanceof AgentError || error instanceof TugError ? error.code : 'INTERNAL';
  switch (code) {
    case 'WORKSPACE_BUSY':
    case 'lease-busy':
      return 'Busy';
    case 'RECOVERY_REQUIRED':
      return 'Recovery needed';
    case 'NOT_INITIALIZED':
    case 'WORKSPACE_UNKNOWN':
      return 'Not synced';
    case 'config-missing':
      return 'Run tug init';
    case 'config-invalid':
    case 'config-legacy':
      return 'Legacy configuration';
    case 'node-unreachable':
    case 'ssh-auth-failed':
    case 'host-key-mismatch':
      return 'Unreachable';
    default:
      return code;
  }
}

async function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        request.destroy();
        reject(new AgentError('INVALID_REQUEST', 'request body too large'));
      }
    });
    request.on('end', () => {
      try {
        const value = JSON.parse(body || '{}') as unknown;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object');
        resolve(value as Record<string, unknown>);
      } catch (error) {
        reject(new AgentError('INVALID_REQUEST', error instanceof Error ? error.message : String(error)));
      }
    });
  });
}

function directoryOf(value: Record<string, unknown>): string {
  const directory = value.directory;
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new AgentError('INVALID_REQUEST', 'an absolute project directory is required');
  }
  return directory;
}

function directoryOfQuery(value: string | null): string {
  if (!value || !path.isAbsolute(value)) {
    throw new AgentError('INVALID_REQUEST', 'an absolute project directory is required');
  }
  return value;
}

/** The project whose configuration the panel edits; projectless chats edit the default project. */
function configDirectoryOf(directory: string): string {
  try {
    return loadSessionConfig(directory).config.dir;
  } catch (error) {
    if (!(error instanceof TugError)) throw error;
    if (isOpenChamberInternalDirectory(directory)) {
      const defaults = loadDefaults();
      if (defaults.directory) return defaults.directory;
      throw error;
    }
    if (error.code === 'config-missing' || error.code === 'config-invalid' || error.code === 'config-legacy') return directory;
    throw error;
  }
}

function hostOf(config: WorkspaceConfig, value: Record<string, unknown>, operation: HostOperation): HostConfig {
  const alias = value.host;
  if (typeof alias !== 'string' || !config.hosts[alias]) {
    throw new AgentError('INVALID_REQUEST', `unknown host ${JSON.stringify(alias)}`);
  }
  const host = config.hosts[alias]!;
  if (!hostAllows(host, operation)) {
    throw new AgentError('HOST_NOT_ALLOWED', `host ${JSON.stringify(alias)} is not allowed for ${operation}`);
  }
  return host;
}

function agentPath(): string {
  return agentPathOverride() ?? 'tug-agent';
}

async function refresh(directory: string): Promise<GuestStatusView> {
  lastDirectory = directory;
  let config: WorkspaceConfig;
  let fallback = false;
  try {
    const resolved = loadSessionConfig(directory);
    config = resolved.config;
    fallback = resolved.fallback;
  } catch (error) {
    const fields = errorFields(error);
    const missing = fields.code === 'config-missing';
    const internal = missing && isOpenChamberInternalDirectory(directory);
    const defaultFailure = error instanceof TugError && error.details?.default === true;
    const text = defaultFailure
      ? `The configured Tug default workspace is unusable: ${fields.message}`
      : missing
        ? internal
          ? 'No project selected. Run `tug init` in a project, set a default workspace for sync, or use target="scratch" remotely.'
          : 'Tug is not configured for this project. Use the Tug panel or run `tug init`.'
        : `${fields.code}: ${fields.message}`;
    const view = statusView({
      kind: 'config-failure',
      text,
      tone: internal && !defaultFailure ? 'muted' : 'warning',
    });
    cache.set(directory, { at: Date.now(), view });
    return view;
  }

  const allowed = Object.keys(config.hosts).filter((alias) => hostAllows(config.hosts[alias]!, 'workspace'));
  if (config.attached) {
    const attachedHost = config.attached.host;
    const host = config.hosts[attachedHost];
    const alias = host?.alias ?? attachedHost;
    let probe: HostProbe;
    if (!host) {
      probe = { alias, ok: false, label: 'Configuration error', message: `the attached host ${attachedHost} is not configured` };
    } else {
      try {
        const target = attachedTarget(host, config.attached.attachment);
        const client = await connectAttached(target, connectionOptionsFor(host.transport, agentPath()));
        try {
          const value = await probeAttached(client, target);
          const state = attachedState(value.identity);
          probe = { alias, ok: true, state: { ...state, tooltip: state.nextStep }, pool: '' };
        } finally {
          client.close();
        }
      } catch (error) {
        probe = { alias, ok: false, label: errorLabel(error), message: errorFields(error).message };
      }
    }
    const view = statusView({ kind: 'hosts', fallbackLabel: null, probes: [probe], hidden: 0 });
    cache.set(directory, { at: Date.now(), view });
    return view;
  }
  const shown = allowed.slice(0, 12);
  const results = await Promise.allSettled(shown.map(async (alias) => {
    const host = config.hosts[alias]!;
    const client = await connectSsh(host, connectionOptionsFor(host.transport, agentPath()));
    try {
      const info = await status(client, config.name, host.root);
      let pool = null;
      {
        try {
          await openWorkspaceReadOnly(client, config.name, host.root);
        } catch {
          // Status remains useful without pool detail.
        }
        try {
          pool = await poolStatus(client, config.name, host.root);
        } catch {
          // A replica.list failure must not turn the host row into an error.
        }
      }
      return { info, summary: poolSummary({ supported: true, pool }) };
    } finally {
      client.close();
    }
  }));
  const probes: HostProbe[] = results.map((result, index) => {
    const alias = shown[index]!;
    return result.status === 'fulfilled'
      ? { alias, ok: true, state: replicaState(result.value.info), pool: result.value.summary.label }
      : { alias, ok: false, label: errorLabel(result.reason), message: errorFields(result.reason).message };
  });
  const view = statusView({
    kind: 'hosts',
    fallbackLabel: fallback ? workspaceLabel(config) : null,
    probes,
    hidden: allowed.length - shown.length,
    routing: readRoutingStatus(),
  });
  cache.set(directory, { at: Date.now(), view });
  return view;
}

const server = http.createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) {
    return reply(response, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'invalid service token' } });
  }
  try {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/health') {
      return reply(response, 200, { ok: true });
    }
    if (request.method === 'GET' && url.pathname === '/status-view') {
      const directory = url.searchParams.get('directory');
      if (!directory || !path.isAbsolute(directory)) {
        return reply(response, 200, statusView({ kind: 'no-directory' }));
      }
      const cached = cache.get(directory);
      const view = cached && Date.now() - cached.at < 15_000 ? cached.view : await refresh(directory);
      return reply(response, 200, view);
    }
    if (request.method === 'GET' && url.pathname === '/config') {
      try {
        return reply(response, 200, {
          ok: true,
          result: loadConfigDocuments(configDirectoryOf(directoryOfQuery(url.searchParams.get('directory')))),
        });
      } catch (error) {
        const fields = errorFields(error);
        return reply(response, 400, { ok: false, error: fields });
      }
    }
    if (request.method === 'GET' && url.pathname === '/default') {
      return reply(response, 200, { ok: true, result: loadDefaults() });
    }
    if (request.method !== 'POST') {
      return reply(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown service route' } });
    }

    const body = await readBody(request);
    if (url.pathname === '/default') {
      if (!Object.prototype.hasOwnProperty.call(body, 'directory')) {
        return reply(response, 400, { ok: false, error: { code: 'INVALID_REQUEST', message: 'directory is required; send null to clear the default' } });
      }
      if (body.directory !== null && (typeof body.directory !== 'string' || body.directory.length === 0 || !path.isAbsolute(body.directory))) {
        return reply(response, 400, { ok: false, error: { code: 'INVALID_REQUEST', message: 'directory must be an absolute project path or null' } });
      }
      try {
        let value: string | null = null;
        if (typeof body.directory === 'string') {
          const resolved = path.resolve(body.directory);
          if (isOpenChamberInternalDirectory(resolved)) {
            throw new AgentError('INVALID_REQUEST', 'an internal OpenChamber chat directory cannot be the default workspace');
          }
          value = fs.realpathSync(resolved);
        }
        const saved = saveDefaults(value);
        cache.clear();
        return reply(response, 200, { ok: true, result: saved });
      } catch (error) {
        return reply(response, 400, { ok: false, error: errorFields(error) });
      }
    }
    const directory = directoryOf(body);
    lastDirectory = directory;

    if (url.pathname === '/config') {
      const result = saveConfigDocuments(configDirectoryOf(directory), body.hosts, body.project, {
        ...(typeof body.revision === 'string' ? { expectedRevision: body.revision } : {}),
      });
      cache.delete(directory);
      return reply(response, 200, { ok: true, result });
    }

    const config = loadSessionConfig(directory).config;
    if (config.attached && (url.pathname === '/status' || url.pathname === '/plan' || url.pathname === '/recovery')) {
      throw new AgentError(
        'WORKSPACE_ATTACHED',
        `this project is attached to ${config.attached.host}:${config.attached.attachment}; ${url.pathname} is a managed-replica route. Use the Tug status view or the tug_status tool.`,
      );
    }
    const host = hostOf(config, body, 'workspace');

    if (url.pathname === '/status') {
      const client = await connectSsh(host, connectionOptionsFor(host.transport, agentPath()));
      try {
        const info = await status(client, config.name, host.root);
        cache.delete(directory);
        return reply(response, 200, { ok: true, result: { workspace: workspaceLabel(config), host: host.alias, ...info } });
      } finally {
        client.close();
      }
    }
    if (url.pathname === '/plan') {
      const excludes = [...new Set([...config.excludes, ...(Array.isArray(body.excludes) ? body.excludes.map(String) : [])])];
      const client = await connectSsh(host, connectionOptionsFor(host.transport, agentPath()));
      try {
        const result = await syncWorkspace(client, {
          workspaceId: config.name,
          source: config.dir,
          root: host.root,
          hostIdentity: endpointIdentity(host.transport),
          excludes,
          only: [...(config.only ?? [])],
          mode: 'plan',
        });
        cache.delete(directory);
        return reply(response, 200, {
          ok: true,
          result: {
            workspace: workspaceLabel(config),
            host: host.alias,
            mode: 'plan',
            planDigest: result.planDigest,
            planToken: result.planToken ?? null,
            changes: result.changes.length,
            needed: result.needed.length,
            source: result.source,
            items: result.changes.slice(0, 200),
          },
        });
      } finally {
        client.close();
      }
    }
    if (url.pathname === '/recovery') {
      const client = await connectSsh(host, connectionOptionsFor(host.transport, agentPath()));
      try {
        const result = await inspectRecovery(client, config.name, host.root);
        return reply(response, 200, { ok: true, result: { workspace: workspaceLabel(config), host: host.alias, ...result } });
      } finally {
        client.close();
      }
    }
    return reply(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown service route' } });
  } catch (error) {
    const fields = errorFields(error);
    return reply(response, 400, { ok: false, error: fields });
  }
});

server.listen(port, '127.0.0.1');
setInterval(() => {
  if (lastDirectory) void refresh(lastDirectory).catch(() => {});
}, 30_000).unref();

function packageVersion(): string {
  try {
    const value = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: unknown };
    return typeof value.version === 'string' ? value.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

try {
  assertNoRemovedEnvironment();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
const stateRoot = configuredStateRoot();
const version = packageVersion();
let lastSupervisor: SupervisorState | null = null;
const logSupervisor = (message: string): void => {
  console.warn(`tug supervisor: ${message}`);
};
const ensure = (): void => {
  void ensureSupervisor({ stateRoot, version, log: logSupervisor }).then((state) => {
    if (state === lastSupervisor) return;
    lastSupervisor = state;
    if (state === 'unavailable') logSupervisor('unavailable; background jobs stay bound to the OpenCode runtime');
    else if (state !== 'disabled') console.log(`tug supervisor: ${state}`);
  }).catch((error: unknown) => {
    logSupervisor(error instanceof Error ? error.message : String(error));
  });
};

try {
  writeRuntimePointer(stateRoot, process.pid);
  writeServiceHeartbeat();
} catch (error) {
  logSupervisor(`could not write the runtime pointer: ${error instanceof Error ? error.message : String(error)}`);
}
ensure();
setInterval(() => {
  try {
    writeServiceHeartbeat();
  } catch (error) {
    logSupervisor(`could not write the service heartbeat: ${error instanceof Error ? error.message : String(error)}`);
  }
  ensure();
}, 5000).unref();

const shutdown = (): void => {
  removeServiceHeartbeat();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
