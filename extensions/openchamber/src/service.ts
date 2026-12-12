import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServiceHost } from '@openchamber/sdk';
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
  readConfigPointer,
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
import { marksFromRecords } from '../../../src/jobs/marks.js';
import { jobViewsForSessions, readJobRecords } from '../../../src/jobs/records.js';
import {
  formatKnownHostsLine,
  hostKeyFingerprint,
  hostKeyTrustAction,
  hostKeyTrustState,
  isHostKeyFingerprint,
  matchHostKeyFingerprint,
  preferredHostKey,
} from '../../../src/host-key.js';
import {
  expandSshPath,
  hostSpecFor,
  parseSshConfig,
  parseSshTarget,
  type SshConfig,
  type SshTarget,
} from '../../../src/ssh-config.js';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || '';
const stateRoot = configuredStateRoot();
const MAX_BODY = 1024 * 1024;

/** Use the directory the plugin resolved, even when the service did not inherit its environment. */
function usePluginConfigDir(): void {
  const pointer = readConfigPointer();
  if (pointer !== null) process.env.TUG_CONFIG_DIR = pointer;
}

usePluginConfigDir();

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

interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

function runCommand(file: string, args: readonly string[], timeout = 8000): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: error === null, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function sshTargetOf(value: unknown): SshTarget {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    throw new AgentError('INVALID_REQUEST', 'an SSH target is required');
  }
  const target = parseSshTarget(value);
  if (target === null) {
    throw new AgentError('INVALID_REQUEST', `invalid SSH target ${JSON.stringify(value)}`);
  }
  return target;
}

function portOf(value: unknown): number {
  if (value === undefined) return 22;
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AgentError('INVALID_REQUEST', 'port must be an integer between 1 and 65535');
  }
  return port;
}

interface HostKey {
  readonly host: string;
  readonly type: string;
  readonly key: string;
  readonly line: string;
}

async function scanHostKeys(host: string, port: number): Promise<HostKey[]> {
  const result = await runCommand('ssh-keyscan', ['-T', '5', '-p', String(port), host]);
  if (!result.ok || result.stdout.trim() === '') return [];
  const keys: HostKey[] = [];
  for (const raw of result.stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [keyHost, type, key] = line.split(/\s+/);
    if (!keyHost || !type || !key || !/^[A-Za-z0-9+/=]+$/.test(key)) continue;
    if (!/^ssh-|^ecdsa-/.test(type)) continue;
    keys.push({ host: keyHost, type, key, line });
  }
  return keys;
}

interface SshHostConfig extends SshConfig {
  readonly lookupHost: string;
}

/** A config-derived name is only usable when it cannot become an ssh-keyscan option. */
function usableLookupHost(value: string | null): string | null {
  return value !== null && value !== '' && !value.startsWith('-') && !/\s/.test(value) ? value : null;
}

/** The target's effective ssh configuration, or the current defaults when `ssh -G` fails. */
async function sshHostConfig(target: SshTarget, port: number): Promise<SshHostConfig> {
  const home = os.homedir();
  const fallback: SshHostConfig = {
    hostname: null,
    hostkeyalias: null,
    userKnownHostsFiles: [
      path.join(home, '.ssh', 'known_hosts'),
      path.join(home, '.ssh', 'known_hosts2'),
    ],
    globalKnownHostsFiles: ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2'],
    lookupHost: target.host,
  };
  const result = await runCommand(
    'ssh',
    ['-G', '-o', 'BatchMode=yes', '-p', String(port), target.target],
    5000,
  );
  if (!result.ok) return fallback;
  const parsed = parseSshConfig(result.stdout);
  const lookupHost = usableLookupHost(parsed.hostkeyalias)
    ?? usableLookupHost(parsed.hostname)
    ?? target.host;
  return {
    ...parsed,
    userKnownHostsFiles: parsed.userKnownHostsFiles.map((file) => expandSshPath(file, home)),
    globalKnownHostsFiles: parsed.globalKnownHostsFiles.map((file) => expandSshPath(file, home)),
    lookupHost,
  };
}

/** Every known_hosts file ssh reported, concatenated; a missing file is simply empty. */
function readKnownHostsFiles(files: readonly string[]): string {
  const parts: string[] = [];
  for (const file of files) {
    try {
      parts.push(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return parts.join('\n');
}

async function fingerprintOf(key: HostKey): Promise<string> {
  const temporary = path.join(dataDir, `.hostkey-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(temporary, `${key.type} ${key.key}\n`, { mode: 0o600 });
    const result = await runCommand('ssh-keygen', ['-lf', temporary, '-E', 'sha256']);
    if (result.ok) {
      const match = /(SHA256:[A-Za-z0-9+/]+)/.exec(result.stdout);
      if (match) return match[1]!;
    }
  } catch {
    // Fall through to the in-process fingerprint.
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return hostKeyFingerprint(key.key);
}

function sshCommandArgs(ssh: string, port: number, command: string): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=5',
    '-p', String(port),
    ssh,
    command,
  ];
}

async function probeHost(target: SshTarget, port: number): Promise<Record<string, unknown>> {
  const config = await sshHostConfig(target, port);
  const keys = await scanHostKeys(config.lookupHost, port);
  const key = preferredHostKey(keys);
  const fingerprint = key === null ? null : await fingerprintOf(key);
  const knownHosts = readKnownHostsFiles([
    ...config.userKnownHostsFiles,
    ...config.globalKnownHostsFiles,
  ]);
  const state = key === null
    ? null
    : hostKeyTrustState(knownHosts, config.lookupHost, port, key.type, key.key);
  const known = state?.known ?? false;
  const changed = state?.changed ?? null;
  const revoked = state?.revoked ?? null;
  const check = await runCommand('ssh', sshCommandArgs(target.target, port, 'tug-agent --version'), 10000);
  let agentVersion: string | null = null;
  let doctor: unknown = null;
  if (check.ok) {
    agentVersion = /tug-agent\s+([^\s]+)/.exec(check.stdout)?.[1] ?? check.stdout.trim() ?? null;
    const doctorResult = await runCommand('ssh', sshCommandArgs(target.target, port, 'tug-agent doctor --json'), 15000);
    if (doctorResult.ok) {
      try {
        doctor = JSON.parse(doctorResult.stdout);
      } catch {
        // The version check already succeeded; doctor is optional.
      }
    }
  }
  // A scanned key plus strict-host-key failure is "not trusted yet", not "unreachable".
  const hostKeyUntrusted = !check.ok && key !== null && /host key verification failed/i.test(check.stderr);
  return {
    hostSpec: hostSpecFor(config.lookupHost, port),
    ...(key === null
      ? { hostKey: null }
      : { hostKey: { type: key.type, fingerprint, line: key.line, known } }),
    ...(changed === null
      ? {}
      : { hostKeyChanged: { type: changed.type, fingerprint: changed.fingerprint } }),
    ...(revoked === null ? {} : { hostKeyRevoked: true }),
    reachable: check.ok,
    ...(hostKeyUntrusted ? { hostKeyUntrusted: true } : {}),
    agentVersion,
    ...(doctor === null ? {} : { doctor }),
    ...(check.ok ? {} : { error: (check.stderr || 'ssh failed').trim().slice(0, 500) }),
  };
}

async function trustHost(target: SshTarget, port: number, expectedFingerprint: unknown): Promise<Record<string, unknown>> {
  if (!isHostKeyFingerprint(expectedFingerprint)) {
    throw new AgentError('INVALID_REQUEST', 'the SHA-256 fingerprint shown for the host key is required before trusting it');
  }
  const config = await sshHostConfig(target, port);
  const keys = await scanHostKeys(config.lookupHost, port);
  if (keys.length === 0) return { trusted: false, error: 'no SSH host key was returned' };
  const scanned = [];
  for (const key of keys) scanned.push({ key, fingerprint: await fingerprintOf(key) });
  const match = matchHostKeyFingerprint(scanned, expectedFingerprint);
  if (!match.ok) throw new AgentError('HOST_KEY_MISMATCH', match.error);
  const key = match.key;
  const spec = hostSpecFor(config.lookupHost, port);
  const line = formatKnownHostsLine(spec, key.type, key.key);
  if (line === null) {
    throw new AgentError('INVALID_REQUEST', 'the scanned host key is malformed and cannot be written');
  }
  const knownHosts = readKnownHostsFiles([
    ...config.userKnownHostsFiles,
    ...config.globalKnownHostsFiles,
  ]);
  const decision = hostKeyTrustAction(knownHosts, config.lookupHost, port, key.type, key.key);
  if (decision.action === 'revoked') {
    throw new AgentError(
      'HOST_KEY_REVOKED',
      `the host key is marked @revoked in known_hosts (${decision.key.host}); it cannot be trusted until that revocation is removed`,
    );
  }
  if (decision.action === 'known') {
    return { trusted: true, alreadyKnown: true, fingerprint: match.fingerprint, hostSpec: spec, line };
  }
  if (decision.action === 'changed') {
    throw new AgentError(
      'HOST_KEY_CHANGED',
      `the host key for ${spec} changed: the pinned ${decision.key.type} fingerprint is ${decision.key.fingerprint}, but the host now offers a different ${key.type} key (${match.fingerprint}); run ssh-keygen -R '${spec}' on the machine that runs the service, then Check again`,
    );
  }
  const file = config.userKnownHostsFiles[0];
  if (!file) {
    throw new AgentError(
      'INVALID_REQUEST',
      `ssh reports no userknownhostsfile for ${spec}; Tug cannot pin a host key`,
    );
  }
  const parent = path.dirname(file);
  if (!fs.existsSync(parent)) {
    if (file === path.join(os.homedir(), '.ssh', 'known_hosts')) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    } else {
      throw new AgentError(
        'INVALID_REQUEST',
        `the known_hosts directory ${parent} does not exist; create it first`,
      );
    }
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${separator}${line}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows does not implement POSIX modes.
  }
  return { trusted: true, alreadyKnown: false, fingerprint: match.fingerprint, hostSpec: spec, line };
}

type ServiceHostClient = ReturnType<typeof createServiceHost>;

let marksClient: ServiceHostClient | null | undefined;
let marksBusy = false;
let marksUnavailable = false;
const appliedMarks = new Map<string, string>();

function marksHost(): ServiceHostClient | null {
  if (marksClient !== undefined) return marksClient;
  try {
    marksClient = createServiceHost({ env: process.env });
  } catch {
    marksClient = null;
  }
  return marksClient;
}

/**
 * Push live-job marks to the sidebar. The host draws them; this process is the only writer.
 * `setMark` to the same value is free, so a steady state costs nothing.
 */
async function syncMarks(): Promise<void> {
  if (marksBusy || marksUnavailable) return;
  marksBusy = true;
  try {
    const client = marksHost();
    if (client === null) return;
    const wanted = marksFromRecords(readJobRecords(stateRoot));
    for (const [sessionID, mark] of wanted) {
      if (appliedMarks.get(sessionID) === mark.text) continue;
      try {
        await client.setMark({ sessionId: sessionID }, { icon: 'server', tone: 'info', text: mark.text });
        appliedMarks.set(sessionID, mark.text);
      } catch (error) {
        if ((error as { code?: unknown }).code === 'NOT_GRANTED') {
          marksUnavailable = true;
          console.warn('tug marks: the sidebar-mark capability is not approved');
          return;
        }
        throw error;
      }
    }
    for (const sessionID of [...appliedMarks.keys()]) {
      if (wanted.has(sessionID)) continue;
      try {
        await client.setMark({ sessionId: sessionID }, null);
      } catch {
        // A vanished session already shows nothing; keep the map clean.
      }
      appliedMarks.delete(sessionID);
    }
  } catch (error) {
    console.warn(`tug marks: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    marksBusy = false;
  }
}

const server = http.createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) {
    return reply(response, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'invalid service token' } });
  }
  usePluginConfigDir();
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
    if (request.method === 'GET' && url.pathname === '/session-jobs') {
      const requested = (url.searchParams.get('session') ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .slice(0, 64);
      if (requested.length === 0 || requested.some((entry) => !/^[A-Za-z0-9_-]{1,128}$/.test(entry))) {
        return reply(response, 400, { ok: false, error: { code: 'INVALID_REQUEST', message: 'one or more session ids are required' } });
      }
      try {
        const jobs = jobViewsForSessions(readJobRecords(stateRoot), requested);
        return reply(response, 200, { ok: true, result: { jobs } });
      } catch (error) {
        return reply(response, 400, { ok: false, error: errorFields(error) });
      }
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
    if (url.pathname === '/host-probe' || url.pathname === '/trust-host') {
      try {
        const target = sshTargetOf(body.ssh);
        const portNumber = portOf(body.port);
        const result = url.pathname === '/host-probe'
          ? await probeHost(target, portNumber)
          : await trustHost(target, portNumber, body.fingerprint);
        return reply(response, 200, { ok: true, result });
      } catch (error) {
        return reply(response, 400, { ok: false, error: errorFields(error) });
      }
    }

    const directory = directoryOf(body);
    lastDirectory = directory;

    if (url.pathname === '/hosts' || url.pathname === '/project' || url.pathname === '/config') {
      const configDirectory = configDirectoryOf(directory);
      const current = loadConfigDocuments(configDirectory);
      const hosts = url.pathname === '/project' ? current.hosts : body.hosts;
      const project = url.pathname === '/hosts' ? current.project : body.project;
      const result = saveConfigDocuments(configDirectory, hosts, project, {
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
  usePluginConfigDir();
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
  void syncMarks();
}, 5000).unref();

const shutdown = (): void => {
  removeServiceHeartbeat();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
