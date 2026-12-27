import assert from 'node:assert/strict';
import { test } from 'node:test';
import bencode from 'bencode';
import { decodeCompactPeers4, decodeCompactPeers6 } from '../src/tracker/compact-peers.js';
import * as httpTracker from '../src/tracker/http-tracker.js';
import { announceUdp } from '../src/tracker/udp-tracker.js';
import { startHttpTrackerStub } from './helpers/http-tracker-stub.js';
import { runSource } from './helpers/run-child.js';
import {
  buildAnnounceResponse,
  buildConnectResponse,
  buildErrorResponse,
  startUdpTrackerStub,
} from './helpers/udp-tracker-stub.js';

const ANNOUNCE = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881, byCaller: true };
const COMPACT_PEER = Buffer.from([1, 2, 3, 4, 0x1a, 0xe1]);
const GOOD = { host: '1.2.3.4', port: 6881 };
const GOOD_ENTRY = { ip: GOOD.host, port: GOOD.port };

/** @param {Buffer|string|object} reply an object is bencoded, a string is taken one byte per character */
const toBody = (reply) => {
  if (Buffer.isBuffer(reply)) return reply;
  return typeof reply === 'string' ? Buffer.from(reply, 'latin1') : Buffer.from(bencode.encode(reply));
};

/**
 * Serves each reply at its own URL.
 * @param {Array<Buffer|string|object>} replies
 * @param {(urls: string[]) => Promise<void>} use
 */
async function withReplies(replies, use) {
  const bodies = replies.map(toBody);
  const stub = await startHttpTrackerStub((req, res) => {
    res.end(bodies[Number(new URL(req.url, 'http://stub').searchParams.get('case'))]);
  });
  try {
    await use(bodies.map((_body, i) => `${stub.url}?case=${i}`));
  } finally {
    await stub.close();
  }
}

/** @param {Buffer|string|object} reply @param {Record<string, any>} [extra] */
async function announce(reply, extra = {}) {
  let result;
  await withReplies([reply], async ([url]) => {
    result = await httpTracker.announceHttp(url, { ...ANNOUNCE, ...extra });
  });
  return /** @type {Awaited<ReturnType<typeof httpTracker.announceHttp>>} */ (/** @type {unknown} */ (result));
}

const ANNOUNCE_SCRIPT = `
  import { cpuTime } from ${JSON.stringify(new URL('./helpers/cpu-time.js', import.meta.url).href)};
  import { announceHttp } from ${JSON.stringify(new URL('../src/tracker/http-tracker.js', import.meta.url).href)};
  for (const url of process.argv.slice(1)) {
    const warnings = [];
    const opts = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881, byCaller: true };
    opts.onWarning = (warning) => warnings.push(warning.message);
    const started = cpuTime();
    let outcome;
    try {
      outcome = await announceHttp(url, opts);
    } catch (error) {
      outcome = { error: error.message, retryAfterMs: error.retryAfterMs ?? null };
    }
    console.log(JSON.stringify({ ...outcome, warnings, cpuMs: cpuTime() - started }));
  }
`;

/** @param {Array<Buffer|string|object>} replies */
async function announceInChild(replies) {
  let run;
  await withReplies(replies, async (urls) => {
    run = await runSource(ANNOUNCE_SCRIPT, urls);
  });
  return /** @type {Awaited<ReturnType<typeof runSource>>} */ (/** @type {unknown} */ (run));
}

const WRONG_TYPES = {
  'an integer': 2_000_000_000,
  'a list': [1, 2],
  'a dictionary': { ['__proto__']: 1, toString: 1, length: 2_000_000_000 },
};

const NOTHING_WRONG = { peers: [GOOD], interval: null, warnings: [] };

// Each field of a reply, a reply that holds `value` there, and what it gives. A function is for what
// differs between the kinds of value.
/** @type {Array<[string, (value: any) => object, object|((value: any) => object)]>} */
const FIELDS = [
  ['failure reason', (value) => ({ 'failure reason': value, peers: COMPACT_PEER }), NOTHING_WRONG],
  ['warning message', (value) => ({ 'warning message': value, peers: COMPACT_PEER }), NOTHING_WRONG],
  [
    'retry in',
    (value) => ({ 'failure reason': 'busy', 'retry in': value }),
    // Only a number is a time to wait, here one of minutes.
    (value) => ({ retryAfterMs: typeof value === 'number' ? value * 60_000 : null }),
  ],
  [
    'interval',
    (value) => ({ interval: value, peers: COMPACT_PEER }),
    (value) => ({ ...NOTHING_WRONG, interval: typeof value === 'number' ? value : null }),
  ],
  [
    'min interval',
    (value) => ({ 'min interval': value, peers: COMPACT_PEER }),
    (value) => ({ ...NOTHING_WRONG, interval: typeof value === 'number' ? value : null }),
  ],
  ['peers', (value) => ({ peers: value }), { ...NOTHING_WRONG, peers: [] }],
  ['peers6', (value) => ({ peers: COMPACT_PEER, peers6: value }), NOTHING_WRONG],
  ['a listed peer', (value) => ({ peers: [value, GOOD_ENTRY] }), NOTHING_WRONG],
  ['a listed ip', (value) => ({ peers: [{ ip: value, port: 1 }, GOOD_ENTRY] }), NOTHING_WRONG],
  ['a listed port', (value) => ({ peers: [{ ip: '9.9.9.9', port: value }, GOOD_ENTRY] }), NOTHING_WRONG],
];

for (const [type, value] of Object.entries(WRONG_TYPES)) {
  for (const [field, reply, expected] of FIELDS) {
    test(`${field} that is ${type} does no harm`, async () => {
      const { results, failure } = await announceInChild([reply(value)]);
      assert.equal(failure, null);
      const wanted = typeof expected === 'function' ? expected(value) : expected;
      const got = Object.fromEntries(Object.keys(wanted).map((key) => [key, results[0][key]]));
      assert.deepEqual(got, wanted);
      assert.equal(results[0].error !== undefined, 'retryAfterMs' in wanted, results[0].error);
    });
  }
}

test('an empty failure reason is an error and an empty warning is a warning', async () => {
  await assert.rejects(announce({ 'failure reason': '', peers: COMPACT_PEER }), /reported a failure: $/);
  const warnings = [];
  await announce({ 'warning message': '' }, { onWarning: (w) => warnings.push(w.message) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /reported a warning: $/);
});

// The cut at 1,024 bytes falls after the first byte of a three-byte character.
const LONG_TEXT = `${'a'.repeat(1023)}${'\u20ac'.repeat(19_659)}`;
const CUT_TEXT = `${'a'.repeat(1023)}\ufffd`;

/** @param {string} expected */
const hasMessage = (expected) => (/** @type {Error} */ error) => {
  assert.equal(error.message.slice(error.message.indexOf(': ') + 2), expected);
  return true;
};

test('a long failure or warning is cut to its first 1,024 bytes', async () => {
  assert.ok(Buffer.byteLength(LONG_TEXT) >= 60_000);
  await assert.rejects(announce({ 'failure reason': LONG_TEXT }), hasMessage(CUT_TEXT));
  const warnings = [];
  await announce({ 'warning message': LONG_TEXT }, { onWarning: (w) => warnings.push(w) });
  assert.equal(warnings.length, 1);
  hasMessage(CUT_TEXT)(warnings[0]);
  await assert.rejects(announce({ 'failure reason': 'a'.repeat(60_000) }), hasMessage('a'.repeat(1024)));
});

for (const step of ['connect', 'announce']) {
  test(`a long UDP error in answer to ${step} is cut to its first 1,024 bytes`, async () => {
    const fail = (req, respond) => respond(buildErrorResponse(req.transactionId, LONG_TEXT));
    const connect = (req, respond) => respond(buildConnectResponse(req.transactionId, 42n));
    const stub = await startUdpTrackerStub(
      step === 'connect' ? { onConnect: fail } : { onConnect: connect, onAnnounce: fail },
    );
    try {
      await assert.rejects(announceUdp(stub.url, ANNOUNCE), hasMessage(CUT_TEXT));
    } finally {
      await stub.close();
    }
  });
}

test('interval and min interval are read as before', async () => {
  for (const [reply, interval] of /** @type {Array<[string, number|null]>} */ ([
    ['de', null],
    ['d8:intervali0ee', null],
    ['d8:intervali-5ee', null],
    ['d8:interval2:60e', null],
    ['d8:intervalli60eee', null],
    [`d8:intervali${'9'.repeat(400)}ee`, Number.POSITIVE_INFINITY],
    ['d8:intervali1800ee', 1800],
    ['d12:min intervali90ee', 90],
    ['d8:interval2:6012:min intervali90ee', null],
    ['d8:intervali30e12:min intervali90ee', 30],
  ])) {
    assert.equal((await announce(reply)).interval, interval, reply.slice(0, 60));
  }
});

const LONGEST_ADDRESS = '0000:0000:0000:0000:0000:ffff:255.255.255.255';

test('only the usable entries of a list are taken, in order', async () => {
  assert.equal(LONGEST_ADDRESS.length, 45);
  const list = [
    7,
    { ip: '10.0.0.1', port: 1 },
    ['10.0.0.9', 9],
    {},
    { port: 6881 },
    { ip: '10.0.0.9' },
    { ip: 'tracker.example', port: 6881 },
    { ip: 'fe80::1%eth0', port: 6881 },
    { ip: `${LONGEST_ADDRESS}5`, port: 6881 },
    { ip: Buffer.from([0xb1, 0x2e, 0x31, 0x2e, 0x31, 0x2e, 0x31]), port: 6881 },
    { ip: '10.0.0.9', port: 0 },
    { ip: '10.0.0.9', port: -1 },
    { ip: '10.0.0.9', port: 65_536 },
    { ip: '10.0.0.9', port: '6881' },
    { ip: LONGEST_ADDRESS, port: 65_535 },
    'text',
    { ip: '2001:db8::1', port: 2 },
  ];
  const usable = [
    { host: '10.0.0.1', port: 1 },
    { host: '0:0:0:0:0:ffff:ffff:ffff', port: 65_535 },
    { host: '2001:db8:0:0:0:0:0:1', port: 2 },
  ];
  assert.deepEqual((await announce({ peers: list })).peers, usable);
  assert.deepEqual((await announce({ peers6: list })).peers, usable);
});

test('peers that are neither a string nor a list are ignored', async () => {
  assert.deepEqual(await announce({ peers: 5, peers6: GOOD_ENTRY }), { peers: [], interval: null, local: true });
});

test('a compact list whose length does not fit rejects the reply', async () => {
  await assert.rejects(announce({ peers: Buffer.alloc(7) }), /not a multiple of 6/);
  await assert.rejects(announce({ peers6: Buffer.alloc(19) }), /not a multiple of 18/);
});

/** Entry `i` holds `i` in the last four bytes of its address, and the low half of `i` as its port. */
function compactList(count, entryBytes) {
  const buf = Buffer.alloc(count * entryBytes);
  for (let i = 0; i < count; i += 1) {
    buf.writeUInt32BE(i, i * entryBytes + entryBytes - 6);
    buf.writeUInt16BE(i & 0xffff, i * entryBytes + entryBytes - 2);
  }
  return buf;
}

/** What Math.random gives, and the entry out of 100 that a list must then start at. */
const ANYWHERE = /** @type {const} */ ([
  [0, 0],
  [0.5, 50],
  [0.99, 99],
]);

const indexOfPeer = ({ host }) => {
  if (host.includes('.')) return host.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const [high, low] = host.split(':').slice(-2);
  return Number.parseInt(high, 16) * 0x10000 + Number.parseInt(low, 16);
};

/** @param {number} count @param {number} start @param {number} length */
const following = (count, start, length) => Array.from({ length }, (_, n) => (start + n) % count);

const DECODE_SCRIPT = `
  import * as compact from ${JSON.stringify(new URL('../src/tracker/compact-peers.js', import.meta.url).href)};
  const [name, entryBytes, count, start] = process.argv.slice(1);
  ${compactList}
  const peers = compact[name](compactList(Number(count), Number(entryBytes)), () => Number(start));
  console.log(JSON.stringify({ length: peers.length, peers: peers.length <= 200 ? peers : [] }));
`;

for (const [name, decode, entryBytes] of /** @type {const} */ ([
  ['decodeCompactPeers4', decodeCompactPeers4, 6],
  ['decodeCompactPeers6', decodeCompactPeers6, 18],
])) {
  test(`${name} gives all of up to 200 entries, in order`, () => {
    for (const count of [0, 1, 200]) {
      const peers = decode(compactList(count, entryBytes), () => assert.fail('no start is needed'));
      assert.deepEqual(peers.map(indexOfPeer), following(count, 0, count));
      assert.deepEqual(
        peers.map((peer) => peer.port),
        following(count, 0, count),
      );
    }
  });

  test(`${name} gives 200 entries that follow each other from the chosen start`, async () => {
    for (const [count, start] of [
      [201, 0],
      [201, 200],
      [340_000, 1234],
      [340_000, 339_900],
    ]) {
      const args = [name, entryBytes, count, start].map(String);
      const { results, failure } = await runSource(DECODE_SCRIPT, args);
      assert.equal(failure, null);
      assert.equal(results[0].length, 200);
      assert.deepEqual(results[0].peers.map(indexOfPeer), following(count, start, 200));
    }
  });

  test(`${name} starts anywhere in a longer list`, (t) => {
    const buf = compactList(100_000, entryBytes);
    for (const [random, first] of ANYWHERE) {
      t.mock.method(Math, 'random', () => random);
      assert.equal(indexOfPeer(decode(buf)[0]), first * 1000);
    }
  });
}

/** @param {number} i */
const entry = (i) => ({ ip: `10.0.${i >> 8}.${i & 0xff}`, port: 6881 });

/** @param {{host: string}} peer */
const indexOfListed = ({ host }) => {
  const [, , high, low] = host.split('.').map(Number);
  return high * 256 + low;
};

/** @param {any[]} list @param {number} [start] */
const readList = (list, start) => {
  const chooseStart = start === undefined ? () => assert.fail('no start is needed') : () => start;
  return httpTracker.readListedPeers(toBody(list), 0, chooseStart).map(indexOfListed);
};

test('a list of up to 200 entries is read from its beginning', () => {
  const list = Array.from({ length: 200 }, (_, i) => entry(i));
  assert.deepEqual(readList(list), following(200, 0, 200));
});

test('a longer list gives 200 usable entries from the chosen start, across its end', async () => {
  const list = Array.from({ length: 201 }, (_, i) => entry(i));
  assert.deepEqual(readList(list, 0), following(201, 0, 200));
  assert.deepEqual(readList(list, 200), following(201, 200, 200));

  const { peers } = await announce({ peers: list });
  assert.equal(peers.length, 200);
  const first = indexOfListed(peers[0]);
  assert.deepEqual(peers.map(indexOfListed), following(201, first, 200));
});

test('a longer list is read from anywhere in it', (t) => {
  const body = toBody(Array.from({ length: 1000 }, (_, i) => entry(i)));
  for (const [random, first] of ANYWHERE) {
    t.mock.method(Math, 'random', () => random);
    assert.equal(indexOfListed(httpTracker.readListedPeers(body, 0)[0]), first * 10);
  }
});

test('the few usable entries of a long list are found wherever the search starts', async () => {
  const list = Array.from({ length: 5000 }, (_, i) => ([4990, 4995, 4999].includes(i) ? entry(i) : {}));
  assert.deepEqual(readList(list, 0), [4990, 4995, 4999]);
  assert.deepEqual(readList(list, 4996), [4999, 4990, 4995]);
  assert.equal((await announce({ peers: list })).peers.length, 3);
});

test('peers and peers6 together give at most 200, shared fairly, peers first', async () => {
  for (const [count4, count6, taken4, taken6] of [
    [300, 300, 100, 100],
    [300, 20, 180, 20],
    [20, 300, 20, 180],
    [150, 50, 150, 50],
  ]) {
    const compact = { peers: compactList(count4, 6), peers6: compactList(count6, 18) };
    const listed = {
      peers: Array.from({ length: count4 }, (_, i) => entry(i)),
      peers6: Array.from({ length: count6 }, () => ({ ip: '2001:db8::1', port: 1 })),
    };
    for (const reply of [compact, listed]) {
      const { peers } = await announce(reply);
      const families = peers.map((peer) => (peer.host.includes(':') ? 6 : 4));
      assert.deepEqual(families, [...Array(taken4).fill(4), ...Array(taken6).fill(6)], `${count4} and ${count6}`);
    }
  }
});

test('a UDP reply with 5,000 peers gives 200', async () => {
  const stub = await startUdpTrackerStub({
    onConnect: (req, respond) => respond(buildConnectResponse(req.transactionId, 42n)),
    onAnnounce: (req, respond) => respond(buildAnnounceResponse(req.transactionId, { peers: compactList(5000, 6) })),
  });
  try {
    const { peers } = await announceUdp(stub.url, ANNOUNCE);
    assert.equal(peers.length, 200);
    assert.deepEqual(peers.map(indexOfPeer), following(5000, indexOfPeer(peers[0]), 200));
  } finally {
    await stub.close();
  }
});

/** A reply just under the 2 MB that is read, with one item repeated in `peers`. @param {string} item */
const filled = (item) => `d5:peersl${item.repeat(Math.floor((2 * 1024 * 1024 - 11) / item.length))}ee`;

for (const [name, item, count] of /** @type {Array<[string, string, number]>} */ ([
  ['empty dictionaries', 'de', 0],
  ['empty strings', '0:', 0],
  ['integers', 'i1e', 0],
  ['unusable full dictionaries', 'd2:ip9:host.name7:peer id20:aaaaaaaaaaaaaaaaaaaa4:porti6881ee', 0],
  ['usable full dictionaries', 'd2:ip7:1.2.3.47:peer id20:aaaaaaaaaaaaaaaaaaaa4:porti6881ee', 200],
])) {
  test(`2 MB of ${name} in peers is read with little work`, async () => {
    const { results, failure } = await announceInChild([filled(item)]);
    assert.equal(failure, null);
    assert.equal(results[0].error, undefined);
    assert.equal(results[0].peers.length, count);
    // Up to half a second on an ordinary machine.
    assert.ok(results[0].cpuMs < 3_000, `${results[0].cpuMs} ms`);
  });
}

test('keys that name parts of every object change nothing', async () => {
  const odd = '9:__proto__d14:failure reason2:no5:peers6:aaaaaae6:lengthi2000000000e8:toStringi1e';
  const listed = `d9:__proto__d2:ip7:9.9.9.94:porti9ee2:ip7:1.2.3.46:lengthi9e4:porti6881e8:toStringi1ee`;
  assert.deepEqual(await announce(`d${odd}5:peersl${listed}d9:__proto__d2:ip7:9.9.9.94:porti9eeeee`), {
    peers: [GOOD],
    interval: null,
    local: true,
  });
});

const DAMAGED = [
  '',
  '-1:a',
  '+1:a',
  '-0:',
  '1.0:a',
  ':a',
  '1',
  '1a',
  '2:a',
  `${'9'.repeat(400)}:a`,
  'l',
  'li1e',
  'd',
  'd1:a',
  'd1:ai1e',
  'i',
  'i5',
  'i-',
  'i1.5',
  'di1ei2ee',
  'dlei1ee',
  'd-1:ai1ee',
  'd1:ae',
  'd1:ai1e1:be',
  'e',
  'x',
  'd5:peers100:abce',
  'd5:peersld2:ip-1:eee',
  'd8:intervali5xee',
  `d1:a${'l'.repeat(300)}${'e'.repeat(300)}e`,
];

test('every kind of damaged reply is one that cannot be decoded', async () => {
  const { results, failure } = await announceInChild(DAMAGED);
  assert.equal(failure, null);
  assert.equal(results.length, DAMAGED.length);
  results.forEach((result, i) => {
    assert.match(result.error ?? 'accepted', /^Failed to decode response/, JSON.stringify(DAMAGED[i].slice(0, 40)));
  });
});

for (const reply of ['l-3:', 'd-3:']) {
  test(`${reply} does not loop`, async () => {
    const { results, failure } = await announceInChild([reply]);
    assert.equal(failure, null);
    assert.match(results[0].error, /^Failed to decode response/);
  });
}

test('a reply that is not a dictionary is rejected', async () => {
  for (const reply of ['le', 'i1e', '2:ab']) {
    await assert.rejects(announce(reply), /did not respond with a bencoded dictionary/, reply);
  }
});

test('bytes after the end are ignored', async () => {
  assert.deepEqual(await announce('d8:intervali5eeGARBAGE'), { peers: [], interval: 5, local: true });
});
