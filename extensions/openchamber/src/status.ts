/**
 * The Tug Work Status section as a frame.
 *
 * A frame section gets the chat's session, unlike a host-drawn `source` section. That is the
 * whole reason this page exists: pool state and the jobs of this session, plus the jobs of its
 * child sessions when the `sessions` capability is granted.
 */

import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';
import { stateLabelOf } from '../../../src/labels.js';

interface JobView {
  readonly jobId: string;
  readonly sessionID: string;
  readonly state: string;
  readonly live: boolean;
  readonly host: string;
  readonly command: string;
  readonly replicaId?: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly exitCode?: number | null;
  readonly error?: string;
}

interface StatusRow {
  readonly kind: 'line' | 'note';
  readonly id: string;
  readonly label?: string;
  readonly value?: string;
  readonly text?: string;
  readonly tone?: string;
  readonly dot?: string;
  readonly tooltip?: string;
}

interface StatusView {
  readonly rows: StatusRow[];
}

interface SessionRecord {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly directory: string;
  readonly worktree?: { directory: string } | null;
}

interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
}

interface WorktreeRecord {
  readonly directory: string;
}

interface ConfigDocuments {
  readonly configMissing?: boolean;
  readonly hosts?: { hosts?: Record<string, unknown> };
}

const host = connectHost();
const body = document.querySelector<HTMLDivElement>('#body')!;

let sessionId: string | null = null;
let directory: string | null = null;
let refreshing = false;
let again = false;
let timer: number | null = null;
let lastHeight: number | null = null;
let lastStatusDirectory: string | null = null;
let lastJobsSession: string | null = null;
let lastConfig: ConfigDocuments | null = null;
let lastView: StatusView | null = null;
let lastJobs: readonly JobView[] | null = null;

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const toneClass = (tone: string | undefined): string => {
  switch (tone) {
    case 'success':
    case 'warning':
    case 'error':
    case 'info':
    case 'accent':
      return tone;
    default:
      return '';
  }
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function serviceGet<T>(path: string): Promise<T> {
  const response = await host.serviceRequest({ method: 'GET', path, body: '' });
  const parsed = JSON.parse(response.body || '{}') as { ok?: boolean; error?: { message?: string }; result?: T } & T;
  if (response.status < 200 || response.status >= 300 || parsed.ok === false) {
    throw new Error(parsed.error?.message ?? `Tug service returned HTTP ${response.status}`);
  }
  return (parsed.result ?? parsed) as T;
}

/** The project of this directory, including a git worktree of it. */
async function projectFor(path: string): Promise<ProjectRecord | null> {
  const snapshot = await host.listProjects();
  const projects = (snapshot as unknown as { projects?: ProjectRecord[] }).projects ?? [];
  for (const project of projects) {
    if (project.directory === path) return project;
    try {
      const worktrees = await host.listWorktrees(project.id);
      const records = (worktrees as unknown as { worktrees?: WorktreeRecord[] }).worktrees ?? [];
      if (records.some((worktree) => worktree.directory === path)) return project;
    } catch {
      // A project without readable worktrees still matches by its own directory.
    }
  }
  return null;
}

/** This session and its descendants, bounded; a failure leaves only the current session. */
async function sessionTree(path: string): Promise<{ sessions: SessionRecord[]; ids: string[] }> {
  const project = await projectFor(path);
  if (project === null) return { sessions: [], ids: [] };
  const snapshot = await host.listSessions(project.id);
  const sessions = (snapshot as unknown as { sessions?: SessionRecord[] }).sessions ?? [];
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const ids: string[] = [];
  const queue = sessionId === null ? [] : [sessionId];
  while (queue.length > 0 && ids.length < 64) {
    const current = queue.shift()!;
    if (ids.includes(current) || !byId.has(current)) continue;
    ids.push(current);
    for (const session of sessions) {
      if (session.parentId === current && !ids.includes(session.id)) queue.push(session.id);
    }
  }
  return { sessions, ids };
}

function renderStatus(target: ParentNode, view: StatusView | null): void {
  if (view === null) return;
  for (const row of view.rows.slice(0, 8)) {
    if (row.kind === 'note') {
      target.append(element('div', `note ${row.tone ?? ''}`, row.text ?? ''));
      continue;
    }
    const line = element('div', 'row');
    if (row.tooltip) line.title = row.tooltip;
    const dot = element('span', `dot ${toneClass(row.dot)}`);
    line.append(dot, element('span', 'label', row.label ?? ''));
    if (row.value) line.append(element('span', 'value', row.value));
    target.append(line);
  }
}

/** The manifest's job tones: live is info, the terminal states keep their declared tone. */
function jobTone(job: JobView): string {
  if (job.live) return 'info';
  switch (job.state) {
    case 'succeeded':
      return 'success';
    case 'failed':
    case 'interrupted':
    case 'unknown':
      return 'error';
    case 'cancelled':
    case 'cancel-requested':
      return 'warning';
    default:
      return 'info';
  }
}

function renderJobs(
  target: ParentNode,
  jobs: readonly JobView[],
  currentSession: string | null,
  unavailable: boolean,
): void {
  target.append(element('div', 'head', 'Jobs'));
  if (jobs.length === 0) {
    // A failed request must never look like a tidy "no jobs" answer.
    if (!unavailable) target.append(element('div', 'note', 'No Tug jobs in this session.'));
    return;
  }
  const shown = [...jobs.filter((job) => job.live), ...jobs.filter((job) => !job.live)].slice(0, 6);
  for (const job of shown) {
    const row = element('div', 'job');
    const dot = element('span', `dot ${jobTone(job)}`);
    dot.style.marginTop = '4px';
    const command = element('span', 'command', job.command);
    command.title = job.command;
    const state = element('span', 'state', stateLabelOf(job.state));
    const meta = element('div', 'meta');
    const metaText = element('span', 'meta-text', `${job.host}${job.replicaId === undefined ? '' : ` · replica ${job.replicaId}`}`);
    meta.append(metaText);
    row.append(dot, command, state, meta);
    if (currentSession !== null && job.sessionID !== currentSession) {
      const open = element('button', 'open', 'Open');
      open.title = 'Open the session that owns this job';
      open.setAttribute('aria-label', `Open the session that owns ${job.command}`);
      open.addEventListener('click', () => {
        void host.openSession(job.sessionID).catch(() => {});
      });
      meta.append(open);
    }
    target.append(row);
  }
}

function renderEmpty(target: ParentNode, config: ConfigDocuments): void {
  const hosts = Object.keys(config.hosts?.hosts ?? {}).length;
  const text = hosts === 0
    ? 'No Tug host yet. Add one in Tug settings; after that the agent can run everything.'
    : 'Tug is not initialized for this project. The agent creates it with tug_init; you can also save the form in Tug settings.';
  target.append(element('div', `note ${hosts === 0 ? 'warning' : ''}`, text));
  const actions = element('div', 'actions');
  const open = element('button', '', 'Open Tug settings');
  open.addEventListener('click', () => {
    void host.openSurface('plugin:tug').catch(() => {});
  });
  actions.append(open);
  target.append(actions);
}

async function refresh(): Promise<void> {
  if (refreshing) {
    again = true;
    return;
  }
  refreshing = true;
  try {
    if (directory === null) {
      lastStatusDirectory = null;
      lastConfig = null;
      lastView = null;
      lastJobs = null;
      const next = document.createDocumentFragment();
      next.append(element('div', 'note', 'Open a project to inspect its Tug hosts.'));
      body.replaceChildren(next);
      return;
    }
    if (directory !== lastStatusDirectory) {
      lastStatusDirectory = directory;
      lastConfig = null;
      lastView = null;
      lastJobs = null;
    }
    if (sessionId !== lastJobsSession) {
      lastJobsSession = sessionId;
      lastJobs = null;
    }
    const directoryAtStart = directory;
    const sessionAtStart = sessionId;

    const [configResult, viewResult, treeResult] = await Promise.allSettled([
      serviceGet<ConfigDocuments>(`/config?directory=${encodeURIComponent(directory)}`),
      serviceGet<StatusView>(`/status-view?directory=${encodeURIComponent(directory)}`),
      sessionId === null
        ? Promise.resolve<{ sessions: SessionRecord[]; ids: string[] }>({ sessions: [], ids: [] })
        : sessionTree(directory),
    ]);

    const warnings: string[] = [];
    let config = lastConfig;
    if (configResult.status === 'fulfilled') {
      config = configResult.value;
      lastConfig = config;
    } else {
      warnings.push(
        `Tug configuration could not be read: ${messageOf(configResult.reason)}${lastConfig === null ? '' : ' Showing the last result.'}`,
      );
    }
    let view = lastView;
    if (viewResult.status === 'fulfilled') {
      view = viewResult.value;
      lastView = view;
    } else {
      warnings.push(
        `Tug status could not be read: ${messageOf(viewResult.reason)}${lastView === null ? '' : ' Showing the last result.'}`,
      );
    }
    let childIds: string[] = [];
    if (treeResult.status === 'fulfilled') {
      childIds = treeResult.value.ids;
    } else {
      warnings.push(`Child sessions could not be read: ${messageOf(treeResult.reason)}. Showing this session's jobs only.`);
    }

    let jobs: readonly JobView[] | null = lastJobs;
    let jobsUnavailable = false;
    if (config?.configMissing !== true && sessionId !== null) {
      const ids = [sessionId, ...childIds.filter((id) => id !== sessionId)];
      try {
        const result = await serviceGet<{ jobs?: JobView[] }>(`/session-jobs?session=${encodeURIComponent(ids.join(','))}`);
        jobs = result.jobs ?? [];
        lastJobs = jobs;
      } catch (error) {
        jobsUnavailable = true;
        warnings.push(
          `Tug jobs could not be read: ${messageOf(error)}${jobs === null ? '' : ' Showing the last result.'}`,
        );
      }
    }

    if (directory !== directoryAtStart || sessionId !== sessionAtStart) {
      again = true;
      return;
    }

    const next = document.createDocumentFragment();
    for (const warning of warnings) next.append(element('div', 'note warning', warning));
    if (config?.configMissing) {
      renderEmpty(next, config);
      renderStatus(next, view);
    } else {
      renderStatus(next, view);
      if (sessionId === null) {
        next.append(element('div', 'note', 'Open a chat to inspect its Tug jobs.'));
      } else {
        renderJobs(next, jobs ?? [], sessionId, jobsUnavailable);
      }
    }
    body.replaceChildren(next);
  } finally {
    refreshing = false;
    if (again) {
      again = false;
      void refresh();
    }
    size();
  }
}

function size(): void {
  const height = Math.max(140, Math.min(480, body.scrollHeight + 12));
  if (height === lastHeight) return;
  lastHeight = height;
  void host.setHeight(height).catch(() => {});
}

function schedule(): void {
  if (timer !== null) window.clearInterval(timer);
  timer = window.setInterval(() => {
    void refresh();
  }, 10_000);
}

host.onReady((ready) => {
  applyHostReady(ready, document.documentElement);
  directory = ready.directory;
  sessionId = ready.session?.id ?? null;
  lastHeight = null;
  schedule();
  void refresh();
});

host.onDirectory((value) => {
  directory = value;
  void refresh();
});

host.onSession((session) => {
  sessionId = session?.id ?? null;
  void refresh();
});

host.onSessionLifecycle(() => {
  void refresh();
});

window.addEventListener('resize', size);
