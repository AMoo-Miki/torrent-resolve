import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import bencode from 'bencode';
import { configure } from '../src/configure.js';
import { countRuleChanges, isAllowedAddress } from '../src/address-rules.js';
import { createConnectionShare } from '../src/connections.js';
import { createDhtSocket } from '../src/dht-socket.js';
import { TorrentResolveError } from '../src/errors.js';
import {
  countLimitChanges,
  maxPeersPerReply,
  peersToAskFor,
  peersToAskForOverUdp,
  resetPeerLimits,
} from '../src/peer-limits.js';
import { PeerQueue } from '../src/peer-queue.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { decodeCompactPeers4, decodeCompactPeers6 } from '../src/tracker/compact-peers.js';
import { announceHttp, readListedPeers } from '../src/tracker/http-tracker.js';
import { TrackerClient } from '../src/tracker/index.js';
import { announceUdp } from '../src/tracker/udp-tracker.js';
import { settle } from './helpers/fake-socket.js';
import { startHttpTrackerStub } from './helpers/http-tracker-stub.js';
import { buildAnnounceResponse, buildConnectResponse, startUdpTrackerStub } from './helpers/udp-tracker-stub.js';

const INFO_HASH = Buffer.alloc(20, 1);
const PEER_ID = Buffer.alloc(20, 2);
const ANNOUNCE = { infoHash: INFO_HASH, peerId: PEER_ID, port: 6881 };
const SETTINGS = /** @type {const} */ (['maxPeersPerReply', 'maxPeersPerUdpRequest']);

// Settings hold for the whole process.
afterEach(() => {
  resetPeerLimits();
  configure({ maxConnections: 1_000, blockedNetworks: [], blockIpv6: false });
});

/** @param {number} count @param {number} size 6 for IPv4, 18 for IPv6 */
function compact(count, size) {
  const list = Buffer.alloc(count * size);
  for (let i = 0; i < count; i += 1) {
    list.writeUInt32BE(0x0b000000 + i, i * size);
    list.writeUInt16BE(6881, i * size + size - 2);
  }
  return list;
}

const hostAt = (i) => `11.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;

/** A list of dictionaries, as a tracker writes it that does not pack its peers. */
const plain = (count) =>
  Buffer.from(bencode.encode(Array.from({ length: count }, (_, i) => ({ ip: hostAt(i), port: 6881 }))));

/** @param {Record<string, Buffer>} fields values that are already encoded, keys in order */
const reply = (fields) =>
  Buffer.concat([
    Buffer.from('d'),
    ...Object.entries(fields).flatMap(([key, value]) => [Buffer.from(`${key.length}:${key}`), value]),
    Buffer.from('e'),
  ]);

const string = (bytes) => Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);

/** An HTTP tracker that sends `body`, and keeps what it was asked. */
async function httpStub(t, body) {
  const asked = [];
  const stub = await startHttpTrackerStub((request, response) => {
    asked.push(new URL(request.url, 'http://stub').searchParams.get('numwant'));
    response.end(body);
  });
  t.after(() => stub.close());
  return { url: stub.url, asked };
}

/** A UDP tracker at 127.0.0.1 or ::1 that sends `peers`, and keeps what it was asked. */
async function udpStub(t, { family = 4, peers = Buffer.alloc(0) } = {}) {
  const asked = [];
  const stub = await startUdpTrackerStub({
    ...(family === 6 ? { type: 'udp6', bindAddress: '::1' } : {}),
    onConnect: (request, respond) => respond(buildConnectResponse(request.transactionId, 1n)),
    onAnnounce: (request, respond) => {
      asked.push(request.numWant);
      respond(buildAnnounceResponse(request.transactionId, { peers }));
    },
  });
  t.after(() => stub.close());
  return { url: stub.url, asked };
}

const announceToHttp = (url) => announceHttp(url, { ...ANNOUNCE, byCaller: true });
const announceToUdp = (url) => announceUdp(url, { ...ANNOUNCE, byCaller: true });

/** What the DHT's socket hands on of an answer that names `count` peers. */
function throughDhtSocket(t, count) {
  const real = Object.assign(new EventEmitter(), { send() {}, close() {} });
  const mocked = t.mock.method(dgram, 'createSocket', () => real);
  const socket = createDhtSocket();
  mocked.mock.restore();
  let handedOn = null;
  socket.on('message', (packet) => {
    handedOn = bencode.decode(packet);
  });
  const node = { address: '11.0.0.1', port: 6881 };
  const id = Buffer.alloc(20, 3);
  const query = Buffer.from(bencode.encode({ t: 'T1', y: 'q', q: 'ping', a: { id } }));
  socket.send(query, 0, query.length, node.port, node.address);
  const values = Array.from({ length: count }, (_, i) => compact(i + 1, 6).subarray(i * 6));
  real.emit('message', Buffer.from(bencode.encode({ t: 'T1', y: 'r', r: { id, values } })), node);
  return handedOn.r.values;
}

/** How many peers each way of reading a reply takes of 1,000. */
async function takenOfAThousand(t) {
  const list = plain(1_000);
  const udp = await udpStub(t, { peers: compact(1_000, 6) });
  return {
    'compact IPv4': decodeCompactPeers4(compact(1_000, 6)).length,
    'compact IPv6': decodeCompactPeers6(compact(1_000, 18)).length,
    'plain list': readListedPeers(list, 0).length,
    UDP: (await announceToUdp(udp.url)).peers.length,
    DHT: throughDhtSocket(t, 1_000).length,
  };
}

const each = (count) => ({
  'compact IPv4': count,
  'compact IPv6': count,
  'plain list': count,
  UDP: count,
  DHT: count,
});

for (const name of SETTINGS) {
  test(`${name} takes a whole number from 1 to 5,000`, () => {
    for (const value of [1, 200, 5_000]) assert.doesNotThrow(() => configure({ [name]: value }), `${value}`);
  });

  test(`${name} refuses anything else, and says what is allowed`, () => {
    for (const [value, got] of [
      [0, '0'],
      [-1, '-1'],
      [1.5, '1.5'],
      [5_001, '5001'],
      [Number.NaN, 'NaN'],
      ['200', 'string'],
      [null, 'object'],
      [undefined, 'undefined'],
    ]) {
      assert.throws(
        () => configure(/** @type {any} */ ({ [name]: value })),
        (error) =>
          error instanceof TorrentResolveError &&
          error.message === `Invalid ${name}: expected a whole number from 1 to 5000, got ${got}`,
        `${String(value)}`,
      );
    }
  });
}

const GOOD = {
  maxConnections: 1,
  blockedNetworks: ['11.9.0.0/16'],
  blockIpv6: true,
  maxPeersPerReply: 300,
  maxPeersPerUdpRequest: 20,
};
const BAD = {
  maxConnections: 0,
  blockedNetworks: ['nonsense'],
  blockIpv6: 'yes',
  maxPeersPerReply: 0,
  maxPeersPerUdpRequest: 5_001,
};

/** Whether two connections may be open at once. */
async function mayOpenTwo() {
  const shares = [createConnectionShare(), createConnectionShare()];
  const slots = [];
  for (const [i, share] of shares.entries()) {
    const chosen = { hostKey: `host${i}` };
    share
      .take(() => chosen, new AbortController().signal)
      .then(
        ({ slot }) => slots.push(slot),
        () => {},
      );
  }
  await settle();
  const two = slots.length === 2;
  for (const share of shares) share.end();
  for (const slot of slots) slot.release();
  return two;
}

for (const bad of Object.keys(BAD)) {
  test(`with a bad ${bad} next to good settings, none is set`, async () => {
    const before = [countRuleChanges(), countLimitChanges()];
    assert.throws(
      () => configure(/** @type {any} */ ({ ...GOOD, [bad]: BAD[bad] })),
      (error) => error instanceof TorrentResolveError && error.message.startsWith(`Invalid ${bad}: `),
    );
    assert.equal(maxPeersPerReply(), 200);
    assert.equal(peersToAskFor(), 50);
    assert.equal(peersToAskForOverUdp(4), 50);
    assert.equal(isAllowedAddress('11.9.0.1'), true);
    assert.equal(await mayOpenTwo(), true);
    assert.deepEqual([countRuleChanges(), countLimitChanges()], before);
  });
}

test('with 300, a list of 1,000 gives 300, however it is read', async (t) => {
  configure({ maxPeersPerReply: 300 });
  assert.deepEqual(await takenOfAThousand(t), each(300));
});

test('with 10, a list of 1,000 gives 10, however it is read', async (t) => {
  configure({ maxPeersPerReply: 10 });
  assert.deepEqual(await takenOfAThousand(t), each(10));
});

test('without the setting, a list of 1,000 gives 200, however it is read', async (t) => {
  assert.deepEqual(await takenOfAThousand(t), each(200));
});

test('a list longer than the setting is read from the chosen entry on, also one of fewer than 200', () => {
  configure({ maxPeersPerReply: 10 });
  const chooseStart = (count) => {
    assert.equal(count, 100);
    return 37;
  };
  const expected = Array.from({ length: 10 }, (_, i) => ({ host: hostAt(37 + i), port: 6881 }));
  assert.deepEqual(decodeCompactPeers4(compact(100, 6), chooseStart), expected);
  assert.deepEqual(readListedPeers(plain(100), 0, chooseStart), expected);
});

/** @returns {Promise<[number, number]>} how many IPv4 and IPv6 peers are taken of a reply with both */
async function takenOfBoth(t, count4, count6) {
  const { url } = await httpStub(t, reply({ peers: string(compact(count4, 6)), peers6: string(compact(count6, 18)) }));
  const { peers } = await announceToHttp(url);
  for (const { host, port } of peers) assert.ok(host && port === 6881, `${host} ${port}`);
  const six = peers.filter(({ host }) => host.includes(':')).length;
  return [peers.length - six, six];
}

for (const [setting, both, only4, only6] of /** @type {const} */ ([
  [1, [1, 0], [1, 0], [0, 1]],
  [3, [2, 1], [3, 0], [0, 3]],
  [10, [5, 5], [10, 0], [0, 10]],
  [301, [151, 150], [301, 0], [0, 301]],
])) {
  test(`with ${setting}, IPv4 and IPv6 peers together are never more`, async (t) => {
    configure({ maxPeersPerReply: setting });
    assert.deepEqual(await takenOfBoth(t, 1_000, 1_000), both);
    assert.deepEqual(await takenOfBoth(t, 1_000, 0), only4);
    assert.deepEqual(await takenOfBoth(t, 0, 1_000), only6);
  });
}

const drain = (queue) => {
  const given = [];
  for (let peer = queue.next(() => true); peer; peer = queue.next(() => true)) given.push(peer);
  return given;
};

/** `source` names `count` peers, of hosts that no other source has. */
function nameMany(queue, source, count, prefix = source) {
  for (let i = 0; i < count; i += 1) queue.add({ host: `${prefix}-${i}`, port: 1 }, source);
}

/** How many of the drained peers each source has. */
function bySource(peers) {
  const counts = new Map();
  for (const { host } of peers) {
    const source = host.slice(0, host.lastIndexOf('-'));
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return counts;
}

test('with 1,000, all of 1,000 peers that one source named are handed out, each once', () => {
  configure({ maxPeersPerReply: 1_000 });
  const queue = new PeerQueue();
  nameMany(queue, 'udp://a:1', 1_000);
  const given = drain(queue);
  assert.equal(given.length, 1_000);
  assert.equal(new Set(given.map(({ host }) => host)).size, 1_000);
});

test('with 10, one source still has 200 places', () => {
  configure({ maxPeersPerReply: 10 });
  const queue = new PeerQueue();
  nameMany(queue, 'udp://a:1', 250);
  assert.equal(drain(queue).length, 200);
});

test('a queue keeps the places it was made with', () => {
  configure({ maxPeersPerReply: 1_000 });
  const larger = new PeerQueue();
  configure({ maxPeersPerReply: 10 });
  nameMany(larger, 'udp://a:1', 1_000);
  assert.equal(drain(larger).length, 1_000);
});

test('over 50,000, the longest line of a tracker gives up what it named first, and a short one nothing', () => {
  configure({ maxPeersPerReply: 5_000 });
  const queue = new PeerQueue();
  nameMany(queue, 'udp://short:1', 50);
  for (let i = 0; i < 12; i += 1) nameMany(queue, `udp://full${i}:1`, 5_000);
  const given = drain(queue);
  assert.equal(given.length, 50_000);
  const counts = bySource(given);
  assert.equal(counts.get('udp://short:1'), 50);
  const full = [...counts].filter(([source]) => source.startsWith('udp://full')).map(([, count]) => count);
  assert.equal(full.length, 12);
  assert.ok(Math.max(...full) - Math.min(...full) <= 1, `${full}`);
  const hosts = new Set(given.map(({ host }) => host));
  assert.equal(hosts.has('udp://full0:1-0'), false, 'the one named first is gone');
  assert.equal(hosts.has('udp://full0:1-4999'), true, 'the one named last is kept');
});

test('a line of 200 is not shortened for the total, however many there are', () => {
  configure({ maxPeersPerReply: 5_000 });
  const queue = new PeerQueue();
  for (let i = 0; i < 300; i += 1) nameMany(queue, `udp://t${i}:1`, 200);
  assert.equal(drain(queue).length, 60_000);
});

test('a longer line is shortened to 200 and no further', () => {
  configure({ maxPeersPerReply: 5_000 });
  const queue = new PeerQueue();
  nameMany(queue, 'udp://long:1', 1_000);
  for (let i = 0; i < 260; i += 1) nameMany(queue, `udp://t${i}:1`, 200);
  nameMany(queue, 'udp://last:1', 1_000);
  const counts = bySource(drain(queue));
  assert.equal(counts.get('udp://long:1'), 200);
  assert.equal(counts.get('udp://last:1'), 200);
});

test('the peers of trackers and of DHT nodes are counted apart', () => {
  configure({ maxPeersPerReply: 5_000 });
  const queue = new PeerQueue();
  for (let i = 0; i < 10; i += 1) nameMany(queue, `udp://full${i}:1`, 5_000);
  for (let i = 0; i < 10; i += 1) nameMany(queue, `11.0.0.${i}`, 1_000);
  const given = drain(queue);
  const fromTrackers = given.filter(({ host }) => host.startsWith('udp:')).length;
  assert.deepEqual([fromTrackers, given.length - fromTrackers], [50_000, 5_000]);
});

/** Calls for one torrent whose discoveries are only counted. */
function searches(t) {
  const calls = [];
  let started = 0;
  const dht = { address: () => ({ port: 12345 }) };
  const deps = {
    getSharedDht: async () => dht,
    PeerDiscovery: class extends EventEmitter {
      start() {
        started += 1;
      }
      destroy() {}
    },
    fetchMetadataFromPeer: () => new Promise(() => {}),
  };
  t.after(async () => {
    for (const { controller } of calls) controller.abort();
    await Promise.allSettled(calls.map(({ promise }) => promise));
  });
  return async () => {
    const controller = new AbortController();
    const args = { infoHash: 'a'.repeat(40), magnetAnnounce: [], untrustedName: null };
    const promise = resolveByInfoHash({ ...args, opts: { signal: controller.signal } }, deps);
    promise.catch(() => {});
    calls.push({ controller, promise });
    await settle();
    return started;
  };
}

test('a call made after a change of the setting searches for itself, also after 300, 10 and 300 again', async (t) => {
  const call = searches(t);
  configure({ maxPeersPerReply: 300 });
  assert.equal(await call(), 1);
  configure({ maxPeersPerReply: 300 });
  assert.equal(await call(), 1, 'the value it had');
  configure({ maxPeersPerReply: 10 });
  configure({ maxPeersPerReply: 300 });
  assert.equal(await call(), 2);
});

for (const [name, value] of /** @type {const} */ ([
  ['maxPeersPerReply', 200],
  ['maxPeersPerUdpRequest', 200],
])) {
  test(`a call made after ${name} was set for the first time searches for itself`, async (t) => {
    const call = searches(t);
    assert.equal(await call(), 1);
    configure({ [name]: value });
    assert.equal(await call(), 2);
    configure({ [name]: value });
    assert.equal(await call(), 2);
  });
}

/** @returns {Promise<number[]>} what an HTTP, an IPv4 UDP and an IPv6 UDP tracker are asked for */
async function asked(t) {
  const http = await httpStub(t, reply({ peers: string(Buffer.alloc(0)) }));
  const udp4 = await udpStub(t);
  const udp6 = await udpStub(t, { family: 6 });
  await announceToHttp(http.url);
  await announceToUdp(udp4.url);
  await announceToUdp(udp6.url);
  return [Number(http.asked[0]), udp4.asked[0], udp6.asked[0]];
}

for (const [settings, expected] of /** @type {const} */ ([
  [{}, [50, 50, 50]],
  [{ maxPeersPerReply: 10 }, [10, 10, 10]],
  [{ maxPeersPerReply: 100 }, [100, 100, 60]],
  [{ maxPeersPerReply: 1_000 }, [1_000, 200, 60]],
  [{ maxPeersPerReply: 1_000, maxPeersPerUdpRequest: 500 }, [1_000, 500, 500]],
  [{ maxPeersPerReply: 5_000, maxPeersPerUdpRequest: 5_000 }, [5_000, 5_000, 3_600]],
  [{ maxPeersPerUdpRequest: 500 }, [50, 50, 50]],
  [{ maxPeersPerUdpRequest: 20 }, [50, 20, 20]],
])) {
  test(`with ${JSON.stringify(settings)}, trackers are asked for ${expected}`, async (t) => {
    configure(settings);
    assert.deepEqual(await asked(t), expected);
  });
}

for (const family of [4, 6]) {
  test(`a UDP reply of 1,000 peers over IPv${family} is read whole`, async (t) => {
    configure({ maxPeersPerReply: 1_000, maxPeersPerUdpRequest: 1_000 });
    const { url } = await udpStub(t, { family, peers: compact(1_000, family === 6 ? 18 : 6) });
    const { peers } = await announceToUdp(url);
    assert.equal(peers.length, 1_000);
    assert.equal(new Set(peers.map(({ host }) => host)).size, 1_000);
  });
}

test('more peers than were asked for are used, up to maxPeersPerReply', async (t) => {
  configure({ maxPeersPerReply: 1_000, maxPeersPerUdpRequest: 20 });
  const { url, asked: numWant } = await udpStub(t, { peers: compact(300, 6) });
  assert.equal((await announceToUdp(url)).peers.length, 300);
  assert.deepEqual(numWant, [20]);
});

/** A client of one tracker that names `count` peers, and what it has emitted. */
async function clientOf(t, count) {
  configure({ maxPeersPerReply: 5_000 });
  const { url } = await httpStub(t, reply({ peers: string(compact(count, 6)) }));
  const client = new TrackerClient({ infoHash: 'a'.repeat(40), peerId: PEER_ID, announce: [url], port: 6881 });
  t.after(() => client.destroy());
  const seen = { peers: 0 };
  const emit = client.emit.bind(client);
  client.emit = (event, ...args) => {
    if (event === 'peer') seen.peers += 1;
    return emit(event, ...args);
  };
  return { client, seen };
}

/** Resolves in the turn of the event loop in which the first peer was emitted, after that portion. */
const firstPortion = (client) => new Promise((resolve) => client.once('peer', () => setImmediate(resolve)));

for (const [count, atOnce] of [
  [200, 200],
  [500, 500],
  [501, 500],
  [1_200, 500],
]) {
  test(`of a reply of ${count} peers, ${atOnce} are handed on at once, and then all`, async (t) => {
    const { client, seen } = await clientOf(t, count);
    client.on('warning', (warning) => assert.fail(warning));
    const portion = firstPortion(client);
    client.start();
    await portion;
    assert.equal(seen.peers, atOnce);
    for (let turns = 0; turns < 10; turns += 1) await new Promise(setImmediate);
    assert.equal(seen.peers, count);
  });
}

test('of long replies that come together, one portion is handed on in each turn, and the trackers alternate', async (t) => {
  configure({ maxPeersPerReply: 5_000 });
  const client = new TrackerClient({ infoHash: 'a'.repeat(40), peerId: PEER_ID, announce: [], port: 6881 });
  t.after(() => client.destroy());
  const turns = [];
  let now = [];
  client.on('peer', (_peer, url) => now.push(url));
  const reply = Array.from({ length: 1_200 }, (_, i) => ({ host: hostAt(i), port: 6881 }));
  const done = Promise.all(['a', 'b', 'c'].map((url) => client._emitPeers(reply, url, false)));
  for (let turn = 0; turn < 40; turn += 1) {
    await new Promise(setImmediate);
    if (now.length > 0) turns.push(`${[...new Set(now)].join('')} ${now.length}`);
    now = [];
  }
  await done;
  assert.deepEqual(turns, ['a 500', 'b 500', 'c 500', 'a 500', 'b 500', 'c 500', 'a 200', 'b 200', 'c 200']);
});

test('a client destroyed between two portions of a reply emits no more, and leaves nothing', async (t) => {
  const { client, seen } = await clientOf(t, 1_200);
  const portion = firstPortion(client);
  client.start();
  await portion;
  client.destroy();
  for (let turns = 0; turns < 10; turns += 1) await new Promise(setImmediate);
  assert.equal(seen.peers, 500);
  assert.equal(client._timers.size, 0);
});
