/** When a tracker is asked again, and what looking up its name holds back. */
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import bencode from 'bencode';
import { announceHttp } from '../src/tracker/http-tracker.js';
import { TrackerClient } from '../src/tracker/index.js';
import { announceUdp } from '../src/tracker/udp-tracker.js';
import { mockRequests } from './helpers/fake-requests.js';
import { startHttpTrackerStub, sendBencoded } from './helpers/http-tracker-stub.js';
import { PUBLIC } from './helpers/public-udp.js';
import { mockClock } from './helpers/mock-clock.js';
import { buildAnnounceResponse, buildConnectResponse, startUdpTrackerStub } from './helpers/udp-tracker-stub.js';

const INFO_HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
const PEER_ID = Buffer.from('-qB5230-000000000001', 'ascii');
const ANNOUNCE = { infoHash: Buffer.alloc(20, 1), peerId: PEER_ID, port: 6881, byCaller: true };
const HTTP_URL = 'http://127.0.0.1:2/announce';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** @param {object} reply @param {{status?: number, headers?: Record<string, string>}} [init] */
const reply = (reply, init) => () => new Response(bencode.encode(reply), init);
const serverError = reply({}, { status: 500 });
const answer = reply({ interval: 600, peers: Buffer.alloc(0) });

/**
 * Counts the live timers. Call after `mockClock`.
 * @param {import('node:test').TestContext} t
 */
function countTimers(t) {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const live = new Set();
  globalThis.setTimeout = /** @type {any} */ (
    (/** @type {() => void} */ run, /** @type {number} */ ms) => {
      const timer = set(() => {
        live.delete(timer);
        run();
      }, ms);
      live.add(timer);
      return timer;
    }
  );
  globalThis.clearTimeout = (timer) => {
    live.delete(timer);
    clear(timer);
  };
  t.after(() => {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  });
  return live;
}

/**
 * A client whose HTTP requests are answered here, on a clock the test moves.
 * @param {import('node:test').TestContext} t
 * @param {{url?: string, random?: number, reannounceIntervalMs?: number}} [options]
 */
async function startClient(t, { url = HTTP_URL, random = 0, reannounceIntervalMs } = {}) {
  const advance = mockClock(t);
  const timers = countTimers(t);
  t.mock.method(Math, 'random', () => random);
  const tracker = { next: serverError, requests: 0, warnings: 0 };
  mockRequests(t, async () => {
    tracker.requests += 1;
    return tracker.next();
  });
  const client = new TrackerClient({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: [url],
    port: 6881,
    reannounceIntervalMs,
  });
  client.on('warning', () => {
    tracker.warnings += 1;
  });
  t.after(() => client.destroy());
  const pass = async (/** @type {number} */ ms) => {
    advance(ms);
    await flush();
  };
  return {
    tracker,
    client,
    timers,
    pass,
    start: async () => {
      client.start();
      await pass(0);
    },
    /** Asserts that the next request comes after `ms`, and not a moment before. */
    nextAfter: async (/** @type {number} */ ms) => {
      const before = tracker.requests;
      await pass(ms - 1);
      assert.equal(tracker.requests, before, `asked before ${ms} ms`);
      await pass(1);
      assert.equal(tracker.requests, before + 1, `not asked after ${ms} ms`);
    },
  };
}

test('a failing tracker is asked again after 15 seconds, doubling, and at most 30 minutes', async (t) => {
  const { tracker, start, nextAfter } = await startClient(t);
  await start();
  for (const seconds of [15, 30, 60, 120, 240, 480]) await nextAfter(seconds * 1000);
  // The seventh wait is the last before the answer.
  tracker.next = answer;
  await nextAfter(960_000);
  await nextAfter(600_000);
  tracker.next = serverError;
  await nextAfter(600_000);
  await nextAfter(15_000);
});

test('the doubling stops at 30 minutes', async (t) => {
  const { start, nextAfter } = await startClient(t);
  await start();
  for (const seconds of [15, 30, 60, 120, 240, 480, 960]) await nextAfter(seconds * 1000);
  for (let i = 0; i < 3; i += 1) await nextAfter(30 * MINUTE);
});

test('up to a tenth is added to a wait, also to the longest', async (t) => {
  const { tracker, start, pass } = await startClient(t, { random: 0.999999 });
  await start();
  for (const ms of [15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 30 * MINUTE]) {
    const before = tracker.requests;
    await pass(ms * 1.099);
    assert.equal(tracker.requests, before, `asked too soon after ${ms} ms`);
    await pass(ms * 0.001);
    assert.equal(tracker.requests, before + 1, `not asked within a tenth more than ${ms} ms`);
  }
});

const failure = (/** @type {unknown} */ retryIn) => reply({ 'failure reason': 'busy', 'retry in': retryIn });

for (const [name, next, wait] of /** @type {Array<[string, () => Response, number]>} */ ([
  ['retry in 5 as an integer', failure(5), 5 * MINUTE],
  ['retry in 5 as a string', failure('5'), 5 * MINUTE],
  ['retry in 999999999 as a string', failure('999999999'), 24 * HOUR],
  ['retry in a huge integer', () => new Response(`d14:failure reason4:busy8:retry ini${'9'.repeat(400)}ee`), 24 * HOUR],
  ['retry in 0', failure(0), 15_000],
  ['retry in "0"', failure('0'), 15_000],
  ['retry in -1', failure(-1), 15_000],
  ['retry in of 10 digits', failure('1000000000'), 15_000],
  ['retry in "1.5"', failure('1.5'), 15_000],
  ['retry in "Never"', failure('Never'), 15_000],
  ['retry in as a list', failure([5]), 15_000],
  ['retry in without a failure reason', reply({ 'retry in': 5, peers: Buffer.alloc(0) }), 30 * MINUTE],
  ['Retry-After 120', reply({}, { status: 503, headers: { 'retry-after': '120' } }), 120_000],
  ['Retry-After 120 on a 404', reply({}, { status: 404, headers: { 'retry-after': '120' } }), 120_000],
  ['Retry-After on a 200', reply({ 'failure reason': 'busy' }, { headers: { 'retry-after': '120' } }), 15_000],
  ['Retry-After 0', reply({}, { status: 503, headers: { 'retry-after': '0' } }), 15_000],
  ['Retry-After of 2 days', reply({}, { status: 503, headers: { 'retry-after': '172800' } }), 24 * HOUR],
  ...['abc', '-5', '1.5', '1000000000', '120, 120', 'Fri, 99 Zzz 2099 00:00:00 GMT', '2099-01-01T00:00:00Z'].map(
    (value) => [`Retry-After ${value}`, reply({}, { status: 503, headers: { 'retry-after': value } }), 15_000],
  ),
])) {
  test(`${name}: asked again after ${wait / 1000} seconds`, async (t) => {
    const { tracker, start, nextAfter } = await startClient(t);
    tracker.next = next;
    await start();
    await nextAfter(wait);
  });
}

for (const [name, offset, wait] of /** @type {Array<[string, number, number]>} */ ([
  ['2 minutes ahead', 120_000, 120_000],
  ['in the past', -120_000, 15_000],
  ['3 days ahead', 72 * HOUR, 24 * HOUR],
])) {
  test(`Retry-After with a date ${name}`, async (t) => {
    const now = Date.UTC(2030, 0, 1);
    t.mock.method(Date, 'now', () => now);
    const { tracker, start, nextAfter } = await startClient(t);
    const headers = { 'retry-after': new Date(now + offset).toUTCString() };
    tracker.next = reply({}, { status: 503, headers });
    await start();
    await nextAfter(wait);
  });
}

test('the longer of the tracker time and the doubling is waited', async (t) => {
  const { tracker, start, nextAfter } = await startClient(t);
  await start();
  for (const seconds of [15, 30]) await nextAfter(seconds * 1000);
  tracker.next = failure(1);
  await nextAfter(60_000);
  await nextAfter(120_000);
});

for (const [name, url, options] of /** @type {Array<[string, string, object]>} */ ([
  ['a ws: tracker', 'ws://tracker.example/announce', {}],
  ['a udp: URL with port 0', 'udp://127.0.0.1:0', {}],
  ['a udp: URL with no host', 'udp:announce', {}],
  ['a URL that cannot be parsed', 'udp://:6969', {}],
  ['a ws: tracker with a fixed interval', 'ws://tracker.example', { reannounceIntervalMs: 10 }],
])) {
  test(`${name} is asked once, and never again`, async (t) => {
    const { tracker, timers, start, pass } = await startClient(t, { url, ...options });
    await start();
    for (let i = 0; i < 48; i += 1) await pass(HOUR);
    assert.equal(tracker.warnings, 1);
    assert.equal(timers.size, 0);
  });
}

for (const [name, options] of /** @type {Array<[string, object]>} */ ([
  ['', {}],
  [' with a fixed interval', { reannounceIntervalMs: 10 }],
])) {
  test(`retry in "never" means never again${name}`, async (t) => {
    const { tracker, timers, start, pass } = await startClient(t, options);
    tracker.next = failure('never');
    await start();
    for (let i = 0; i < 48; i += 1) await pass(HOUR);
    assert.equal(tracker.requests, 1);
    assert.equal(timers.size, 0);
  });
}

test('a fixed interval wins over the time a tracker asks for', async (t) => {
  const { tracker, start, nextAfter } = await startClient(t, { reannounceIntervalMs: 10 });
  tracker.next = failure(5);
  await start();
  await nextAfter(10);
});

test('after destroy() while waiting to ask again, nothing is asked and no timer is left', async (t) => {
  const { tracker, client, timers, start, pass } = await startClient(t);
  await start();
  client.destroy();
  assert.equal(timers.size, 0);
  await pass(48 * HOUR);
  assert.equal(tracker.requests, 1);
});

/**
 * `dns.lookup` that answers only when the test says so.
 * @param {import('node:test').TestContext} t
 */
function holdLookups(t) {
  /** @type {Array<() => void>} */
  const open = [];
  const lookup = t.mock.method(dns, 'lookup', (/** @type {string} */ host) => {
    return new Promise((_resolve, reject) => open.push(() => reject(new Error(`no such name: ${host}`))));
  });
  return {
    asked: () => lookup.mock.calls.map((call) => call.arguments[0]),
    failOne: () => open.shift()?.(),
    failAll: async () => {
      while (open.length) {
        for (const end of open.splice(0)) end();
        await flush();
      }
    },
  };
}

test('after destroy() while waiting for a name, nothing is asked and no timer is left', async (t) => {
  const advance = mockClock(t);
  const timers = countTimers(t);
  const lookups = holdLookups(t);
  const announce = ['udp://d1.test:1', 'http://d2.test:1', 'udp://d3.test:1'];
  const fetch = mockRequests(t, async () => new Response(''));
  const client = new TrackerClient({ infoHash: INFO_HASH, peerId: PEER_ID, announce, port: 6881 });
  client.on('warning', () => {});
  client.start();
  advance(0);
  await flush();
  const before = lookups.asked().length;
  client.destroy();
  assert.equal(timers.size, 0);
  await lookups.failAll();
  advance(48 * HOUR);
  await flush();
  assert.equal(lookups.asked().length, before);
  assert.equal(fetch.mock.callCount(), 0);
});

for (const scheme of ['udp', 'http']) {
  test(`a magnet's 60 ${scheme} names that never answer do not hold up the caller's names`, async (t) => {
    const lookups = holdLookups(t);
    mockRequests(t, async () => serverError());
    const magnetTrackers = Array.from({ length: 60 }, (_unused, i) => `${scheme}://m${i}.test:1`);
    const client = new TrackerClient({
      infoHash: INFO_HASH,
      peerId: PEER_ID,
      announce: [...magnetTrackers, ...[1, 2, 3].map((n) => `${scheme}://caller${n}.test:1`)],
      magnetTrackers,
      port: 6881,
    });
    client.on('warning', () => {});
    t.after(async () => {
      client.destroy();
      await lookups.failAll();
    });
    client.start();
    await sleep(50);
    const callers = ['caller1.test', 'caller2.test', 'caller3.test'];
    assert.deepEqual(lookups.asked(), callers.slice(0, 2), "the caller's go first");
    lookups.failOne();
    await flush();
    assert.deepEqual(lookups.asked(), callers);
    lookups.failOne();
    lookups.failOne();
    await flush();
    assert.deepEqual(lookups.asked(), [...callers, 'm0.test'], 'one place stays free for the caller');
  });
}

test("one lookup's names that never answer do not hold up another's", async (t) => {
  const lookups = holdLookups(t);
  for (const name of ['a', 'b']) {
    const announce = [1, 2, 3].map((n) => `udp://${name}${n}.test:1`);
    const opts = { infoHash: INFO_HASH, peerId: PEER_ID, announce, magnetTrackers: announce, port: 6881 };
    const client = new TrackerClient(opts);
    client.on('warning', () => {});
    t.after(() => client.destroy());
    client.start();
  }
  t.after(() => lookups.failAll());
  await sleep(50);
  assert.deepEqual(lookups.asked(), ['a1.test', 'b1.test']);
});

test("a magnet's live trackers are asked once the slow name ahead of them has ended, none taken for failed", async (t) => {
  const advance = mockClock(t);
  const asked = [];
  let failSlow = () => {};
  t.mock.method(dns, 'lookup', async (/** @type {string} */ host) => {
    // These are a magnet's trackers, which have to be at public addresses. No request leaves the test.
    if (host !== 'slow.example') return [{ address: PUBLIC, family: 4 }];
    return new Promise((_resolve, reject) => {
      failSlow = () => reject(new Error('no such name'));
    });
  });
  mockRequests(t, async (/** @type {any} */ url) => {
    asked.push(new URL(url).hostname);
    return answer();
  });
  const live = Array.from({ length: 19 }, (_unused, i) => `live${i}.example`);
  const announce = ['slow.example', ...live].map((host) => `http://${host}/announce`);
  const client = new TrackerClient({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce,
    magnetTrackers: announce,
    port: 6881,
  });
  /** @type {string[]} */
  const warnings = [];
  client.on('warning', (/** @type {Error} */ warning) => warnings.push(warning.message));
  t.after(() => client.destroy());
  client.start();
  advance(0);
  await flush();
  advance(11_000);
  await flush();
  assert.deepEqual(asked, []);
  failSlow();
  for (let i = 0; i < live.length; i += 1) await flush();
  assert.deepEqual(asked, live);
  assert.equal(warnings.length, 1, warnings.join());
  assert.match(warnings[0], /slow\.example/);
});

/** @param {(host: string) => Promise<object[]>} lookup */
async function namesWith(lookup) {
  const { TrackerNames } = await import('../src/tracker/names.js');
  return new TrackerNames(lookup);
}

test('UDP and HTTP announces work with an address and with a name', async () => {
  const udp = await startUdpTrackerStub({
    onConnect: (req, respond) => respond(buildConnectResponse(req.transactionId, 1n)),
    onAnnounce: (req, respond) => respond(buildAnnounceResponse(req.transactionId, { interval: 900 })),
  });
  const http = await startHttpTrackerStub((_req, res) => sendBencoded(res, { interval: 900 }));
  const asked = [];
  try {
    const names = await namesWith(async (host) => {
      asked.push(host);
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const expected = { peers: [], interval: 900, local: true };
    assert.deepEqual(await announceUdp(udp.url, { ...ANNOUNCE, names }), expected);
    assert.deepEqual(await announceHttp(http.url, { ...ANNOUNCE, names }), expected);
    assert.deepEqual(asked, []);
    const udpByName = udp.url.replace('127.0.0.1', 'tracker.test');
    assert.deepEqual(await announceUdp(udpByName, { ...ANNOUNCE, names }), expected);
    const httpByName = http.url.replace('127.0.0.1', 'localhost');
    assert.deepEqual(await announceHttp(httpByName, { ...ANNOUNCE, names }), expected);
    assert.deepEqual(asked, ['tracker.test', 'localhost']);
  } finally {
    await udp.close();
    await http.close();
  }
});

test('an HTTP announce whose name takes too long fails without a fetch', async (t) => {
  const advance = mockClock(t);
  const fetch = mockRequests(t, async () => answer());
  const names = await namesWith(() => new Promise(() => {}));
  const rejected = assert.rejects(
    announceHttp('http://stuck.test/announce', { ...ANNOUNCE, names }),
    /stuck\.test took more than 5 seconds/,
  );
  advance(5_000);
  await rejected;
  assert.equal(fetch.mock.callCount(), 0);
});

test('an HTTP announce whose name cannot be looked up is fetched all the same', async (t) => {
  const fetch = mockRequests(t, async () => answer());
  const names = await namesWith(async () => {
    throw new Error('ENOTFOUND');
  });
  const url = 'http://proxied.test/announce';
  assert.deepEqual(await announceHttp(url, { ...ANNOUNCE, names }), { peers: [], interval: 600, local: false });
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(fetch.mock.calls[0].arguments[0].href.startsWith(`${url}?info_hash=`));
});

test('an HTTP announce whose name has failed slowly is not fetched, at first or while that is remembered', async (t) => {
  const advance = mockClock(t);
  const fetch = mockRequests(t, async () => answer());
  /** @type {() => void} */
  let fail = () => {};
  const names = await namesWith(
    () =>
      new Promise((_resolve, reject) => {
        fail = () => reject(new Error('ETIMEOUT'));
      }),
  );
  const announce = () => announceHttp('http://slow.test/announce', { ...ANNOUNCE, names });
  const first = assert.rejects(announce(), /took more than 5 seconds/);
  advance(3_000);
  const second = assert.rejects(announce(), /Failed to look up slow\.test/);
  advance(3_000);
  fail();
  await Promise.all([first, second]);
  await assert.rejects(announce(), /Failed to look up slow\.test/);
  assert.equal(fetch.mock.callCount(), 0);
});

/** @param {string} location @param {number} [status] */
const redirect = (location, status = 302) => new Response('moved', { status, headers: { location } });

test('an HTTP redirect is followed once its name is known, and fails when that takes too long', async (t) => {
  /** @type {string[]} */
  const fetched = [];
  const fetch = mockRequests(t, async (/** @type {string} */ url, /** @type {any} */ options) => {
    assert.equal(options.headers['user-agent'], 'x');
    fetched.push(url);
    return url.startsWith('http://moved.test') ? answer() : redirect('//moved.test/a?b=1');
  });
  const asked = [];
  // Where a redirect leads is a stranger's word, so it has to be a public address.
  const names = await namesWith(async (host) => {
    asked.push(host);
    return [{ address: PUBLIC, family: 4 }];
  });
  await announceHttp(HTTP_URL, { ...ANNOUNCE, names, userAgent: 'x' });
  assert.deepEqual(asked, ['moved.test']);
  assert.equal(fetched[1], 'http://moved.test/a?b=1');

  const advance = mockClock(t);
  const stuck = await namesWith(() => new Promise(() => {}));
  const rejected = assert.rejects(announceHttp(HTTP_URL, { ...ANNOUNCE, names: stuck, userAgent: 'x' }), (error) => {
    assert.match(error.cause.message, /moved\.test took more than 5 seconds/);
    return true;
  });
  await flush();
  advance(5_000);
  await rejected;
  assert.equal(fetch.mock.callCount(), 3, 'the new address was not fetched');
});

test("a redirect's name waits its turn within the 15 seconds, and is then not looked up at all", async (t) => {
  const fetch = mockRequests(t, async () => redirect('http://waits.test/a'));
  const limit = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => limit.signal);
  /** @type {string[]} */
  const asked = [];
  let answerStuck = () => {};
  const names = await namesWith((host) => {
    asked.push(host);
    return new Promise((resolve) => {
      answerStuck = () => resolve([{ address: '127.0.0.1', family: 4 }]);
    });
  });
  const owner = {};
  const stuck = names.lookUp('stuck.test', { owner });
  let ended = false;
  const rejected = assert.rejects(announceHttp(HTTP_URL, { ...ANNOUNCE, names, owner })).then(() => {
    ended = true;
  });
  await flush();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(ended, false);
  limit.abort();
  await flush();
  assert.equal(ended, true, 'it ends with the time limit');
  await rejected;
  answerStuck();
  await stuck;
  await flush();
  assert.deepEqual(asked, ['stuck.test']);
  assert.equal(names.idle, true);
});

test("a redirect's name counts for the same lookup and goes as early as the tracker's own", async (t) => {
  mockRequests(t, async (/** @type {string} */ url) =>
    url.startsWith('http://moved.test') ? answer() : redirect('http://moved.test/a'),
  );
  /** @type {any[]} */
  const asked = [];
  const names = /** @type {any} */ ({
    lookUp: async (/** @type {string} */ host, /** @type {any} */ { owner, first }) => {
      asked.push({ host, owner, first });
      // Where the redirect leads has to be a public address. No request leaves the test.
      return { address: PUBLIC, family: 4, all: [{ address: PUBLIC, family: 4 }] };
    },
  });
  const owner = {};
  for (const first of [true, false]) {
    asked.length = 0;
    await announceHttp('http://tracker.test/a', { ...ANNOUNCE, names, owner, first });
    assert.deepEqual(
      asked.map((entry) => [entry.host, entry.first]),
      [
        ['tracker.test', first],
        ['moved.test', first],
      ],
    );
    for (const entry of asked) assert.equal(entry.owner, owner);
  }
});

test('the body of a redirect is not left open', async (t) => {
  let cancelled = 0;
  mockRequests(t, async (/** @type {string} */ url) => {
    if (url.startsWith('http://127.0.0.1:2/moved')) return answer();
    const body = new ReadableStream({
      cancel() {
        cancelled += 1;
      },
    });
    return new Response(body, { status: 302, headers: { location: '/moved' } });
  });
  await announceHttp(HTTP_URL, ANNOUNCE);
  assert.equal(cancelled, 1);
});

test('redirects are followed as fetch does: every status, relative ones, 20 at most, HTTP only', async (t) => {
  const paths = [];
  const stub = await startHttpTrackerStub((req, res) => {
    paths.push(req.url);
    const [, kind, left] = req.url.split('?')[0].split('/');
    if (kind === 'done') return sendBencoded(res, { interval: 900 });
    if (kind === 'count') return res.writeHead(301, { location: left === '1' ? '/done' : `/count/${left - 1}` }).end();
    if (kind === 'ftp') return res.writeHead(302, { location: 'ftp://127.0.0.1/' }).end();
    if (kind === 'bare') return res.writeHead(302).end();
    if (kind === 'utf8') return res.writeHead(302, { location: Buffer.from('/done/\u00e9').toString('latin1') }).end();
    return res.writeHead(Number(kind), { location: '../done' }).end();
  });
  t.after(() => stub.close());
  const at = (/** @type {string} */ path) => announceHttp(new URL(path, stub.url).href, ANNOUNCE);
  for (const path of ['/301/a', '/302/a', '/303/a', '/307/a', '/308/a', '/utf8', '/count/20']) {
    assert.equal((await at(path)).interval, 900, path);
  }
  assert.ok(paths.includes('/done/%C3%A9'));
  await assert.rejects(at('/count/21'), (error) => /more than 20 redirects/.test(error.cause.message));
  await assert.rejects(at('/ftp'), (error) => /unsupported protocol: ftp:/.test(error.cause.message));
  await assert.rejects(at('/bare'), /responded with HTTP 302/);
  await assert.rejects(at('/300/a'), /responded with HTTP 300/);
});

test('an HTTP announce aborted while waiting for its name is not fetched', async (t) => {
  const fetch = mockRequests(t, async () => answer());
  const names = await namesWith(() => new Promise(() => {}));
  const controller = new AbortController();
  const rejected = assert.rejects(
    announceHttp('http://stuck.test/announce', { ...ANNOUNCE, names, signal: controller.signal }),
    /aborted/,
  );
  controller.abort();
  await rejected;
  assert.equal(fetch.mock.callCount(), 0);
});

test('the 15 seconds of fetch start after the name is known', async (t) => {
  const order = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    order.push(`timeout ${ms}`);
    return timeout(ms);
  });
  mockRequests(t, async () => answer());
  const names = await namesWith(async () => {
    await sleep(20);
    order.push('name known');
    return [{ address: '127.0.0.1', family: 4 }];
  });
  await announceHttp('http://slow.test/announce', { ...ANNOUNCE, names });
  assert.deepEqual(order, ['name known', 'timeout 15000']);
});
