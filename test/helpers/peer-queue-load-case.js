/**
 * A lookup whose twenty trackers name different peers in every reply. Run as its own process, so that
 * running out of memory fails only one test. No request leaves the process.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { resolveByInfoHash } from '../../src/resolve-magnet.js';
import { TrackerClient } from '../../src/tracker/index.js';
import { cpuTime } from './cpu-time.js';
import { fakeRequest } from './fake-requests.js';

const TRACKERS = 20;
const PEERS_EACH = 340_000;
const PEERS_PER_REPLY = 200;

let named = 0;
/** @type {Map<string, number>} */
const repliesLeft = new Map();

http.request = fakeRequest(async (url) => {
  const { pathname } = new URL(url);
  const left = repliesLeft.get(pathname) ?? PEERS_EACH / PEERS_PER_REPLY;
  if (left === 0) return new Promise(() => {});
  repliesLeft.set(pathname, left - 1);
  const peers = Buffer.alloc(PEERS_PER_REPLY * 6);
  for (let i = 0; i < PEERS_PER_REPLY; i++) {
    named += 1;
    peers.writeUInt32BE(0x0a000000 + named, i * 6);
    peers.writeUInt16BE(6881, i * 6 + 4);
  }
  return new Response(Buffer.concat([Buffer.from(`d8:intervali60e5:peers${peers.length}:`), peers, Buffer.from('e')]));
});

let heard = 0;
let longestStall = 0;
let last = cpuTime();
let report = () => {};

/** Processor time between two turns of the event loop: how long the program did nothing else. */
function watchStalls() {
  const now = cpuTime();
  longestStall = Math.max(longestStall, now - last);
  last = now;
  if (heard === TRACKERS * PEERS_EACH) report();
  else setImmediate(watchStalls);
}

class Discovery extends EventEmitter {
  start() {
    const announce = Array.from({ length: TRACKERS }, (_unused, i) => `http://127.0.0.1:2/${i}`);
    const client = new TrackerClient({
      infoHash: 'a'.repeat(40),
      peerId: Buffer.alloc(20),
      announce,
      port: 6881,
      reannounceIntervalMs: 0,
    });
    client.on('warning', (warning) => {
      throw warning;
    });
    client.on('peer', (peer, source) => {
      heard += 1;
      this.emit('peer', peer, source);
    });
    client.start();
    setImmediate(watchStalls);
  }
  destroy() {}
}

let attempts = 0;
report = () => {
  process.stdout.write(JSON.stringify({ heard, attempts, longestStall }));
  process.exit(0);
};

const deps = {
  getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
  PeerDiscovery: Discovery,
  // Every peer says nothing.
  fetchMetadataFromPeer: () => {
    attempts += 1;
    return new Promise(() => {});
  },
};
const args = { infoHash: 'a'.repeat(40), magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 3_000 } };
await resolveByInfoHash(args, deps);
