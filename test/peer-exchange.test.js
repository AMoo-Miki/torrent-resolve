import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import Protocol from 'bittorrent-protocol';
import utMetadata from 'ut_metadata';
import * as exchange from '../src/metadata-exchange.js';
import * as parser from '../src/parse-torrent-buffer.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { attempt, attemptAt } from './helpers/peer-attempt.js';
import { settle } from './helpers/fake-socket.js';
import {
  extended,
  extendedHandshake,
  handshake,
  honestAnswer,
  infoOfSize,
  message,
  PIECE,
  pieceMessage,
  pieceOf,
  refusal,
  sha1,
  startPeer,
} from './helpers/peer-stub.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A peer made of `bittorrent-protocol` and `ut_metadata`, as other clients are. */
async function startRealPeer(metadata) {
  const sockets = new Set();
  const server = net.createServer(async (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const wire = new Protocol();
    wire.use(utMetadata());
    await wire.ut_metadata.setMetadata(metadata);
    wire.once('handshake', () => wire.handshake(sha1(metadata), Buffer.alloc(20, 3), { dht: true }));
    socket.pipe(wire).pipe(socket);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    host: '127.0.0.1',
    port: server.address().port,
    infoHash: sha1(metadata),
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

for (const size of [2 * PIECE + 1, 2 * PIECE - 1, 2 * PIECE, 100]) {
  test(`the exact ${size} bytes come back from a bittorrent-protocol and ut_metadata peer`, async () => {
    const metadata = infoOfSize(size);
    const peer = await startRealPeer(metadata);
    try {
      const outcome = await attempt(peer);
      assert.equal(outcome.state, 'resolved', outcome.message);
      assert.ok(metadata.equals(outcome.value));
    } finally {
      await peer.close();
    }
  });
}

test('we send the handshake, the extended handshake and the requests, byte for byte', async () => {
  const metadata = infoOfSize(PIECE + 1);
  const peer = await startPeer({ metadata });
  try {
    assert.equal((await attempt(peer)).state, 'resolved');
    assert.deepEqual(
      peer.seen.sent.map((body) => body.toString('latin1')),
      ['\x14\x00d1:md11:ut_metadatai1eee', '\x14\x03d8:msg_typei0e5:piecei0ee', '\x14\x03d8:msg_typei0e5:piecei1ee'],
    );
  } finally {
    await peer.close();
  }
});

/** A lookup over real connections, whose peers are those given, all found at once. */
function lookUp(infoHash, peers, fetch = exchange.fetchMetadataFromPeer, timeoutSeconds = 10) {
  class Discovery extends EventEmitter {
    start() {
      for (const { host, port } of peers) this.emit('peer', { host, port });
    }
    destroy() {}
  }
  const deps = {
    getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
    PeerDiscovery: Discovery,
    fetchMetadataFromPeer: fetch,
  };
  return resolveByInfoHash({ infoHash, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds } }, deps);
}

test('info with unsorted keys comes back as its raw bytes, and the lookup gives the hash asked for', async () => {
  const metadata = Buffer.from('d4:name1:n6:lengthi5e12:piece lengthi1e6:pieces1:xe');
  const peer = await startPeer({ metadata });
  try {
    const outcome = await attempt(peer);
    assert.equal(Buffer.from(outcome.value).toString(), metadata.toString());
    const result = await lookUp(sha1(metadata), [peer]);
    assert.equal(result.infoHash, sha1(metadata));
    assert.equal(result.name, 'n');
    assert.equal('created' in result, false);
  } finally {
    await peer.close();
  }
});

/** Everything the peer sends, in one list. */
function everything(metadata, infoHash) {
  return [
    handshake(infoHash),
    message(5, Buffer.alloc(3)),
    extendedHandshake({ size: `i${metadata.length}e` }),
    pieceMessage(0, pieceOf(metadata, 0)),
    pieceMessage(1, pieceOf(metadata, 1)),
  ];
}

test('everything a peer sends, cut into single bytes', async () => {
  const metadata = infoOfSize(PIECE + 50);
  const outcome = await attemptAt({
    metadata,
    greet: async (peer) => {
      // The pieces go ahead of their requests, which is fine for the two that are asked for at once.
      const [first, ...rest] = everything(metadata, peer.infoHash);
      for (const part of [Buffer.concat([first, ...rest.slice(0, 2)]), Buffer.concat(rest.slice(2))]) {
        for (let i = 0; i < part.length; i++) {
          peer.send(part.subarray(i, i + 1));
          await new Promise((resolve) => setImmediate(resolve));
        }
        await pause(50);
      }
    },
    onRequest: () => {},
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(metadata.equals(outcome.value));
});

test('everything a peer sends before a request can reach it, in one chunk', async () => {
  const metadata = infoOfSize(100);
  const outcome = await attemptAt({
    metadata,
    greet: (peer) => peer.send(Buffer.concat(everything(metadata, peer.infoHash).slice(0, 4))),
    onRequest: () => {},
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(metadata.equals(outcome.value));
});

test('20 MB in one message that is not type 20 is skipped, and the metadata still comes', async () => {
  const metadata = infoOfSize(PIECE + 50);
  const outcome = await attemptAt({
    metadata,
    greet: (peer) => {
      peer.send(handshake(peer.infoHash));
      peer.send(extendedHandshake({ size: `i${metadata.length}e` }));
      peer.send(message(7, Buffer.alloc(20 * 1024 * 1024)));
    },
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(metadata.equals(outcome.value));
});

test('each accepted piece restarts the timer, so a slow peer that makes progress finishes', async () => {
  const metadata = infoOfSize(4 * PIECE);
  let queue = Promise.resolve();
  const outcome = await attemptAt(
    {
      metadata,
      onRequest: (piece, peer) => {
        queue = queue.then(() => pause(150)).then(() => honestAnswer(piece, peer));
      },
    },
    { timeoutMs: 400 },
  );
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(outcome.ms > 550, `${outcome.ms} ms`);
});

test('a peer that queues at most 64 requests and refuses the rest hands over 4 MB', async () => {
  const metadata = infoOfSize(4 * 1024 * 1024);
  const queued = [];
  let open = 0;
  let mostOpen = 0;
  const outcome = await attemptAt({
    metadata,
    onRequest: (piece, peer) => {
      open += 1;
      mostOpen = Math.max(mostOpen, open);
      if (queued.length >= 64) {
        peer.send(refusal(piece));
        return;
      }
      queued.push(piece);
      // Answers only once no more requests are on the way.
      setTimeout(() => {
        open -= 1;
        honestAnswer(queued.shift(), peer);
      }, 2);
    },
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(metadata.equals(outcome.value));
  assert.equal(mostOpen, 16);
});

test('a peer that accepts the connection and stays silent times out', async () => {
  const outcome = await attemptAt({ greet: () => {} }, { timeoutMs: 400 });
  assert.match(outcome.message, /timed out/);
  assert.ok(outcome.ms >= 390 && outcome.ms < 2_000, `${outcome.ms} ms`);
  assert.equal(outcome.released, 1);
});

test('the handshake, the size and the piece each restart the timer', async () => {
  const outcome = await attemptAt(
    {
      greet: async (peer) => {
        await pause(300);
        peer.send(handshake(peer.infoHash));
        await pause(300);
        peer.send(extendedHandshake({ size: `i${peer.metadata.length}e` }));
      },
      onRequest: async (piece, peer) => {
        await pause(300);
        honestAnswer(piece, peer);
      },
    },
    { timeoutMs: 500 },
  );
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(outcome.ms > 850, `${outcome.ms} ms`);
});

test('until a refused piece is asked for again, nothing said about it counts', async () => {
  const metadata = infoOfSize(100);
  const outcome = await attemptAt({
    metadata,
    onRequest: (piece, peer) => {
      if (peer.refused) honestAnswer(piece, peer);
      else peer.send(Buffer.concat([refusal(0), refusal(0), refusal(0), pieceMessage(0, Buffer.alloc(100))]));
      peer.refused = true;
    },
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.ok(metadata.equals(outcome.value));
  assert.equal(outcome.requests, 2);
});

/** Sends so many messages of no use before the size and before each piece. */
function babbling(count) {
  const useless = Buffer.concat(Array.from({ length: count }, (_unused, i) => extended(i % 2 ? 9 : 1, 'x')));
  return {
    metadata: infoOfSize(PIECE + 50),
    greet: (peer) => {
      const size = extendedHandshake({ size: `i${peer.metadata.length}e` });
      peer.send(Buffer.concat([handshake(peer.infoHash), useless, size]));
    },
    onRequest: (piece, peer) => {
      peer.send(useless);
      honestAnswer(piece, peer);
    },
  };
}

test('99 useless messages in a row are put up with, 100 and one more end the attempt', async () => {
  const patient = await attemptAt(babbling(99));
  assert.equal(patient.state, 'resolved', patient.message);
  const ended = await attemptAt(babbling(100));
  assert.match(ended.message, /no use/);
  assert.ok(ended.ms < 1_000, `${ended.ms} ms`);
  assert.equal(ended.released, 1);
});

test('an honest peer may refuse all 16 open pieces twice', async () => {
  const metadata = infoOfSize(16 * PIECE);
  const asked = [];
  const outcome = await attemptAt({
    metadata,
    onRequest: (piece, peer) => {
      asked[piece] = (asked[piece] ?? 0) + 1;
      if (asked[piece] <= 2) peer.send(refusal(piece));
      else honestAnswer(piece, peer);
    },
  });
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.deepEqual(asked, Array(16).fill(3));
});

/** Refuses piece 1 the first `times` it is asked for. */
function refusing(times, asked) {
  return {
    metadata: infoOfSize(PIECE + 50),
    onRequest: (piece, peer) => {
      if (piece === 1) asked.push(performance.now());
      if (piece === 1 && asked.length <= times) peer.send(refusal(piece));
      else honestAnswer(piece, peer);
    },
  };
}

test('a piece refused twice is asked for again a second later, and then arrives', async () => {
  const asked = [];
  const outcome = await attemptAt(refusing(2, asked));
  assert.equal(outcome.state, 'resolved', outcome.message);
  assert.equal(asked.length, 3);
  for (const [earlier, later] of [asked.slice(0, 2), asked.slice(1)]) assert.ok(later - earlier >= 900);
});

test('the third refusal of a piece ends the attempt', async () => {
  const asked = [];
  const outcome = await attemptAt(refusing(3, asked), { timeoutMs: 3_000, giveUpMs: 8_000 });
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.message, /refused/);
  assert.equal(asked.length, 3);
});

test('a later extended handshake may change the id; its size, and a broken one, are ignored', async () => {
  const metadata = infoOfSize(17 * PIECE);
  const peer = await startPeer({
    metadata,
    onRequest: (piece, stub) => {
      if (piece === 0) {
        stub.send(extendedHandshake({ id: 'i9e', size: 'i5e' }));
        stub.send(extendedHandshake({ id: 'i0e' }));
        stub.send(extendedHandshake({ m: '3:abc' }));
        stub.send(message(20, Buffer.from('\x00nonsense')));
      }
      honestAnswer(piece, stub);
    },
  });
  try {
    const outcome = await attempt(peer);
    assert.equal(outcome.state, 'resolved', outcome.message);
    assert.ok(metadata.equals(outcome.value));
    assert.deepEqual([peer.seen.ids[0], peer.seen.ids.at(-1)], [3, 9]);
  } finally {
    await peer.close();
  }
});

for (const [how, leave] of [
  ['ends it', (socket) => socket.end()],
  ['resets it', (socket) => socket.resetAndDestroy()],
]) {
  test(`the attempt fails at once when the peer ${how}`, async () => {
    const outcome = await attemptAt({
      greet: (peer) => {
        peer.send(handshake(peer.infoHash));
        setTimeout(() => leave(peer.socket), 50);
      },
    });
    assert.equal(outcome.state, 'rejected');
    assert.ok(outcome.ms < 1_000, `${outcome.ms} ms`);
  });
}

test('wrong bytes reject with WrongMetadataError', async () => {
  const outcome = await attemptAt({ metadata: infoOfSize(100) }, { infoHash: 'c'.repeat(40) });
  assert.equal(outcome.name, 'WrongMetadataError');
});

test('a peer that sent wrong bytes is not tried again, one that failed otherwise is', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempts = { wrong: 0, busy: 0 };
  const rejected = assert.rejects(
    lookUp(
      'a'.repeat(40),
      [
        { host: 'wrong', port: 1 },
        { host: 'busy', port: 1 },
      ],
      async (peer, _infoHash, _peerId, { slot }) => {
        slot.release();
        attempts[peer.host] += 1;
        if (peer.host === 'wrong') throw new exchange.WrongMetadataError('wrong');
        throw new Error('ECONNREFUSED');
      },
      30,
    ),
    { name: 'TorrentTimeoutError' },
  );
  await settle();
  for (let second = 0; second < 30; second++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  await rejected;
  assert.equal(attempts.wrong, 1);
  assert.ok(attempts.busy > 1);
});

test('parseInfoBuffer reads bare info, with no creation date and no trackers', () => {
  const info = 'd4:name1:n6:lengthi5e12:piece lengthi1e6:pieces1:x7:privatei1ee';
  assert.deepEqual(parser.parseInfoBuffer(Buffer.from(info)), {
    name: 'n',
    infoHash: sha1(info),
    created: null,
    length: 5,
    files: [{ path: 'n', name: 'n', length: 5, offset: 0 }],
    private: true,
    announce: [],
  });
});

test('parseInfoBuffer rejects what is not one whole info dictionary', () => {
  const info = 'd4:name1:n6:lengthi5e12:piece lengthi1e6:pieces1:xe';
  for (const [text, reason] of [
    [`${info}x`, /after the end/],
    [`${info}e`, /after the end/],
    ['', /Malformed bencode/],
    ['hello', /Malformed bencode/],
    ['i5e', /info/],
    ['le', /info/],
    [`d4:info${info}e`, /info\.name/],
    [info.replace('i5e', 'i1.9e'), /info\.length/],
    [info.replace('i5e', 'i+5e'), /info\.length/],
  ]) {
    assert.throws(() => parser.parseInfoBuffer(Buffer.from(text)), reason, text);
  }
});
