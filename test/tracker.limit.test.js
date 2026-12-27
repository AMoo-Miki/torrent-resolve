/** How many of a magnet's trackers are asked at once. Every tracker is a stub on 127.0.0.1, at a public address. */
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TrackerClient } from '../src/tracker/index.js';
import { PeerDiscovery } from '../src/peer-discovery.js';
import { startHttpTrackerStub, sendBencoded } from './helpers/http-tracker-stub.js';
import { standForPublicHttp } from './helpers/public-http.js';
import { PUBLIC } from './helpers/public-udp.js';

// A magnet's trackers have to be at public addresses.
standForPublicHttp();

const INFO_HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
const PEER_ID = Buffer.from('-qB5230-000000000001', 'ascii');
const PLACES = 50;

/** @param {() => boolean} done */
async function until(done) {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, 'it did not happen within 5 seconds');
    await sleep(5);
  }
}

/**
 * One stub that stands for many trackers, told apart by their names. It answers nothing until the
 * test says so.
 * @param {import('node:test').TestContext} t
 */
async function startTrackers(t) {
  /** @type {string[]} every request, in order of arrival */
  const asked = [];
  /** @type {Map<string, import('node:http').ServerResponse>} the requests that are still open */
  const open = new Map();
  const stub = await startHttpTrackerStub((req, res) => {
    const name = /** @type {string} */ (new URL(/** @type {string} */ (req.url), 'http://x').searchParams.get('t'));
    asked.push(name);
    open.set(name, res);
    res.on('close', () => open.delete(name));
  });
  // Closing waits for open requests, so they are cut first.
  t.after(() => {
    for (const res of open.values()) res.destroy();
    return stub.close();
  });
  return {
    asked,
    open,
    /** @param {string} name */
    url: (name) => `${stub.url.replace('127.0.0.1', PUBLIC)}?t=${name}`,
    /** @param {string} name @param {number} [status] */
    answer: (name, status = 200) => {
      const res = /** @type {import('node:http').ServerResponse} */ (open.get(name));
      open.delete(name);
      sendBencoded(res, { interval: 1800, peers: Buffer.alloc(0) }, status);
    },
  };
}

/** @param {number} count */
const names = (count) => Array.from({ length: count }, (_unused, i) => `m${i}`);

/**
 * @param {import('node:test').TestContext} t
 * @param {{announce: string[], magnetTrackers?: string[], reannounceIntervalMs?: number}} options
 */
function startClient(t, options) {
  const client = new TrackerClient({ infoHash: INFO_HASH, peerId: PEER_ID, port: 6881, ...options });
  client.on('warning', () => {});
  t.after(() => client.destroy());
  client.start();
  return client;
}

/** Waits for the requests that are on their way, and for any that should not be. */
const quiet = () => sleep(200);

test("60 silent trackers of the magnet do not delay the caller's, and at most 50 are open", async (t) => {
  const trackers = await startTrackers(t);
  const magnetTrackers = names(60).map(trackers.url);
  startClient(t, { announce: [...magnetTrackers, trackers.url('caller')], magnetTrackers });
  await until(() => trackers.open.size >= PLACES + 1);
  await quiet();
  assert.ok(trackers.open.has('caller'));
  assert.equal(trackers.open.size, PLACES + 1);
});

test("the caller's trackers are not limited", async (t) => {
  const trackers = await startTrackers(t);
  startClient(t, { announce: names(60).map(trackers.url) });
  await until(() => trackers.open.size === 60);
});

test('PeerDiscovery hands the limit on to its tracker client', async (t) => {
  const trackers = await startTrackers(t);
  const magnetTrackers = names(60).map(trackers.url);
  const dht = Object.assign(new EventEmitter(), { lookup: () => {} });
  const discovery = new PeerDiscovery({
    dht,
    infoHash: INFO_HASH,
    trackers: [...magnetTrackers, trackers.url('caller')],
    magnetTrackers,
    peerId: PEER_ID,
    port: 6881,
  });
  t.after(() => discovery.destroy());
  discovery.on('warning', () => {});
  discovery.start();
  await until(() => trackers.open.size >= PLACES + 1);
  await quiet();
  assert.equal(trackers.open.size, PLACES + 1);
});

test('an answer, an error and a timeout each let the next in line have a turn, in order', async (t) => {
  /** @type {AbortController[]} one for each announce, in the order they started */
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', () => {
    timeouts.push(new AbortController());
    return timeouts[timeouts.length - 1].signal;
  });
  const trackers = await startTrackers(t);
  const all = names(PLACES + 4).map(trackers.url);
  startClient(t, { announce: all, magnetTrackers: all });
  await until(() => trackers.asked.length >= PLACES);
  await quiet();
  assert.deepEqual([...trackers.asked].sort(), names(PLACES).sort());

  const turn = async (/** @type {() => void} */ end, /** @type {number} */ next) => {
    end();
    await until(() => trackers.asked.length > next);
    await quiet();
    assert.equal(trackers.asked.length, next + 1, 'one place, one turn');
    assert.equal(trackers.asked[next], `m${next}`);
  };
  await turn(() => trackers.answer('m7'), PLACES);
  await turn(() => trackers.answer('m3', 500), PLACES + 1);
  await turn(() => timeouts[0].abort(), PLACES + 2);
  await turn(() => trackers.answer('m9'), PLACES + 3);
});

test('a later announce waits for a place too', async (t) => {
  const trackers = await startTrackers(t);
  const all = names(PLACES + 1).map(trackers.url);
  startClient(t, { announce: all, magnetTrackers: all, reannounceIntervalMs: 10 });
  await until(() => trackers.asked.length >= PLACES);
  await quiet();
  const first = trackers.asked[0];
  trackers.answer(first);
  await until(() => trackers.asked.includes(`m${PLACES}`));
  await quiet();
  // Its next announce is long due, and every place is taken.
  assert.equal(trackers.asked.length, PLACES + 1);
  trackers.answer(`m${PLACES}`);
  await until(() => trackers.asked.length === PLACES + 2);
  assert.equal(trackers.asked[PLACES + 1], first);
});

test('trackers that fail at once give their places back', async (t) => {
  const trackers = await startTrackers(t);
  const all = [...Array.from({ length: 80 }, (_unused, i) => `ws://unsupported-${i}`), trackers.url('last')];
  startClient(t, { announce: all, magnetTrackers: all });
  await until(() => trackers.open.has('last'));
});

test('after destroy() nothing that waits is asked', async (t) => {
  const trackers = await startTrackers(t);
  const all = names(70).map(trackers.url);
  const client = startClient(t, { announce: all, magnetTrackers: all });
  await until(() => trackers.asked.length >= PLACES);
  const before = trackers.asked.length;
  client.destroy();
  await quiet();
  assert.equal(trackers.asked.length, before);
  assert.equal(trackers.open.size, 0);
});

test('after destroy() no waiting UDP tracker has its name looked up', async (t) => {
  /** @type {Array<() => void>} */
  const fail = [];
  const lookup = t.mock.method(dns, 'lookup', () => {
    return new Promise((_resolve, reject) => fail.push(() => reject(new Error('no such name'))));
  });
  const all = Array.from({ length: 70 }, (_unused, i) => `udp://t${i}.invalid:1`);
  const client = startClient(t, { announce: all, magnetTrackers: all });
  // One of a magnet's names is looked up at a time. The others wait, some of them for a place too.
  await until(() => lookup.mock.callCount() === 1);
  client.destroy();
  for (const end of fail.splice(0)) end();
  await quiet();
  assert.equal(lookup.mock.callCount(), 1);
});
