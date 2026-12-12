import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';
import { PanelRequestError, panelLoadNotice, panelProjectNotice } from '../../../src/panel-notice.js';
import {
  hostSpecFor,
  parseSshTarget,
  removalSpecForHostField,
} from '../../../src/ssh-config.js';

interface IrohHostEntry {
  kind: 'iroh';
  nodeId: string;
  relay?: string;
  addrs?: string[];
}

interface AttachmentEntry {
  root: string;
  roots?: Record<string, string>;
}

interface HostEntry {
  ssh?: string;
  port?: number;
  transport?: IrohHostEntry;
  tags?: string[];
  allow?: string[];
  maxReplicas?: number;
  replicaIdleHours?: number;
  attachments?: Record<string, AttachmentEntry>;
}

interface HostsFile {
  version?: number;
  hosts: Record<string, HostEntry>;
}

interface ProjectFile {
  version?: number;
  name: string;
  scope?: 'name' | 'checkout';
  hosts?: string[];
  requires?: string[];
  roots?: Record<string, string>;
  rootBase?: string;
  excludes?: string[];
  only?: string[];
  env?: Record<string, string>;
  shell?: string;
  shellArgv?: string[];
  source?: { kind?: string; path?: string; host?: string; attachment?: string };
}

interface ConfigDocuments {
  projectId: string;
  workspaceRoot: string;
  hostsFile: string;
  projectFile: string;
  hosts: HostsFile;
  project: ProjectFile;
  configMissing?: boolean;
  revision: string;
}

interface ProbeResult {
  hostSpec?: string;
  hostKey?: { type?: string; fingerprint?: string; line?: string; known?: boolean } | null;
  hostKeyKnown?: { type?: string; fingerprint?: string; host?: string } | null;
  hostKeyChanged?: { type?: string; fingerprint?: string; host?: string; portless?: boolean } | null;
  hostKeyRevoked?: boolean;
  trustBlocked?: string | null;
  reachable?: boolean;
  hostKeyUntrusted?: boolean;
  agentVersion?: string | null;
  doctor?: unknown;
  error?: string;
}

const host = connectHost();
const directoryLabel = document.querySelector<HTMLParagraphElement>('#directory')!;
const notice = document.querySelector<HTMLDivElement>('#notice')!;
const hostsView = document.querySelector<HTMLDivElement>('#hosts')!;
const attachmentsView = document.querySelector<HTMLDivElement>('#attachments')!;
const hostsConfig = document.querySelector<HTMLTextAreaElement>('#hosts-config')!;
const projectConfig = document.querySelector<HTMLTextAreaElement>('#project-config')!;
const reload = document.querySelector<HTMLButtonElement>('#project-reload')!;
const saveJson = document.querySelector<HTMLButtonElement>('#save-json')!;
const jsonError = document.querySelector<HTMLParagraphElement>('#json-error')!;
const defaultDirectory = document.querySelector<HTMLInputElement>('#default-directory')!;
const defaultStatus = document.querySelector<HTMLParagraphElement>('#default-status')!;
const defaultError = document.querySelector<HTMLParagraphElement>('#default-error')!;
const setDefault = document.querySelector<HTMLButtonElement>('#set-default')!;
const useProjectDefault = document.querySelector<HTMLButtonElement>('#use-project-default')!;
const clearDefault = document.querySelector<HTMLButtonElement>('#clear-default')!;

const hostEditing = document.querySelector<HTMLParagraphElement>('#host-editing')!;
const hostAlias = document.querySelector<HTMLInputElement>('#host-alias')!;
const hostTransport = document.querySelector<HTMLSelectElement>('#host-transport')!;
const hostTags = document.querySelector<HTMLInputElement>('#host-tags')!;
const hostMaxReplicas = document.querySelector<HTMLInputElement>('#host-max-replicas')!;
const hostIdleHours = document.querySelector<HTMLInputElement>('#host-idle-hours')!;
const hostSshFields = document.querySelector<HTMLDivElement>('#host-ssh-fields')!;
const hostIrohFields = document.querySelector<HTMLDivElement>('#host-iroh-fields')!;
const hostSsh = document.querySelector<HTMLInputElement>('#host-ssh')!;
const hostPort = document.querySelector<HTMLInputElement>('#host-port')!;
const hostNode = document.querySelector<HTMLInputElement>('#host-node')!;
const hostRelay = document.querySelector<HTMLInputElement>('#host-relay')!;
const hostAddrs = document.querySelector<HTMLInputElement>('#host-addrs')!;
const allowWorkspace = document.querySelector<HTMLInputElement>('#allow-workspace')!;
const allowScratch = document.querySelector<HTMLInputElement>('#allow-scratch')!;
const allowTransfer = document.querySelector<HTMLInputElement>('#allow-transfer')!;
const allowAttach = document.querySelector<HTMLInputElement>('#allow-attach')!;
const hostCheck = document.querySelector<HTMLButtonElement>('#host-check')!;
const hostSave = document.querySelector<HTMLButtonElement>('#host-save')!;
const hostCancel = document.querySelector<HTMLButtonElement>('#host-cancel')!;
const hostProbe = document.querySelector<HTMLPreElement>('#host-probe')!;
const hostTrustRow = document.querySelector<HTMLDivElement>('#host-trust-row')!;

const projectMeta = document.querySelector<HTMLParagraphElement>('#project-meta')!;
const projectRestrict = document.querySelector<HTMLInputElement>('#project-restrict')!;
const projectHosts = document.querySelector<HTMLDivElement>('#project-hosts')!;
const projectRequires = document.querySelector<HTMLInputElement>('#project-requires')!;
const projectShell = document.querySelector<HTMLInputElement>('#project-shell')!;
const projectEnvNames = document.querySelector<HTMLInputElement>('#project-env-names')!;
const projectExcludes = document.querySelector<HTMLTextAreaElement>('#project-excludes')!;
const projectOnly = document.querySelector<HTMLTextAreaElement>('#project-only')!;
const projectPlan = document.querySelector<HTMLButtonElement>('#project-plan')!;
const projectSave = document.querySelector<HTMLButtonElement>('#project-save')!;
const projectResult = document.querySelector<HTMLPreElement>('#project-result')!;

let currentDirectory: string | null = null;
let effectiveDirectory: string | null = null;
let lastReadyDirectory: string | null | undefined;
let loadedDefault = defaultDirectory.value;
let loadVersion = 0;
let revision: string | null = null;
let documents: ConfigDocuments | null = null;
let editingAlias: string | null = null;
const drafts = new Map<string, { hosts: string; project: string }>();

interface ArmedConfirm {
  readonly button: HTMLButtonElement;
  readonly originalText: string;
  readonly originalLabel: string | null;
  readonly armedAt: number;
  readonly timer: number;
  readonly guard?: () => boolean;
}

type ArmedClick = 'none' | 'early' | 'ready';

let armedConfirm: ArmedConfirm | null = null;

/** Restore the text of an armed button; safe when a re-render already detached it. */
function disarmConfirm(): void {
  const armed = armedConfirm;
  if (armed === null) return;
  armedConfirm = null;
  window.clearTimeout(armed.timer);
  if (armed.button.isConnected) {
    armed.button.textContent = armed.originalText;
    if (armed.originalLabel === null) armed.button.removeAttribute('aria-label');
    else armed.button.setAttribute('aria-label', armed.originalLabel);
    delete armed.button.dataset.armed;
  }
}

/** The in-page two-step confirm: the first click arms, the second click within five seconds acts. */
function armConfirm(button: HTMLButtonElement, text: string, guard?: () => boolean): void {
  const originalText = button.textContent ?? '';
  const originalLabel = button.getAttribute('aria-label');
  disarmConfirm();
  button.dataset.armed = 'true';
  button.textContent = text;
  button.setAttribute('aria-label', text);
  const timer = window.setTimeout(() => {
    if (armedConfirm?.button === button) disarmConfirm();
  }, 5000);
  armedConfirm = {
    button,
    originalText,
    originalLabel,
    armedAt: Date.now(),
    timer,
    ...(guard === undefined ? {} : { guard }),
  };
}

/**
 * Only the confirming click on the armed button, and only after 350 ms so a double-click cannot
 * arm and confirm in one gesture. An early click keeps the button armed for a deliberate third.
 */
function takeArmed(button: HTMLButtonElement): ArmedClick {
  const armed = armedConfirm;
  if (armed === null || armed.button !== button) return 'none';
  if (Date.now() - armed.armedAt < 350) return 'early';
  if (armed.guard !== undefined && !armed.guard()) {
    disarmConfirm();
    return 'none';
  }
  disarmConfirm();
  return 'ready';
}

document.addEventListener('click', (event) => {
  if (armedConfirm === null) return;
  if (event.target instanceof Node && armedConfirm.button.contains(event.target)) return;
  disarmConfirm();
}, true);

let probeToken = 0;

/** Drop the probe result and make any in-flight probe response stale. */
function invalidateProbe(): void {
  probeToken += 1;
  hostProbe.hidden = true;
  hostProbe.textContent = '';
  hostTrustRow.replaceChildren();
}

/** Claim a token for one Check request; input changes claim the next one. */
function beginProbe(): number {
  probeToken += 1;
  return probeToken;
}

function showNotice(message: string, tone: 'info' | 'warning' | 'error' | 'success' = 'info'): void {
  notice.className = tone === 'error' ? 'error' : tone === 'success' ? 'ok' : tone === 'warning' ? 'warning' : '';
  notice.textContent = message;
}

function showInlineError(node: HTMLParagraphElement, message: string): void {
  node.textContent = message;
  node.hidden = false;
}

function clearInlineError(node: HTMLParagraphElement): void {
  node.textContent = '';
  node.hidden = true;
}

function parseObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${what} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${what} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

async function service(path: string, body: Record<string, unknown>): Promise<unknown> {
  const hostRoute = path === '/host-probe' || path === '/trust-host';
  if (!currentDirectory && !hostRoute) throw new Error('Open a project first.');
  const response = await host.serviceRequest({
    method: 'POST',
    path,
    body: JSON.stringify(currentDirectory === null ? body : { ...body, directory: currentDirectory }),
  });
  const parsed = JSON.parse(response.body || '{}') as { ok?: boolean; error?: { message?: string }; result?: unknown };
  if (response.status < 200 || response.status >= 300 || parsed.ok === false) {
    throw new Error(parsed.error?.message ?? `Tug service returned HTTP ${response.status}`);
  }
  return parsed.result ?? parsed;
}

async function loadDocuments(directory: string): Promise<ConfigDocuments> {
  const response = await host.serviceRequest({
    method: 'GET',
    path: `/config?directory=${encodeURIComponent(directory)}`,
    body: '',
  });
  const parsed = JSON.parse(response.body || '{}') as { ok?: boolean; error?: { code?: string; message?: string }; result?: ConfigDocuments };
  if (response.status < 200 || response.status >= 300 || parsed.ok === false || !parsed.result) {
    throw new PanelRequestError(
      parsed.error?.message ?? `Tug service returned HTTP ${response.status}`,
      parsed.error?.code,
    );
  }
  return parsed.result;
}

interface TugDefaults {
  version?: number;
  directory?: string;
}

async function loadDefault(preserveDraft = false): Promise<void> {
  try {
    const response = await host.serviceRequest({ method: 'GET', path: '/default', body: '' });
    const parsed = JSON.parse(response.body || '{}') as { ok?: boolean; result?: TugDefaults };
    if (response.status < 200 || response.status >= 300 || parsed.ok === false) return;
    const value = parsed.result?.directory ?? '';
    // A repeated ready may not replace what the user typed over the last loaded value.
    if (!preserveDraft || defaultDirectory.value === loadedDefault) defaultDirectory.value = value;
    loadedDefault = value;
    defaultStatus.textContent = value
      ? `Projectless chats use ${value}.`
      : 'No default. Projectless chats can use remote-only scratch.';
  } catch {
    defaultStatus.textContent = 'Default workspace unavailable.';
  }
}

async function saveDefault(value: string | null): Promise<void> {
  const response = await host.serviceRequest({
    method: 'POST',
    path: '/default',
    body: JSON.stringify({ directory: value }),
  });
  const parsed = JSON.parse(response.body || '{}') as { ok?: boolean; error?: { message?: string } };
  if (response.status < 200 || response.status >= 300 || parsed.ok === false) {
    throw new Error(parsed.error?.message ?? `Tug service returned HTTP ${response.status}`);
  }
  await loadDefault();
  if (currentDirectory === null && value !== null) {
    currentDirectory = value;
    directoryLabel.textContent = `Default workspace: ${value}`;
    void load();
  }
}

function splitList(value: string): string[] {
  return [...new Set(value.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean))];
}

function endpointLabel(entry: HostEntry | undefined): string {
  if (!entry) return 'missing';
  const endpoint = entry.transport?.kind === 'iroh'
    ? `iroh:${entry.transport.nodeId} · relay ${entry.transport.relay ?? 'n0'}`
    : entry.ssh ?? '(no endpoint)';
  const tags = entry.tags && entry.tags.length > 0 ? ` · ${entry.tags.join(', ')}` : '';
  const allow = entry.allow === undefined ? '' : ` · allow ${entry.allow.join(', ') || 'none'}`;
  const pool = ` · pool ${entry.maxReplicas ?? 4}/${entry.replicaIdleHours ?? 168}h`;
  return `${endpoint}${tags}${allow}${pool}`;
}

function renderHosts(): void {
  hostsView.replaceChildren();
  const all = Object.keys(documents?.hosts.hosts ?? {});
  if (all.length === 0) {
    hostsView.append(Object.assign(document.createElement('p'), { textContent: 'No hosts in the global registry yet.' }));
    return;
  }
  for (const alias of all.sort()) {
    const entry = documents?.hosts.hosts[alias];
    const card = document.createElement('div');
    card.className = 'host';
    const title = document.createElement('div');
    title.className = 'spread';
    const name = document.createElement('strong');
    name.textContent = alias;
    const endpoint = document.createElement('small');
    endpoint.textContent = endpointLabel(entry);
    title.append(name, endpoint);
    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.marginTop = '6px';
    for (const [label, action, extra] of [
      ['Check', 'check', ''],
      ['Edit', 'edit', ''],
      ['Remove', 'remove', 'danger'],
    ] as const) {
      const button = document.createElement('button');
      button.textContent = label;
      button.setAttribute('aria-label', `${label} ${alias}`);
      button.dataset.action = action;
      button.dataset.host = alias;
      if (extra) button.className = extra;
      actions.append(button);
    }
    card.append(title, actions);
    hostsView.append(card);
  }
}

function renderAttachments(): void {
  attachmentsView.replaceChildren();
  const all = documents?.hosts.hosts ?? {};
  let count = 0;
  for (const alias of Object.keys(all).sort()) {
    for (const [name, attachment] of Object.entries(all[alias]?.attachments ?? {})) {
      count += 1;
      const line = document.createElement('div');
      line.className = 'host';
      const title = document.createElement('strong');
      title.textContent = `${alias}:${name}`;
      const root = document.createElement('small');
      const secondaries = Object.entries(attachment.roots ?? {}).map(([rootName, path]) => `${rootName}=${path}`);
      root.textContent = `${attachment.root}${secondaries.length > 0 ? ` · ${secondaries.join(' · ')}` : ''}`;
      line.append(title, document.createElement('br'), root);
      attachmentsView.append(line);
    }
  }
  if (count === 0) {
    attachmentsView.append(Object.assign(document.createElement('p'), { textContent: 'No attached sources in the host registry.' }));
  }
}

function renderProject(): void {
  if (!documents) return;
  const project = documents.project;
  projectMeta.textContent = `${documents.workspaceRoot} · scope ${project.scope ?? 'name'}${
    project.source?.kind === 'subtree' ? ` · subtree ${project.source.path}` : ''
  }${project.source?.kind === 'attached' ? ` · attached ${project.source.host}:${project.source.attachment}` : ''}`;
  projectRequires.value = (project.requires ?? []).join(', ');
  projectShell.value = project.shell ?? '';
  projectEnvNames.value = Object.keys(project.env ?? {}).join(', ');
  projectExcludes.value = (project.excludes ?? []).join('\n');
  projectOnly.value = (project.only ?? []).join('\n');
  projectRestrict.checked = project.hosts !== undefined;
  projectHosts.replaceChildren();
  const selected = new Set(project.hosts ?? Object.keys(documents.hosts.hosts));
  for (const alias of Object.keys(documents.hosts.hosts).sort()) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(alias);
    checkbox.value = alias;
    checkbox.disabled = !projectRestrict.checked;
    checkbox.dataset.host = alias;
    label.append(checkbox, document.createTextNode(alias));
    projectHosts.append(label);
  }
  if (Object.keys(documents.hosts.hosts).length === 0) {
    projectHosts.append(Object.assign(document.createElement('span'), {
      className: 'warning',
      textContent: 'No hosts yet. Add one first.',
    }));
  }
}

function renderNotice(): void {
  if (!documents) return;
  const hosts = Object.keys(documents.hosts.hosts).length;
  const missing = panelProjectNotice(documents.configMissing);
  if (missing) {
    showNotice(missing.message, missing.tone);
    return;
  }
  const selected = documents.project.hosts === undefined
    ? `all hosts (${hosts})`
    : `${documents.project.hosts.length} selected of ${hosts}`;
  const requires = (documents.project.requires ?? []).length > 0
    ? ` · requires ${documents.project.requires!.join(', ')}`
    : '';
  showNotice(`${hosts} host(s), ${selected}${requires}.`, 'success');
}

function fill(documentsValue: ConfigDocuments, directory: string): void {
  documents = documentsValue;
  effectiveDirectory = directory;
  revision = documentsValue.revision;
  const draft = drafts.get(directory);
  hostsConfig.value = draft?.hosts ?? `${JSON.stringify(documentsValue.hosts, null, 2)}\n`;
  projectConfig.value = draft?.project ?? `${JSON.stringify(documentsValue.project, null, 2)}\n`;
  renderHosts();
  renderAttachments();
  renderProject();
  renderNotice();
}

async function load(): Promise<void> {
  const active = currentDirectory;
  if (!active) return;
  const version = ++loadVersion;
  showNotice('Loading Tug configuration…');
  try {
    const loaded = await loadDocuments(active);
    if (currentDirectory !== active || version !== loadVersion) return;
    fill(loaded, active);
  } catch (error) {
    if (currentDirectory !== active || version !== loadVersion) return;
    revision = null;
    documents = null;
    hostsConfig.value = '';
    projectConfig.value = '';
    hostsView.replaceChildren();
    attachmentsView.replaceChildren();
    projectHosts.replaceChildren();
    const noticeValue = panelLoadNotice(error);
    showNotice(noticeValue?.message ?? (error instanceof Error ? error.message : String(error)), noticeValue?.tone ?? 'error');
  }
}

function updateHostFormMode(): void {
  hostEditing.hidden = editingAlias === null;
  hostEditing.textContent = editingAlias === null ? '' : `Editing ${editingAlias}`;
  hostSave.textContent = editingAlias === null ? 'Save host' : 'Save changes';
}

function hostFormVisible(value: boolean): void {
  const iroh = hostTransport.value === 'iroh';
  hostSshFields.classList.toggle('hidden', iroh);
  hostIrohFields.classList.toggle('hidden', !iroh);
  invalidateProbe();
  if (!value) {
    disarmConfirm();
    hostAlias.value = '';
    hostTags.value = '';
    hostMaxReplicas.value = '';
    hostIdleHours.value = '';
    hostSsh.value = '';
    hostPort.value = '';
    hostNode.value = '';
    hostRelay.value = '';
    hostAddrs.value = '';
    editingAlias = null;
    for (const checkbox of [allowWorkspace, allowScratch, allowTransfer, allowAttach]) checkbox.checked = true;
    updateHostFormMode();
  }
}

function loadHostIntoForm(alias: string): void {
  const entry = documents?.hosts.hosts[alias];
  if (!entry) return;
  disarmConfirm();
  editingAlias = alias;
  hostAlias.value = alias;
  hostTags.value = (entry.tags ?? []).join(', ');
  hostMaxReplicas.value = entry.maxReplicas === undefined ? '' : String(entry.maxReplicas);
  hostIdleHours.value = entry.replicaIdleHours === undefined ? '' : String(entry.replicaIdleHours);
  hostTransport.value = entry.transport?.kind === 'iroh' ? 'iroh' : 'ssh';
  hostSsh.value = entry.ssh ?? '';
  hostPort.value = entry.port === undefined ? '' : String(entry.port);
  hostNode.value = entry.transport?.nodeId ?? '';
  hostRelay.value = entry.transport?.relay ?? '';
  hostAddrs.value = (entry.transport?.addrs ?? []).join(', ');
  const allow = entry.allow === undefined ? ['workspace', 'scratch', 'transfer', 'attach'] : entry.allow;
  allowWorkspace.checked = allow.includes('workspace');
  allowScratch.checked = allow.includes('scratch');
  allowTransfer.checked = allow.includes('transfer');
  allowAttach.checked = allow.includes('attach');
  hostFormVisible(true);
  updateHostFormMode();
}

function readHostForm(): { alias: string; entry: HostEntry } {
  const alias = hostAlias.value.trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(alias)) {
    throw new Error('Alias must start with a lowercase letter or digit and contain only a-z, 0-9, dot, underscore or dash.');
  }
  const tags = splitList(hostTags.value);
  const maxReplicas = hostMaxReplicas.value.trim() === '' ? undefined : Number(hostMaxReplicas.value);
  const replicaIdleHours = hostIdleHours.value.trim() === '' ? undefined : Number(hostIdleHours.value);
  if (maxReplicas !== undefined && (!Number.isInteger(maxReplicas) || maxReplicas < 1 || maxReplicas > 16)) {
    throw new Error('Max replicas must be an integer between 1 and 16.');
  }
  if (replicaIdleHours !== undefined && (!Number.isInteger(replicaIdleHours) || replicaIdleHours < 1)) {
    throw new Error('Idle hours must be a positive integer.');
  }
  const allow: string[] = [];
  if (allowWorkspace.checked) allow.push('workspace');
  if (allowScratch.checked) allow.push('scratch');
  if (allowTransfer.checked) allow.push('transfer');
  if (allowAttach.checked) allow.push('attach');
  const base = {
    ...(tags.length > 0 ? { tags } : {}),
    ...(allow.length === 4 ? {} : { allow }),
    ...(maxReplicas === undefined ? {} : { maxReplicas }),
    ...(replicaIdleHours === undefined ? {} : { replicaIdleHours }),
    ...(editingAlias !== null && documents?.hosts.hosts[editingAlias]?.attachments !== undefined
      ? { attachments: documents.hosts.hosts[editingAlias]!.attachments }
      : {}),
  };
  if (hostTransport.value === 'iroh') {
    const nodeId = hostNode.value.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(nodeId)) throw new Error('An iroh node id is 64 lowercase hex characters.');
    const relay = hostRelay.value.trim();
    const addrs = splitList(hostAddrs.value);
    return {
      alias,
      entry: {
        ...base,
        transport: {
          kind: 'iroh',
          nodeId,
          ...(relay === '' ? {} : { relay }),
          ...(addrs.length === 0 ? {} : { addrs }),
        },
      },
    };
  }
  const ssh = hostSsh.value.trim();
  if (ssh === '') throw new Error('An SSH target is required.');
  const portValue = hostPort.value.trim();
  const portNumber = portValue === '' ? 22 : Number(portValue);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }
  return { alias, entry: { ...base, ssh, port: portNumber } };
}

async function saveHost(): Promise<void> {
  if (!documents) return;
  const { alias, entry } = readHostForm();
  const hosts = JSON.parse(JSON.stringify(documents.hosts)) as HostsFile;
  const previous = editingAlias;
  if (previous !== null && previous !== alias) delete hosts.hosts[previous];
  hosts.hosts[alias] = entry;
  const saved = await service('/hosts', {
    hosts,
    ...(revision ? { revision } : {}),
  }) as ConfigDocuments;
  if (currentDirectory !== null) fill(saved, currentDirectory);
  hostFormVisible(false);
  showNotice(`Host ${alias} saved.`, 'success');
}

async function probeAndShow(ssh: string, port: number, token: number): Promise<boolean> {
  const value = await service('/host-probe', { ssh, port }) as ProbeResult;
  if (token !== probeToken) return false;
  showProbe(value, ssh, port, token);
  return true;
}

function appendProbeWarning(message: string): void {
  const warning = document.createElement('p');
  warning.className = 'probe-warning';
  warning.textContent = message;
  hostTrustRow.append(warning);
}

function showProbe(value: ProbeResult, ssh: string, port: number, token: number): void {
  const lines: string[] = [];
  const known = value.hostKey?.known === true;
  const hostKeyKnown = value.hostKeyKnown ?? null;
  const changed = value.hostKeyChanged ?? null;
  const revoked = value.hostKeyRevoked === true;
  const trustBlocked = value.trustBlocked ?? null;
  const spec = value.hostSpec ?? hostSpecFor(parseSshTarget(ssh)?.host ?? ssh, port);
  lines.push(`Target    ${spec}`);
  if (value.hostKey?.fingerprint) {
    const state = revoked
      ? ' · revoked'
      : known
        ? ' · already in known_hosts'
        : hostKeyKnown
          ? ` · host already trusted via ${hostKeyKnown.type ?? 'key'} ${hostKeyKnown.fingerprint ?? ''}`
          : changed
            ? ' · changed'
            : ' · not trusted yet';
    lines.push(`Host key  ${value.hostKey.type ?? 'key'} ${value.hostKey.fingerprint}${state}`);
  } else {
    lines.push('Host key  not scanned');
  }
  if (value.reachable) lines.push('SSH       reachable');
  else if (changed) lines.push('SSH       host key changed; not trusted');
  else if (revoked) lines.push('SSH       host key revoked');
  else if (value.hostKeyUntrusted) lines.push('SSH       host key not trusted yet');
  else lines.push('SSH       not reachable from the service');
  if (value.agentVersion) lines.push(`Agent     ${value.agentVersion}`);
  if (value.error) lines.push(`Detail    ${value.error}`);
  if (value.doctor !== undefined) lines.push(`Doctor    ${JSON.stringify(value.doctor)}`);
  hostProbe.hidden = false;
  hostProbe.textContent = lines.join('\n');
  hostTrustRow.replaceChildren();
  let blocked = false;
  if (revoked) {
    blocked = true;
    appendProbeWarning(
      'This host key is marked @revoked in known_hosts; it cannot be trusted until that revocation is removed.',
    );
  }
  if (trustBlocked !== null) {
    blocked = true;
    appendProbeWarning(
      `Trust is unavailable: ${trustBlocked}. Tug cannot verify this host's trust source; use the normal ssh tooling to verify the key.`,
    );
  }
  if (hostKeyKnown !== null && !known && !revoked) {
    blocked = true;
    appendProbeWarning(
      `This host is already trusted via ${hostKeyKnown.type ?? 'key'} ${hostKeyKnown.fingerprint ?? '(unknown)'}${hostKeyKnown.host ? ` (known_hosts ${hostKeyKnown.host})` : ''}; Tug will not add another key.`,
    );
  }
  if (changed && !known && !revoked && hostKeyKnown === null) {
    blocked = true;
    const pinnedField = changed.host;
    if (changed.portless) {
      appendProbeWarning(
        `Host key conflict: the pinned ${changed.type ?? 'key'} key ${changed.fingerprint ?? '(unknown)'}${pinnedField ? ` (known_hosts ${pinnedField})` : ''} applies to the default port, but this connection uses port ${port}. Tug will not add a second pin; edit or remove that entry by hand only if it really is the same service.`,
      );
    } else {
      const removal = pinnedField === undefined ? null : removalSpecForHostField(pinnedField);
      const instruction = removal !== null
        ? `Run ssh-keygen -R '${removal}' on the machine that runs the service, then Check again.`
        : 'Edit the pinned known_hosts entry by hand on the machine that runs the service, then Check again.';
      appendProbeWarning(
        `Host key changed: the pinned ${changed.type ?? 'key'} key ${changed.fingerprint ?? '(unknown)'}${pinnedField ? ` (known_hosts ${pinnedField})` : ''} is not the scanned ${value.hostKey?.type ?? 'key'} key (${value.hostKey?.fingerprint ?? '(unknown)'}). ${instruction}`,
      );
    }
  }
  if (!blocked && value.hostKey?.line && !known) {
    const trust = document.createElement('button');
    trust.textContent = 'Trust this host';
    trust.addEventListener('click', () => {
      void (async () => {
        trust.disabled = true;
        try {
          const fingerprint = value.hostKey?.fingerprint;
          if (!fingerprint) throw new Error('The host key fingerprint is missing; run Check again.');
          const trusted = await service('/trust-host', { ssh, port, fingerprint }) as {
            fingerprint?: string;
            trusted?: boolean;
            alreadyKnown?: boolean;
          };
          if (trusted.trusted) {
            showNotice(
              trusted.alreadyKnown
                ? `Host key was already trusted: ${trusted.fingerprint ?? fingerprint}`
                : `Host key trusted: ${trusted.fingerprint ?? fingerprint}`,
              'success',
            );
            await probeAndShow(ssh, port, token);
          } else {
            trust.disabled = false;
            showNotice('Host key was not trusted.', 'error');
          }
        } catch (error) {
          trust.disabled = false;
          showNotice(error instanceof Error ? error.message : String(error), 'error');
        }
      })();
    });
    hostTrustRow.append(trust);
  }
}

function renderProjectResult(value: unknown): void {
  projectResult.hidden = false;
  projectResult.textContent = JSON.stringify(value, null, 2);
}

function collectProject(): ProjectFile {
  if (!documents) throw new Error('Open a project first.');
  const project: ProjectFile = { ...documents.project };
  project.excludes = splitList(projectExcludes.value);
  if (documents.configMissing && project.excludes.length === 0) {
    throw new Error('Add at least one exclude (for example .git, node_modules/ and target/) before creating the project.');
  }
  const only = splitList(projectOnly.value);
  if (only.length === 0) delete project.only;
  else project.only = only;
  project.requires = splitList(projectRequires.value);
  const shell = projectShell.value.trim();
  if (shell === '') delete project.shell;
  else project.shell = shell;
  const names = splitList(projectEnvNames.value);
  const env: Record<string, string> = {};
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Environment name ${JSON.stringify(name)} is not a valid name.`);
    env[name] = documents.project.env?.[name] ?? '';
  }
  project.env = env;
  if (projectRestrict.checked) {
    const selected = [...projectHosts.querySelectorAll<HTMLInputElement>('input[data-host]')]
      .filter((input) => input.checked)
      .map((input) => input.dataset.host!)
      .filter(Boolean);
    project.hosts = selected;
  } else {
    delete project.hosts;
  }
  return project;
}

host.onReady((ready) => {
  applyHostReady(ready, document.documentElement);
  const previousDirectory = effectiveDirectory;
  const repeated = lastReadyDirectory !== undefined && ready.directory === lastReadyDirectory;
  lastReadyDirectory = ready.directory;
  currentDirectory = ready.directory;
  directoryLabel.textContent = currentDirectory ?? 'Open a project to configure Tug.';
  void loadDefault(repeated).then(() => {
    if (currentDirectory === null) {
      const typed = defaultDirectory.value.trim();
      // A half-typed default is a draft, not a workspace; keep the already-effective directory.
      const fallback = typed === loadedDefault.trim() || typed === effectiveDirectory
        ? typed
        : (effectiveDirectory ?? '');
      if (fallback !== '') {
        currentDirectory = fallback;
        directoryLabel.textContent = `Default workspace: ${fallback}`;
      }
    }
    // A repeated ready (theme switch, reconnect) must not overwrite unsaved edits.
    if (currentDirectory !== previousDirectory || documents === null) void load();
  });
});

host.onDirectory((value) => {
  loadVersion += 1;
  disarmConfirm();
  if (value) {
    currentDirectory = value;
    effectiveDirectory = value;
    directoryLabel.textContent = value;
    void load();
    return;
  }
  const fallback = defaultDirectory.value.trim();
  if (fallback !== '') {
    currentDirectory = fallback;
    effectiveDirectory = fallback;
    directoryLabel.textContent = `Default workspace: ${fallback}`;
    void load();
    return;
  }
  currentDirectory = null;
  effectiveDirectory = null;
  directoryLabel.textContent = 'Open a project to configure Tug.';
  revision = null;
  documents = null;
  hostsConfig.value = '';
  projectConfig.value = '';
  hostsView.replaceChildren();
  attachmentsView.replaceChildren();
  projectHosts.replaceChildren();
});

hostTransport.addEventListener('change', () => {
  const iroh = hostTransport.value === 'iroh';
  hostSshFields.classList.toggle('hidden', iroh);
  hostIrohFields.classList.toggle('hidden', !iroh);
});

hostSsh.addEventListener('input', invalidateProbe);
hostPort.addEventListener('input', invalidateProbe);

projectRestrict.addEventListener('change', () => {
  for (const input of projectHosts.querySelectorAll<HTMLInputElement>('input[data-host]')) {
    input.disabled = !projectRestrict.checked;
  }
});

hostCancel.addEventListener('click', () => {
  hostFormVisible(false);
});

hostCheck.addEventListener('click', () => {
  void (async () => {
    const ssh = hostSsh.value.trim();
    if (ssh === '') {
      showNotice('Enter an SSH target first.', 'error');
      return;
    }
    const port = hostPort.value.trim() === '' ? 22 : Number(hostPort.value);
    const token = beginProbe();
    hostCheck.disabled = true;
    try {
      await probeAndShow(ssh, port, token);
    } catch (error) {
      if (token === probeToken) showNotice(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      hostCheck.disabled = false;
    }
  })();
});

hostSave.addEventListener('click', () => {
  const click = takeArmed(hostSave);
  if (click === 'early') return;
  if (click === 'none') {
    const alias = hostAlias.value.trim();
    if (editingAlias !== null && alias !== editingAlias) {
      armConfirm(hostSave, `Rename ${editingAlias} → ${alias}`, () => hostAlias.value.trim() === alias);
      return;
    }
  }
  void saveHost()
    .catch((error: unknown) => showNotice(error instanceof Error ? error.message : String(error), 'error'));
});

hostsView.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  const alias = button.dataset.host;
  if (!action || !alias) return;
  if (action === 'edit') {
    loadHostIntoForm(alias);
    return;
  }
  if (action === 'check') {
    const entry = documents?.hosts.hosts[alias];
    if (!entry) return;
    if (entry.transport?.kind === 'iroh') {
      showNotice('iroh hosts are trusted by their node id; the agent handshake verifies the node.', 'info');
      return;
    }
    const token = beginProbe();
    button.disabled = true;
    void (async () => {
      try {
        const port = entry.port ?? 22;
        await probeAndShow(entry.ssh!, port, token);
      } catch (error) {
        if (token === probeToken) showNotice(error instanceof Error ? error.message : String(error), 'error');
      } finally {
        button.disabled = false;
      }
    })();
    return;
  }
  if (action === 'remove') {
    const click = takeArmed(button);
    if (click === 'early') return;
    if (click === 'none') {
      armConfirm(button, `Remove ${alias}?`);
      return;
    }
    void (async () => {
      if (!documents) return;
      const hosts = JSON.parse(JSON.stringify(documents.hosts)) as HostsFile;
      delete hosts.hosts[alias];
      try {
        const saved = await service('/hosts', {
          hosts,
          ...(revision ? { revision } : {}),
        }) as ConfigDocuments;
        if (currentDirectory !== null) fill(saved, currentDirectory);
        showNotice(`Host ${alias} removed.`, 'success');
      } catch (error) {
        showNotice(error instanceof Error ? error.message : String(error), 'error');
      }
    })();
  }
});

projectPlan.addEventListener('click', () => {
  void (async () => {
    try {
      const project = collectProject();
      if (!documents) return;
      const alias = projectRestrict.checked
        ? projectHosts.querySelector<HTMLInputElement>('input[data-host]:checked')?.dataset.host
        : Object.keys(documents.hosts.hosts).sort()[0];
      if (!alias) throw new Error('Select a host first.');
      const value = await service('/plan', { host: alias, excludes: project.excludes ?? [] });
      renderProjectResult(value);
      showNotice(`Plan checked on ${alias}.`, 'success');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), 'error');
    }
  })();
});

projectSave.addEventListener('click', () => {
  void (async () => {
    try {
      const project = collectProject();
      const saved = await service('/project', {
        project,
        ...(revision ? { revision } : {}),
      }) as ConfigDocuments;
      if (currentDirectory !== null) fill(saved, currentDirectory);
      showNotice('Project configuration saved. Nothing was written to the repository.', 'success');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), 'error');
    }
  })();
});

reload.addEventListener('click', () => {
  void loadDefault();
  void load();
});

setDefault.addEventListener('click', () => {
  clearInlineError(defaultError);
  defaultDirectory.removeAttribute('aria-invalid');
  void saveDefault(defaultDirectory.value.trim() || null)
    .then(() => showNotice('Default workspace saved.', 'success'))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      showInlineError(defaultError, message);
      defaultDirectory.setAttribute('aria-invalid', 'true');
      showNotice(message, 'error');
    });
});
useProjectDefault.addEventListener('click', () => {
  clearInlineError(defaultError);
  const project = documents?.workspaceRoot ?? currentDirectory;
  if (!project) {
    showInlineError(defaultError, 'Open a project first.');
    showNotice('Open a project first.', 'error');
    return;
  }
  void saveDefault(project)
    .then(() => showNotice('This project is now the default workspace.', 'success'))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      showInlineError(defaultError, message);
      showNotice(message, 'error');
    });
});
clearDefault.addEventListener('click', () => {
  clearInlineError(defaultError);
  void saveDefault(null)
    .then(() => showNotice('Default workspace cleared.', 'success'))
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      showInlineError(defaultError, message);
      showNotice(message, 'error');
    });
});

hostsConfig.addEventListener('input', () => {
  if (currentDirectory) drafts.set(currentDirectory, { hosts: hostsConfig.value, project: projectConfig.value });
  clearInlineError(jsonError);
  hostsConfig.removeAttribute('aria-invalid');
});
projectConfig.addEventListener('input', () => {
  if (currentDirectory) drafts.set(currentDirectory, { hosts: hostsConfig.value, project: projectConfig.value });
  clearInlineError(jsonError);
  projectConfig.removeAttribute('aria-invalid');
});

saveJson.addEventListener('click', () => {
  clearInlineError(jsonError);
  hostsConfig.removeAttribute('aria-invalid');
  projectConfig.removeAttribute('aria-invalid');
  void (async () => {
    try {
      let parsedHosts: HostsFile;
      try {
        parsedHosts = parseObject(hostsConfig.value, 'Host registry') as unknown as HostsFile;
      } catch (error) {
        hostsConfig.setAttribute('aria-invalid', 'true');
        throw error;
      }
      let parsedProject: ProjectFile;
      try {
        parsedProject = parseObject(projectConfig.value, 'Project configuration') as unknown as ProjectFile;
      } catch (error) {
        projectConfig.setAttribute('aria-invalid', 'true');
        throw error;
      }
      if (!parsedHosts.hosts || typeof parsedHosts.hosts !== 'object' || Array.isArray(parsedHosts.hosts)) {
        hostsConfig.setAttribute('aria-invalid', 'true');
        throw new Error('Host registry needs a hosts object.');
      }
      if (typeof parsedProject.name !== 'string' || !parsedProject.name) {
        projectConfig.setAttribute('aria-invalid', 'true');
        throw new Error('Project configuration needs a name.');
      }
      const saved = await service('/config', {
        hosts: parsedHosts,
        project: parsedProject,
        ...(revision ? { revision } : {}),
      }) as ConfigDocuments;
      if (currentDirectory !== null) fill(saved, currentDirectory);
      showNotice('Local Tug configuration saved. Nothing was written to the repository.', 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showInlineError(jsonError, message);
      showNotice(message, 'error');
    }
  })();
});
