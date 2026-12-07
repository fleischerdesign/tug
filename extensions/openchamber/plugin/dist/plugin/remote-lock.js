/**
 * In-process serialization for Tug's own writes to one remote path.
 *
 * The key is the endpoint identity, the root and the normalized path. Different paths never wait
 * for each other. This is not a cross-process lock and not a compare-and-swap: it only orders Tug's
 * own writes in this plugin process.
 */
import { endpointIdentity } from '../protocol/transport.js';
const chains = new Map();
export function remotePathKey(host, path) {
    return `${endpointIdentity(host.transport)}:${host.root}:${path}`;
}
/**
 * Run `run` after every earlier run for `key` settled. The chain entry is removed when the last
 * run finishes, so an idle key retains no state. A failed run releases its successor.
 */
export async function withRemotePathLock(key, run) {
    const previous = chains.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => current);
    chains.set(key, tail);
    try {
        await previous;
        return await run();
    }
    finally {
        release();
        if (chains.get(key) === tail)
            chains.delete(key);
    }
}
//# sourceMappingURL=remote-lock.js.map