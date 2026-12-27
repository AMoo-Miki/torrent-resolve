/**
 * One lookup of a magnet with 20,000 trackers, whose trackers then name 20,000 peers, and prints what
 * happened. Run as its own process, so that what is left open is its own. The trackers are one stub
 * on 127.0.0.1 and every connection to a peer is made to a silent server there.
 */
import net from 'node:net';
import { resolveMagnet, shutdownSharedDht } from '../../src/index.js';
import { cpuTime } from './cpu-time.js';
import { keepOffTheNetwork, pause, until } from './dht-stub.js';
import { PUBLIC, standForPublicUdp } from './public-udp.js';
import { buildAnnounceResponse, buildConnectResponse, startUdpTrackerStub } from './udp-tracker-stub.js';

const TIMEOUT_SECONDS = 6;

keepOffTheNetwork();
standForPublicUdp();

/** The connections to the silent server, both ends. */
const accepted = new Set();
const dialed = [];
const server = net.createServer((socket) => {
  accepted.add(socket);
  socket.on('error', () => {});
  // Reads, so that it learns when the other end closes.
  socket.resume();
  socket.on('close', () => accepted.delete(socket));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const connect = net.connect;
let open = 0;
let mostOpen = 0;
net.connect = ({ host, port }) => {
  const socket = connect({ host: '127.0.0.1', port: server.address().port });
  dialed.push({ address: `${host}:${port}`, socket });
  open += 1;
  mostOpen = Math.max(mostOpen, open);
  // A socket is done with from the moment it is destroyed, which its "close" event follows.
  const destroy = socket.destroy;
  socket.destroy = (...args) => {
    if (!socket.destroyed) open -= 1;
    return destroy.apply(socket, args);
  };
  return socket;
};

let announces = 0;
let connectionIds = 0n;
let asking = 0;
let mostAsking = 0;
const tracker = await startUdpTrackerStub({
  onConnect: ({ transactionId }, respond) => {
    asking += 1;
    mostAsking = Math.max(mostAsking, asking);
    // Its own, because the stub takes an announce only from whoever was last given its id.
    connectionIds += 1n;
    const connectionId = connectionIds;
    setTimeout(() => respond(buildConnectResponse(transactionId, connectionId)), 100);
  },
  onAnnounce: ({ transactionId }, respond) => {
    const n = announces;
    announces += 1;
    // 200 public addresses that no other reply names.
    const peers = Buffer.alloc(200 * 6);
    for (let i = 0; i < 200; i += 1) peers.set([45, n >> 8, n & 0xff, i, 0x1a, 0xe1], i * 6);
    asking -= 1;
    respond(buildAnnounceResponse(transactionId, { peers }));
  },
});

const trackers = Array.from({ length: 20_000 }, (_, i) =>
  encodeURIComponent(`udp://${PUBLIC}:${tracker.port}/announce?n=${i}`),
);
const uri = `magnet:?xt=urn:btih:${'ab'.repeat(20)}&tr=${trackers.join('&tr=')}`;

const startedAt = performance.now();
const cpuBefore = cpuTime();
const error = await resolveMagnet(uri, { timeoutSeconds: TIMEOUT_SECONDS }).then(
  () => 'resolved',
  (err) => err.name,
);
const elapsedMs = performance.now() - startedAt;
const cpuMs = cpuTime() - cpuBefore;

// What had not connected yet on Windows is left to connect, and closed then.
await until(() => dialed.every((one) => one.socket.destroyed), 'every connection to be closed');
await until(() => accepted.size === 0, 'the server to see them closed');
const dialedByTheEnd = dialed.length;
await pause(1_000);
await shutdownSharedDht();
await tracker.close();
await new Promise((resolve) => server.close(resolve));
await pause(100);

process.stdout.write(
  JSON.stringify({
    error,
    elapsedMs,
    cpuMs,
    announces,
    mostAsking,
    peers: new Set(dialed.map((one) => one.address)).size,
    mostOpen,
    dialedAfterTheEnd: dialed.length - dialedByTheEnd,
    // Whatever would keep the program running. The output pipes are not the lookup's.
    left: process.getActiveResourcesInfo().filter((name) => !['PipeWrap', 'TTYWrap', 'FSReqCallback'].includes(name)),
  }),
);
process.exit(0);
