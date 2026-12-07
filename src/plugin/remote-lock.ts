/**
 * In-process serialization for Tug's own writes to one remote path.
 *
 * The key is the endpoint identity, the root and the normalized path. Different paths never wait
 * for each other. This is not a cross-process lock and not a compare-and-swap: it only orders Tug's
 * own writes in this plugin process.
 */

import type { HostConfig } from '../config.js';
import { endpointIdentity } from '../protocol/transport.js';

const chains = new Map<string, Promise<void>>();

export function remotePathKey(host: Pick<HostConfig, 'transport' | 'root'>, path: string): string {
  return `${endpointIdentity(host.transport)}:${host.root}:${path}`;
}

/**
 * Run `run` after every earlier run for `key` settled. The chain entry is removed when the last
 * run finishes, so an idle key retains no state. A failed run releases its successor.
 */
export async function withRemotePathLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  chains.set(key, tail);
  try {
    await previous;
    return await run();
  } finally {
    release();
    if (chains.get(key) === tail) chains.delete(key);
  }
}
