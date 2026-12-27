import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { configure } from '../src/configure.js';
import { countKept, createConnectionShare } from '../src/connections.js';
import { countHeldBytes, HeldPieces } from '../src/held-pieces.js';
import { fetchMetadataFromPeer } from '../src/metadata-exchange.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { fakeSwarm, pass } from './helpers/fake-swarm.js';
import { settle, watch } from './helpers/fake-socket.js';
import { mockClock } from './helpers/mock-clock.js';
import { extendedHandshake, handshake, infoOfSize, PIECE, pieceMessage, pieceOf, sha1 } from './helpers/peer-stub.js';
import { takeHost } from './helpers/take-host.js';

const PEER_ID = Buffer.alloc(20, 1);
const PEER = { host: '192.0.2.1', port: 6881 };
const LARGEST = 10_000_000;
const METADATA = infoOfSize(100);
const HASH = sha1(METADATA);

afterEach(() => configure({ maxConnections: 1_000 }));

const addresses = (count) => Array.from({ length: count }, (_unused, i) => `10.0.${Math.floor(i / 200)}.${i % 200}`);

const greetWithSize = (socket, infoHash, size) => {
  socket.emit('data', handshake(infoHash));
  socket.emit('data', extendedHandshake({ size: `i${size}e` }));
};

const sendPiece = (socket, metadata, piece) => socket.emit('data', pieceMessage(piece, pieceOf(metadata, piece)));

const answerHonestly = (socket, metadata = METADATA) => {
  greetWithSize(socket, sha1(metadata), metadata.length);
  sendPiece(socket, metadata, 0);
};

/**
 * Starts a lookup that hears of all of `hosts` at once.
 * @param {string[]} hosts
 * @param {number} [timeoutSeconds]
 * @param {{ infoHash?: string, signal?: AbortSignal, source?: (i: number) => string }} [opts] `source`
 *   says who names the host at each index
 */
function lookup(hosts, timeoutSeconds = 600, { infoHash = HASH, signal, source = () => undefined } = {}) {
  class Discovery extends EventEmitter {
    start() {
      for (const [i, host] of hosts.entries()) this.emit('peer', { host, port: 6881 }, source(i));
    }
    destroy() {}
  }
  const deps = {
    getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
    PeerDiscovery: Discovery,
    fetchMetadataFromPeer,
  };
  const args = { infoHash, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds, signal } };
  return watch(resolveByInfoHash(args, deps));
}

const nothingKept = { waitingShares: 0, hosts: 0, late: 0 };

test('150 silent peers give up one place to a good peer as soon as the pace has given them all', async (t) => {
  const advance = mockClock(t);
  const hosts = addresses(151);
  let endedBefore;
  const dialed = fakeSwarm(t, ({ host, socket }) => {
    if (host !== hosts[150]) return;
    endedBefore = dialed.filter((peer) => peer.socket.destroyed).length;
    answerHonestly(socket);
  });
  const seen = lookup(hosts);
  await pass(advance, 3_000);
  assert.equal(dialed.length, 140);
  assert.ok(dialed.every((peer) => !peer.socket.destroyed));
  await pass(advance, 500);
  assert.equal(dialed.length, 151);
  assert.equal(endedBefore, 1, 'one was ended, and 149 stayed');
  assert.equal(seen.state, 'resolved');
  assert.deepEqual(countKept(), nothingKept);
  assert.equal(countHeldBytes(), 0);
});

test('peers that claim 10 MB and send a piece every 7 seconds are late 32 seconds after the size', async (t) => {
  const advance = mockClock(t);
  const hosts = addresses(151);
  const large = Buffer.alloc(PIECE);
  const slow = [];
  let goodAt;
  let endedBefore;
  fakeSwarm(t, ({ host, socket }) => {
    if (host === hosts[150]) {
      goodAt = performance.now();
      endedBefore = slow.filter((peer) => peer.socket.destroyed).length;
      answerHonestly(socket);
      return;
    }
    greetWithSize(socket, HASH, LARGEST);
    slow.push({ socket, next: performance.now() + 7_000, piece: 0, told: performance.now() });
  });
  const seen = lookup(hosts);
  await pass(advance, 40_000, () => {
    for (const peer of slow) {
      if (peer.socket.destroyed || performance.now() < peer.next) continue;
      peer.socket.emit('data', pieceMessage(peer.piece++, large));
      peer.next += 7_000;
    }
  });
  assert.equal(seen.state, 'resolved');
  assert.equal(goodAt - slow[0].told, 32_000);
  assert.equal(endedBefore, 1);
  assert.equal(countHeldBytes(), 0);
});

test('a good peer that needs 5 seconds for its size gets through a flood of silent ones', async (t) => {
  const advance = mockClock(t);
  const hosts = addresses(200);
  const good = hosts[10];
  const due = [];
  fakeSwarm(t, ({ host, socket }) => {
    if (host === good) due.push({ socket, at: performance.now() + 5_000 });
  });
  const seen = lookup(hosts);
  await pass(advance, 60_000, () => {
    for (const peer of due) {
      if (!peer.socket.destroyed && performance.now() === peer.at) answerHonestly(peer.socket);
    }
  });
  assert.equal(seen.state, 'resolved');
});

test('a peer ended for being slow is retried after 5 seconds, then 10', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  const hosts = addresses(2);
  const dialed = fakeSwarm(t);
  const seen = lookup(hosts, 30);
  await pass(advance, 31_000);
  assert.deepEqual(
    dialed.filter((peer) => peer.host === hosts[0]).map((peer) => peer.at),
    [0, 8_000, 24_000],
  );
  assert.equal(seen.state, 'rejected');
  assert.deepEqual(countKept(), nothingKept);
});

/** A slot that records what it is told, and ends the attempt when `endNow` says so. */
function recordingSlot(endNow = () => false) {
  const told = [];
  return {
    told,
    limits: () => told.filter(([name]) => name === 'lateAfter').map(([, ms]) => ms),
    released: 0,
    release() {
      this.released += 1;
    },
    lateAfter(ms, end) {
      told.push(['lateAfter', ms]);
      this.end = end;
      if (endNow(told)) end();
    },
    received(bytes) {
      told.push(['received', bytes]);
    },
  };
}

for (const [failures, factor] of [
  [undefined, 1],
  [1, 2],
  [2, 4],
  [3, 4],
  [2_000, 4],
]) {
  test(`after ${failures ?? 'no'} failures the limits are ${factor} times the first`, async (t) => {
    mockClock(t);
    const dialed = fakeSwarm(t);
    const slot = recordingSlot();
    const metadata = infoOfSize(3 * PIECE);
    const seen = watch(fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot, failures }));
    await settle();
    greetWithSize(dialed[0].socket, sha1(metadata), metadata.length);
    sendPiece(dialed[0].socket, metadata, 0);
    sendPiece(dialed[0].socket, metadata, 1);
    assert.deepEqual(slot.told, [
      ['lateAfter', 3_000 * factor],
      ['lateAfter', 30_000 * factor],
      ['received', PIECE],
      ['lateAfter', 30_500 * factor],
      ['received', 2 * PIECE],
      ['lateAfter', 31_000 * factor],
    ]);
    slot.end();
    await settle();
    assert.match(seen.value.message, /ended for being slow/);
    assert.equal(slot.released, 1);
    assert.equal(countHeldBytes(), 0);
  });
}

test('10 MB at 40 KiB a second is never late, and pieces that do not count move nothing', async (t) => {
  const advance = mockClock(t);
  const dialed = fakeSwarm(t);
  const slot = recordingSlot();
  const metadata = infoOfSize(LARGEST);
  const seen = watch(fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot }));
  await settle();
  const { socket } = dialed[0];
  greetWithSize(socket, sha1(metadata), metadata.length);
  const count = Math.ceil(LARGEST / PIECE);
  for (let piece = 0; piece < count; piece++) {
    advance(400); // 16 KiB in 400 ms
    sendPiece(socket, metadata, piece);
    sendPiece(socket, metadata, piece);
    socket.emit('data', pieceMessage(piece + 1_000, Buffer.alloc(PIECE)));
  }
  await settle();
  assert.equal(seen.state, 'resolved');
  assert.ok(slot.limits().every((ms) => ms > 0));
  const received = slot.told.filter(([name]) => name === 'received').map(([, bytes]) => bytes);
  // The last piece completes the metadata, which is checked without a word to the slot.
  assert.deepEqual(
    received,
    Array.from({ length: count - 1 }, (_unused, i) => (i + 1) * PIECE),
  );
});

/** How many requests for pieces have been sent. */
const requestsIn = (socket) => socket.written.filter((data) => data.includes('msg_typei0e')).length;

const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

for (const [when, lateAfterCall] of [
  ['the size is told', 2],
  ['a piece is told', 3],
]) {
  test(`an attempt ended as ${when} asks for nothing more and keeps no timer`, async (t) => {
    const before = timers();
    const dialed = fakeSwarm(t);
    const slot = recordingSlot((told) => told.filter(([name]) => name === 'lateAfter').length === lateAfterCall);
    const metadata = infoOfSize(20 * PIECE);
    const seen = watch(fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot }));
    await settle();
    const { socket } = dialed[0];
    greetWithSize(socket, sha1(metadata), metadata.length);
    const asked = lateAfterCall === 2 ? 0 : 16;
    if (lateAfterCall === 3) sendPiece(socket, metadata, 0);
    await settle();
    assert.match(seen.value.message, /ended for being slow/);
    assert.equal(requestsIn(socket), asked);
    assert.equal(countHeldBytes(), 0);
    assert.equal(timers(), before);
  });
}

test('an attempt ended while room is made for its piece keeps neither the piece nor a timer', async (t) => {
  const before = timers();
  const dialed = fakeSwarm(t);
  const slot = recordingSlot();
  const metadata = infoOfSize(20 * PIECE);
  const seen = watch(fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot }));
  await settle();
  const { socket } = dialed[0];
  greetWithSize(socket, sha1(metadata), metadata.length);
  // Fills the whole limit, so that the next piece drops these, which ends the attempt.
  const other = new HeldPieces(() => slot.end());
  other.keep(0, Buffer.alloc(64 * 1024 * 1024));
  sendPiece(socket, metadata, 0);
  await settle();
  assert.match(seen.value.message, /ended for being slow/);
  assert.equal(requestsIn(socket), 16);
  assert.equal(countHeldBytes(), 0);
  assert.equal(timers(), before);
  assert.deepEqual(
    slot.told.map(([name]) => name),
    ['lateAfter', 'lateAfter'],
  );
});

for (const [label, pieces, state] of [
  ['another piece is due', 3, 'rejected'],
  ['that was the last one', 1, 'resolved'],
]) {
  test(`a piece handled after its limit, before the timer, when ${label}`, async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    configure({ maxConnections: 1 });
    const before = timers();
    const dialed = fakeSwarm(t);
    const share = createConnectionShare();
    const controller = new AbortController();
    const slot = await takeHost(share, PEER.host, controller.signal);
    const metadata = infoOfSize(pieces * PIECE);
    const seen = watch(fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot }));
    await settle();
    const { socket } = dialed[0];
    greetWithSize(socket, sha1(metadata), metadata.length);
    const next = watch(takeHost(share, '192.0.2.2', controller.signal));
    await settle();
    assert.equal(next.state, 'waiting');
    now = 40_000;
    sendPiece(socket, metadata, 0);
    await settle();
    assert.equal(seen.state, state);
    assert.equal(requestsIn(socket), pieces);
    assert.equal(countHeldBytes(), 0);
    assert.equal(next.state, 'resolved');
    next.value.release();
    share.end();
    assert.equal(timers(), before);
    assert.deepEqual(countKept(), nothingKept);
  });
}

test('a piece handled after its limit that puts its peer furthest ahead keeps it from being ended', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  configure({ maxConnections: 3 });
  const dialed = fakeSwarm(t);
  const share = createConnectionShare();
  const controller = new AbortController();
  const slot = await takeHost(share, PEER.host, controller.signal);
  const other = await takeHost(share, '192.0.2.2', controller.signal);
  const metadata = infoOfSize(3 * PIECE);
  const seen = watch(
    fetchMetadataFromPeer(PEER, sha1(metadata), PEER_ID, { slot, signal: controller.signal, platform: 'linux' }),
  );
  await settle();
  greetWithSize(dialed[0].socket, sha1(metadata), metadata.length);
  const next = watch(takeHost(share, '192.0.2.3', controller.signal));
  await settle();
  now = 40_000;
  sendPiece(dialed[0].socket, metadata, 0);
  await settle();
  assert.equal(seen.state, 'waiting');
  assert.equal(next.state, 'waiting');
  assert.equal(countKept().late, 1);
  share.end();
  controller.abort();
  other.release();
  await settle();
  assert.deepEqual(countKept(), nothingKept);
});

for (const how of ['succeeds', 'times out']) {
  test(`when a lookup with late connections ${how}, no slot, late connection or timer is kept`, async (t) => {
    const advance = mockClock(t);
    const hosts = addresses(5);
    const dialed = fakeSwarm(t);
    const seen = lookup(hosts, 7);
    await pass(advance, 4_000);
    assert.equal(countKept().late, 5);
    if (how === 'succeeds') answerHonestly(dialed[4].socket);
    else await pass(advance, 3_500);
    await settle();
    assert.equal(seen.state, how === 'succeeds' ? 'resolved' : 'rejected');
    assert.deepEqual(countKept(), nothingKept);
    assert.equal(countHeldBytes(), 0);
    assert.ok(dialed.every((peer) => peer.socket.destroyed));
  });
}

// What a slow peer does at each step of 500 ms. `next` counts what it has sent.
const SLOW_PEERS = {
  'send endless data': {
    greet: (socket) => {
      socket.emit('data', handshake(HASH));
      // The start of a message of 4 GB that is not of the extended kind, and so is skipped.
      socket.emit('data', Buffer.from([0xff, 0xff, 0xff, 0xff, 7]));
    },
    step: (socket) => socket.emit('data', Buffer.alloc(PIECE)),
    withinMs: 8_000,
  },
  'send one byte at a time': {
    greet: () => {},
    step: (socket, next) => socket.emit('data', handshake(HASH).subarray(next, next + 1)),
    withinMs: 8_000,
  },
};

for (const [name, { greet, step, withinMs }] of Object.entries(SLOW_PEERS)) {
  // A lookup holds 100 with this limit, so each peer that waits can only have a place of one of them.
  test(`100 peers that ${name} all give up their places, and an honest one behind 199 wins`, async (t) => {
    configure({ maxConnections: 134 });
    const advance = mockClock(t);
    const hosts = addresses(200);
    const slow = [];
    let goodAt;
    let endedBefore;
    const startedAt = performance.now();
    const dialed = fakeSwarm(t, ({ host, socket }) => {
      if (host === hosts[199]) {
        goodAt = performance.now() - startedAt;
        endedBefore = dialed.slice(0, 100).filter((peer) => peer.socket.destroyed).length;
        answerHonestly(socket);
        return;
      }
      greet(socket);
      slow.push({ socket, next: 0 });
    });
    const seen = lookup(hosts);
    await pass(advance, 10_000, () => {
      for (const peer of slow) if (!peer.socket.destroyed) step(peer.socket, peer.next++);
    });
    assert.equal(seen.state, 'resolved');
    assert.equal(endedBefore, 100, 'each of the first 100 was ended for one that waited');
    // Sooner than a step's own time limit of 8 seconds could have ended them.
    assert.ok(goodAt < withinMs, `${goodAt} ms`);
    assert.deepEqual(countKept(), nothingKept);
    assert.equal(countHeldBytes(), 0);
  });
}

for (const limit of [1_000, 1]) {
  test(`with a limit of ${limit}, a search full of slow peers does not keep another from resolving`, async (t) => {
    configure({ maxConnections: limit });
    const advance = mockClock(t);
    const other = infoOfSize(101);
    const honest = '192.0.2.200';
    const large = Buffer.alloc(PIECE);
    const slow = [];
    const dialed = fakeSwarm(t, ({ host, socket }) => {
      if (host === honest) {
        answerHonestly(socket, other);
        return;
      }
      greetWithSize(socket, HASH, LARGEST);
      slow.push({ socket, next: performance.now() + 7_000, piece: 0 });
    });
    // A piece every 7 seconds, so that no time limit of its own ends any of them.
    const sendWhatIsDue = () => {
      for (const peer of slow) {
        if (peer.socket.destroyed || performance.now() < peer.next) continue;
        peer.socket.emit('data', pieceMessage(peer.piece++, large));
        peer.next += 7_000;
      }
    };
    const controller = new AbortController();
    t.after(() => controller.abort());
    const full = lookup(addresses(200), 600, { signal: controller.signal });
    await pass(advance, 5_000, sendWhatIsDue);
    assert.equal(dialed.length, limit === 1 ? 1 : 150);

    const second = lookup([honest], 600, { infoHash: sha1(other), signal: controller.signal });
    const ended = () => slow.filter((peer) => peer.socket.destroyed).length;
    if (limit === 1) {
      // With the one slot, the other search gets it when its turn comes after a peer is late.
      await pass(advance, 70_000, sendWhatIsDue);
      assert.ok(ended() > 0);
    } else {
      // There is room for both: it needs no time to pass, and takes nothing from the full one.
      await settle();
      assert.equal(ended(), 0);
    }
    assert.equal(second.state, 'resolved');
    assert.equal(full.state, 'waiting');
    controller.abort();
    await settle();
    assert.deepEqual(countKept(), nothingKept);
  });
}

test('10 MB of metadata at 100 KB a second resolves while 1,000 peers wait', async (t) => {
  const advance = mockClock(t);
  const metadata = infoOfSize(LARGEST);
  const good = '192.0.2.1';
  // Six sources, because each has a line of at most 200.
  const hosts = [good, ...addresses(1_199)];
  let sending;
  const dialed = fakeSwarm(t, ({ host, socket }) => {
    if (host !== good) return;
    sending = socket;
    greetWithSize(socket, sha1(metadata), metadata.length);
  });
  const seen = lookup(hosts, 600, { infoHash: sha1(metadata), source: (i) => `udp://t${Math.floor(i / 200)}` });
  await settle();
  assert.equal(dialed[0].host, good);
  let piece = 0;
  const startedAt = performance.now();
  // 16 KiB every 160 ms.
  await pass(
    advance,
    100_000,
    () => {
      if (!sending.destroyed) sendPiece(sending, metadata, piece++);
    },
    160,
  );
  assert.equal(seen.state, 'resolved');
  assert.equal(dialed.filter((peer) => peer.host === good).length, 1, 'the one attempt got all of it');
  assert.ok(performance.now() - startedAt >= 97_000);
  assert.ok(dialed.length > 1_000, `the others went on taking turns: ${dialed.length}`);
  assert.deepEqual(countKept(), nothingKept);
  assert.equal(countHeldBytes(), 0);
});
