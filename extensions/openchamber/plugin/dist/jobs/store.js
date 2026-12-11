/** The file spool: one atomic JSON file per job, request, cancel marker and heartbeat. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ensurePrivateDir, listJsonFiles, readJsonFile, removeFile, writeJsonAtomic } from './io.js';
import { JOB_RETENTION_MS, isJobRecord, isSupervisorDiscovery, isSupervisorDrain, isSupervisorLock, isTerminal, } from './protocol.js';
import { DEFAULT_LOG_BUDGET_BYTES, MAX_LOG_READ_BYTES } from '../protocol/output.js';
const LOG_LIMIT = 2 * 1024 * 1024;
const LOG_KEEP = 1024 * 1024;
export class JobStore {
    root;
    logBudgetBytes;
    constructor(root, options = {}) {
        this.root = root;
        const configured = Number(process.env.TUG_JOB_LOG_BUDGET_BYTES);
        this.logBudgetBytes = options.logBudgetBytes
            ?? (Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LOG_BUDGET_BYTES);
    }
    get jobsDir() {
        return path.join(this.root, 'jobs');
    }
    get requestsDir() {
        return path.join(this.root, 'requests');
    }
    get claimedDir() {
        return path.join(this.root, 'requests', 'claimed');
    }
    get abortedDir() {
        return path.join(this.root, 'requests', 'aborted');
    }
    get cancelDir() {
        return path.join(this.root, 'cancel');
    }
    get supervisorPath() {
        return path.join(this.root, 'supervisor.json');
    }
    get lockPath() {
        return path.join(this.root, 'supervisor.lock');
    }
    get drainPath() {
        return path.join(this.root, 'supervisor.drain.json');
    }
    get operatorLogPath() {
        return path.join(this.root, 'supervisor.log');
    }
    get logsDir() {
        return path.join(this.root, 'logs');
    }
    ensure() {
        ensurePrivateDir(this.root);
        ensurePrivateDir(this.jobsDir);
        ensurePrivateDir(this.requestsDir);
        ensurePrivateDir(this.claimedDir);
        ensurePrivateDir(this.abortedDir);
        ensurePrivateDir(this.cancelDir);
        ensurePrivateDir(this.logsDir);
        const staleBefore = Date.now() - 10 * 60 * 1000;
        for (const directory of [this.jobsDir, this.requestsDir, this.claimedDir, this.abortedDir, this.cancelDir]) {
            for (const entry of fs.readdirSync(directory)) {
                if (!entry.startsWith('.') || !entry.includes('.tmp-'))
                    continue;
                const file = path.join(directory, entry);
                try {
                    // An active writer creates and renames its temp within milliseconds.
                    // Only reclaim clearly abandoned temp files; never delete a peer's.
                    if (fs.statSync(file).mtimeMs < staleBefore)
                        removeFile(file);
                }
                catch {
                    // A concurrent rename removed it; nothing to do.
                }
            }
        }
        for (const entry of fs.readdirSync(this.abortedDir)) {
            removeFile(path.join(this.abortedDir, entry));
        }
    }
    // ---- discovery and lock -------------------------------------------------
    readSupervisor() {
        const value = readJsonFile(this.supervisorPath);
        return isSupervisorDiscovery(value) ? value : null;
    }
    writeSupervisor(record) {
        writeJsonAtomic(this.supervisorPath, record);
    }
    removeSupervisor(instance) {
        if (instance === undefined) {
            removeFile(this.supervisorPath);
            return;
        }
        const current = this.readSupervisor();
        if (current?.instance === instance)
            removeFile(this.supervisorPath);
    }
    readLock() {
        const value = readJsonFile(this.lockPath);
        return isSupervisorLock(value) ? value : null;
    }
    createLock(lock) {
        ensurePrivateDir(this.root);
        const temporary = `${this.lockPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
            fs.writeFileSync(temporary, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
            // link is an atomic publish that also fails if a lock already exists.
            // The lock file is therefore never visible with a partial body.
            fs.linkSync(temporary, this.lockPath);
        }
        catch (error) {
            if (error.code === 'EEXIST')
                return false;
            throw error;
        }
        finally {
            removeFile(temporary);
        }
        try {
            fs.chmodSync(this.lockPath, 0o600);
        }
        catch {
            // Windows.
        }
        return true;
    }
    releaseLock(instance) {
        const current = this.readLock();
        if (current?.instance === instance)
            removeFile(this.lockPath);
    }
    clearLock(instance) {
        if (instance === undefined) {
            removeFile(this.lockPath);
            return;
        }
        if (this.readLock()?.instance === instance)
            removeFile(this.lockPath);
    }
    ownsLock(instance) {
        return this.readLock()?.instance === instance;
    }
    requestDrain(instance) {
        writeJsonAtomic(this.drainPath, {
            instance,
            requestedAt: Date.now(),
        });
    }
    readDrain() {
        const value = readJsonFile(this.drainPath);
        return isSupervisorDrain(value) ? value : null;
    }
    clearDrain(instance) {
        if (instance === undefined) {
            removeFile(this.drainPath);
            return;
        }
        if (this.readDrain()?.instance === instance)
            removeFile(this.drainPath);
    }
    // ---- requests -----------------------------------------------------------
    createRequest(request) {
        writeJsonAtomic(this.requestPath(request.jobId), request);
    }
    listRequestIds() {
        return listJsonFiles(this.requestsDir)
            .map((file) => file.slice(0, -'.json'.length))
            .filter((id) => !id.includes('/'));
    }
    readRequest(jobId) {
        return readJsonFile(this.requestPath(jobId));
    }
    readClaimedRequest(jobId) {
        return readJsonFile(this.claimedPath(jobId));
    }
    claimRequest(jobId) {
        try {
            fs.renameSync(this.requestPath(jobId), this.claimedPath(jobId));
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return { claimed: false, value: null };
            throw error;
        }
        return { claimed: true, value: readJsonFile(this.claimedPath(jobId)) };
    }
    abortRequest(jobId) {
        const target = path.join(this.abortedDir, `${jobId}.json`);
        try {
            fs.renameSync(this.requestPath(jobId), target);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return false;
            throw error;
        }
        removeFile(target);
        return true;
    }
    deleteRequest(jobId) {
        removeFile(this.requestPath(jobId));
    }
    hasClaimed(jobId) {
        try {
            return fs.lstatSync(this.claimedPath(jobId)).isFile();
        }
        catch {
            return false;
        }
    }
    listClaimedIds() {
        return listJsonFiles(this.claimedDir).map((file) => file.slice(0, -'.json'.length));
    }
    deleteClaimed(jobId) {
        removeFile(this.claimedPath(jobId));
    }
    restoreClaimed(jobId) {
        try {
            fs.renameSync(this.claimedPath(jobId), this.requestPath(jobId));
            return true;
        }
        catch {
            return false;
        }
    }
    requestPath(jobId) {
        return path.join(this.requestsDir, `${jobId}.json`);
    }
    claimedPath(jobId) {
        return path.join(this.claimedDir, `${jobId}.json`);
    }
    // ---- cancellation -------------------------------------------------------
    writeCancel(jobId) {
        writeJsonAtomic(path.join(this.cancelDir, `${jobId}.json`), { jobId, requestedAt: Date.now() });
    }
    listCancelIds() {
        return listJsonFiles(this.cancelDir).map((file) => file.slice(0, -'.json'.length));
    }
    deleteCancel(jobId) {
        removeFile(path.join(this.cancelDir, `${jobId}.json`));
    }
    // ---- job records --------------------------------------------------------
    readJob(jobId) {
        const value = readJsonFile(path.join(this.jobsDir, `${jobId}.json`));
        return isJobRecord(value) ? value : null;
    }
    writeJob(record) {
        writeJsonAtomic(path.join(this.jobsDir, `${record.jobId}.json`), record);
    }
    listJobs() {
        const jobs = [];
        for (const file of listJsonFiles(this.jobsDir)) {
            const value = readJsonFile(path.join(this.jobsDir, file));
            if (isJobRecord(value))
                jobs.push(value);
        }
        return jobs.sort((left, right) => right.startedAt - left.startedAt);
    }
    prune(now = Date.now()) {
        let removed = 0;
        for (const job of this.listJobs()) {
            if (!isTerminal(job.state))
                continue;
            const ended = job.endedAt ?? job.startedAt;
            if (ended + JOB_RETENTION_MS >= now)
                continue;
            removeFile(path.join(this.jobsDir, `${job.jobId}.json`));
            this.removeLogs(job.jobId);
            removed += 1;
        }
        this.pruneLogs(now);
        return removed;
    }
    // ---- job logs -----------------------------------------------------------
    logPath(jobId, stream) {
        return path.join(this.logsDir, `${jobId}.${stream}`);
    }
    removeLogs(jobId) {
        try {
            removeFile(this.logPath(jobId, 'stdout'));
            removeFile(this.logPath(jobId, 'stderr'));
        }
        catch {
            // A log that cannot be removed never changes a job's outcome.
        }
    }
    /** Current on-disk size of both logs, 0 when absent. */
    jobLogBytes(jobId) {
        let bytes = 0;
        for (const stream of ['stdout', 'stderr']) {
            try {
                bytes += fs.statSync(this.logPath(jobId, stream)).size;
            }
            catch {
                // absent
            }
        }
        return bytes;
    }
    /**
     * Evict the oldest terminal job logs until the store is under budget. The job record and its
     * existing tail stay; only the full-log files disappear.
     */
    pruneLogs(now = Date.now(), budget = this.logBudgetBytes) {
        const terminal = this.listJobs()
            .filter((job) => isTerminal(job.state))
            .sort((left, right) => (left.endedAt ?? left.startedAt) - (right.endedAt ?? right.startedAt));
        let total = 0;
        const sizes = new Map();
        for (const job of terminal) {
            const size = this.jobLogBytes(job.jobId);
            sizes.set(job.jobId, size);
            total += size;
        }
        let removed = 0;
        for (const job of terminal) {
            if (total <= budget)
                break;
            const size = sizes.get(job.jobId) ?? 0;
            if (size === 0)
                continue;
            this.removeLogs(job.jobId);
            total -= size;
            removed += 1;
        }
        // Logs without a record are not addressable by any status call.
        try {
            const known = new Set(this.listJobs().map((job) => job.jobId));
            for (const file of fs.readdirSync(this.logsDir)) {
                const match = /^(job-[a-f0-9]{16,64})\.(stdout|stderr)$/.exec(file);
                if (match !== null && !known.has(match[1]))
                    removeFile(path.join(this.logsDir, file));
            }
        }
        catch {
            // The directory may not exist yet.
        }
        return removed;
    }
    /** Read at most `limit` bytes of a job log, starting at a UTF-8-safe `offset`. */
    readLog(jobId, stream, offset, limit = MAX_LOG_READ_BYTES) {
        const file = this.logPath(jobId, stream);
        let size = 0;
        try {
            size = fs.statSync(file).size;
        }
        catch {
            return { chunk: '', offset, nextOffset: offset, eof: true, totalBytes: 0 };
        }
        const bounded = Math.min(MAX_LOG_READ_BYTES, Math.max(1, Math.trunc(limit)));
        const start = Math.max(0, Math.min(offset, size));
        const readSize = Math.min(bounded + 4, size - start);
        const buffer = Buffer.alloc(readSize);
        let bytes = 0;
        try {
            const fd = fs.openSync(file, 'r');
            try {
                bytes = fs.readSync(fd, buffer, 0, readSize, start);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            return { chunk: '', offset, nextOffset: start, eof: true, totalBytes: size };
        }
        let value = buffer.subarray(0, bytes);
        let skipped = 0;
        while (skipped < value.length && (value[skipped] & 0xc0) === 0x80)
            skipped += 1;
        value = value.subarray(skipped);
        if (value.length > bounded)
            value = value.subarray(0, bounded);
        let lead = -1;
        for (let index = Math.max(0, value.length - 4); index < value.length; index += 1) {
            if ((value[index] & 0xc0) !== 0x80)
                lead = index;
        }
        if (lead >= 0) {
            const first = value[lead];
            const expected = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf8 ? 4 : 1;
            if (lead + expected > value.length)
                value = value.subarray(0, lead);
        }
        const decoder = new StringDecoder('utf8');
        const chunk = decoder.write(value) + decoder.end();
        const consumed = skipped + value.length;
        const nextOffset = start + consumed;
        return {
            chunk,
            offset,
            nextOffset,
            eof: nextOffset >= size,
            totalBytes: size,
        };
    }
    // ---- operator log -------------------------------------------------------
    log(message) {
        const line = `[${new Date().toISOString()}] ${message}\n`;
        try {
            fs.appendFileSync(this.operatorLogPath, line, { mode: 0o600 });
            const stat = fs.statSync(this.operatorLogPath);
            if (stat.size <= LOG_LIMIT)
                return;
            const content = fs.readFileSync(this.operatorLogPath);
            const tail = content.subarray(Math.max(0, content.length - LOG_KEEP));
            const temporary = `${this.operatorLogPath}.tmp-${process.pid}`;
            fs.writeFileSync(temporary, tail, { mode: 0o600 });
            fs.renameSync(temporary, this.operatorLogPath);
        }
        catch {
            // Logging must never change a job's outcome.
        }
    }
}
//# sourceMappingURL=store.js.map