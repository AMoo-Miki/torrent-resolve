import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { configure } from '../src/configure.js';
import { countKept } from '../src/connections.js';
import { TorrentResolveError, TorrentTimeoutError } from '../src/errors.js';
import { USER_AGENT } from '../src/client-identity.js';
import { PeerQueue } from '../src/peer-queue.js';
import { buildMetadataOnlyFixture } from './helpers/fixtures.js';
import { cpuTime } from './helpers/cpu-time.js';
import { settle, watch } from './helpers/fake-socket.js';

const HASH = 'a'.repeat(40);
const TRACKER = 'udp://caller.example:1';
const { buffer } = buildMetadataOnlyFixture({ name: 'shared.iso', length: 4096 });

/**
 * Fake collaborators, with one DHT for all calls that use them. Each attempt on a peer stays open
 * until the test ends it, or the search does.
 */
function fakes({ onStart } = {}) {
  const discoveries = [];
  const attempts = [];
  const dht = { address: () => ({ port: 12345 }) };
  const deps = {
    getSharedDht: async () => dht,
    PeerDiscovery: class extends EventEmitter {
      destroyed = false;
      constructor(args) {
        super();
        this.args = args;
        discoveries.push(this);
      }
      start() {
        onStart?.(this);
      }
      destroy() {
        this.destroyed = true;
      }
    },
    fetchMetadataFromPeer: (peer, _infoHash, _peerId, { signal, slot }) =>
      new Promise((resolve, reject) => {
        const end = (settlePromise, value) => {
          slot.release();
          settlePromise(value);
        };
        signal.addEventListener('abort', () => end(reject, new Error('aborted')), { once: true });
        attempts.push({
          host: peer.host,
          win: (metadata = buffer) => end(resolve, metadata),
          fail: () => end(reject, new Error('ECONNREFUSED')),
        });
      }),
  };
  const name = (host, at = 0, port = 1) => discoveries[at].emit('peer', { host, port }, TRACKER);
  return { deps, dht, discoveries, attempts, name };
}

/** Every call that was made, so that a test that fails leaves none running. */
const made = [];
afterEach(() => {
  for (const each of made.splice(0)) each.cancel();
});

function call(deps, { infoHash = HASH, magnetAnnounce = [], untrustedName = null, ...opts } = {}) {
  const controller = new AbortController();
  const promise = resolveByInfoHash(
    { infoHash, magnetAnnounce, untrustedName, opts: { signal: controller.signal, ...opts } },
    deps,
  );
  const started = { promise, outcome: watch(promise), cancel: (reason) => controller.abort(reason) };
  made.push(started);
  return started;
}

/** Cancels what is still waiting, so that no lookup outlives its test. */
async function cancelAll(...calls) {
  for (const each of calls) each.cancel();
  await Promise.allSettled(calls.map((each) => each.promise));
}

/** Timers, the wall clock and the monotonic clock, all moved by hand. */
function clock(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => now);
  return async (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
    await settle();
  };
}

const nothingKept = () => {
  const { waitingShares, hosts } = countKept();
  assert.deepEqual({ waitingShares, hosts }, { waitingShares: 0, hosts: 0 });
};

test('ten equal calls: one discovery, one peer tried once, ten results that are each their own', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const calls = Array.from({ length: 10 }, () => call(deps, { trackers: [TRACKER] }));
  await settle();
  assert.equal(discoveries.length, 1);
  name('peer');
  await settle();
  assert.equal(attempts.length, 1);
  attempts[0].win();
  const results = await Promise.all(calls.map((each) => each.promise));
  for (const result of results) assert.deepEqual(result, results[0]);

  const untouched = structuredClone(results[1]);
  results[0].files[0].path = 'changed';
  results[0].files.push(results[0].files[0]);
  results[0].trackers.push('udp://changed:1');
  for (const result of results.slice(1)) assert.deepEqual(result, untouched);
});

for (const [what, first, second] of [
  ['the infohash', {}, { infoHash: 'b'.repeat(40) }],
  ['the trackers', { trackers: [TRACKER] }, { trackers: ['udp://other.example:1'] }],
  [
    'the order of the trackers',
    { trackers: [TRACKER, 'udp://b.example:1'] },
    { trackers: ['udp://b.example:1', TRACKER] },
  ],
  ['who named the trackers', { trackers: [TRACKER] }, { magnetAnnounce: [TRACKER] }],
  ['userAgent', {}, { userAgent: 'other/1' }],
  ['userAgent that is no string', { userAgent: null }, { userAgent: null }],
]) {
  test(`calls that differ in ${what} search apart`, async () => {
    const { deps, discoveries } = fakes();
    const calls = [call(deps, first), call(deps, second)];
    await settle();
    assert.equal(discoveries.length, 2);
    await cancelAll(...calls);
  });
}

test('trackers given as objects are told apart by what they are read as', async () => {
  const { deps, discoveries } = fakes();
  const tracker = (url) => ({ toString: () => url });
  const calls = [
    call(deps, { trackers: [tracker('udp://a.example:1')] }),
    call(deps, { trackers: [tracker('udp://b.example:1')] }),
  ];
  await settle();
  assert.equal(discoveries.length, 2);
  await cancelAll(...calls);
});

test('calls on different DHT instances search apart', async () => {
  const { deps, discoveries } = fakes();
  deps.getSharedDht = async () => ({ address: () => ({ port: 1 }) });
  const calls = [call(deps), call(deps)];
  await settle();
  assert.equal(discoveries.length, 2);
  await cancelAll(...calls);
});

test('a userAgent that is not given shares with the default one', async () => {
  const { deps, discoveries } = fakes();
  const calls = [call(deps), call(deps, { userAgent: USER_AGENT })];
  await settle();
  assert.equal(discoveries.length, 1);
  await cancelAll(...calls);
});

test('a call made after the rules on addresses were set does not join a search from before', async (t) => {
  t.after(() => configure({ maxConnections: 1_000, blockIpv6: false }));
  const { deps, discoveries, attempts, name } = fakes();
  configure({ maxConnections: 1 });
  const first = call(deps);
  await settle();
  // One is tried, and the other waits, named under the old rules.
  name('2001:db8:1::1');
  name('2001:db8:2::1');
  await settle();
  configure({ blockIpv6: true });
  const second = call(deps);
  await settle();
  assert.equal(discoveries.length, 2);
  assert.equal(attempts.length, 1);

  configure({ maxConnections: 2 });
  const third = call(deps);
  await settle();
  assert.equal(discoveries.length, 2, 'the limit on connections is no rule on addresses');

  await cancelAll(first);
  assert.equal(discoveries[0].destroyed, true);
  assert.equal(discoveries[1].destroyed, false);
  await cancelAll(second, third);
  nothingKept();
});

test('one call times out with its own name and time, and the others get the result', async (t) => {
  const advance = clock(t);
  const { deps, discoveries, attempts, name } = fakes();
  const first = call(deps, { untrustedName: 'first', timeoutSeconds: 100 });
  await settle();
  await advance(3_000);
  const second = call(deps, { untrustedName: 'second', timeoutSeconds: 2 });
  const third = call(deps);
  await settle();
  await advance(2_000);
  assert.equal(second.outcome.state, 'rejected');
  assert.ok(second.outcome.value instanceof TorrentTimeoutError);
  assert.equal(second.outcome.value.untrustedName, 'second');
  assert.equal(second.outcome.value.elapsedMs, 2_000);
  assert.equal(discoveries.length, 1);
  assert.equal(discoveries[0].destroyed, false);
  name('peer');
  await settle();
  attempts[0].win();
  assert.equal((await first.promise).name, 'shared.iso');
  assert.equal((await third.promise).name, 'shared.iso');
});

test('one call is cancelled with its reason, and the others get the result', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const calls = [call(deps), call(deps), call(deps)];
  await settle();
  const reason = new Error('no longer wanted');
  calls[1].cancel(reason);
  await settle();
  assert.equal(calls[1].outcome.value, reason);
  assert.equal(discoveries[0].destroyed, false);
  name('peer');
  await settle();
  attempts[0].win();
  assert.equal((await calls[0].promise).name, 'shared.iso');
  assert.equal((await calls[2].promise).name, 'shared.iso');
});

test('the last call to leave tears the search down before the event loop turns', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const calls = [call(deps), call(deps)];
  await settle();
  name('peer');
  await settle();
  attempts[0].fail();
  await settle();
  name('other');
  await settle();
  assert.equal(countKept().hosts, 1);
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const before = timers();
  calls[0].cancel();
  assert.equal(discoveries[0].destroyed, false);
  calls[1].cancel();
  assert.equal(discoveries[0].destroyed, true);
  nothingKept();
  assert.equal(timers(), before - 3, 'two budgets and a retry');
  await cancelAll(...calls);
});

test('a call right after the last has left starts a new search', async () => {
  const { deps, discoveries } = fakes();
  const first = call(deps);
  await settle();
  first.cancel();
  const second = call(deps);
  await settle();
  assert.equal(discoveries.length, 2);
  await cancelAll(second);
});

test('a call right after a result starts a new search', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const first = call(deps);
  await settle();
  name('peer');
  await settle();
  let second;
  const chained = first.promise.then(() => {
    second = call(deps);
  });
  attempts[0].win();
  await chained;
  await settle();
  assert.equal(discoveries.length, 2);
  await cancelAll(second);
});

test('a search is joined for 60 seconds, and then a new one is the one to join', async (t) => {
  const advance = clock(t);
  const { deps, discoveries, name } = fakes();
  const first = call(deps);
  await settle();
  name('peer');
  await advance(59_000);
  const second = call(deps);
  await settle();
  assert.equal(discoveries.length, 1);
  await advance(1_000);
  const third = call(deps);
  await settle();
  assert.equal(discoveries.length, 2);
  const fourth = call(deps);
  await settle();
  assert.equal(discoveries.length, 2);

  await cancelAll(first);
  assert.equal(discoveries[0].destroyed, false);
  await cancelAll(second);
  assert.equal(discoveries[0].destroyed, true);
  assert.equal(discoveries[1].destroyed, false);
  const fifth = call(deps);
  await settle();
  assert.equal(discoveries.length, 2);
  await cancelAll(third, fourth, fifth);
  assert.equal(discoveries[1].destroyed, true);
});

for (const [seconds, named, searches] of [
  [14, false, 1],
  [15, false, 2],
  [15, true, 1],
]) {
  test(`a call at ${seconds} seconds, ${named ? 'with a' : 'with no'} peer named, makes ${searches} search(es)`, async (t) => {
    const advance = clock(t);
    const { deps, discoveries, name } = fakes();
    const first = call(deps);
    await settle();
    if (named) name('peer');
    await advance(seconds * 1000);
    const second = call(deps);
    await settle();
    assert.equal(discoveries.length, searches);
    await cancelAll(first, second);
  });
}

test('a search that was given up as too old is not joined again when it hears of a peer', async (t) => {
  const advance = clock(t);
  const { deps, discoveries, name } = fakes();
  const first = call(deps);
  await settle();
  await advance(15_000);
  const second = call(deps);
  await settle();
  name('peer', 0);
  await cancelAll(second);
  const third = call(deps);
  await settle();
  assert.equal(discoveries.length, 3);
  await cancelAll(first, third);
});

/** One peer that has just failed for the `failures`th time. */
async function restingPeer(t, failures) {
  const advance = clock(t);
  const search = fakes();
  const first = call(search.deps);
  await settle();
  search.name('peer');
  await settle();
  search.attempts[0].fail();
  await settle();
  for (let done = 1; done < failures; done++) {
    await advance(5_000 * 2 ** (done - 1));
    search.attempts[done].fail();
    await settle();
  }
  return { ...search, advance, first };
}

test('a call that joins has a peer tried at once that has rested for 5 seconds, its failures counted', async (t) => {
  const { deps, attempts, advance, first } = await restingPeer(t, 4);
  await advance(10_000);
  assert.equal(attempts.length, 4);
  const second = call(deps);
  await settle();
  assert.equal(attempts.length, 5);
  attempts[4].fail();
  await settle();
  await advance(59_999);
  assert.equal(attempts.length, 5);
  await advance(1);
  assert.equal(attempts.length, 6);
  await cancelAll(first, second);
});

test('a call that joins has a peer tried 5 seconds after it failed, once', async (t) => {
  const { deps, attempts, advance, first } = await restingPeer(t, 2);
  await advance(2_000);
  const second = call(deps);
  const third = call(deps);
  await settle();
  await advance(2_999);
  assert.equal(attempts.length, 2);
  await advance(1);
  assert.equal(attempts.length, 3);
  await advance(30_000);
  assert.equal(attempts.length, 3, 'the retry that was set before is gone');
  await cancelAll(first, second, third);
});

test('a call that joins does not have a peer that is being tried tried twice', async (t) => {
  const { deps, attempts, advance, first } = await restingPeer(t, 1);
  await advance(5_000);
  assert.equal(attempts.length, 2);
  const second = call(deps);
  await settle();
  await advance(10_000);
  assert.equal(attempts.length, 2);
  await cancelAll(first, second);
});

test('a call that joins late keeps the search and its peers when the first one leaves', async (t) => {
  const advance = clock(t);
  const { deps, discoveries, attempts, name } = fakes();
  const first = call(deps);
  await settle();
  name('peer');
  await advance(30_000);
  const second = call(deps);
  await settle();
  await cancelAll(first);
  assert.equal(discoveries.length, 1);
  assert.equal(discoveries[0].destroyed, false);
  assert.equal(attempts.length, 1);
  attempts[0].win();
  assert.equal((await second.promise).name, 'shared.iso');
});

test('a discovery that throws as it starts rejects every call and leaves nothing', async () => {
  let broken = true;
  const { deps, discoveries, attempts, name } = fakes({
    onStart: (discovery) => {
      if (!broken) return;
      discovery.emit('peer', { host: 'early', port: 1 });
      throw new Error('cannot start');
    },
  });
  const calls = [call(deps), call(deps), call(deps)];
  for (const each of calls) await assert.rejects(each.promise, /cannot start/);
  assert.equal(discoveries.length, 3);
  assert.ok(discoveries.every((discovery) => discovery.destroyed));
  assert.equal(attempts.length, 0);
  nothingKept();

  broken = false;
  const next = call(deps);
  await settle();
  name('peer', 3);
  await settle();
  attempts[0].win();
  assert.equal((await next.promise).name, 'shared.iso');
});

test('a DHT that fails to start rejects the calls that wait for it, and the next works', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const working = deps.getSharedDht;
  deps.getSharedDht = async () => {
    throw new Error('no DHT');
  };
  const calls = [call(deps), call(deps)];
  for (const each of calls) await assert.rejects(each.promise, /no DHT/);
  assert.equal(discoveries.length, 0);
  deps.getSharedDht = working;
  const next = call(deps);
  await settle();
  assert.equal(discoveries.length, 1);
  // Ended by a result, so that this holds without a signal too.
  name('peer');
  await settle();
  attempts[0].win();
  assert.equal((await next.promise).name, 'shared.iso');
});

test('metadata that is no torrent gives each call an error of its own', async () => {
  const { deps, discoveries, attempts, name } = fakes();
  const calls = [call(deps), call(deps)];
  await settle();
  name('peer');
  await settle();
  attempts[0].win(Buffer.from('d5:fileslee'));
  await Promise.allSettled(calls.map((each) => each.promise));
  const [one, other] = calls.map((each) => each.outcome.value);
  assert.ok(one instanceof TorrentResolveError && other instanceof TorrentResolveError);
  assert.notEqual(one, other);
  assert.match(one.cause.message, /info\.name/);
  assert.equal(discoveries.length, 1);
});

test('1,000 equal calls share a search, parse the metadata once and cost little', async (t) => {
  const { deps, discoveries, attempts, name } = fakes();
  const decode = t.mock.method(TextDecoder.prototype, 'decode');
  const before = cpuTime();
  const calls = Array.from({ length: 1_000 }, () => call(deps, { trackers: [TRACKER] }));
  await settle();
  assert.equal(discoveries.length, 1);
  name('peer');
  await settle();
  attempts[0].win();
  await Promise.all(calls.map((each) => each.promise));
  const spent = cpuTime() - before;
  // The torrent has one name and one file, so a parse decodes one text.
  assert.equal(decode.mock.callCount(), 1);
  assert.ok(spent < 1_000, `${spent} ms`);
});

/** A lookup that waits: it has four peers on one host, and a fifth there that has to wait. */
async function waitingForFullHost(deps, name) {
  const lookup = call(deps);
  await settle();
  for (let port = 1; port <= 5; port++) {
    name('full', 0, port);
    await settle();
  }
  return lookup;
}

for (const host of ['2001:db8:1::1', 'Peer.Example']) {
  test(`while a peer waits for a full host, ${host} is tried at once, and again when due`, async (t) => {
    const advance = clock(t);
    const { deps, attempts, name } = fakes();
    const lookup = await waitingForFullHost(deps, name);
    assert.equal(attempts.length, 4);
    name(host);
    await settle();
    assert.equal(attempts.length, 5);
    attempts[4].fail();
    await settle();
    await advance(5_000);
    assert.deepEqual(
      attempts.slice(4).map((attempt) => attempt.host),
      [host, host],
    );
    await cancelAll(lookup);
  });
}

test('while a peer waits for a full host, a call that joins has one that rests tried at once', async (t) => {
  const advance = clock(t);
  const { deps, attempts, name } = fakes();
  const first = await waitingForFullHost(deps, name);
  name('resting');
  await settle();
  attempts[4].fail();
  await settle();
  await advance(5_000);
  attempts[5].fail();
  await settle();
  await advance(6_000);
  assert.equal(attempts.length, 6);
  const second = call(deps);
  await settle();
  assert.equal(attempts.length, 7);
  assert.equal(attempts[6].host, 'resting');
  await cancelAll(first, second);
});

test('another peer on a full host does not have the queue searched', async (t) => {
  const { deps, attempts, name } = fakes();
  const lookup = await waitingForFullHost(deps, name);
  const next = t.mock.method(PeerQueue.prototype, 'next');
  for (let port = 6; port <= 50; port++) name('full', 0, port);
  await settle();
  assert.equal(next.mock.callCount(), 0);
  assert.equal(attempts.length, 4);
  await cancelAll(lookup);
});
