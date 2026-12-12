/**
 * The Tug Work Status section as a frame.
 *
 * A frame section gets the chat's session, unlike a host-drawn `source` section. That is the
 * whole reason this page exists: pool state and the jobs of this session, plus the jobs of its
 * child sessions when the `sessions` capability is granted.
 */

import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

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

function renderStatus(view: StatusView | null): void {
  if (view === null) return;
  for (const row of view.rows.slice(0, 8)) {
    if (row.kind === 'note') {
      body.append(element('div', `note ${row.tone ?? ''}`, row.text ?? ''));
      continue;
    }
    const line = element('div', 'row');
    const dot = element('span', `dot ${toneClass(row.dot)}`);
    line.append(dot, element('span', 'label', row.label ?? ''));
    if (row.value) line.append(element('span', 'value', row.value));
    body.append(line);
  }
}

function renderJobs(jobs: readonly JobView[], currentSession: string | null): void {
  const head = element('div', 'head', 'Jobs');
  body.append(head);
  if (jobs.length === 0) {
    body.append(element('div', 'note', 'No Tug jobs in this session.'));
    return;
  }
  const shown = [...jobs.filter((job) => job.live), ...jobs.filter((job) => !job.live)].slice(0, 6);
  for (const job of shown) {
    const row = element('div', 'job');
    const dot = element('span', `dot ${job.live ? 'info' : job.state === 'succeeded' ? 'success' : 'error'}`);
    dot.style.marginTop = '4px';
    const command = element('span', 'command', job.command);
    command.title = job.command;
    const state = element('span', 'state', job.state);
    const meta = element('div', 'meta', `${job.host}${job.replicaId === undefined ? '' : ` · replica ${job.replicaId}`}`);
    row.append(dot, command, state, meta);
    if (currentSession !== null && job.sessionID !== currentSession) {
      const open = element('button', '', 'Open');
      open.title = 'Open the session that owns this job';
      open.addEventListener('click', () => {
        void host.openSession(job.sessionID).catch(() => {});
      });
      state.replaceWith(open);
    }
    body.append(row);
  }
}

function renderEmpty(config: ConfigDocuments): void {
  const hosts = Object.keys(config.hosts?.hosts ?? {}).length;
  const text = hosts === 0
    ? 'No Tug host yet. Add one in Tug settings; after that the agent can run everything.'
    : 'Tug is not initialized for this project. The agent creates it with tug_init; you can also save the form in Tug settings.';
  body.append(element('div', `note ${hosts === 0 ? 'warning' : ''}`, text));
  const actions = element('div', 'actions');
  const open = element('button', '', 'Open Tug settings');
  open.addEventListener('click', () => {
    void host.openSurface('plugin:tug').catch(() => {});
  });
  actions.append(open);
  body.append(actions);
}

async function refresh(): Promise<void> {
  if (refreshing) {
    again = true;
    return;
  }
  refreshing = true;
  try {
    body.replaceChildren();
    if (directory === null) {
      body.append(element('div', 'note', 'Open a project to inspect its Tug hosts.'));
      return;
    }
    if (sessionId === null) {
      body.append(element('div', 'note', 'Open a chat to inspect its Tug jobs.'));
    }
    const [config, view, tree] = await Promise.all([
      serviceGet<ConfigDocuments>(`/config?directory=${encodeURIComponent(directory)}`).catch(() => null),
      serviceGet<StatusView>(`/status-view?directory=${encodeURIComponent(directory)}`).catch(() => null),
      sessionId === null ? Promise.resolve({ sessions: [], ids: [] }) : sessionTree(directory).catch(() => ({ sessions: [], ids: [] })),
    ]);
    if (config?.configMissing) {
      renderEmpty(config);
      renderStatus(view);
      return;
    }
    renderStatus(view);
    const ids = sessionId === null ? [] : [sessionId, ...tree.ids.filter((id) => id !== sessionId)];
    const jobs = ids.length === 0
      ? []
      : await serviceGet<{ jobs?: JobView[] }>(`/session-jobs?session=${encodeURIComponent(ids.join(','))}`)
        .then((result) => result.jobs ?? [])
        .catch(() => []);
    renderJobs(jobs, sessionId);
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
  const height = Math.max(70, Math.min(480, body.scrollHeight + 12));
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
