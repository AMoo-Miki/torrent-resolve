/**
 * A lookup with the highest `maxPeersPerReply`, a hundred trackers of the caller's that each name
 * that many peers, and one that names 50. Run as its own process, so that running out of memory fails
 * only one test. No request or connection leaves the process.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { configure } from '../../src/configure.js';
import { PeerDiscovery } from '../../src/peer-discovery.js';
import { PeerQueue } from '../../src/peer-queue.js';
import { resolveByInfoHash } from '../../src/resolve-magnet.js';
import { cpuTime } from './cpu-time.js';
import { fakeRequest } from './fake-requests.js';

const FULL_TRACKERS = 100;
const PEERS_EACH = 5_000;
const SHORT = 50;
const ALL = FULL_TRACKERS * PEERS_EACH + SHORT;

configure({ maxPeersPerReply: PEERS_EACH });

// Addresses from 11.0.0.0 on are the full trackers', and those from 12.0.0.0 on the short one's.
let named = 0;
http.request = fakeRequest(async (url) => {
  const short = new URL(url).pathname === '/short';
  const count = short ? SHORT : PEERS_EACH;
  const peers = Buffer.alloc(count * 6);
  for (let i = 0; i < count; i++) {
    peers.writeUInt32BE(short ? 0x0c000000 + i : 0x0b000000 + named++, i * 6);
    peers.writeUInt16BE(6881, i * 6 + 4);
  }
  return new Response(Buffer.concat([Buffer.from(`d8:intervali60e5:peers${peers.length}:`), peers, Buffer.from('e')]));
});

let heard = 0;
/** @type {PeerQueue} */
let queue;
/** @type {Set<import('../../src/peer-queue.js').QueuedPeer>} every peer the queue has given */
const given = new Set();
const { add, next } = PeerQueue.prototype;
PeerQueue.prototype.add = function (...args) {
  queue = this;
  heard += 1;
  return add.apply(this, args);
};
PeerQueue.prototype.next = function (hasRoom) {
  const peer = next.call(this, hasRoom);
  if (peer) given.add(peer);
  return peer;
};

let attempts = 0;
let longestStall = 0;
const start = cpuTime();
let last = start;

/** What the queue holds: those that are being tried, and those it gives when asked for all. */
function report() {
  const took = cpuTime() - start;
  while (queue.next(() => true));
  const held = [...given].filter((peer) => peer.lines.size > 0);
  const heldOfTheShort = held.filter((peer) => peer.host.startsWith('12.')).length;
  process.stdout.write(JSON.stringify({ heard, held: held.length, heldOfTheShort, attempts, longestStall, took }));
  process.exit(0);
}

/** Processor time between two turns of the event loop: how long the program did nothing else. */
function watchStalls() {
  const now = cpuTime();
  longestStall = Math.max(longestStall, now - last);
  last = now;
  if (heard === ALL) report();
  else setImmediate(watchStalls);
}

const dht = Object.assign(new EventEmitter(), { lookup() {}, address: () => ({ port: 1 }) });
const deps = {
  getSharedDht: async () => dht,
  PeerDiscovery,
  // Every peer says nothing.
  fetchMetadataFromPeer: () => {
    attempts += 1;
    return new Promise(() => {});
  },
};
const trackers = Array.from({ length: FULL_TRACKERS }, (_unused, i) => `http://127.0.0.1:2/${i}`);
trackers.push('http://127.0.0.1:2/short');
const args = { infoHash: 'a'.repeat(40), magnetAnnounce: [], untrustedName: null };
setImmediate(watchStalls);
await resolveByInfoHash({ ...args, opts: { trackers, timeoutSeconds: 3_000 } }, deps);
