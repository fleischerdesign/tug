/** Background jobs for an attached source. The agent's exec job is the source of truth. */
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);
const TAIL_CHARS = 8 * 1024;
const active = new Map();
function tail(value) {
    return value.length <= TAIL_CHARS ? value : value.slice(-TAIL_CHARS);
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
export async function startAttachedJob(input) {
    const start = (await input.client.request('exec.start', {
        workspaceId: input.workspaceId,
        argv: input.argv,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.env === undefined ? {} : { env: input.env }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    }));
    const name = `attached:${input.sessionID}:${start.jobId}`;
    const record = {
        key: name,
        jobId: start.jobId,
        sessionID: input.sessionID,
        workspace: input.workspace,
        directory: input.directory,
        target: 'workspace',
        host: input.host,
        argv: [...input.argv],
        state: 'running',
        supervised: false,
        notificationID: name,
        startedAt: Date.now(),
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutTail: '',
        stderrTail: '',
    };
    const job = { key: name, client: input.client, record, closed: false };
    active.set(name, job);
    const waitMs = (input.timeoutMs ?? 120_000) + 60_000;
    void (async () => {
        let stdout = '';
        let stderr = '';
        let error;
        const out = input.client.collect(start.stdoutStream, { initialCredit: 8 * 1024 * 1024, timeoutMs: waitMs });
        const err = input.client.collect(start.stderrStream, { initialCredit: 8 * 1024 * 1024, timeoutMs: waitMs });
        try {
            const [outBytes, errBytes] = await Promise.all([out, err]);
            stdout = outBytes.toString('utf8');
            stderr = errBytes.toString('utf8');
        }
        catch (failure) {
            error = failure instanceof Error ? failure.message : String(failure);
        }
        try {
            let status = (await input.client.request('exec.status', { jobId: start.jobId }));
            const deadline = Date.now() + waitMs;
            while (!TERMINAL.has(status.state) && Date.now() < deadline) {
                await sleep(100);
                status = (await input.client.request('exec.status', { jobId: start.jobId }));
            }
            record.state = TERMINAL.has(status.state) ? status.state : 'unknown';
            record.exitCode = status.exitCode;
            record.signal = status.signal;
        }
        catch (failure) {
            record.state = 'unknown';
            error ??= failure instanceof Error ? failure.message : String(failure);
        }
        record.endedAt = Date.now();
        record.updatedAt = record.endedAt;
        record.stdoutBytes = Buffer.byteLength(stdout);
        record.stderrBytes = Buffer.byteLength(stderr);
        record.stdoutTail = tail(stdout);
        record.stderrTail = tail(stderr);
        if (error !== undefined)
            record.error = error;
        if (!job.closed) {
            job.closed = true;
            job.client.close();
        }
    })();
    return record;
}
function matching(jobId, sessionID) {
    for (const job of active.values()) {
        if (job.record.jobId === jobId && job.record.sessionID === sessionID)
            return job;
    }
    return undefined;
}
export function attachedJobStatus(jobId, sessionID) {
    return matching(jobId, sessionID)?.record ?? null;
}
export function attachedJobList(sessionID) {
    return [...active.values()]
        .map((job) => job.record)
        .filter((record) => record.sessionID === sessionID)
        .sort((left, right) => right.startedAt - left.startedAt)
        .slice(0, 50);
}
export async function cancelAttachedJob(jobId, sessionID) {
    const job = matching(jobId, sessionID);
    if (!job)
        return null;
    try {
        await job.client.request('exec.cancel', { jobId, graceMs: 2000 }, 5000);
    }
    catch {
        // The job may already be terminal; status still reports the final state.
    }
    return job.record;
}
export function cleanupAttachedJobs() {
    for (const job of active.values()) {
        if (job.closed)
            continue;
        job.closed = true;
        try {
            job.client.close();
        }
        catch { /* already gone */ }
    }
    active.clear();
}
//# sourceMappingURL=attached-jobs.js.map