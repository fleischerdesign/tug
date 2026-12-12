/** Host selection for agent-facing tools. The agent expresses requirements, not a UI choice. */
import { hostAllows } from './config.js';
import { agentPathOverride } from './env.js';
import { AgentError } from './protocol/errors.js';
import { connectHost, doctor, poolStatus } from './protocol/operations.js';
import { connectionOptionsFor } from './protocol/transport.js';
const AUTO = new Set([undefined, '', 'auto']);
/** Every candidate the query accepts, in registry order. An explicit alias must match too. */
export function candidateHosts(config, query = {}) {
    const tags = query.tags ?? [];
    const allowed = (host) => query.operation === undefined || hostAllows(host, query.operation);
    const matches = (host) => tags.every((tag) => host.tags.includes(tag)) && allowed(host);
    if (!AUTO.has(query.host)) {
        const host = config.hosts[query.host];
        if (!host) {
            throw new AgentError('INVALID_REQUEST', `unknown host ${JSON.stringify(query.host)}; known: ${Object.keys(config.hosts).join(', ')}`);
        }
        if (!matches(host)) {
            throw new AgentError('INVALID_REQUEST', query.operation !== undefined && !allowed(host)
                ? `host ${JSON.stringify(host.alias)} is not allowed for ${query.operation}`
                : `host ${JSON.stringify(host.alias)} does not match tags ${tags.join(', ')}; it has ${host.tags.join(', ') || 'no tags'}`);
        }
        return [host];
    }
    const candidates = Object.values(config.hosts).filter(matches);
    if (candidates.length === 0) {
        throw new AgentError('INVALID_REQUEST', `no configured host matches tags ${tags.join(', ')}${query.operation === undefined ? '' : ` for ${query.operation}`}; hosts: ${Object.entries(config.hosts)
            .map(([alias, host]) => `${alias} [${host.tags.join(', ') || 'no tags'}${host.allow === undefined ? '' : `; ${host.allow.length === 0 ? 'no operations' : host.allow.join(', ')}`}]`)
            .join(', ')}`);
    }
    return candidates;
}
export function selectHost(config, query = {}) {
    return candidateHosts(config, query)[0];
}
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CONNECT_TIMEOUT_SECONDS = 5;
function probeReason(error) {
    const code = error?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'UNSUPPORTED_PROTOCOL' || code === 'UNSUPPORTED_CAPABILITY') {
        return `protocol mismatch: ${message}`;
    }
    if (/timed out|timeout/i.test(message))
        return 'offline: connect timeout';
    if (/permission denied|publickey|authentication|host key/i.test(message))
        return `auth: ${message}`;
    if (/connection refused|no route|not known|closed|unable to connect|network is unreachable/i.test(message)) {
        return `offline: ${message}`;
    }
    return message;
}
/** The largest replica-root capacity; the next replica needs the most room. */
function largestRootCapacity(replicas) {
    let best;
    for (const replica of replicas) {
        if (replica.capacity === undefined)
            continue;
        if (best === undefined || replica.capacity.rootFreeBytes > best.rootFreeBytes) {
            best = replica.capacity;
        }
    }
    return best;
}
/** A read-only doctor probe; it never opens a workspace, claims a replica or writes state. */
export async function probeHost(host, options = {}) {
    const connect = options.connect ?? connectHost;
    const agentPath = options.agentPath ?? agentPathOverride() ?? 'tug-agent';
    let client;
    try {
        const transportOptions = {
            ...connectionOptionsFor(host.transport, agentPath),
            connectTimeoutSeconds: options.connectTimeoutSeconds ?? PROBE_CONNECT_TIMEOUT_SECONDS,
            timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
        };
        client = await connect(host, transportOptions);
        const report = await doctor(client, options.timeoutMs ?? PROBE_TIMEOUT_MS);
        const preferred = report.workspaceState !== undefined
            && (report.workspaceState.fsType !== 'unknown' || report.workspaceState.freeBytes > 0)
            ? report.workspaceState
            : report.state ?? report.workspaceState;
        const pool = options.workspaceId === undefined
            ? null
            : await timed(poolStatus(client, options.workspaceId, host.root), options.timeoutMs ?? PROBE_TIMEOUT_MS)
                .catch(() => null);
        const capacity = pool === null ? undefined : largestRootCapacity(pool.replicas);
        let warm;
        if (options.desiredManifestDigest !== undefined) {
            warm = pool?.replicas.some((replica) => replica.manifestDigest === options.desiredManifestDigest) === true;
        }
        const space = capacity === undefined
            ? preferred === undefined ? null : { freeBytes: preferred.freeBytes, totalBytes: preferred.totalBytes }
            : { freeBytes: capacity.rootFreeBytes, totalBytes: capacity.rootTotalBytes ?? 0 };
        return {
            alias: host.alias,
            reachable: true,
            reason: null,
            agent: {
                version: report.agent.version,
                os: report.os,
                arch: report.arch,
            },
            state: preferred === undefined ? null : { fsType: preferred.fsType, network: preferred.network },
            space,
            ...(warm === undefined ? {} : { warm }),
        };
    }
    catch (error) {
        return {
            alias: host.alias,
            reachable: false,
            reason: probeReason(error),
            agent: null,
            state: null,
            space: null,
            ...(options.desiredManifestDigest === undefined ? {} : { warm: false }),
        };
    }
    finally {
        client?.close();
    }
}
/** Every candidate failed; callers map this to their existing unreachable error path. */
export class HostUnreachableError extends Error {
    probes;
    constructor(probes) {
        super(`no reachable host: ${probes.map((probe) => `${probe.alias} (${probe.reason ?? 'unreachable'})`).join('; ')}`);
        this.name = 'HostUnreachableError';
        this.probes = probes;
    }
}
function timed(promise, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new AgentError('OPERATION_UNKNOWN', `host probe timed out after ${timeoutMs}ms`, true));
        }, timeoutMs);
        promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}
function freeBytesOf(probe) {
    return probe.space?.freeBytes ?? -1;
}
/**
 * Resolve `host=auto` from derived facts: reachability, then a warm replica for the known
 * digest, then the most free space, then registry order. An explicit alias is returned unchanged
 * without a probe.
 */
export async function resolveHost(config, query = {}, options = {}) {
    if (!AUTO.has(query.host))
        return selectHost(config, query);
    const candidates = candidateHosts(config, query);
    const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
    const probe = options.probe
        ?? ((host, digest) => probeHost(host, {
            workspaceId: config.name,
            ...(digest === undefined ? {} : { desiredManifestDigest: digest }),
        }));
    const results = await Promise.all(candidates.map(async (host) => {
        try {
            return await timed(probe(host, options.desiredManifestDigest), timeoutMs);
        }
        catch (error) {
            return {
                alias: host.alias,
                reachable: false,
                reason: probeReason(error),
                agent: null,
                state: null,
                space: null,
            };
        }
    }));
    const reachable = candidates
        .map((host, index) => ({ host, probe: results[index] }))
        .filter((entry) => entry.probe.reachable);
    if (reachable.length === 0)
        throw new HostUnreachableError(results);
    const warm = options.desiredManifestDigest === undefined
        ? []
        : reachable.filter((entry) => entry.probe.warm === true);
    const ranked = warm.length > 0 ? warm : reachable;
    let best = ranked[0];
    for (const entry of ranked.slice(1)) {
        if (freeBytesOf(entry.probe) > freeBytesOf(best.probe))
            best = entry;
    }
    return best.host;
}
export function hostViews(config) {
    const all = ['workspace', 'scratch', 'transfer'];
    return Object.values(config.hosts).map((host) => {
        const operations = host.allow ?? all;
        return {
            alias: host.alias,
            tags: [...host.tags],
            tagsLabel: host.tags.join(', ') || 'no tags',
            operations: [...operations],
            operationsLabel: operations.length === 0 ? 'none' : operations.join(', '),
        };
    });
}
export function withProbes(views, probes) {
    const byAlias = new Map(probes.map((probe) => [probe.alias, probe]));
    return views.map((view) => {
        const probe = byAlias.get(view.alias);
        return {
            ...view,
            reachable: probe?.reachable === true,
            reason: probe === undefined ? 'offline: probe unavailable' : probe.reason,
            agent: probe?.agent ?? null,
            state: probe?.state ?? null,
            space: probe?.space ?? null,
        };
    });
}
//# sourceMappingURL=hosts.js.map