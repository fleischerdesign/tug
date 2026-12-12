/** Read-only views over the detached supervisor's durable job records. */
import path from 'node:path';
import { listJsonFiles, readJsonFile } from './io.js';
import { TERMINAL_STATES } from './protocol.js';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const COMMAND_MAX = 120;
const record = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const job = value;
    if (typeof job.jobId !== 'string' || !SESSION_ID.test(job.jobId))
        return false;
    if (typeof job.sessionID !== 'string' || !SESSION_ID.test(job.sessionID))
        return false;
    if (typeof job.state !== 'string')
        return false;
    if (!Array.isArray(job.argv) || !job.argv.every((entry) => typeof entry === 'string'))
        return false;
    if (job.host === null || typeof job.host !== 'object' || Array.isArray(job.host))
        return false;
    if (typeof job.host.alias !== 'string')
        return false;
    return typeof job.startedAt === 'number' && Number.isFinite(job.startedAt);
};
/** The command as one short line; argv is the only durable command representation. */
export function commandLabel(argv) {
    const text = argv.join(' ').replace(/\s+/g, ' ').trim();
    return (text === '' ? '(no command)' : text).slice(0, COMMAND_MAX);
}
export function jobView(job) {
    return {
        jobId: job.jobId,
        sessionID: job.sessionID,
        state: job.state,
        live: !TERMINAL_STATES.has(job.state),
        host: job.host.alias,
        command: commandLabel(job.argv),
        ...(job.replicaId === undefined ? {} : { replicaId: job.replicaId }),
        startedAt: job.startedAt,
        updatedAt: job.updatedAt ?? job.startedAt,
        ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
        ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
        ...(job.error === undefined ? {} : { error: job.error }),
    };
}
/** Every valid record under `<stateRoot>/jobs`; unreadable and foreign files are ignored. */
export function readJobRecords(stateRoot) {
    const directory = path.join(stateRoot, 'jobs');
    const records = [];
    for (const file of listJsonFiles(directory)) {
        const value = readJsonFile(path.join(directory, file));
        if (record(value))
            records.push(value);
    }
    return records;
}
/** Live jobs first, then newest; the UI shows at most `limit` rows. */
export function jobViewsForSessions(records, sessionIDs, limit = 100) {
    const wanted = new Set(sessionIDs.filter((id) => SESSION_ID.test(id)));
    if (wanted.size === 0)
        return [];
    return records
        .filter((job) => wanted.has(job.sessionID))
        .map(jobView)
        .sort((a, b) => {
        if (a.live !== b.live)
            return a.live ? -1 : 1;
        const updated = b.updatedAt - a.updatedAt;
        return updated !== 0 ? updated : a.jobId.localeCompare(b.jobId);
    })
        .slice(0, limit);
}
//# sourceMappingURL=records.js.map