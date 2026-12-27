/**
 * Runs one case that holds much memory or many connections, or counts what an attempt leaves behind,
 * and prints what happened. Run as its own process, so that nothing else is in what it counts.
 */
import { spawn } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fetchMetadataFromPeer } from '../../src/metadata-exchange.js';
import { countingSlot, PEER_ID } from './peer-attempt.js';
import {
  extendedHandshake,
  handshake,
  HAVE,
  honestAnswer,
  infoOfSize,
  PIECE,
  refusal,
  sha1,
  startPeer,
} from './peer-stub.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {() => boolean} done */
async function until(done, ms = 30_000) {
  const end = performance.now() + ms;
  while (!done()) {
    if (performance.now() > end) throw new Error('gave up waiting');
    await pause(10);
  }
}

const heldBytes = async () => (await import('../../src/held-pieces.js')).countHeldBytes();

const LARGEST = 10_000_000;

/** Starts an attempt that goes on until it ends by itself or is stopped. */
function start(peer, { timeoutMs = 60_000, platform = 'linux', port = peer.port, infoHash = peer.infoHash } = {}) {
  const slot = countingSlot();
  const controller = new AbortController();
  const running = { slot, controller, state: 'waiting', message: undefined };
  running.done = fetchMetadataFromPeer({ host: peer.host, port }, infoHash, PEER_ID, {
    timeoutMs,
    platform,
    slot,
    signal: controller.signal,
  }).then(
    (value) => Object.assign(running, { state: 'resolved', value }),
    (error) => Object.assign(running, { state: 'rejected', message: error.message }),
  );
  return running;
}

/**
 * A peer of 10 MB that keeps back the last piece. It refuses that one first, so that being asked
 * for it again shows that everything sent before has been taken in.
 */
async function startWithholding(metadata) {
  const last = Math.ceil(metadata.length / PIECE) - 1;
  let asked = 0;
  const peer = await startPeer({
    metadata,
    onRequest: (piece, stub) => {
      if (piece !== last) honestAnswer(piece, stub);
      else if (++asked === 1) stub.send(refusal(piece));
    },
  });
  peer.tookAllButTheLast = () => until(() => asked === 2);
  return peer;
}

/** @returns {Record<string, { behaviour?: object, options?: object, act?: (running: any, peer: any) => any }>} */
function endings() {
  const metadata = infoOfSize(2 * PIECE + 100);
  const holding = (then) => ({
    metadata,
    onRequest: (piece, peer) => (piece === 0 ? honestAnswer(piece, peer) : then?.(piece, peer)),
  });
  const greeting = (data) => ({
    greet: (peer) => {
      peer.send(handshake(peer.infoHash));
      peer.send(data);
    },
  });
  const afterSomePieces = async (running) => {
    while ((await heldBytes()) === 0) await pause(5);
    running.controller.abort();
  };
  return {
    success: { behaviour: { metadata } },
    'wrong protocol': { behaviour: { greet: (peer) => peer.send(Buffer.from('\x13HTTP')) } },
    'another infohash, and more in the same chunk': {
      behaviour: {
        greet: (peer) => peer.send(Buffer.concat([handshake('b'.repeat(40)), extendedHandshake({ size: 'i100e' })])),
      },
    },
    'no size': { behaviour: greeting(extendedHandshake({ size: null })) },
    'wrong metadata': { behaviour: { metadata }, options: { infoHash: 'c'.repeat(40) } },
    'refused three times': { behaviour: holding((piece, peer) => piece === 1 && peer.send(refusal(piece))) },
    // For one piece only: a second timer could still be waiting when the first has ended the connection.
    'peer closes': { behaviour: holding((piece, peer) => piece === 1 && setTimeout(() => peer.socket.end(), 50)) },
    'peer resets': {
      behaviour: holding((piece, peer) => piece === 1 && setTimeout(() => peer.socket.resetAndDestroy(), 50)),
    },
    timeout: { behaviour: holding(), options: { timeoutMs: 300 } },
    'abort while holding a piece': { behaviour: holding(), act: afterSomePieces },
    'abort while waiting to ask again': {
      behaviour: holding((piece, peer) => peer.send(refusal(piece))),
      act: afterSomePieces,
    },
    'abort while connecting': { act: (running) => running.controller.abort() },
    'nobody listens': { options: { port: 1 } },
    'bad port': { options: { port: 70_000 } },
  };
}

const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

async function leftBehind({ behaviour, options, act }) {
  let socket;
  const connect = net.connect;
  net.connect = (where) => {
    socket = connect(where);
    return socket;
  };
  const before = timers();
  const peer = await startPeer(behaviour);
  const running = start(peer, options);
  await act?.(running, peer);
  await running.done;
  net.connect = connect;
  const events = ['connect', 'data', 'end', 'close', 'error', 'timeout'];
  const left = {
    state: running.state,
    released: running.slot.released,
    held: await heldBytes(),
    abortListeners: getEventListeners(running.controller.signal, 'abort').length,
    socketListeners: events.reduce((sum, name) => sum + (socket?.listenerCount(name) ?? 0), 0),
  };
  await peer.close();
  return { ...left, timers: timers() - before };
}

async function canReach(host) {
  const server = net.createServer((socket) => socket.end());
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
    await new Promise((resolve, reject) => {
      const socket = net.connect(server.address().port, host, () => resolve(socket.destroy()));
      socket.setTimeout(1_000, () => reject(new Error('timed out')));
      socket.once('error', reject);
    });
    return true;
  } catch {
    return false;
  } finally {
    server.close();
  }
}

/** A lookup that hears of 150 peers that get nowhere, and then of one good one. */
async function behind150(greet, peerTimeoutMs) {
  if (!(await canReach('127.0.0.2'))) return { skipped: true };
  const { resolveByInfoHash } = await import('../../src/resolve-magnet.js');
  const metadata = infoOfSize(100);
  const good = await startPeer({ metadata });
  const bad = await Promise.all(
    Array.from({ length: 150 }, (_unused, i) => startPeer({ host: `127.0.0.${i + 2}`, greet, onRequest: () => {} })),
  );
  class Discovery extends EventEmitter {
    start() {
      for (const { host, port } of [...bad, good]) this.emit('peer', { host, port });
    }
    destroy() {}
  }
  const deps = {
    getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
    PeerDiscovery: Discovery,
    fetchMetadataFromPeer: (peer, infoHash, peerId, opts) =>
      fetchMetadataFromPeer(peer, infoHash, peerId, peerTimeoutMs ? { ...opts, timeoutMs: peerTimeoutMs } : opts),
  };
  const args = { infoHash: sha1(metadata), magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 10 } };
  const outcome = await resolveByInfoHash(args, deps).then(
    (result) => ({ name: result.name }),
    (error) => ({ name: error.name }),
  );
  await Promise.all([good, ...bad].map((peer) => peer.close()));
  return outcome;
}

/** The peer has no metadata, and keeps saying that it is there. */
function withoutMetadata(peer) {
  peer.send(handshake(peer.infoHash));
  peer.send(extendedHandshake({ size: null }));
  peer.every(1_000, () => peer.send(HAVE));
}

/** The peer announces a size and never sends a piece. */
function silentAfterSize(peer) {
  peer.send(handshake(peer.infoHash));
  peer.send(extendedHandshake({ size: 'i100e' }));
  peer.every(1_000, () => peer.send(HAVE));
}

const cases = {
  announced: async (count) => {
    const peer = await startPeer({ greet: announceLargest, onRequest: () => {} });
    const before = process.memoryUsage();
    const running = Array.from({ length: Number(count) }, () => start(peer));
    await until(() => peer.seen.requests.length === running.length * 16);
    const after = process.memoryUsage();
    const result = {
      held: await heldBytes(),
      grown: after.arrayBuffers - before.arrayBuffers,
      processGrown: after.rss - before.rss,
    };
    for (const one of running) one.controller.abort();
    await peer.close();
    return result;
  },
  // 100 peers of 10 MB that each send all of it but the last piece, 1 GB in all. They are in another
  // process, so that the memory measured is that of the attempts alone.
  sent: async () => {
    const farm = spawn(process.execPath, [fileURLToPath(new URL('peer-farm.js', import.meta.url)), '100'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: farm.stdout });
    let tookAll = 0;
    const listening = new Promise((resolve) => {
      lines.on('line', (line) => {
        if (line.startsWith('{')) resolve(JSON.parse(line));
        else tookAll += 1;
      });
    });
    const { infoHash, ports } = await listening;
    const { countHeldBytes } = await import('../../src/held-pieces.js');
    const before = process.memoryUsage().rss;
    let most = before;
    let mostHeld = 0;
    const running = ports.map((port) => start({ host: '127.0.0.1', port, infoHash }));
    await until(() => {
      most = Math.max(most, process.memoryUsage().rss);
      mostHeld = Math.max(mostHeld, countHeldBytes());
      return tookAll + running.filter((one) => one.state === 'rejected').length === running.length;
    }, 60_000);
    const result = { mostHeld, processGrown: most - before, tookAll, ended: running.length - tookAll };
    for (const one of running) one.controller.abort();
    farm.stdin.end();
    return result;
  },
  eviction: async () => {
    const metadata = infoOfSize(LARGEST);
    const withholding = [];
    const running = [];
    const held = [];
    for (let i = 0; i < 7; i++) {
      const peer = await startWithholding(metadata);
      withholding.push(peer);
      running.push(start(peer));
      await peer.tookAllButTheLast();
      held.push(await heldBytes());
    }
    const afterSeven = running.map((one) => one.state);
    const honest = await startPeer({ metadata });
    const eighth = start(honest);
    await eighth.done;
    const result = {
      held,
      afterSeven,
      states: running.map((one) => one.state),
      eighth: eighth.state,
      equal: metadata.equals(eighth.value ?? Buffer.alloc(0)),
      heldAfterwards: await heldBytes(),
    };
    for (const one of running) one.controller.abort();
    result.heldAtTheEnd = await heldBytes();
    for (const peer of [honest, ...withholding]) await peer.close();
    return result;
  },
  ending: async (name) => leftBehind(endings()[name]),
  'no metadata': () => behind150(withoutMetadata),
  'no pieces': () => behind150(silentAfterSize, 1_500),
};

function announceLargest(peer) {
  peer.send(handshake(peer.infoHash));
  peer.send(extendedHandshake({ size: `i${LARGEST}e` }));
}

const [name, argument] = process.argv.slice(2);
process.stdout.write(JSON.stringify(await cases[name](argument)));
process.exit(0);
