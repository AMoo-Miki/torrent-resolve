import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter, getEventListeners } from 'node:events';
import DHT from 'bittorrent-dht';
import { resolve, resolveInfoHash, resolveMagnet, resolveTorrentFile, shutdownSharedDht } from '../src/index.js';
import { resolveByInfoHash, resolveMagnetWith } from '../src/resolve-magnet.js';
import { TorrentResolveError } from '../src/errors.js';
import { buildMetadataOnlyFixture, buildTorrentFixture } from './helpers/fixtures.js';
import { settle, watch } from './helpers/fake-socket.js';
import { makeCertificate } from './helpers/test-certificate.js';
import { runChild } from './helpers/run-child.js';

const HASH = 'a'.repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}`;
const URL_ = 'https://example.com/a.torrent';
// Nothing listens there, and it never leaves the machine.
const TRACKERS = ['udp://127.0.0.1:1'];

/** The four public functions, by every way that `resolve` takes. */
const FUNCTIONS = {
  resolveMagnet: (opts) => resolveMagnet(MAGNET, opts),
  resolveInfoHash: (opts) => resolveInfoHash(HASH, { trackers: TRACKERS, ...opts }),
  resolveTorrentFile: (opts) => resolveTorrentFile(URL_, opts),
  'resolve of a magnet': (opts) => resolve(MAGNET, opts),
  'resolve of an infohash': (opts) => resolve(HASH, { trackers: TRACKERS, ...opts }),
  'resolve of a URL': (opts) => resolve(URL_, opts),
};

/**
 * Keeps the real DHT off the network: it asks nobody, and is "listening" only if `listens`. `fetch`
 * never answers. So nothing here reaches anything outside the machine.
 */
function offline(t, { listens = true } = {}) {
  const made = [];
  t.mock.method(DHT.prototype, '_bootstrap', () => {});
  t.mock.method(DHT.prototype, 'lookup', () => {});
  t.mock.method(DHT.prototype, 'address', () => ({ port: 12345 }));
  t.mock.method(DHT.prototype, 'listen', function (_port, done) {
    made.push(this);
    if (listens) done();
  });
  const sockets = t.mock.method(dgram, 'createSocket');
  const fetches = [];
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    fetches.push(init);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  });
  t.after(async () => {
    const closed = shutdownSharedDht();
    if (!listens) for (const dht of made) dht.emit('error', new Error('the test is over'));
    await closed;
  });
  return { made, sockets, fetches };
}

/** A signal with only what is asked of one, which is not one of Node's. */
function foreignSignal() {
  const listeners = new Set();
  return {
    aborted: false,
    reason: /** @type {unknown} */ (undefined),
    listeners,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    abort(reason) {
      this.aborted = true;
      this.reason = reason;
      for (const listener of listeners) listener();
    },
  };
}

/** Lets what has been started get as far as it can. */
async function rest() {
  for (let i = 0; i < 3; i++) await settle();
}

const isAbortError = (value) => value instanceof DOMException && value.name === 'AbortError';

for (const [called, run] of Object.entries(FUNCTIONS)) {
  test(`${called}: what is not an AbortSignal is refused by name`, { timeout: 5_000 }, async (t) => {
    offline(t);
    for (const signal of [0, false, '', 'x', {}, { aborted: false }, new AbortController()]) {
      const outcome = watch(run({ signal }));
      await rest();
      assert.equal(outcome.state, 'rejected', String(signal));
      assert.ok(outcome.value instanceof TorrentResolveError);
      assert.match(outcome.value.message, /signal/);
    }
  });

  test(`${called}: a signal aborted already rejects with its reason and opens nothing`, async (t) => {
    const { sockets, fetches } = offline(t);
    const reason = new Error('before');
    const outcome = watch(run({ signal: AbortSignal.abort(reason) }));
    await rest();
    assert.equal(outcome.value, reason);
    assert.equal(sockets.mock.callCount(), 0);
    assert.equal(fetches.length, 0);
  });

  test(`${called}: aborted while it works, it rejects at once with the reason as it is`, async (t) => {
    offline(t);
    for (const reason of [new Error('during'), 'a string', null, 0]) {
      const controller = new AbortController();
      const outcome = watch(run({ signal: controller.signal }));
      await rest();
      assert.equal(outcome.state, 'waiting');
      controller.abort(reason);
      await rest();
      assert.equal(outcome.state, 'rejected');
      assert.equal(outcome.value, reason);
      assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
    }
    const controller = new AbortController();
    const outcome = watch(run({ signal: controller.signal }));
    await rest();
    controller.abort();
    await rest();
    assert.equal(outcome.value, controller.signal.reason);
    assert.ok(isAbortError(outcome.value));
  });

  test(`${called}: a signal that is not Node's is obeyed`, async (t) => {
    offline(t);
    for (const reason of [undefined, 'own']) {
      const signal = foreignSignal();
      const outcome = watch(run({ signal }));
      await rest();
      signal.abort(reason);
      await rest();
      assert.equal(outcome.state, 'rejected');
      if (reason === undefined) assert.ok(isAbortError(outcome.value));
      else assert.equal(outcome.value, reason);
      assert.equal(signal.listeners.size, 0);

      const before = watch(run({ signal }));
      await rest();
      assert.equal(before.state, 'rejected');
    }
  });

  test(`${called}: null and undefined are no signal`, async (t) => {
    offline(t);
    const outcomes = [null, undefined].map((signal) =>
      watch(run({ signal, timeoutSeconds: 0.05, fetchTimeoutMs: 50 })),
    );
    const alive = setTimeout(() => {}, 1_000);
    await new Promise((done) => setTimeout(done, 200));
    clearTimeout(alive);
    for (const outcome of outcomes) {
      assert.equal(outcome.state, 'rejected');
      assert.ok(!/signal/.test(outcome.value.message), outcome.value.message);
    }
  });
}

for (const called of ['resolveMagnet', 'resolveInfoHash']) {
  test(`${called}: aborted while the DHT starts, it rejects at once, and the DHT goes on`, async (t) => {
    const { made, sockets } = offline(t, { listens: false });
    const controller = new AbortController();
    const outcome = watch(FUNCTIONS[called]({ signal: controller.signal }));
    await rest();
    assert.equal(made.length, 1);
    // What the test for a signal aborted already counts.
    assert.equal(sockets.mock.callCount(), 1);
    controller.abort('gone');
    await rest();
    assert.equal(outcome.value, 'gone');
    assert.equal(made[0].destroyed, false);
    // Its failure has nobody waiting, and must not end the process.
    made[0].emit('error', new Error('late failure'));
    await rest();
  });
}

/** Fake collaborators: one peer that hands over `metadata` when the test says. */
function fakes(metadata) {
  const dht = { address: () => ({ port: 1 }) };
  const search = { wins: [], discoveries: 0 };
  search.deps = {
    getSharedDht: async () => dht,
    PeerDiscovery: class extends EventEmitter {
      start() {
        search.discoveries += 1;
        if (metadata) this.emit('peer', { host: 'peer', port: 1 });
      }
      destroy() {}
    },
    fetchMetadataFromPeer: async (_peer, _infoHash, _peerId, { slot }) => {
      slot.release();
      return metadata;
    },
  };
  return search;
}

const lookup = (deps, signal, timeoutSeconds = 60) =>
  resolveByInfoHash(
    { infoHash: HASH, magnetAnnounce: [], untrustedName: null, opts: { signal, timeoutSeconds } },
    deps,
  );

test('1,000 calls that end in each way with one signal leave no listener on it', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const many = (make) => Promise.allSettled(Array.from({ length: 1_000 }, make));
  const listeners = () => getEventListeners(signal, 'abort').length;
  const ends = async (make, status) => {
    const outcomes = await many(make);
    assert.ok(outcomes.every((outcome) => outcome.status === status));
    assert.equal(listeners(), 0);
  };
  const { buffer } = buildMetadataOnlyFixture();

  const found = fakes(buffer);
  await ends(() => lookup(found.deps, signal), 'fulfilled');
  const broken = fakes(Buffer.from('de'));
  await ends(() => lookup(broken.deps, signal), 'rejected');
  const silent = fakes();
  await ends(() => lookup(silent.deps, signal, 0.001), 'rejected');
  const noDht = fakes();
  noDht.deps.getSharedDht = async () => {
    throw new Error('no DHT');
  };
  await ends(() => lookup(noDht.deps, signal), 'rejected');
  const noStart = fakes();
  noStart.deps.PeerDiscovery = class extends EventEmitter {
    start() {
      throw new Error('cannot start');
    }
    destroy() {}
  };
  await ends(() => lookup(noStart.deps, signal), 'rejected');
  await ends(() => lookup(silent.deps, signal, -1), 'rejected');

  const waiting = many(() => lookup(silent.deps, signal));
  await rest();
  controller.abort();
  await waiting;
  assert.equal(listeners(), 0);
  await ends(() => lookup(silent.deps, signal), 'rejected');
});

test('1,000 .torrent calls that end in each way with one signal leave no listener on it', async (t) => {
  const { buffer } = buildTorrentFixture();
  const controller = new AbortController();
  const { signal } = controller;
  let answer = async () => new Response(buffer);
  t.mock.method(globalThis, 'fetch', (url, init) => answer(url, init));
  const ends = async (status) => {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 1_000 }, () => resolveTorrentFile(URL_, { signal })),
    );
    assert.ok(outcomes.every((outcome) => outcome.status === status));
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  };
  await ends('fulfilled');
  answer = async () => new Response('nothing', { status: 404 });
  await ends('rejected');
  answer = async () => new Response('not a torrent');
  await ends('rejected');
  answer = async () => {
    throw new TypeError('fetch failed');
  };
  await ends('rejected');
  answer = () => new Promise(() => {});
  setImmediate(() => controller.abort());
  await ends('rejected');
});

test('a result that was there before the abort is given, and a later abort does nothing', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'first.iso' });
  const controller = new AbortController();
  const promise = lookup(fakes(buffer).deps, controller.signal);
  assert.equal((await promise).name, 'first.iso');
  controller.abort();
  assert.equal((await promise).name, 'first.iso');
});

test('an abort between the start of the DHT and the start of the search opens no search', async () => {
  const controller = new AbortController();
  const search = fakes();
  const dht = await search.deps.getSharedDht();
  search.deps.getSharedDht = () => {
    const started = Promise.resolve(dht);
    started.then(() => queueMicrotask(() => controller.abort('between')));
    return started;
  };
  const outcome = watch(lookup(search.deps, controller.signal));
  await rest();
  assert.equal(outcome.value, 'between');
  assert.equal(search.discoveries, 0);
});

test('an abort while the discovery starts ends the search', async () => {
  const controller = new AbortController();
  const search = fakes();
  let destroyed = false;
  search.deps.PeerDiscovery = class extends EventEmitter {
    start() {
      controller.abort('inside');
    }
    destroy() {
      destroyed = true;
    }
  };
  const outcome = watch(lookup(search.deps, controller.signal));
  await rest();
  assert.equal(outcome.value, 'inside');
  assert.equal(destroyed, true);
});

test('resolveMagnetWith checks the signal with the other arguments, before the DHT', async () => {
  const search = fakes();
  search.deps.getSharedDht = () => assert.fail('the DHT was asked for');
  for (const [opts, expected] of [
    [{ signal: 1 }, /Invalid signal/],
    [{ signal: AbortSignal.abort('x'), timeoutSeconds: -1 }, /Invalid timeoutSeconds/],
  ]) {
    await assert.rejects(resolveMagnetWith(MAGNET, /** @type {any} */ (opts), search.deps), expected);
  }
});

test('fetchTimeoutMs that AbortSignal.timeout refuses is the error it was', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('fetched'));
  for (const fetchTimeoutMs of [-1, 'x']) {
    await assert.rejects(resolveTorrentFile(URL_, /** @type {any} */ ({ fetchTimeoutMs })), (error) => {
      assert.ok(error instanceof TorrentResolveError);
      assert.equal(error.message, `Failed to fetch ${URL_}`);
      assert.match(error.cause.name, /^(RangeError|TypeError)$/);
      return true;
    });
  }
});

test('while a .torrent is fetched, no timer of ours keeps the program alive', async (t) => {
  let release;
  t.mock.method(globalThis, 'fetch', () => new Promise((done) => (release = done)));
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const before = timers();
  const outcome = watch(resolveTorrentFile(URL_, { signal: new AbortController().signal }));
  await rest();
  assert.equal(timers(), before);
  release(new Response(buildTorrentFixture().buffer));
  await rest();
  assert.equal(outcome.state, 'resolved');
});

test('a .torrent fetch that ends early closes the connection, and one is redirected only to https:', async (t) => {
  const { cert, key } = makeCertificate('localhost');
  const folder = mkdtempSync(join(tmpdir(), 'torrent-resolve-'));
  const before = process.env.NODE_EXTRA_CA_CERTS;
  t.after(() => {
    if (before === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = before;
    rmSync(folder, { recursive: true, force: true });
  });
  writeFileSync(join(folder, 'cert.pem'), cert);
  writeFileSync(join(folder, 'key.pem'), key);
  process.env.NODE_EXTRA_CA_CERTS = join(folder, 'cert.pem');

  assert.deepEqual(await runChild('torrent-cancel-case.js', [folder], { timeoutMs: 30_000 }), {
    cancelledBeforeHeaders: { error: 'the reason itself', closed: true },
    cancelledInTheBody: { error: 'the reason itself', closed: true },
    timedOutBeforeHeaders: { error: 'TorrentResolveError TimeoutError', closed: true },
    timedOutInTheBody: { error: 'TimeoutError', closed: true },
    refused: { error: 'TorrentResolveError', closed: true },
    redirectedToHttps: { ended: 'moved.iso', asked: ['/a.torrent', '/b.torrent'] },
    redirectedToHttp: { ended: 'redirected to http:, and only https: is followed', asked: ['/a.torrent'] },
  });
});
