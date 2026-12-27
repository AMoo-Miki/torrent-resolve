/**
 * How the names of peers wait, take turns and are tried again. Every lookup is one that the test
 * answers itself, so nothing is asked of any DNS server.
 */
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { configure } from '../src/configure.js';
import { resetPeerLimits } from '../src/peer-limits.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { lookUpTrackerHost } from '../src/tracker/names.js';
import { TrackerClient } from '../src/tracker/index.js';
import { PeerNames } from '../src/tracker/peer-names.js';
import { resetStrangerNames } from '../src/tracker/stranger-names.js';
import { sendBencoded, startHttpTrackerStub } from './helpers/http-tracker-stub.js';
import { mockClock } from './helpers/mock-clock.js';
import { namingClient, noDns, stubDns, systemNames, until } from './helpers/peer-names.js';

noDns();
afterEach(() => {
  resetPeerLimits();
  configure({ blockedNetworks: [], blockIpv6: false, resolvePeerNames: false });
  noDns();
});

const on = () => configure({ resolvePeerNames: true });
const turn = () => new Promise((resolve) => setImmediate(resolve));
const failure = (/** @type {string} */ code) => Object.assign(new Error(code), { code });
const names = (/** @type {string} */ prefix, /** @type {number} */ count) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}.example`);

/** Resolvers whose questions the test answers. */
function fakeResolvers() {
  /** @type {Array<{type: string, name: string, resolver: number, done: boolean,
   *   answer: (found: string[]) => void, fail: (code: string) => void}>} */
  const asked = [];
  let made = 0;
  let cancels = 0;
  const make = () => {
    made += 1;
    const resolver = made;
    /** @type {Set<(error: Error) => void>} */
    const open = new Set();
    const ask = (/** @type {string} */ type) => (/** @type {string} */ name) =>
      new Promise((resolve, reject) => {
        const question = {
          type,
          name,
          resolver,
          done: false,
          answer: (/** @type {string[]} */ found) => {
            question.done = true;
            open.delete(reject);
            resolve(found);
          },
          fail: (/** @type {string} */ code) => {
            question.done = true;
            open.delete(reject);
            reject(failure(code));
          },
        };
        open.add(reject);
        asked.push(question);
      });
    return {
      resolve4: ask('A'),
      resolve6: ask('AAAA'),
      cancel: () => {
        cancels += 1;
        for (const reject of open) reject(failure('ECANCELLED'));
        open.clear();
      },
    };
  };
  resetStrangerNames(/** @type {any} */ (make));
  return {
    asked,
    names: () => asked.map((question) => question.name),
    open: () => asked.filter((question) => !question.done),
    get made() {
      return made;
    },
    get cancels() {
      return cancels;
    },
  };
}

/** The names of one search, and the peers it was given. */
function search(t) {
  const controller = new AbortController();
  const peers = [];
  const owner = {
    _emitPeer: (peer, url, byCaller) => peers.push({ ...peer, url, byCaller }),
  };
  const waiting = new PeerNames({ owner, signal: controller.signal });
  const end = () => {
    controller.abort();
    waiting.end();
  };
  t.after(end);
  const add = (list, url = 'http://a/announce', port = 1, byCaller = false) => {
    for (const name of list) waiting.add({ name, port }, url, byCaller);
  };
  return { waiting, peers, add, end };
}

test('one hanging name listed by 100 trackers is looked up once at a time, and answers all', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add, peers } = search(t);
  for (let i = 0; i < 100; i += 1) add(['same.example'], `http://t${i}/`);
  await turn();
  assert.equal(dnsFake.asked.length, 1);
  dnsFake.asked[0].answer(['11.0.0.1']);
  await turn();
  assert.equal(peers.length, 100);
  assert.equal(new Set(peers.map(({ url }) => url)).size, 100);
  assert.equal(dnsFake.asked.length, 1);
});

test('the same name and port from one tracker waits once, also while it is looked up', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add, peers, waiting } = search(t);
  add(['one.example', 'one.example']);
  await turn();
  add(['one.example']);
  assert.equal(waiting.waiting.strangers, 0);
  dnsFake.asked[0].answer(['11.0.0.1']);
  await turn();
  assert.equal(peers.length, 1);
});

test('5,000 names answered at once are asked for 50 and then 5 a second, and 50 after an idle hour', async (t) => {
  const advance = mockClock(t);
  on();
  let asked = 0;
  resetStrangerNames(() => ({
    resolve4: async () => {
      asked += 1;
      return ['11.0.0.1'];
    },
    resolve6: async () => [],
    cancel: () => {},
  }));
  const first = search(t);
  for (let i = 0; i < 25; i += 1) first.add(names(`n${i}-`, 200), `http://t${i}/`);
  const run = async () => {
    for (let i = 0; i < 100; i += 1) await turn();
  };
  await run();
  assert.equal(asked, 50);
  for (let second = 1; second <= 10; second += 1) {
    advance(1_000);
    await run();
    assert.equal(asked, 50 + 5 * second, `after ${second} s`);
  }
  first.end();
  advance(60 * 60_000);
  const second = search(t);
  second.add(names('later', 100));
  await run();
  assert.equal(asked, 150);
});

test('a search runs 4 at once and the program 16, and a free place goes to whoever waited longest', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const searches = Array.from({ length: 5 }, () => search(t));
  searches.forEach(({ add }, i) => {
    add(names(`s${i}-`, 10));
  });
  await turn();
  const perSearch = () => searches.map((_, i) => dnsFake.open().filter(({ name }) => name.startsWith(`s${i}-`)).length);
  assert.deepEqual(perSearch(), [4, 4, 4, 4, 0]);
  dnsFake.open()[0].answer(['11.0.0.1']);
  await turn();
  await turn();
  assert.deepEqual(perSearch(), [3, 4, 4, 4, 1]);
});

test("a search with endless names does not keep another's from being looked up in turn", async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const endless = search(t);
  endless.add(names('many', 200));
  const other = search(t);
  other.add(names('few', 3));
  await turn();
  const few = () => dnsFake.names().filter((name) => name.startsWith('few')).length;
  assert.equal(few(), 3);
});

test('a name that hangs is cancelled after 5 seconds, and its resolver serves the next while others go on', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add, peers } = search(t);
  add(['hangs.example']);
  await turn();
  advance(3_000);
  add(names('later', 3));
  await turn();
  advance(1_999);
  assert.equal(dnsFake.cancels, 0);
  advance(1);
  await turn();
  await turn();
  assert.equal(dnsFake.cancels, 1);
  add(['next.example']);
  await turn();
  const next = dnsFake.asked.find(({ name }) => name === 'next.example');
  assert.equal(next?.resolver, dnsFake.asked[0].resolver);
  assert.equal(dnsFake.made, 4);
  for (const question of dnsFake.asked.slice(1)) question.answer(['11.0.0.1']);
  await turn();
  assert.equal(peers.length, 4);
});

test('a resolver older than 30 seconds is replaced', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add } = search(t);
  for (const [i, wait] of [0, 29_999, 1].entries()) {
    advance(wait);
    add([`r${i}.example`]);
    await turn();
    dnsFake.asked[i].answer(['11.0.0.1']);
    await turn();
  }
  assert.deepEqual(
    dnsFake.asked.map(({ resolver }) => resolver),
    [1, 1, 2],
  );
});

test('a failed lookup is tried again after 15 seconds, then twice as long, up to 30 minutes', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add, peers, waiting } = search(t);
  add(['flaky.example']);
  await turn();
  const waits = [15, 30, 60, 120, 240, 480, 960, 1_800, 1_800];
  for (const [i, seconds] of waits.entries()) {
    dnsFake.asked[i].fail('ESERVFAIL');
    await turn();
    assert.equal(waiting.waiting.strangers, i === 0 ? 1 : 2, 'they count as waiting while they rest');
    add(['flaky.example'], 'http://b/', 2);
    advance(seconds * 1_000 - 1);
    await turn();
    assert.equal(dnsFake.asked.length, i + 1, `not before ${seconds} s`);
    advance(1);
    await turn();
    assert.equal(dnsFake.asked.length, i + 2, `after ${seconds} s`);
  }
  dnsFake.asked.at(-1).answer(['11.0.0.1']);
  await turn();
  assert.deepEqual(peers.map(({ url }) => url).sort(), ['http://a/announce', 'http://b/']);
});

test('ENOTFOUND is not asked again until a tracker names it again, and nor is a name with no address', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add, waiting, peers } = search(t);
  add(['gone.example', 'empty.example']);
  await turn();
  dnsFake.asked[0].fail('ENOTFOUND');
  dnsFake.asked[1].fail('ENODATA');
  await turn();
  assert.equal(dnsFake.asked[2].type, 'AAAA');
  dnsFake.asked[2].fail('ENODATA');
  await turn();
  advance(60 * 60_000);
  await turn();
  assert.equal(dnsFake.asked.length, 3);
  assert.deepEqual([waiting.waiting.strangers, peers.length], [0, 0]);
  add(['gone.example']);
  await turn();
  assert.equal(dnsFake.asked.length, 4);
});

test('a failure of AAAA rests the name too', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add } = search(t);
  add(['six.example']);
  await turn();
  dnsFake.asked[0].fail('ENODATA');
  await turn();
  dnsFake.asked[1].fail('ETIMEOUT');
  await turn();
  advance(15_000);
  await turn();
  assert.deepEqual(
    dnsFake.asked.map(({ type }) => type),
    ['A', 'AAAA', 'A'],
  );
});

test('of 20,000 names from 100 trackers 5,000 wait, and a tracker that named 20 keeps all', (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add, waiting } = search(t);
  add(names('short', 20), 'http://short/');
  for (let i = 0; i < 100; i += 1) add(names(`t${i}-`, 200), `http://t${i}/`);
  // Those being looked up wait no longer.
  assert.equal(waiting.waiting.strangers, 5_000);
  const kept = dnsFake.names();
  for (let taken = waiting.takeStrangerName(); taken; taken = waiting.takeStrangerName()) kept.push(taken.name);
  assert.equal(kept.filter((name) => name.startsWith('short')).length, 20);
});

test('a line holds 200, or maxPeersPerReply if that is more, and drops its oldest', (t) => {
  on();
  fakeResolvers();
  const few = search(t);
  // Four are taken at once, and wait no longer.
  few.add(names('a', 300));
  assert.equal(few.waiting.waiting.strangers, 200);
  configure({ maxPeersPerReply: 250 });
  const more = search(t);
  more.add(names('b', 300));
  assert.equal(more.waiting.waiting.strangers, 250);
});

test('the next name comes from the line with the fewest lookups running', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add } = search(t);
  add(names('hang', 200), 'http://hangs/');
  add(names('good', 5), 'http://good/');
  await turn();
  assert.equal(dnsFake.open().length, 4);
  dnsFake.open()[0].answer(['11.0.0.1']);
  await turn();
  await turn();
  assert.equal(dnsFake.asked[4].name, 'good0.example');
});

test('lines with equally many lookups running take turns', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add } = search(t);
  // With one place left, each name is looked up only after the last has its answer.
  add(names('hang', 3), 'http://hangs/');
  add(['first.example'], 'http://first/');
  for (const line of ['a', 'b', 'c']) add(names(line, 3), `http://${line}/`);
  await turn();
  for (let i = 3; i < 13; i += 1) {
    dnsFake.asked[i].answer(['11.0.0.1']);
    await turn();
  }
  const order = dnsFake.names().slice(4);
  assert.deepEqual(
    order,
    ['a0', 'b0', 'c0', 'a1', 'b1', 'c1', 'a2', 'b2', 'c2'].map((name) => `${name}.example`),
  );
});

test("a caller's name whose lookup fails is tried again after 15 seconds, and found", async (t) => {
  const advance = mockClock(t);
  on();
  const looked = [];
  t.mock.method(dns, 'lookup', async (/** @type {string} */ name) => {
    looked.push(name);
    if (looked.length === 1) throw failure('EAI_AGAIN');
    return [{ address: '10.0.0.5', family: 4 }];
  });
  const { add, peers } = search(t);
  add(['flaky-peer'], 'http://local/', 1, true);
  await turn();
  advance(14_999);
  await turn();
  assert.equal(looked.length, 1);
  advance(1);
  await turn();
  assert.deepEqual(looked, ['flaky-peer', 'flaky-peer']);
  assert.deepEqual(peers, [{ host: '10.0.0.5', port: 1, url: 'http://local/', byCaller: true }]);
});

test("a search that ends takes its caller's names out of the system's line, and another's go on", async (t) => {
  on();
  const looked = [];
  const answers = [];
  t.mock.method(dns, 'lookup', (/** @type {string} */ name) => {
    looked.push(name);
    return new Promise((resolve) => answers.push(() => resolve([{ address: '10.0.0.5', family: 4 }])));
  });
  const [runs, ends, waits] = [search(t), search(t), search(t)];
  runs.add(['runs'], 'http://local/', 1, true);
  ends.add(['ends', 'ends-too'], 'http://local/', 1, true);
  waits.add(['waits'], 'http://local/', 1, true);
  assert.deepEqual(looked, ['runs']);
  ends.end();
  for (let i = 0; i < 2; i += 1) {
    answers[i]();
    await turn();
  }
  assert.deepEqual(looked, ['runs', 'waits']);
  assert.deepEqual(
    [runs, ends, waits].map(({ peers }) => peers.length),
    [1, 0, 1],
  );
});

for (const [again, expected] of /** @type {const} */ ([
  [['b'], ['b']],
  [
    ['b', 'a'],
    ['a', 'b'],
  ],
])) {
  test(`after the setting went off and on, a name is used for those that name it again: ${again}`, async (t) => {
    on();
    const dnsFake = fakeResolvers();
    const { add, peers } = search(t);
    // All places are taken, so the name still waits when the setting changes.
    add(names('hang', 4), 'http://hangs/');
    for (const line of ['b', 'a']) add(['same.example'], line);
    configure({ resolvePeerNames: false });
    configure({ resolvePeerNames: true });
    for (const line of again) add(['same.example'], line);
    for (const question of dnsFake.open()) question.answer(['11.0.0.1']);
    await turn();
    assert.equal(dnsFake.asked.at(-1).name, 'same.example');
    dnsFake.asked.at(-1).answer(['11.0.0.2']);
    await turn();
    assert.deepEqual(peers.map(({ url }) => url).sort(), expected);
  });
}

test('when the search ends, lookups are cancelled, timers cleared and nothing is taken', async (t) => {
  const advance = mockClock(t);
  on();
  const dnsFake = fakeResolvers();
  const { add, end, peers, waiting } = search(t);
  add(['rests.example']);
  await turn();
  dnsFake.asked[0].fail('ESERVFAIL');
  await turn();
  add(names('n', 10));
  await turn();
  end();
  await turn();
  assert.equal(dnsFake.cancels, 4);
  add(['late.example']);
  advance(60 * 60_000);
  await turn();
  assert.equal(dnsFake.asked.length, 5);
  assert.deepEqual([waiting.waiting.strangers, peers.length], [0, 0]);
});

for (const [name, change] of /** @type {const} */ ([
  ['switched off', () => configure({ resolvePeerNames: false })],
  [
    'switched off and on again',
    () => {
      configure({ resolvePeerNames: false });
      configure({ resolvePeerNames: true });
    },
  ],
])) {
  test(`the setting ${name} while names wait: no further lookup, and the running ones give no peer`, async (t) => {
    on();
    const dnsFake = fakeResolvers();
    const { add, peers, waiting } = search(t);
    add(names('n', 10));
    await turn();
    change();
    for (const question of dnsFake.open()) question.answer(['11.0.0.1']);
    await turn();
    await turn();
    assert.equal(dnsFake.asked.length, 4);
    assert.deepEqual([waiting.waiting.strangers, peers.length], [0, 0]);
  });
}

test('the setting switched off after an empty A answer asks no AAAA', async (t) => {
  on();
  const dnsFake = fakeResolvers();
  const { add } = search(t);
  add(['six.example']);
  await turn();
  configure({ resolvePeerNames: false });
  dnsFake.asked[0].fail('ENODATA');
  await turn();
  assert.equal(dnsFake.asked.length, 1);
});

test("the setting switched off takes a caller's name that waits for the system out of the line", async (t) => {
  on();
  const looked = systemNames(t, {});
  const first = search(t);
  first.add(['held1'], 'http://local/', 1, true);
  const second = search(t);
  second.add(['held2'], 'http://local/', 1, true);
  assert.deepEqual(looked, ['held1'], "one at a time for the callers' names");
  configure({ resolvePeerNames: false });
  await turn();
  t.mock.reset();
  const after = systemNames(t, { held1: ['11.0.0.1'] });
  // A timer that keeps the process alive, which that of `AbortSignal.timeout` does not.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(lookUpTrackerHost('held2.other', { owner: {}, signal: controller.signal }));
  assert.equal(after.includes('held2'), false);
});

test('a call made after the setting changed searches for itself', async (t) => {
  let started = 0;
  const dht = { address: () => ({ port: 12345 }) };
  const deps = {
    getSharedDht: async () => dht,
    PeerDiscovery: class extends EventEmitter {
      start() {
        started += 1;
      }
      destroy() {}
    },
    fetchMetadataFromPeer: () => new Promise(() => {}),
  };
  const controller = new AbortController();
  const calls = [];
  t.after(async () => {
    controller.abort();
    await Promise.allSettled(calls);
  });
  const call = async () => {
    const args = { infoHash: 'e'.repeat(40), magnetAnnounce: [], untrustedName: null };
    const promise = resolveByInfoHash({ ...args, opts: { signal: controller.signal } }, deps);
    promise.catch(() => {});
    calls.push(promise);
    await turn();
    return started;
  };
  assert.equal(await call(), 1);
  configure({ resolvePeerNames: false });
  assert.equal(await call(), 1, 'the value it had');
  on();
  assert.equal(await call(), 2);
  configure({ resolvePeerNames: false });
  on();
  assert.equal(await call(), 3);
});

test("1,000 strangers' names that hang hold up neither trackers' names nor the system's lookup", async (t) => {
  on();
  const stub = await stubDns(t, () => 'hang');
  const mocked = t.mock.method(dns, 'lookup');
  const { add } = search(t);
  for (let i = 0; i < 5; i += 1) add(names(`h${i}-`, 200), `http://t${i}/`);
  await until(() => stub.asked.length === 4, 'the questions');
  let startedAt = performance.now();
  await dns.lookup('localhost');
  assert.ok(performance.now() - startedAt < 1_000, 'the system lookup');
  assert.equal(mocked.mock.callCount(), 1, "no stranger's name went to the system");
  t.mock.reset();
  systemNames(t, { 'tracker-one.example': ['11.0.0.1'], 'tracker-two.example': ['11.0.0.2'] });
  startedAt = performance.now();
  await lookUpTrackerHost('tracker-one.example', { owner: {}, first: true });
  await lookUpTrackerHost('tracker-two.example', { owner: {} });
  assert.ok(performance.now() - startedAt < 500);
});

async function localTracker(t, peers) {
  const stub = await startHttpTrackerStub((_request, response) => sendBencoded(response, { interval: 900, peers }));
  t.after(() => stub.close());
  return stub.url;
}

test("a caller's local peer is tried without waiting for the hanging names of 50 magnet trackers", async (t) => {
  on();
  systemNames(t, { caller1: ['127.0.0.1'] });
  const magnets = Array.from({ length: 50 }, (_, i) => `http://hanging${i}.example/announce`);
  const local = await localTracker(t, [{ ip: 'caller1', port: 7 }]);
  const client = new TrackerClient({
    infoHash: 'a'.repeat(40),
    peerId: Buffer.alloc(20),
    announce: [...magnets, local],
    magnetTrackers: magnets,
    port: 6881,
  });
  t.after(() => client.destroy());
  const peers = [];
  client.on('peer', (peer) => peers.push(peer));
  client.on('warning', () => {});
  client.start();
  await until(() => peers.length === 1, 'the peer', 1_000);
  // Before the hanging lookups are failed, so that no name in line takes their places.
  client.destroy();
});

test("peers of two searches that hang hold up no tracker's name", async (t) => {
  on();
  const table = { 'a.tracker': ['11.0.0.1'], 'b.tracker': ['11.0.0.2'], 'c.tracker': ['11.0.0.3'] };
  const looked = systemNames(t, table);
  const searches = [search(t), search(t)];
  searches.forEach(({ add }, i) => {
    add(names(`stuck${i}-`, 20), 'http://local/', 1, true);
  });
  assert.equal(looked.length, 1);
  const startedAt = performance.now();
  await Promise.all(
    Object.keys(table).map((name, i) => lookUpTrackerHost(name, { owner: searches[i % 2], first: i < 2 })),
  );
  assert.ok(performance.now() - startedAt < 500);
});

test('a name that hangs is given up after 5 seconds with a real resolver', async (t) => {
  on();
  const stub = await stubDns(t, () => 'hang');
  const { client, name } = namingClient(t);
  const startedAt = performance.now();
  await name(names('h', 5));
  await until(() => stub.asked.some((question) => question.includes('h4.')), 'a free place', 7_000);
  const ms = performance.now() - startedAt;
  assert.ok(ms >= 4_900 && ms < 6_000, `${ms}`);
  client.destroy();
});

test('one tracker names 200 that hang and answers first, and the 5 good ones of another are found in 7 s', async (t) => {
  on();
  await stubDns(t, (question) => (question.startsWith('good') ? ['11.0.0.1'] : 'hang'));
  const { name, peers } = namingClient(t);
  await name(names('hang', 200), { url: 'http://hangs/' });
  await sleep(20);
  await name(names('good', 5), { url: 'http://good/' });
  await until(() => peers.length === 5, 'the good ones', 7_000);
});

test('ENODATA from a real resolver has AAAA asked, and ESERVFAIL the name tried again', async (t) => {
  on();
  let fails = true;
  const stub = await stubDns(t, (question, type) => {
    if (question === 'flaky.example') {
      if (!fails) return ['11.0.0.2'];
      return 'SERVFAIL';
    }
    if (question === 'gone.example') return 'ENOTFOUND';
    return type === 'A' ? 'ENODATA' : ['2a00:1450::2'];
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { name, hosts } = namingClient(t);
  await name(['flaky.example', 'gone.example', 'six.example']);
  const seen = async (done) => {
    for (const end = Date.now() + 5_000; !done(); ) {
      assert.ok(Date.now() < end, `${stub.asked}`);
      await turn();
    }
  };
  await seen(() => hosts().length === 1);
  await seen(() => stub.asked.includes('A flaky.example') && stub.asked.includes('A gone.example'));
  for (let i = 0; i < 2_000; i += 1) await turn();
  fails = false;
  const before = stub.asked.length;
  t.mock.timers.tick(15_000);
  await seen(() => hosts().length === 2);
  assert.deepEqual(stub.asked.slice(before), ['A flaky.example']);
  assert.deepEqual(hosts().sort(), ['11.0.0.2', '2a00:1450:0:0:0:0:0:2']);
});

test('a failed name whose first entry is dropped for the total as it goes back still has its others tried', async (t) => {
  const advance = mockClock(t);
  on();
  fakeResolvers();
  // Every place is taken, so that the test takes the names of the search itself.
  for (let i = 0; i < 4; i += 1) search(t).add(names(`busy${i}-`, 4));
  const { add, waiting } = search(t);
  add(['y.example'], 'http://a/');
  add(['x.example'], 'http://a/');
  add(['x.example'], 'http://b/');
  assert.equal(waiting.takeStrangerName()?.name, 'y.example');
  const x = waiting.takeStrangerName();
  assert.equal(x?.name, 'x.example');
  for (let i = 0; i < 5_000; i += 1) add([`f${i}.example`], `http://f${i}/`);
  x.finish(undefined);
  advance(15_000);
  const later = [];
  for (let taken = waiting.takeStrangerName(); taken; taken = waiting.takeStrangerName()) later.push(taken.name);
  assert.ok(later.includes('x.example'));
});
