import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolveByInfoHash, resolveInfoHash, resolveMagnet, resolveMagnetWith } from '../src/resolve-magnet.js';
import { configure } from '../src/configure.js';
import { countKept, createConnectionShare } from '../src/connections.js';
import { mockClock } from './helpers/mock-clock.js';
import { takeHost } from './helpers/take-host.js';
import { TorrentTimeoutError, TorrentResolveError } from '../src/errors.js';
import { buildMetadataOnlyFixture } from './helpers/fixtures.js';
import { cpuTime } from './helpers/cpu-time.js';
import { settle, watch } from './helpers/fake-socket.js';
import { WrongMetadataError } from '../src/metadata-exchange.js';

const VALID_HASH = 'a'.repeat(40);

/**
 * Wraps a fake fetchMetadataFromPeer so that it releases its slot when it settles, as the real one
 * does.
 */
function releasingSlot(fetch) {
  return async (peer, infoHash, peerId, opts) => {
    try {
      return await fetch(peer, infoHash, peerId, opts);
    } finally {
      opts.slot.release();
    }
  };
}

/** A fake PeerDiscovery: emits 'peer' events on demand via ._trigger(), destroy() is observable. */
class FakePeerDiscovery extends EventEmitter {
  constructor(args) {
    super();
    this.args = args;
    this.destroyed = false;
    this.started = false;
  }
  start() {
    this.started = true;
  }
  destroy() {
    this.destroyed = true;
  }
}

function makeFakeDht() {
  return { address: () => ({ port: 12345 }) };
}

test('opts.userAgent is passed through to PeerDiscovery, not silently ignored', async () => {
  let capturedArgs;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        capturedArgs = args;
      }
    },
    fetchMetadataFromPeer: () => new Promise(() => {}),
  };

  await assert.rejects(() =>
    resolveByInfoHash(
      {
        infoHash: VALID_HASH,
        magnetAnnounce: [],
        untrustedName: null,
        opts: { timeoutSeconds: 0.05, userAgent: 'CustomClient/1.0' },
      },
      deps,
    ),
  );

  assert.equal(capturedArgs.userAgent, 'CustomClient/1.0');
});

test('resolves as soon as any peer succeeds, and tears down discovery + aborts other peers', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'winner.iso', length: 4096 });
  let discoveryInstance;
  const abortedSignals = [];

  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async (peer, _infoHash, _peerId, { signal }) => {
      abortedSignals.push(signal);
      if (peer.host === 'winner') return buffer;
      // loser peer: never resolves/rejects on its own — must be cancelled via abort
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }),
  };

  const resultPromise = resolveByInfoHash(
    {
      infoHash: VALID_HASH,
      magnetAnnounce: ['https://from-magnet.example/announce'],
      untrustedName: null,
      opts: {
        timeoutSeconds: 5,
        trackers: ['https://from-opts.example/announce', 'https://denylisted.example/announce'],
        denylist: ['https://denylisted.example/announce'],
      },
    },
    deps,
  );

  // Give resolveByInfoHash a tick to call discovery.start() and attach the 'peer' listener.
  await new Promise((r) => setImmediate(r));
  discoveryInstance.emit('peer', { host: 'loser', port: 1 });
  discoveryInstance.emit('peer', { host: 'winner', port: 2 });

  const result = await resultPromise;
  assert.equal(result.name, 'winner.iso');
  assert.equal(result.length, 4096);
  assert.equal(result.files.length, 1);
  assert.equal(result.private, false);
  // trackers reflects the enriched + denylist-filtered list, not just the magnet's own
  assert.deepEqual(result.trackers, ['https://from-magnet.example/announce', 'https://from-opts.example/announce']);
  assert.equal(discoveryInstance.destroyed, true);
  assert.equal(abortedSignals[0].aborted, true); // the loser's signal was aborted after winner settled
});

test('surfaces the BEP 27 private flag on the magnet/hash path too', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'secret.iso', private: true });
  let discoveryInstance;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => buffer),
  };

  const resultPromise = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 5 } },
    deps,
  );
  await new Promise((r) => setImmediate(r));
  discoveryInstance.emit('peer', { host: 'peer', port: 1 });

  const result = await resultPromise;
  assert.equal(result.private, true);
});

test('throws TorrentTimeoutError with best-effort infoHash/name when the budget is exhausted', async () => {
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: FakePeerDiscovery,
    fetchMetadataFromPeer: () => new Promise(() => {}), // never resolves
  };

  await assert.rejects(
    () =>
      resolveByInfoHash(
        {
          infoHash: VALID_HASH,
          magnetAnnounce: [],
          untrustedName: 'untrusted-dn-value',
          opts: { timeoutSeconds: 0.05 },
        },
        deps,
      ),
    (err) => {
      assert.ok(err instanceof TorrentTimeoutError);
      assert.equal(err.infoHash, VALID_HASH);
      assert.equal(err.untrustedName, 'untrusted-dn-value');
      assert.ok(err.elapsedMs >= 0);
      return true;
    },
  );
});

test('metadata that is not a valid torrent rejects with TorrentResolveError, not the parser error', async () => {
  let discovery;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      start() {
        discovery = this;
        this.emit('peer', { host: 'peer', port: 1 });
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => Buffer.from('d5:fileslee')),
  };
  const args = { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 5 } };
  await assert.rejects(resolveByInfoHash(args, deps), (err) => {
    assert.ok(err instanceof TorrentResolveError);
    assert.ok(!(err instanceof TorrentTimeoutError));
    assert.ok(err.message.includes(VALID_HASH));
    assert.match(/** @type {Error} */ (err.cause).message, /info\.name/);
    return true;
  });
  assert.equal(discovery.destroyed, true);
});

test('a failing peer attempt does not abort the overall attempt — another peer can still win', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'second-peer-wins.iso' });
  let discoveryInstance;

  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async (peer) => {
      if (peer.host === 'bad') throw new Error('connection refused');
      return buffer;
    }),
  };

  const resultPromise = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 5 } },
    deps,
  );
  await new Promise((r) => setImmediate(r));
  discoveryInstance.emit('peer', { host: 'bad', port: 1 });
  await new Promise((r) => setImmediate(r));
  discoveryInstance.emit('peer', { host: 'good', port: 2 });

  const result = await resultPromise;
  assert.equal(result.name, 'second-peer-wins.iso');
});

test('resolveMagnet rejects anything but a string with a short TorrentResolveError', async () => {
  const circular = { infoHash: VALID_HASH };
  circular.self = circular;
  for (const input of [undefined, null, 5, 5n, Symbol('x'), circular, Buffer.alloc(200_000), new String(VALID_HASH)]) {
    await assert.rejects(resolveMagnet(/** @type {any} */ (input)), (err) => {
      assert.ok(err instanceof TorrentResolveError);
      assert.match(err.message, /^Invalid magnet URI: expected a string, got \w+$/);
      return true;
    });
  }
});

test('resolveMagnet hands its options on', async () => {
  const magnet = `magnet:?xt=urn:btih:${'a'.repeat(40)}`;
  await assert.rejects(resolveMagnet(magnet, { timeoutSeconds: -1 }), /Invalid timeoutSeconds/);
});

test('resolveInfoHash requires a non-empty trackers array', async () => {
  await assert.rejects(() => resolveInfoHash(VALID_HASH, {}), TorrentResolveError);
  await assert.rejects(() => resolveInfoHash(VALID_HASH, { trackers: [] }), TorrentResolveError);
});

test('rejects invalid explicit timeoutSeconds synchronously, before touching any dependency', async () => {
  const deps = {
    getSharedDht: async () => {
      throw new Error('should never be called — validation must happen first');
    },
    PeerDiscovery: FakePeerDiscovery,
    fetchMetadataFromPeer: async () => {
      throw new Error('should never be called');
    },
  };
  await assert.rejects(
    () =>
      resolveByInfoHash(
        { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: -1 } },
        deps,
      ),
    TorrentResolveError,
  );
});

test('omitting timeoutSeconds does not throw synchronously — a default is applied and resolution proceeds', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'default-timeout.iso' });
  let discoveryInstance;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => buffer),
  };

  const resultPromise = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: {} },
    deps,
  );
  await new Promise((r) => setImmediate(r));
  discoveryInstance.emit('peer', { host: 'peer', port: 1 });

  const result = await resultPromise;
  assert.equal(result.name, 'default-timeout.iso');
});

test('a peer that fails is retried, and can still win', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer } = buildMetadataOnlyFixture({ name: 'second-try.iso' });
  let discoveryInstance;
  let attempts = 0;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('ECONNRESET');
      return buffer;
    }),
  };

  const resultPromise = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 30 } },
    deps,
  );
  await settle();
  discoveryInstance.emit('peer', { host: 'busy', port: 1 }); // reported once, as real discovery does
  await settle();
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(attempts, 2);
  t.mock.timers.tick(30_000); // turns a missing retry into a timeout failure rather than a hang

  assert.equal((await resultPromise).name, 'second-try.iso');
});

test('peer retries back off to one a minute, and stop once the budget is spent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let discoveryInstance;
  let seconds = 0;
  const attemptedAt = [];
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => {
      attemptedAt.push(seconds);
      throw new Error('ECONNREFUSED');
    }),
  };

  const rejected = assert.rejects(
    resolveByInfoHash(
      { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 200 } },
      deps,
    ),
    TorrentTimeoutError,
  );
  await settle();
  discoveryInstance.emit('peer', { host: 'dead', port: 1 });
  await settle();
  // Runs well past the 200s budget, so a retry timer that survived teardown would show up.
  while (seconds < 400) {
    seconds += 1;
    t.mock.timers.tick(1_000);
    await settle();
  }

  await rejected;
  assert.deepEqual(attemptedAt, [0, 5, 15, 35, 75, 135, 195]);
});

test('a pending peer retry does not keep the process alive after another peer wins', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'winner.iso' });
  const pendingTimers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = pendingTimers();
  let discoveryInstance;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveryInstance = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async (peer) => {
      if (peer.host === 'winner') return buffer;
      throw new Error('ECONNREFUSED');
    }),
  };

  const resultPromise = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 30 } },
    deps,
  );
  await settle();
  discoveryInstance.emit('peer', { host: 'dead', port: 1 });
  await settle();
  assert.equal(pendingTimers(), before + 2); // the overall budget, and the retry
  discoveryInstance.emit('peer', { host: 'winner', port: 2 });

  await resultPromise;
  assert.equal(pendingTimers(), before);
});

/**
 * Starts a lookup whose peers the test reports by hand. Each attempt is recorded and stays open
 * until the test settles it, or the lookup ends.
 */
async function startLookup(timeoutSeconds) {
  const attempts = [];
  let discovery;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discovery = this;
      }
    },
    fetchMetadataFromPeer: (peer, _infoHash, _peerId, { signal, slot }) =>
      new Promise((resolve, reject) => {
        const end = (settlePromise, value) => {
          slot?.release();
          settlePromise(value);
        };
        signal.addEventListener('abort', () => end(reject, new Error('aborted')), { once: true });
        attempts.push({
          host: peer.host,
          port: peer.port,
          wrong: () => end(reject, new WrongMetadataError('wrong')),
          win: (buffer) => end(resolve, buffer),
          fail: () => end(reject, new Error('ECONNREFUSED')),
        });
        if (signal.aborted) end(reject, new Error('aborted'));
      }),
  };
  const result = resolveByInfoHash(
    { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds } },
    deps,
  );
  const outcome = watch(result);
  await settle();
  const name = (host, source, port = 1) => discovery.emit('peer', { host, port }, source);
  const report = (count, prefix = 'peer', source = undefined) => {
    for (let i = 0; i < count; i++) name(`${prefix}-${i}`, source);
  };
  const hosts = () => attempts.map((attempt) => attempt.host);
  return { attempts, name, report, hosts, outcome, result };
}

test('1,000 peers found at once are connected to 20 at a time, every 500 ms', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(30);
  lookup.report(1_000);
  await settle();
  assert.equal(lookup.attempts.length, 20);
  advance(499);
  await settle();
  assert.equal(lookup.attempts.length, 20);
  advance(1);
  await settle();
  assert.equal(lookup.attempts.length, 40);
  // The first went at once. Of the rest, one source keeps only the last 200.
  assert.deepEqual(
    lookup.hosts(),
    ['peer-0', ...Array.from({ length: 39 }, (_unused, i) => `peer-${800 + i}`)],
    'in the order they came',
  );
  advance(30_000);
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
});

test('places unused while nobody waited do not add up, and are there at once after a pause', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(30);
  lookup.report(20, 'first');
  await settle();
  advance(5_000);
  lookup.report(50, 'later');
  await settle();
  assert.equal(lookup.attempts.length, 40);
  advance(30_000);
  await settle();
});

test('peers still waiting when the lookup ends are never tried, and no timer is left', async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'early.iso' });
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  const lookup = await startLookup(30);
  lookup.report(100);
  await settle();
  lookup.attempts[0].win(buffer);
  await lookup.result;
  const tried = lookup.attempts.length;
  assert.equal(timers(), before);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(lookup.attempts.length, tried);
});

test('a due retry gets every fourth turn, and its delay counts from the failure', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(60);
  const tries = () => lookup.attempts.filter((attempt) => attempt.host === 'flaky-0').length;
  lookup.report(1, 'flaky');
  await settle();
  advance(2_000);
  lookup.attempts[0].fail();
  await settle();
  advance(4_999);
  await settle();
  lookup.report(40, 'new'); // 20 go at once, 20 are left waiting
  await settle();
  assert.equal(tries(), 1);
  advance(1); // the retry is due, and no place is free
  await settle();
  assert.equal(tries(), 1);
  advance(499);
  await settle();
  // The places are free again, 500 ms after the first of them was spent.
  assert.equal(lookup.attempts.length, 41);
  assert.equal(lookup.hosts()[21], 'flaky-0', 'ahead of the 20 new ones still waiting');
  advance(60_000);
  await settle();
});

test('waiting for a slot is not a failure, and an ended lookup leaves no request behind', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  t.after(() => configure({ maxConnections: 1_000 }));
  const lookup = await startLookup(30);
  lookup.report(3);
  await settle();
  assert.equal(lookup.attempts.length, 1);
  advance(10_000);
  await settle();
  lookup.attempts[0].fail();
  await settle();
  assert.deepEqual(
    lookup.attempts.map((attempt) => attempt.host),
    ['peer-0', 'peer-1'],
    'peer-1 got the freed slot at once, with no retry delay',
  );
  advance(30_000);
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
  assert.equal(lookup.attempts.length, 2);

  const next = await startLookup(30);
  next.report(1, 'next');
  await settle();
  assert.equal(next.attempts.length, 1, 'the only slot is free again');
  advance(30_000);
  await settle();
});

test('a slot freed by a lookup that ends does not go to its own waiting peers', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  t.after(() => configure({ maxConnections: 1_000 }));
  const lookup = await startLookup(30);
  lookup.report(1);
  await settle();
  // These start to wait after the first peer is being tried, so the abort reaches that one first.
  lookup.report(2, 'late');
  await settle();
  advance(30_000);
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
  assert.deepEqual(
    lookup.attempts.map((attempt) => attempt.host),
    ['peer-0'],
  );
});

test("a lookup that ends takes no other lookup's connection for its own waiting peers", async (t) => {
  const advance = mockClock(t);
  t.after(() => configure({ maxConnections: 1_000 }));
  const lookup = await startLookup(30);
  lookup.name('peer');
  await settle();
  const share = createConnectionShare();
  const { signal } = new AbortController();
  const held = [];
  for (let i = 0; i < 4; i++) held.push(await takeHost(share, 'full', signal));
  configure({ maxConnections: 4 });
  let ended = 0;
  for (const slot of held)
    slot.lateAfter(0, () => {
      ended += 1;
      slot.release();
    });
  lookup.name('full');
  await settle();
  // Its own connection closes, and four are left, as many as may be open.
  advance(30_000);
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
  for (const slot of held) slot.release();
  assert.equal(ended, 0);
});

test('peers that waited for a full limit do not all start at once when it frees up', async (t) => {
  const advance = mockClock(t);
  t.after(() => configure({ maxConnections: 1_000 }));
  configure({ maxConnections: 200 });
  // Other lookups hold the whole limit, none of them with 10 slots of its own to begin with.
  const others = [];
  for (let lookupNumber = 0; lookupNumber < 20; lookupNumber++) {
    const share = createConnectionShare();
    for (let i = 0; i < 10; i++)
      others.push(takeHost(share, `other-${lookupNumber}-${i}`, new AbortController().signal));
  }
  const held = await Promise.all(others);

  const lookup = await startLookup(60);
  lookup.report(1_000);
  for (let i = 0; i < 20; i++) {
    advance(500);
    await settle();
  }
  assert.equal(lookup.attempts.length, 0);

  for (const slot of held) slot.release();
  await settle();
  assert.equal(lookup.attempts.length, 20);
  advance(499);
  await settle();
  assert.equal(lookup.attempts.length, 20);
  advance(1);
  await settle();
  assert.equal(lookup.attempts.length, 40);
  advance(60_000);
  await settle();
});

test('returns the infohash that was asked for, though the copy of the metadata is re-encoded', async () => {
  // The hash of a torrent whose keys are not sorted, and the sorted copy that arrives for it.
  const original = 'd4:name1:n6:lengthi5e12:piece lengthi1e6:pieces1:xe';
  const infoHash = createHash('sha1').update(original).digest('hex');
  const copy = Buffer.from('d6:lengthi5e4:name1:n12:piece lengthi1e6:pieces1:xe');
  let discovery;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discovery = this;
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => copy),
  };

  const promise = resolveByInfoHash(
    { infoHash, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 5 } },
    deps,
  );
  await new Promise((r) => setImmediate(r));
  discovery.emit('peer', { host: 'peer', port: 1 });

  assert.equal((await promise).infoHash, infoHash);
});

/** Deps whose discovery records what it is given. One peer hands over `metadata`, if there is any. */
function recordingDeps(metadata) {
  const made = [];
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        made.push(args);
      }
      start() {
        if (metadata) this.emit('peer', { host: 'peer', port: 1 });
      }
    },
    fetchMetadataFromPeer: releasingSlot(async () => metadata),
  };
  return { deps, made };
}

/** @param {number} count */
const trParams = (count) => Array.from({ length: count }, (_unused, i) => `&tr=udp://magnet-${i}:1`).join('');

test("the magnet's and the caller's trackers reach discovery and the result, the magnet's marked", async () => {
  const { buffer } = buildMetadataOnlyFixture({ name: 'listed.iso' });
  const { deps, made } = recordingDeps(buffer);
  const magnet = `magnet:?xt=urn:btih:${VALID_HASH}${trParams(120)}`;
  // Anything that can be iterated works, even if only once.
  const trackers = ['udp://caller:1', 'udp://magnet-110:1', 'udp://magnet-0:1'].values();

  const result = await resolveMagnetWith(magnet, { trackers: /** @type {any} */ (trackers), timeoutSeconds: 5 }, deps);

  const magnetOnly = Array.from({ length: 100 }, (_unused, i) => `udp://magnet-${i + 1}:1`);
  const listed = ['udp://magnet-0:1', ...magnetOnly, 'udp://magnet-110:1', 'udp://caller:1'];
  assert.deepEqual(made[0].trackers, listed);
  assert.deepEqual(made[0].magnetTrackers, magnetOnly);
  assert.deepEqual(result.trackers, listed);
});

test("a magnet that names the caller's tracker in another way does not change it", async () => {
  const own = 'http://tracker.example/PassKey/announce';
  for (const copy of [`%C2%A0${own}`, own.toLowerCase()]) {
    const { deps, made } = recordingDeps();
    const magnet = `magnet:?xt=urn:btih:${VALID_HASH}&tr=${copy}`;
    await assert.rejects(
      resolveMagnetWith(magnet, { trackers: [own], timeoutSeconds: 0.01 }, deps),
      TorrentTimeoutError,
    );
    assert.deepEqual(made[0].trackers, [own]);
    assert.deepEqual(made[0].magnetTrackers, []);
  }
});

test("a magnet's dn reaches untrustedName as a string, and is null when there is none", async () => {
  const name = async (/** @type {string} */ params) => {
    const { deps } = recordingDeps();
    const magnet = `magnet:?xt=urn:btih:${VALID_HASH}${params}`;
    const error = await resolveMagnetWith(magnet, { timeoutSeconds: 0.01 }, deps).catch((reason) => reason);
    assert.ok(error instanceof TorrentTimeoutError);
    return error.untrustedName;
  };
  assert.equal(await name('&dn=one&dn=two'), 'one');
  assert.equal(await name('&dn='), '');
  assert.equal(await name(''), null);
});

test('resolveMagnetWith rejects what resolveMagnet rejects', async () => {
  const { deps, made } = recordingDeps();
  for (const input of [5, 'magnet:?', `magnet:?infoHash=${VALID_HASH}`]) {
    await assert.rejects(resolveMagnetWith(/** @type {any} */ (input), {}, deps), TorrentResolveError);
  }
  assert.equal(made.length, 0);
});

test('a bare infohash, which has no trackers of its own, marks none', async () => {
  const { deps, made } = recordingDeps();
  const args = {
    infoHash: VALID_HASH,
    magnetAnnounce: [],
    untrustedName: null,
    opts: { timeoutSeconds: 0.01, trackers: ['udp://caller:1'] },
  };
  await assert.rejects(resolveByInfoHash(args, deps), TorrentTimeoutError);
  assert.deepEqual(made[0].magnetTrackers, []);
});

/**
 * A lookup that hears of all that `name` names while another one holds the only slot, so that they
 * all wait together. Then the slot is freed, and each attempt fails as soon as it has begun. The
 * lookup is over when this returns, so that it holds no slot that a later test needs.
 *
 * @returns {Promise<string[]>} the hosts of the first `count` tried
 */
async function firstTried(t, count, name) {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  t.after(() => configure({ maxConnections: 1_000 }));
  const held = await takeHost(createConnectionShare(), 'held', new AbortController().signal);
  const lookup = await startLookup(30);
  name(lookup);
  held.release();
  for (let i = 0; i < count; i++) {
    await settle();
    lookup.attempts[i].fail();
  }
  const tried = lookup.hosts().slice(0, count);
  advance(30_000);
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
  return tried;
}

test('a source that names 5,000 false peers gets one turn before the next source gets one', async (t) => {
  const tried = await firstTried(t, 2, (lookup) => {
    lookup.report(5_000, 'false', 'a');
    lookup.name('honest', 'b');
  });
  assert.equal(tried[1], 'honest');
});

test('1,000 ports of one host do not get ahead of another host', async (t) => {
  const tried = await firstTried(t, 2, (lookup) => {
    for (let port = 1; port <= 1_000; port++) lookup.name('one', 'a', port);
    lookup.name('other', 'a');
  });
  assert.equal(tried[1], 'other');
});

test('a peer named last by a hostile source and first by another gets one of the first two turns', async (t) => {
  const tried = await firstTried(t, 2, (lookup) => {
    lookup.report(5_000, 'false', 'a');
    lookup.name('honest', 'a');
    lookup.name('honest', 'b');
  });
  assert.ok(tried.includes('honest'), String(tried));
});

test('a good peer is reached within 2 seconds past 5,000 silent ones from another source', async (t) => {
  const advance = mockClock(t);
  const { buffer } = buildMetadataOnlyFixture({ name: 'reached.iso' });
  const lookup = await startLookup(60);
  lookup.report(5_000, 'silent', 'a');
  lookup.name('good', 'b');
  for (let i = 0; i < 4; i++) {
    await settle();
    advance(500);
  }
  await settle();
  const good = lookup.attempts.find((attempt) => attempt.host === 'good');
  assert.ok(good, 'tried');
  good.win(buffer);
  assert.equal((await lookup.result).name, 'reached.iso');
});

test('a peer whose host has no room waits, others pass it, and it goes as soon as there is room', async (t) => {
  const advance = mockClock(t);
  const share = createConnectionShare();
  const held = await Promise.all(
    Array.from({ length: 4 }, () => takeHost(share, 'full', new AbortController().signal)),
  );
  const lookup = await startLookup(30);
  lookup.name('full', 'a');
  lookup.name('free', 'a');
  await settle();
  assert.deepEqual(lookup.hosts(), ['free']);
  held[0].release();
  await settle();
  assert.deepEqual(lookup.hosts(), ['free', 'full']);
  for (const slot of held) slot.release();
  advance(30_000);
  await settle();
});

test('one address named by three sources is tried once', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(30);
  for (const source of ['a', 'b', 'c']) lookup.name('same', source);
  await settle();
  advance(1_000);
  await settle();
  assert.deepEqual(lookup.hosts(), ['same']);
  advance(30_000);
  await settle();
});

test('naming an address again does not get it tried again any sooner or more often', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(60);
  const again = async () => {
    for (const source of ['a', 'b']) lookup.name('x', source);
    await settle();
  };
  await again();
  await again(); // while it is tried
  assert.equal(lookup.attempts.length, 1);
  lookup.attempts[0].fail();
  await settle();
  await again(); // while it waits for its retry
  assert.equal(lookup.attempts.length, 1);
  advance(5_000);
  await settle();
  assert.equal(lookup.attempts.length, 2);
  lookup.attempts[1].wrong();
  await settle();
  await again();
  advance(30_000);
  await settle();
  assert.equal(lookup.attempts.length, 2);
  advance(30_000);
  await settle();
});

test('a flood of false peers from one source does not end the retries of a peer that another named too', async (t) => {
  const advance = mockClock(t);
  const lookup = await startLookup(600);
  lookup.name('good', 'hostile');
  lookup.name('good', 'honest');
  const triedAt = [];
  let seen = 0;
  for (let second = 0; second < 600; second++) {
    if (second % 5 === 0) lookup.report(200, `false-${second}`, 'hostile');
    for (let half = 0; half < 2; half++) {
      await settle();
      for (; seen < lookup.attempts.length; seen++) {
        if (lookup.attempts[seen].host === 'good') triedAt.push(second);
        lookup.attempts[seen].fail();
      }
      await settle();
      advance(500);
    }
  }
  await settle();
  assert.equal(lookup.outcome.state, 'rejected');
  const gaps = triedAt.map((second, i) => second - (triedAt[i - 1] ?? 0));
  // At most a minute's wait, and then its turn.
  assert.ok(Math.max(...gaps) <= 70 && 600 - triedAt.at(-1) <= 70, `tried at ${triedAt}`);
});

test('naming a peer that waits already does not have every lookup looked through for a free slot', async (t) => {
  const advance = mockClock(t);
  const share = createConnectionShare();
  const held = await Promise.all(
    Array.from({ length: 4 }, () => takeHost(share, 'full', new AbortController().signal)),
  );
  const look = t.mock.method(Object.getPrototypeOf(share), 'look');
  const lookup = await startLookup(30);
  lookup.name('full', 'a');
  await settle();
  const before = look.mock.callCount();
  for (let i = 0; i < 10; i++) lookup.name('full', 'a');
  assert.equal(look.mock.callCount(), before);
  lookup.name('full', 'b');
  assert.equal(look.mock.callCount(), before + 1);
  for (const slot of held) slot.release();
  advance(30_000);
  await settle();
});

test('an ending lookup tries nothing that waits and leaves no timer and no request', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  t.after(() => configure({ maxConnections: 1_000 }));
  const timers = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = (run, ms) => {
    const timer = set(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    timers.delete(timer);
    clear(timer);
  };
  try {
    const lookup = await startLookup(30);
    lookup.report(4);
    await settle();
    lookup.attempts[0].fail();
    await settle();
    advance(5_000); // the first is due for its retry
    await settle();
    lookup.attempts[1].fail(); // the second waits for its retry
    await settle();
    assert.equal(lookup.attempts.length, 3); // and the third is being tried, with the fourth waiting
    advance(25_000 - 1);
    await settle();
    lookup.attempts.at(-1).fail();
    await settle();
    const tried = lookup.attempts.length;
    advance(1);
    await settle();
    assert.equal(lookup.outcome.state, 'rejected');
    assert.equal(timers.size, 0);
    advance(120_000);
    await settle();
    assert.equal(lookup.attempts.length, tried);
    assert.deepEqual(countKept(), { waitingShares: 0, hosts: 0, late: 0 });
  } finally {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  }
});

test('ten lookups whose trackers all name the same hosts without room: a reply costs little', async () => {
  const lookups = 10;
  const trackers = Array.from({ length: 100 }, (_, i) => `udp://t${i}.example:1`);
  const discoveries = [];
  let slots = 0;
  const deps = {
    getSharedDht: async () => makeFakeDht(),
    PeerDiscovery: class extends FakePeerDiscovery {
      constructor(args) {
        super(args);
        discoveries.push(this);
      }
    },
    fetchMetadataFromPeer: releasingSlot((_peer, _infoHash, _peerId, { signal }) => {
      slots += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }),
  };
  const ended = Array.from({ length: lookups }, () =>
    resolveByInfoHash(
      { infoHash: VALID_HASH, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 8, trackers } },
      deps,
    ).catch((error) => error),
  );
  await new Promise((r) => setImmediate(r));

  let port = 0;
  const reply = (discovery, tracker) => {
    port += 1;
    for (let i = 0; i < 200; i++) discovery.emit('peer', { host: `10.0.0.${i % 180}`, port }, tracker);
  };
  for (const discovery of discoveries) for (const tracker of trackers) reply(discovery, tracker);
  // Four on each of the 180 hosts.
  for (let i = 0; i < 100 && slots < 720; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(slots, 720);
  await new Promise((r) => setTimeout(r, 600));

  const before = cpuTime();
  for (let i = 0; i < 20; i++) reply(discoveries[i % lookups], trackers[i]);
  const each = (cpuTime() - before) / 20;
  assert.ok(each < 25, `${each} ms`);
  for (const error of await Promise.all(ended)) assert.ok(error instanceof TorrentTimeoutError);
});
