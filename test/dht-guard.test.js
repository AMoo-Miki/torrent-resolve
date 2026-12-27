/** The shared DHT against whatever arrives on its socket. Everything here stays on 127.0.0.1. */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import bencode from 'bencode';
import { fetchMetadataFromPeer } from '../src/metadata-exchange.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { getSharedDht, shutdownSharedDht } from '../src/shared-dht.js';
import { PeerDiscovery } from '../src/peer-discovery.js';
import { FakeSocket, settle, watch } from './helpers/fake-socket.js';
import { compact, keepOffTheNetwork, pause, reply, stubNode, until } from './helpers/dht-stub.js';
import { PUBLIC, PUBLIC_2, standForPublicUdp } from './helpers/public-udp.js';
import { runChild, runSource } from './helpers/run-child.js';

keepOffTheNetwork();
// Nodes and peers that others name have to be at public addresses. Only the address differs.
standForPublicUdp();

const nodes = [];
const stub = async (answer) => {
  const node = await stubNode(answer);
  nodes.push(node);
  return node;
};
const getPeersOnly = (respond) => (query, node) =>
  Buffer.from(query.q).toString() === 'get_peers' ? respond(query, node) : undefined;

/** The shared DHT with `node` as the one node it knows. */
async function dhtKnowing(node) {
  const dht = await getSharedDht({ dhtBootstrapNodes: [{ host: node.host, port: node.port }] });
  await until(() => dht.toJSON().nodes.some((known) => known.port === node.port), 'the node to be added');
  return dht;
}

/** The `peer` events of one lookup, as they are once it has ended. */
async function lookUp(dht, infoHash) {
  const peers = [];
  const onPeer = (peer, hash) => peers.push({ infoHash: hash.toString('hex'), host: peer.host, port: peer.port });
  dht.on('peer', onPeer);
  await new Promise((resolve) => dht.lookup(infoHash, resolve));
  dht.removeListener('peer', onPeer);
  return peers;
}

/** Records the real sockets that are made from now on, and lets a test change each one. */
function watchSockets(t, change = () => {}) {
  const made = [];
  const create = dgram.createSocket;
  t.mock.method(dgram, 'createSocket', (...args) => {
    const socket = create.apply(dgram, args);
    change(socket, made.length);
    made.push(socket);
    return socket;
  });
  return made;
}

const failToBind = (socket) => {
  socket.bind = () => {
    process.nextTick(() => socket.emit('error', Object.assign(new Error('bind refused'), { code: 'EADDRINUSE' })));
  };
};

afterEach(async () => {
  await shutdownSharedDht();
  await Promise.all(nodes.splice(0).map((node) => node.close()));
});

for (const packet of [
  'get_peers-integer',
  'find_node-integer',
  'announce-integer-token',
  'y-is-a-dictionary',
  'answer-integer-id',
  'damaged-list',
  'damaged-dictionary',
]) {
  for (const from of ['stranger', 'asked']) {
    test(`the ${packet} packet from ${from === 'asked' ? 'a node we asked' : 'a stranger'} does no harm`, async () => {
      const { peers, before, after } = await runChild('dht-attack.js', [packet, from], { timeoutMs: 20_000 });
      // A lookup may tell of a peer more than once.
      assert.deepEqual([...new Set(peers)], ['127.0.0.1:4321']);
      assert.deepEqual(after, before);
    });
  }
}

test('no query is answered, and nothing from one is stored', async () => {
  const dht = await getSharedDht();
  const stranger = await stub();
  const port = dht.address().port;
  const id = randomBytes(20);
  const target = randomBytes(20);
  const k = randomBytes(32);
  const ask = async (q, a) => {
    stranger.send(bencode.encode({ t: 'aa', y: 'q', q, a: { id, ...a } }), port);
    await pause(100);
  };

  await ask('ping', {});
  await ask('find_node', { target });
  await ask('get_peers', { info_hash: target });
  // A token is what lets a stranger store something, so take it if one was given.
  const token = stranger.received.map((bytes) => bencode.decode(bytes).r?.token).find(Boolean) ?? 'none';
  await ask('announce_peer', { info_hash: target, port: 6881, token });
  await ask('get', { target });
  await ask('put', { v: 'stored', token });
  await ask('put', { v: 'stored', token, k, seq: 1, sig: randomBytes(64) });

  assert.deepEqual(stranger.received, []);
  assert.deepEqual(dht.toJSON(), { nodes: [], values: {} });
  assert.equal(dht._peers.get(target.toString('hex')).length, 0);
});

test('a lookup follows the nodes one node names and gets peers from the next', async () => {
  const infoHash = randomBytes(20);
  const second = await stub(
    getPeersOnly((query, node) => reply(query, { id: node.id, values: [compact(1111), compact(2222, '10.1.2.3')] })),
  );
  // With fewer than three nodes in hand, the package turns to its bootstrap nodes instead.
  const third = await stub();
  const named = Buffer.concat(
    [
      [second, PUBLIC],
      [third, PUBLIC_2],
    ].flatMap(([node, address]) => [node.id, compact(node.port, address)]),
  );
  const first = await stub(getPeersOnly((query, node) => reply(query, { id: node.id, nodes: named })));
  const dht = await dhtKnowing(first);

  const hex = infoHash.toString('hex');
  assert.deepEqual(await lookUp(dht, infoHash), [
    { infoHash: hex, host: '127.0.0.1', port: 1111 },
    { infoHash: hex, host: '10.1.2.3', port: 2222 },
  ]);
});

test('our queries say that we are read-only, and are otherwise what the package wrote', async () => {
  const node = await stub();
  const dht = await dhtKnowing(node);

  const [sent] = node.received;
  const { t } = bencode.decode(sent);
  const written = Buffer.from(bencode.encode({ t, y: 'q', q: 'ping', a: { id: dht.nodeId } })).toString('latin1');
  assert.equal(sent.toString('latin1'), written.replace('1:t2:', '2:roi1e1:t2:'));
  assert.equal(bencode.decode(sent).ro, 1);
});

test('of the values in an answer only strings of 6 bytes become peers, at most 200 of them', async () => {
  const odd = ['', 'abcde', 'abcdefg', 'x'.repeat(18), 7, ['abcdef'], { a: 1 }];
  const few = [compact(1), ...odd, compact(2)];
  const many = Array.from({ length: 1_900 }, (_, n) => compact(n + 1));
  let values = few;
  const node = await stub(getPeersOnly((query, self) => reply(query, { id: self.id, values })));
  const dht = await dhtKnowing(node);

  assert.deepEqual(
    (await lookUp(dht, randomBytes(20))).map((peer) => peer.port),
    [1, 2],
  );

  for (const [count, taken] of [
    [200, 200],
    [201, 200],
    [1_900, 200],
  ]) {
    values = many.slice(0, count);
    const ports = (await lookUp(dht, randomBytes(20))).map((peer) => peer.port);
    assert.equal(ports.length, taken, `${count} entries`);
    assert.equal(new Set(ports).size, taken);
    // A run through the list, which goes on from the first after the last.
    assert.ok(ports.every((port, n) => n === 0 || port === (ports[n - 1] % count) + 1));
  }
});

test('an answer from another port of the node we asked is not taken', async () => {
  const other = await stub();
  const node = await stub(() => null);
  const dht = await getSharedDht();

  const result = new Promise((resolve) => {
    dht._rpc.query({ host: node.host, port: node.port }, { q: 'ping' }, (err) => resolve(err?.code ?? 'taken'));
  });
  await until(() => node.received.length > 0, 'the query');
  other.send(reply(bencode.decode(node.received[0]), { id: other.id }), dht.address().port);

  assert.equal(await result, 'ETIMEDOUT');
});

test('a send that throws is reported to the query and not to the caller', async () => {
  const dht = await getSharedDht();
  let result;
  assert.doesNotThrow(() => {
    result = new Promise((resolve) => {
      dht._rpc.query({ host: '127.0.0.1', port: 70_000 }, { q: 'ping' }, (err) => resolve(err?.code));
    });
  });
  assert.equal(await result, 'ETIMEDOUT');
});

test('an error of the socket after it listens does not end the program', async (t) => {
  const made = watchSockets(t);
  await getSharedDht();
  assert.equal(made.length, 1);
  assert.doesNotThrow(() => made[0].emit('error', Object.assign(new Error('late'), { code: 'EACCES' })));
});

test('after a DHT that failed to start, the next call makes a new one', async (t) => {
  let closed = false;
  watchSockets(t, (socket, nth) => {
    if (nth > 0) return;
    failToBind(socket);
    socket.on('close', () => {
      closed = true;
    });
  });
  const calls = [getSharedDht(), getSharedDht()];
  for (const call of calls) await assert.rejects(call, /bind refused/);
  await until(() => closed, 'the socket of the failed one to be closed');

  const dht = await getSharedDht();
  assert.equal(typeof dht.address().port, 'number');
});

for (const [when, shutdownFirst] of [
  ['before it has failed', true],
  ['after it has failed', false],
]) {
  test(`a shutdown ${when} is not undone by a DHT that failed to start`, async (t) => {
    watchSockets(t, (socket, nth) => {
      if (nth === 0) failToBind(socket);
    });
    const failed = assert.rejects(getSharedDht(), /bind refused/);
    if (!shutdownFirst) await failed;
    // Not awaited: it waits for the failure, and the second DHT has to be there before that.
    const shutdown = shutdownSharedDht();
    const second = getSharedDht();
    await failed;
    await shutdown;

    assert.equal(await getSharedDht(), await second);
    assert.equal(typeof (await second).address().port, 'number');
  });
}

test('a start that fails with an error the package only warns about rejects too', async (t) => {
  watchSockets(t, (socket, nth) => {
    if (nth > 0) return;
    socket.bind = () => {
      process.nextTick(() => socket.emit('error', Object.assign(new Error('no buffers'), { code: 'ENOBUFS' })));
    };
  });
  await assert.rejects(getSharedDht(), /no buffers/);
  assert.equal(typeof (await getSharedDht()).address().port, 'number');
});

test('a shutdown while the DHT is starting closes it, and leaves a newer one alone', async (t) => {
  const made = watchSockets(t);
  const closed = new Set();
  const starting = getSharedDht();
  made[0].on('close', () => closed.add(made[0]));
  const shutdown = shutdownSharedDht();
  const newer = await getSharedDht();
  made[1].on('close', () => closed.add(made[1]));
  await shutdown;
  assert.deepEqual([...closed], [made[0]]);

  // The lookup that was waiting for the closed one goes on without it.
  const dht = await starting;
  assert.notEqual(dht, newer);
  assert.doesNotThrow(() => dht.lookup(randomBytes(20)));
  await pause(50);
  assert.equal(typeof newer.address().port, 'number');
});

for (const [when, started] of [
  ['while the DHT is starting', false],
  ['before any node has answered', true],
]) {
  test(`a shutdown ${when} leaves the cache file as it was`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'torrent-resolve-dht-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const silent = await stub(() => null);
    const dhtCacheFile = path.join(dir, 'cache.json');
    const saved = JSON.stringify({ nodes: [{ host: silent.host, port: silent.port }] });
    await writeFile(dhtCacheFile, saved, 'utf8');

    const starting = getSharedDht({ dhtCacheFile });
    if (started) await starting;
    await shutdownSharedDht();

    assert.equal(await readFile(dhtCacheFile, 'utf8'), saved);
  });
}

test('only the entries of the cache file that are an address are asked', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'torrent-resolve-dht-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const good = [await stub(), await stub()];
  const bad = await stub();
  const dhtCacheFile = path.join(dir, 'cache.json');
  const entries = [
    null,
    { host: good[0].host, port: good[0].port, id: '00'.repeat(20) },
    5,
    [bad.host, bad.port],
    { port: bad.port },
    { host: '', port: bad.port },
    { host: 7, port: bad.port },
    { host: `${bad.host}\0`, port: bad.port },
    { host: bad.host, port: 0 },
    { host: bad.host, port: 70_000 },
    { host: bad.host, port: bad.port + 0.5 },
    { host: bad.host, port: String(bad.port) },
    { host: good[1].host, port: good[1].port },
  ];
  await writeFile(dhtCacheFile, JSON.stringify({ nodes: entries }), 'utf8');

  await getSharedDht({ dhtCacheFile });
  await until(() => good.every((node) => node.received.length > 0), 'the good entries to be asked');
  await pause(200);

  assert.equal(bad.received.length, 0);
});

test('30 lookups share one listener for peers, and each gets only its own', async (t) => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.message);
  process.on('warning', onWarning);
  t.after(() => process.removeListener('warning', onWarning));
  // The port of a peer tells which infohash it was given for.
  const node = await stub(
    getPeersOnly((query, self) =>
      reply(query, { id: self.id, values: [compact(1_000 + Buffer.from(query.a.info_hash)[0], PUBLIC)] }),
    ),
  );
  const dht = await dhtKnowing(node);

  const lookups = Array.from({ length: 30 }, (_, n) => {
    const discovery = new PeerDiscovery({
      dht,
      infoHash: Buffer.alloc(20, n).toString('hex'),
      trackers: [],
      peerId: Buffer.alloc(20),
      port: 6881,
    });
    const ports = [];
    discovery.on('peer', (peer, source) => {
      assert.equal(source, '127.0.0.1', 'the node that gave the peer');
      ports.push(peer.port);
    });
    discovery.start();
    return { discovery, ports };
  });
  t.after(() => {
    for (const { discovery } of lookups) discovery.destroy();
  });

  assert.equal(dht.listenerCount('peer'), 1);
  await until(() => lookups.every(({ ports }) => ports.length > 0), 'every lookup to get its peer');
  lookups.forEach(({ ports }, n) => {
    assert.deepEqual(ports, [1_000 + n]);
  });
  await pause(10);
  assert.deepEqual(warnings, []);

  for (const { discovery } of lookups) discovery.destroy();
  assert.equal(dht.listenerCount('peer'), 0);
});

test('shutdownSharedDht closes the socket, and nothing keeps the process alive', async () => {
  const { results, failure } = await runSource(
    `
    import dgram from 'node:dgram';
    const { getSharedDht, shutdownSharedDht } = await import(process.argv[1]);
    const { keepOffTheNetwork, stubNode, until } = await import(process.argv[2]);
    keepOffTheNetwork();
    const node = await stubNode();
    const create = dgram.createSocket;
    let closed = false;
    dgram.createSocket = (...args) => create(...args).on('close', () => { closed = true; });
    const dht = await getSharedDht({ dhtBootstrapNodes: [node] });
    await until(() => dht.toJSON().nodes.length === 1, 'the node');
    dht.lookup('ab'.repeat(20));
    await shutdownSharedDht();
    await node.close();
    console.log(JSON.stringify({ closed }));
    `,
    [new URL('../src/shared-dht.js', import.meta.url).href, new URL('./helpers/dht-stub.js', import.meta.url).href],
  );
  assert.equal(failure, null);
  assert.deepEqual(results, [{ closed: true }]);
});

/** A lookup with the shared DHT, whose discovery only records itself and names `peers`. */
function search(peers = []) {
  /** @type {any[]} the DHT of each search that was started */
  const dhts = [];
  class Discovery extends EventEmitter {
    constructor({ dht }) {
      super();
      dhts.push(dht);
    }
    start() {
      for (const peer of peers) this.emit('peer', peer);
    }
    destroy() {}
  }
  const deps = { getSharedDht, PeerDiscovery: Discovery, fetchMetadataFromPeer };
  const controller = new AbortController();
  const args = { infoHash: 'cd'.repeat(20), magnetAnnounce: [], untrustedName: null };
  const call = () => watch(resolveByInfoHash({ ...args, opts: { signal: controller.signal } }, deps));
  return { call, dhts, controller };
}

test('an identical call after shutdownSharedDht uses a new DHT', async () => {
  const { call, dhts, controller } = search();
  const first = call();
  await until(() => dhts.length === 1, 'the first search');
  await shutdownSharedDht();

  const second = call();
  await until(() => dhts.length === 2, 'a search of its own for the second call');
  assert.notEqual(dhts[1], dhts[0]);
  assert.equal(typeof dhts[1].address().port, 'number');
  controller.abort();
  await settle();
  assert.deepEqual([first.state, second.state], ['rejected', 'rejected']);
});

test('on Windows, neither a search that ends nor shutdownSharedDht closes a half-made connection', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const sockets = [];
  t.mock.method(net, 'connect', () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  const { call, controller } = search(Array.from({ length: 20 }, (_, n) => ({ host: `192.0.2.${n + 1}`, port: 1 })));
  const seen = call();
  // Gives the slots back also when an assertion fails.
  t.after(async () => {
    controller.abort();
    await settle();
    for (const socket of sockets) socket.emit('close');
  });
  await until(() => sockets.length === 20, 'the connections to be started');

  controller.abort();
  // At once: nothing has to happen to the sockets first.
  await settle();
  assert.equal(seen.state, 'rejected');
  const shutdown = watch(shutdownSharedDht());
  await until(() => shutdown.state === 'resolved', 'the shutdown');
  assert.deepEqual(
    sockets.map((socket) => [socket.destroyCount, socket.connecting]),
    Array(20).fill([0, true]),
  );
});

test('replies that nobody asked for, and replies from another port, leave the routing table as it was', async (t) => {
  const node = await stub(() => null);
  const made = watchSockets(t);
  const dht = await getSharedDht();
  let arrived = 0;
  made[0].on('message', () => {
    arrived += 1;
  });
  const port = dht.address().port;
  const strangers = await Promise.all(Array.from({ length: 10 }, () => stub()));
  const table = () => dht.toJSON().nodes.map((known) => `${known.host}:${known.port}`);
  const before = table();

  // Queries whose numbers are then used by others, from the same address and another port.
  const errors = Array.from(
    { length: 20 },
    () => new Promise((resolve) => dht._rpc.query(node, { q: 'ping' }, (err) => resolve(err?.code ?? 'taken'))),
  );
  await until(() => node.received.length === 20, 'the queries');
  for (const [n, packet] of node.received.entries()) {
    strangers[n % 10].send(reply(bencode.decode(packet), { id: randomBytes(20) }), port);
  }

  // Sent a few at a time, so that none is lost before it is read.
  for (let n = 0; n < 1_000; n += 10) {
    for (const stranger of strangers) stranger.send(reply({ t: randomBytes(2) }, { id: randomBytes(20) }), port);
    await until(() => arrived >= 20 + n + 10, 'the replies to arrive');
  }

  assert.deepEqual(await Promise.all(errors), Array(20).fill('ETIMEDOUT'));
  assert.deepEqual(table(), before);
});
