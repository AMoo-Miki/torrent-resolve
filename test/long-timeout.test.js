/** Time limits longer than one of Node's timers can be: 2^31 - 1 ms, about 25 days. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { resolveTorrentFile } from '../src/torrent-file.js';
import { settle, watch } from './helpers/fake-socket.js';
import { buildTorrentFixture } from './helpers/fixtures.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** A lookup that finds nobody. */
function lookUp(timeoutSeconds, signal) {
  const deps = {
    getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
    PeerDiscovery: class extends EventEmitter {
      start() {}
      destroy() {}
    },
    fetchMetadataFromPeer: () => assert.fail('no peer was named'),
  };
  const args = { infoHash: 'a'.repeat(40), magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds, signal } };
  return watch(resolveByInfoHash(args, /** @type {any} */ (deps)));
}

test('a lookup with a limit of 60 days does not end at once', async () => {
  const controller = new AbortController();
  const outcome = lookUp((60 * DAY_MS) / 1_000, controller.signal);
  await sleep(50);
  assert.equal(outcome.state, 'waiting');
  controller.abort('done');
  await settle();
  assert.equal(outcome.value, 'done');
});

test('a lookup with a limit of 60 days ends after 60 days, and one that is cancelled keeps no timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const controller = new AbortController();
  const cancelled = lookUp((60 * DAY_MS) / 1_000, controller.signal);
  const outcome = lookUp((60 * DAY_MS) / 1_000);
  await settle();
  // The mock clock sets a timer that another one starts from the end of the step it is in, so each step
  // ends where a timer does.
  t.mock.timers.tick(LONGEST_TIMER_MS);
  controller.abort('cancelled in the second part');
  t.mock.timers.tick(LONGEST_TIMER_MS);
  t.mock.timers.tick(60 * DAY_MS - 2 * LONGEST_TIMER_MS - 1);
  await settle();
  assert.equal(cancelled.value, 'cancelled in the second part');
  assert.equal(outcome.state, 'waiting');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.value.name, 'TorrentTimeoutError');
  assert.equal(outcome.value.elapsedMs, 60 * DAY_MS);
});

test('a .torrent download with the longest limit that is taken does not end at once', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    await sleep(50);
    signal.throwIfAborted();
    return new Response(buildTorrentFixture().buffer);
  });
  const url = 'https://example.com/a.torrent';
  for (const fetchTimeoutMs of [2 ** 31, 2 ** 32 - 1]) await resolveTorrentFile(url, { fetchTimeoutMs });
  for (const refused of [2 ** 32, '3000000000']) {
    const opts = /** @type {any} */ ({ fetchTimeoutMs: refused });
    await assert.rejects(resolveTorrentFile(url, opts), /Failed to fetch/);
  }
});
