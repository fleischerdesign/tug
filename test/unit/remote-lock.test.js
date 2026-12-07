import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { remotePathKey, withRemotePathLock } from '../../dist/plugin/remote-lock.js';

describe('remote path lock', () => {
  test('serializes one key and does not block another', async () => {
    const order = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const first = withRemotePathLock('a', async () => {
      order.push('a1-start');
      await firstGate;
      order.push('a1-end');
      return 'a1';
    });
    const second = withRemotePathLock('a', async () => {
      order.push('a2');
      return 'a2';
    });
    const other = withRemotePathLock('b', async () => {
      order.push('b');
      return 'b';
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ['a1-start', 'b']);
    releaseFirst();
    assert.equal(await first, 'a1');
    assert.equal(await second, 'a2');
    assert.equal(await other, 'b');
    assert.deepEqual(order, ['a1-start', 'b', 'a1-end', 'a2']);
  });

  test('a rejected run releases the key', async () => {
    await assert.rejects(
      withRemotePathLock('x', async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await withRemotePathLock('x', async () => 'ok'), 'ok');
  });

  test('the key is endpoint identity, root and path', () => {
    assert.equal(
      remotePathKey({ transport: { kind: 'ssh', ssh: 'user@host', port: 22 }, root: '/r' }, 'a/b.txt'),
      'user@host:22:/r:a/b.txt',
    );
  });
});
