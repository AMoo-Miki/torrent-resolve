import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import Protocol from 'bittorrent-protocol';
import utMetadata from 'ut_metadata';
import { fetchMetadataFromPeer } from '../src/metadata-exchange.js';
import { configure, createConnectionShare } from '../src/connections.js';
import { FakeSocket, settle, watch } from './helpers/fake-socket.js';

const INFO_HASH = 'a'.repeat(40);
const PEER_ID = Buffer.alloc(20, 1);

/** Starts a loopback TCP "peer" that declares ut_metadata support (so bittorrent-protocol does
 * dispatch the extended handshake to the client's ut_metadata extension — it only calls
 * onExtendedHandshake for extensions the peer itself declared) but never calls setMetadata(), so
 * its extended handshake omits `metadata_size`. That's what makes the real ut_metadata module on
 * the client end emit 'warning' ("Peer does not have metadata") instead of 'metadata'. */
function startPeerWithoutMetadataSupport() {
  const server = net.createServer((socket) => {
    const wire = new Protocol();
    socket.pipe(wire).pipe(socket);
    wire.use(utMetadata());
    wire.handshake(INFO_HASH, PEER_ID, { dht: true });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ port, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test("a peer that declares ut_metadata support but has no metadata triggers the internal 'warning' path, not an immediate rejection", async () => {
  const peer = await startPeerWithoutMetadataSupport();
  try {
    // The warning is swallowed internally (informational only, per metadata-exchange.js) — the
    // only way to observe it from outside is that the promise stays pending until the peer's own
    // connection timeout, rather than rejecting the instant the bad extended handshake arrives.
    await assert.rejects(
      fetchMetadataFromPeer({ host: '127.0.0.1', port: peer.port }, INFO_HASH, PEER_ID, { timeoutMs: 300 }),
      /timed out/,
    );
  } finally {
    await peer.close();
  }
});

/** Hands fetchMetadataFromPeer a socket that the test controls. */
function fakeConnect(t) {
  const socket = new FakeSocket();
  t.mock.method(net, 'connect', () => socket);
  return socket;
}

function countingSlot() {
  const slot = {
    released: 0,
    release() {
      slot.released += 1;
    },
  };
  return slot;
}

const PEER = { host: '192.0.2.1', port: 6881 };

/** Starts a fetch, aborts it, and reports what happened to the promise. */
async function abortedFetch(opts) {
  const controller = new AbortController();
  const seen = watch(fetchMetadataFromPeer(PEER, INFO_HASH, PEER_ID, { ...opts, signal: controller.signal }));
  controller.abort();
  await settle();
  return seen;
}

test('on win32, a half-made connection is left, not closed, and the promise still rejects at once', async (t) => {
  const socket = fakeConnect(t);
  const slot = countingSlot();
  const seen = await abortedFetch({ platform: 'win32', slot });
  assert.equal(seen.state, 'rejected');
  assert.equal(socket.destroyCount, 0);
  assert.equal(socket.referenced, false);
  assert.equal(slot.released, 0);

  socket.emit('connect');
  assert.equal(socket.destroyCount, 1);
  assert.equal(slot.released, 1);
});

test('on win32, a half-made connection that times out is left too', async (t) => {
  const socket = fakeConnect(t);
  const slot = countingSlot();
  const seen = watch(fetchMetadataFromPeer(PEER, INFO_HASH, PEER_ID, { platform: 'win32', slot }));
  socket.emit('timeout');
  await settle();
  assert.match(seen.value.message, /timed out/);
  assert.equal(socket.destroyCount, 0);
  socket.emit('error', new Error('ETIMEDOUT'));
  assert.equal(slot.released, 1);
});

test('on win32, a half-made connection is left even without a slot', async (t) => {
  const socket = fakeConnect(t);
  await abortedFetch({ platform: 'win32' });
  assert.equal(socket.destroyCount, 0);
  socket.emit('connect');
  assert.equal(socket.destroyCount, 1);
});

test('elsewhere, a half-made connection is destroyed at once and the slot released', async (t) => {
  const socket = fakeConnect(t);
  const slot = countingSlot();
  await abortedFetch({ platform: 'linux', slot });
  assert.equal(socket.destroyCount, 1);
  assert.equal(slot.released, 1);
});

test('a connection that fails is destroyed and its slot released, on win32 too', async (t) => {
  const socket = fakeConnect(t);
  const slot = countingSlot();
  const seen = watch(fetchMetadataFromPeer(PEER, INFO_HASH, PEER_ID, { platform: 'win32', slot }));
  socket.connecting = false; // Node clears this before it reports the failure
  socket.emit('error', new Error('ECONNREFUSED'));
  await settle();
  assert.match(seen.value.message, /ECONNREFUSED/);
  assert.equal(socket.destroyCount, 1);
  assert.equal(slot.released, 1);
});

for (const platform of ['win32', 'linux']) {
  test(`aborted when connected, the socket is destroyed at once on ${platform}`, async (t) => {
    const peer = await startPeerWithoutMetadataSupport();
    const realConnect = net.connect.bind(net);
    let socket;
    t.mock.method(net, 'connect', (options) => {
      socket = realConnect(options);
      return socket;
    });
    try {
      const slot = countingSlot();
      const controller = new AbortController();
      const promise = fetchMetadataFromPeer({ host: '127.0.0.1', port: peer.port }, INFO_HASH, PEER_ID, {
        platform,
        slot,
        signal: controller.signal,
      });
      const rejected = assert.rejects(promise, /aborted/);
      await new Promise((resolve) => socket.once('connect', resolve));
      controller.abort();
      assert.equal(socket.destroyed, true);
      assert.equal(slot.released, 1);
      await rejected;
    } finally {
      await peer.close();
    }
  });
}

test('a signal already aborted opens nothing and releases the slot', async (t) => {
  const connect = t.mock.method(net, 'connect', () => new FakeSocket());
  const slot = countingSlot();
  await assert.rejects(
    fetchMetadataFromPeer(PEER, INFO_HASH, PEER_ID, { slot, signal: AbortSignal.abort() }),
    /aborted/,
  );
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(slot.released, 1);
});

test('an address Node refuses to dial rejects and releases the slot', async () => {
  const slot = countingSlot();
  await assert.rejects(fetchMetadataFromPeer({ host: '127.0.0.1', port: 70_000 }, INFO_HASH, PEER_ID, { slot }), {
    code: 'ERR_SOCKET_BAD_PORT',
  });
  assert.equal(slot.released, 1);
});

test('on win32, a real socket left while connecting is destroyed once it connects, and frees its slot', async (t) => {
  t.after(() => configure({ maxConnections: 1_000 }));
  const peer = await startPeerWithoutMetadataSupport();
  const realConnect = net.connect.bind(net);
  let socket;
  t.mock.method(net, 'connect', (options) => {
    socket = realConnect(options);
    return socket;
  });
  try {
    configure({ maxConnections: 1 });
    const share = createConnectionShare();
    const signal = new AbortController().signal;
    const slot = await share.take('127.0.0.1', signal);
    const next = watch(share.take('127.0.0.1', signal));
    const controller = new AbortController();
    const rejected = assert.rejects(
      fetchMetadataFromPeer({ host: '127.0.0.1', port: peer.port }, INFO_HASH, PEER_ID, {
        platform: 'win32',
        slot,
        signal: controller.signal,
      }),
      /aborted/,
    );
    controller.abort();
    assert.equal(socket.connecting, true);
    assert.equal(socket.destroyed, false);
    await new Promise((resolve) => socket.once('close', resolve));
    await rejected;
    await settle();
    assert.equal(next.state, 'resolved');
    next.value.release();
  } finally {
    await peer.close();
  }
});
