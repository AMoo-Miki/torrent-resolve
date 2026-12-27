/**
 * Which trackers and peers a stranger can make the program reach. Nothing leaves the machine: public
 * and private addresses are stood in for by 127.0.0.1, while the rules stay in force.
 */
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { configure } from '../src/configure.js';
import { PeerDiscovery } from '../src/peer-discovery.js';
import { magnetOnlyTrackers } from '../src/trackers.js';
import { announceHttp } from '../src/tracker/http-tracker.js';
import { announceUdp } from '../src/tracker/udp-tracker.js';
import { TrackerNames } from '../src/tracker/names.js';
import { cpuTime } from './helpers/cpu-time.js';
import { compact } from './helpers/dht-stub.js';
import { sendBencoded, startHttpTrackerStub } from './helpers/http-tracker-stub.js';
import { PUBLIC, PUBLIC_2, PUBLIC_3, standForPublicUdp } from './helpers/public-udp.js';
import { standForPublicHttp } from './helpers/public-http.js';
import { buildAnnounceResponse, buildConnectResponse, startUdpTrackerStub } from './helpers/udp-tracker-stub.js';

const udp = standForPublicUdp();
const web = standForPublicHttp();

const INFO_HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
const ANNOUNCE = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881 };
const NOT_ALLOWED = /not allowed/;
const PROTOCOLS = /** @type {const} */ (['udp', 'http']);

/** @param {string[]} addresses */
const found = (addresses) => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string[]>} table what each name is looked up as
 */
function answerNames(t, table) {
  t.mock.method(dns, 'lookup', async (/** @type {string} */ name) => {
    if (!table[name]) throw Object.assign(new Error(`no ${name}`), { code: 'ENOTFOUND' });
    return found(table[name]);
  });
}

/** @param {Array<[string, number]>} peers */
const compactPeers = (peers) => Buffer.concat(peers.map(([address, port]) => compact(port, address)));

/**
 * A tracker on 127.0.0.1 that lists the given peers, or does what `handler` says.
 * @param {import('node:test').TestContext} t
 * @param {'udp'|'http'} protocol
 * @param {{peers?: Array<[string, number]>, handler?: import('node:http').RequestListener,
 *   hold?: Promise<void>}} [options]
 */
async function tracker(t, protocol, { peers = [], handler, hold } = {}) {
  const seen = { requests: 0 };
  const list = compactPeers(peers);
  const stub =
    protocol === 'http'
      ? await startHttpTrackerStub(async (req, res) => {
          seen.requests += 1;
          await hold;
          if (handler) handler(req, res);
          else sendBencoded(res, { interval: 900, peers: list });
        })
      : await startUdpTrackerStub({
          onConnect: ({ transactionId }, respond) => {
            seen.requests += 1;
            respond(buildConnectResponse(transactionId, 7n));
          },
          onAnnounce: async ({ transactionId }, respond) => {
            await hold;
            respond(buildAnnounceResponse(transactionId, { peers: list }));
          },
        });
  t.after(() => stub.close());
  return {
    seen,
    port: stub.port,
    /** @param {string} host */
    at: (host) => `${protocol}://${host}:${stub.port}/announce`,
  };
}

/** @param {() => boolean} done @param {string} what */
async function until(done, what) {
  const end = Date.now() + 5_000;
  while (!done()) {
    assert.ok(Date.now() < end, `waited too long for ${what}`);
    await sleep(5);
  }
}

/**
 * Runs one lookup with these trackers until each has answered or failed.
 * @param {import('node:test').TestContext} t
 * @param {{caller?: string[], magnet?: string[]}} trackers
 */
function discover(t, { caller = [], magnet = [] }) {
  const all = [...new Set([...caller, ...magnet])];
  const dht = Object.assign(new EventEmitter(), { lookup() {} });
  const discovery = new PeerDiscovery({
    dht,
    infoHash: INFO_HASH,
    trackers: all,
    magnetTrackers: magnetOnlyTrackers(all, caller),
    peerId: Buffer.alloc(20),
    port: 6881,
  });
  const peers = /** @type {string[]} */ ([]);
  const warnings = /** @type {string[]} */ ([]);
  discovery.on('peer', (peer) => peers.push(`${peer.host}:${peer.port}`));
  discovery.on('warning', (error) => warnings.push(`${error.message} ${/** @type {any} */ (error.cause)?.message}`));
  discovery.start();
  t.after(() => discovery.destroy());
  return { dht, discovery, peers, warnings };
}

/** @param {ReturnType<typeof discover>} lookup @param {string} peer */
const named = (lookup, peer) => until(() => lookup.peers.includes(peer), `${peer}, ${lookup.warnings}`);

/** @param {'udp'|'http'} protocol @param {string} url @param {Record<string, any>} [extra] */
const announce = (protocol, url, extra) =>
  (protocol === 'udp' ? announceUdp : announceHttp)(url, { ...ANNOUNCE, ...extra });

/** @param {Promise<any>} promise @param {string} host */
async function refused(promise, host) {
  await assert.rejects(promise, (/** @type {any} */ error) => {
    const text = `${error.message}: ${error.cause?.message}`;
    assert.match(text, NOT_ALLOWED);
    assert.ok(text.includes(host), text);
    assert.equal(error.retryAfterMs, undefined, 'it is asked again later');
    return true;
  });
}

const reached = () => udp.sent.length + web.connected.length;

for (const protocol of PROTOCOLS) {
  for (const [host, address] of /** @type {Array<[string, string]>} */ ([
    ['127.0.0.1', '127.0.0.1'],
    ['[::1]', '::1'],
    ['10.0.0.1', '10.0.0.1'],
    ['[::ffff:127.0.0.1]', '::ffff:7f00:1'],
    [`private-${protocol}.test`, '192.168.0.9'],
  ])) {
    test(`${protocol}: a magnet's tracker at ${host} is refused, and nothing is opened`, async (t) => {
      answerNames(t, { [host]: [address] });
      const stub = await tracker(t, protocol);
      const before = { reached: reached(), sockets: udp.sockets };
      await refused(announce(protocol, stub.at(host)), host.endsWith('.test') ? host : '');
      assert.equal(stub.seen.requests, 0);
      assert.equal(reached(), before.reached);
      assert.equal(udp.sockets, before.sockets);
    });
  }
}

for (const host of ['2130706433', '0x7f.1']) {
  test(`udp: a magnet's tracker at ${host}, which a system may take for 127.0.0.1, is refused`, async (t) => {
    answerNames(t, { [host]: ['127.0.0.1'] });
    const stub = await tracker(t, 'udp');
    await refused(announce('udp', stub.at(host)), host);
    assert.equal(stub.seen.requests, 0);
  });
}

for (const protocol of PROTOCOLS) {
  test(`${protocol}: the caller's local tracker is used, and its local peers are named`, async (t) => {
    answerNames(t, { [`mine-${protocol}.test`]: ['192.168.0.9'] });
    const stub = await tracker(t, protocol, {
      peers: [
        ['192.168.0.7', 1],
        ['127.0.0.1', 2],
        [PUBLIC, 3],
      ],
    });
    for (const host of ['127.0.0.1', `mine-${protocol}.test`]) {
      const lookup = discover(t, { caller: [stub.at(host)] });
      await named(lookup, `${PUBLIC}:3`);
      assert.deepEqual(lookup.peers, ['192.168.0.7:1', '127.0.0.1:2', `${PUBLIC}:3`]);
    }
  });

  test(`${protocol}: a tracker that the magnet and the caller both name is the caller's`, async (t) => {
    const stub = await tracker(t, protocol, { peers: [['192.168.0.7', 1]] });
    const url = stub.at('127.0.0.1');
    const lookup = discover(t, { caller: [url], magnet: [url] });
    await named(lookup, '192.168.0.7:1');
  });

  const mixed = /** @type {Array<[string, string, string[]]>} */ ([
    ['at a public address', PUBLIC, []],
    ['with a public and a private address', `both-${protocol}.test`, ['10.0.0.1', PUBLIC]],
  ]);
  for (const [what, host, addresses] of mixed) {
    test(`${protocol}: of the peers of the caller's tracker ${what} only the public one is named`, async (t) => {
      answerNames(t, { [host]: addresses });
      const stub = await tracker(t, protocol, {
        peers: [
          ['192.168.0.7', 1],
          [PUBLIC_2, 2],
        ],
      });
      const lookup = discover(t, { caller: [stub.at(host)] });
      await named(lookup, `${PUBLIC_2}:2`);
      assert.deepEqual(lookup.peers, [`${PUBLIC_2}:2`]);
    });
  }

  test(`${protocol}: of the peers of a magnet's tracker the local ones are not named`, async (t) => {
    const stub = await tracker(t, protocol, {
      peers: [
        ['192.168.0.7', 1],
        ['127.0.0.1', 2],
        [PUBLIC_2, 3],
      ],
    });
    const lookup = discover(t, { magnet: [stub.at(PUBLIC)] });
    await named(lookup, `${PUBLIC_2}:3`);
    assert.deepEqual(lookup.peers, [`${PUBLIC_2}:3`]);
    assert.deepEqual(lookup.warnings, [], 'refused peers are dropped without a word');
  });

  for (const [byCaller, addresses] of /** @type {Array<[boolean, string[]]>} */ ([
    [false, ['10.0.0.1', PUBLIC]],
    [false, [PUBLIC, '10.0.0.1']],
    [true, ['10.0.0.1', PUBLIC]],
    [true, [PUBLIC, '10.0.0.1']],
  ])) {
    const whose = byCaller ? "the caller's" : "a magnet's";
    test(`${protocol}: of ${whose} name with ${addresses.join(' and ')} only the public one is used`, async (t) => {
      const host = `order-${protocol}-${byCaller}-${addresses[0]}.test`;
      answerNames(t, { [host]: addresses });
      const stub = await tracker(t, protocol);
      const before = { sent: udp.sent.length, connected: web.connected.length };
      await announce(protocol, stub.at(host), { byCaller });
      if (protocol === 'udp') {
        const toTracker = udp.sent.slice(before.sent).filter((entry) => entry.endsWith(`:${stub.port}`));
        assert.deepEqual([...new Set(toTracker)], [`${PUBLIC}:${stub.port}`]);
      } else assert.deepEqual(web.connected.slice(before.connected), [[PUBLIC]]);
    });
  }
}

test('of the allowed addresses the first IPv4 one is used, or else the first IPv6 one', async () => {
  const names = new TrackerNames(async () => found(['10.0.0.1', '2606:4700::1', PUBLIC_2, PUBLIC]));
  const before = udp.sent.length;
  await announceUdp('udp://first.test:9/a', { ...ANNOUNCE, names, retransmitScheduleMs: [20] }).catch(() => {});
  assert.equal(udp.sent[before], `${PUBLIC_2}:9`);
  const six = new TrackerNames(async () => found(['fd00::1', '2606:4700::1', '2606:4700::2']));
  await announceUdp('udp://six.test:9/a', { ...ANNOUNCE, names: six, retransmitScheduleMs: [20] }).catch(() => {});
  assert.equal(udp.sent.at(-1), '2606:4700::1:9');
});

test("a caller's name with a public IPv6 address is local only while IPv6 is blocked", async (t) => {
  t.after(() => configure({ blockIpv6: false }));
  const names = new TrackerNames(async () => found(['10.0.0.1', '2606:4700::1']));
  const opts = { ...ANNOUNCE, names, byCaller: true, retransmitScheduleMs: [20] };
  await announceUdp('udp://home.test:9/a', opts).catch(() => {});
  assert.equal(udp.sent.at(-1), '2606:4700::1:9');
  configure({ blockIpv6: true });
  await announceUdp('udp://home.test:9/a', opts).catch(() => {});
  assert.equal(udp.sent.at(-1), '10.0.0.1:9');
});

test("a caller's tracker cannot redirect to its own name to reach a private address of it", async (t) => {
  answerNames(t, { 'steering.test': [PUBLIC, '10.0.0.1'] });
  const inside = await tracker(t, 'http');
  const outside = await tracker(t, 'http', {
    handler: (_req, res) => res.writeHead(302, { location: inside.at('steering.test') }).end(),
  });
  const before = web.connected.length;
  await announce('http', outside.at('steering.test'), { byCaller: true });
  assert.deepEqual(web.connected.slice(before), [[PUBLIC], [PUBLIC]]);
});

test('a tracker whose name changes to a private address meanwhile cannot redirect there', async (t) => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  let address = PUBLIC;
  const names = new TrackerNames(async () => found([address]));
  const outside = await tracker(t, 'http', {
    handler: (req, res) => {
      // By now the answer is no longer remembered.
      address = '10.0.0.1';
      now += 5 * 60_000;
      if (req.url === '/chosen') sendBencoded(res, { interval: 60, peers: compactPeers([['10.0.0.2', 1]]) });
      else res.writeHead(302, { location: '/chosen' }).end();
    },
  });
  const before = web.connected.length;
  const { local } = await announce('http', outside.at('turns.test'), { names, byCaller: true });
  assert.deepEqual(web.connected.slice(before), [[PUBLIC], [PUBLIC]]);
  assert.equal(local, false);
});

test('a network that is blocked while a tracker is answering is not redirected to', async (t) => {
  const outside = await tracker(t, 'http', {
    handler: (_req, res) => {
      setRules(t, { blockedNetworks: [PUBLIC] });
      res.writeHead(302, { location: '/again' }).end();
    },
  });
  answerNames(t, { 'mixed.test': [PUBLIC, '10.0.0.1'] });
  await refused(announce('http', outside.at('mixed.test'), { byCaller: true }), 'mixed.test');
  assert.equal(outside.seen.requests, 1);
});

for (const protocol of PROTOCOLS) {
  test(`${protocol}: the one public IPv4 address of a name with many others is not lost`, async (t) => {
    const name = `many-kinds-${protocol}.test`;
    const ipv6 = Array.from({ length: 12 }, (_, i) => `2606:4700::${i + 1}`);
    answerNames(t, { [name]: ['10.0.0.1', ...ipv6, PUBLIC] });
    setRules(t, { blockIpv6: true });
    const stub = await tracker(t, protocol);
    for (const byCaller of [true, false]) {
      const { local } = await announce(protocol, stub.at(name), { byCaller });
      assert.equal(local, false);
    }
    assert.equal(stub.seen.requests, 2);
  });

  test(`${protocol}: a public address is found behind any number of private ones`, async (t) => {
    const name = `many-private-${protocol}.test`;
    const many = Array.from({ length: 30 }, (_, i) => `10.0.0.${i + 1}`);
    answerNames(t, { [name]: [...many, PUBLIC] });
    const stub = await tracker(t, protocol, { peers: [['192.168.0.7', 1]] });
    const { local } = await announce(protocol, stub.at(name), { byCaller: true });
    assert.equal(stub.seen.requests, 1);
    assert.equal(local, false);
  });
}

for (const [by, target] of /** @type {Array<[string, string]>} */ ([
  ['number', '10.0.0.1'],
  ['name', 'inside.test'],
  ['number, to the machine itself', '127.0.0.1'],
])) {
  test(`a magnet's tracker that redirects to a private address by ${by} is refused at that hop`, async (t) => {
    answerNames(t, { 'inside.test': ['10.0.0.1'] });
    const inside = await tracker(t, 'http');
    const outside = await tracker(t, 'http', {
      handler: (_req, res) => res.writeHead(302, { location: inside.at(target) }).end(),
    });
    await refused(announce('http', outside.at(PUBLIC)), target);
    assert.equal(outside.seen.requests, 1);
    assert.equal(inside.seen.requests, 0);
  });
}

test("the caller's local tracker may redirect to another port of its host, and names local peers", async (t) => {
  const second = await tracker(t, 'http', { peers: [['192.168.0.7', 1]] });
  const first = await tracker(t, 'http', {
    handler: (_req, res) => res.writeHead(302, { location: second.at('127.0.0.1') }).end(),
  });
  const lookup = discover(t, { caller: [first.at('127.0.0.1')] });
  await named(lookup, '192.168.0.7:1');
});

for (const [to, host] of /** @type {Array<[string, string]>} */ ([
  ['localhost', 'localhost'],
  ['another local host', '10.0.0.1'],
])) {
  test(`the caller's local tracker may not redirect to ${to}`, async (t) => {
    answerNames(t, { localhost: ['127.0.0.1'] });
    const second = await tracker(t, 'http');
    const first = await tracker(t, 'http', {
      handler: (_req, res) => res.writeHead(302, { location: second.at(host) }).end(),
    });
    await refused(announce('http', first.at('127.0.0.1'), { byCaller: true }), host);
    assert.equal(second.seen.requests, 0);
  });
}

test('once a redirect has left the host of the caller, coming back to it does not help', async (t) => {
  let back = '';
  const away = await tracker(t, 'http', { handler: (_req, res) => res.writeHead(302, { location: back }).end() });
  const home = await tracker(t, 'http', {
    handler: (_req, res) => res.writeHead(302, { location: away.at(PUBLIC) }).end(),
  });
  back = home.at('127.0.0.1');
  await refused(announce('http', home.at('127.0.0.1'), { byCaller: true }), '127.0.0.1');
  assert.equal(home.seen.requests, 1);
});

for (const [what, between] of /** @type {Array<[string, string[]]>} */ ([
  ['to another public host', [PUBLIC_2]],
  ['away and back again', [PUBLIC_2, PUBLIC]],
])) {
  test(`after a redirect ${what} only public peers are named`, async (t) => {
    const last = await tracker(t, 'http', {
      peers: [
        ['192.168.0.7', 1],
        [PUBLIC_3, 2],
      ],
    });
    let next = last.at(between.at(-1) ?? '');
    for (const host of [...between.slice(0, -1).reverse()]) {
      const location = next;
      next = (await tracker(t, 'http', { handler: (_req, res) => res.writeHead(302, { location }).end() })).at(host);
    }
    const location = next;
    const first = await tracker(t, 'http', { handler: (_req, res) => res.writeHead(302, { location }).end() });
    const lookup = discover(t, { caller: [first.at(PUBLIC)] });
    await named(lookup, `${PUBLIC_3}:2`);
    assert.deepEqual(lookup.peers, [`${PUBLIC_3}:2`]);
  });
}

test('announces tell whether the tracker is a local one that stayed on its host', async (t) => {
  answerNames(t, { 'half.test': ['10.0.0.1', PUBLIC] });
  const viaUdp = await tracker(t, 'udp');
  const viaHttp = await tracker(t, 'http');
  const local = async (/** @type {'udp'|'http'} */ protocol, /** @type {string} */ url) =>
    /** @type {any} */ (await announce(protocol, url, { byCaller: true })).local;
  assert.equal(await local('udp', viaUdp.at('127.0.0.1')), true);
  assert.equal(await local('http', viaHttp.at('127.0.0.1')), true);
  assert.equal(await local('udp', viaUdp.at(PUBLIC)), false);
  assert.equal(await local('http', viaHttp.at(PUBLIC)), false);
  assert.equal(await local('udp', viaUdp.at('half.test')), false);
  assert.equal(await local('http', viaHttp.at('half.test')), false);
});

test('a name that was public and is private when it is asked for again is refused then', async (t) => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  let address = PUBLIC;
  const names = new TrackerNames(async () => found([address]));
  const stubs = { udp: await tracker(t, 'udp'), http: await tracker(t, 'http') };
  for (const protocol of PROTOCOLS) {
    await announce(protocol, stubs[protocol].at('turns.test'), { names });
  }
  address = '10.0.0.1';
  now += 5 * 60_000;
  for (const protocol of PROTOCOLS) {
    const before = stubs[protocol].seen.requests;
    await refused(announce(protocol, stubs[protocol].at('turns.test'), { names }), 'turns.test');
    assert.equal(stubs[protocol].seen.requests, before);
  }
});

/** @param {import('node:test').TestContext} t @param {Parameters<typeof configure>[0]} rules */
function setRules(t, rules) {
  t.after(() => configure({ blockedNetworks: [], blockIpv6: false }));
  configure(rules);
}

for (const protocol of PROTOCOLS) {
  test(`${protocol}: a blocked public network holds for the caller's tracker and for a magnet's`, async (t) => {
    const stub = await tracker(t, protocol);
    setRules(t, { blockedNetworks: [`${PUBLIC}/32`, '127.0.0.0/8'] });
    for (const host of [PUBLIC, '127.0.0.1']) {
      for (const byCaller of [true, false]) await refused(announce(protocol, stub.at(host), { byCaller }), host);
    }
    assert.equal(stub.seen.requests, 0);
  });

  test(`${protocol}: blocked networks hold for the peers of both kinds of tracker`, async (t) => {
    const stub = await tracker(t, protocol, {
      peers: [
        [PUBLIC_3, 1],
        ['192.168.0.7', 2],
        [PUBLIC_2, 3],
      ],
    });
    setRules(t, { blockedNetworks: [PUBLIC_3, '192.168.0.0/16'] });
    for (const trackers of [{ caller: [stub.at('127.0.0.1')] }, { magnet: [stub.at(PUBLIC)] }]) {
      const lookup = discover(t, trackers);
      await named(lookup, `${PUBLIC_2}:3`);
      assert.deepEqual(lookup.peers, [`${PUBLIC_2}:3`]);
    }
  });

  test(`${protocol}: blocked IPv6 holds, and an IPv4 address of the same name is used in its place`, async (t) => {
    const only = `only6-${protocol}.test`;
    const both = `both6-${protocol}.test`;
    answerNames(t, { [only]: ['2606:4700::1'], [both]: ['2606:4700::1', PUBLIC] });
    const stub = await tracker(t, protocol);
    setRules(t, { blockIpv6: true });
    for (const byCaller of [true, false]) {
      await refused(announce(protocol, stub.at(only), { byCaller }), only);
      await refused(announce(protocol, stub.at('[::1]'), { byCaller }), '::1');
    }
    const before = web.connected.length;
    await announce(protocol, stub.at(both));
    if (protocol === 'http') assert.deepEqual(web.connected.slice(before), [[PUBLIC]]);
    assert.equal(stub.seen.requests, 1);
  });

  test(`${protocol}: rules set while a tracker is answering hold for the peers it names`, async (t) => {
    /** @type {() => void} */
    let answer = () => {};
    const hold = new Promise((resolve) => {
      answer = () => resolve(undefined);
    });
    const stub = await tracker(t, protocol, {
      peers: [
        [PUBLIC_3, 1],
        [PUBLIC_2, 2],
      ],
      hold: /** @type {Promise<void>} */ (hold),
    });
    const lookup = discover(t, { caller: [stub.at('127.0.0.1')] });
    await until(() => stub.seen.requests === 1, 'the announce');
    setRules(t, { blockedNetworks: [PUBLIC_3] });
    answer();
    await named(lookup, `${PUBLIC_2}:2`);
    assert.deepEqual(lookup.peers, [`${PUBLIC_2}:2`]);
  });
}

test('a DHT peer is named only if it is public', (t) => {
  const { dht, peers } = discover(t, {});
  const hash = Buffer.from(INFO_HASH, 'hex');
  for (const host of ['192.168.0.7', '127.0.0.1', '10.1.2.3', '169.254.0.1', PUBLIC]) {
    dht.emit('peer', { host, port: 1 }, hash, { address: PUBLIC_2, port: 1 });
  }
  assert.deepEqual(peers, [`${PUBLIC}:1`]);
});

test('a DHT peer in a blocked network is not named, from when the network is blocked', (t) => {
  const { dht, peers } = discover(t, {});
  const hash = Buffer.from(INFO_HASH, 'hex');
  const give = () => {
    for (const host of [PUBLIC_3, PUBLIC_2]) dht.emit('peer', { host, port: 1 }, hash, undefined);
  };
  give();
  setRules(t, { blockedNetworks: [PUBLIC_3] });
  give();
  assert.deepEqual(peers, [`${PUBLIC_3}:1`, `${PUBLIC_2}:1`, `${PUBLIC_2}:1`]);
});

test('200 peers are checked against 1,000 blocked networks in under 50 ms of processor time', (t) => {
  const networks = Array.from({ length: 1_000 }, (_, n) => `11.${n >> 8}.${n & 255}.0/24`);
  setRules(t, { blockedNetworks: networks });
  const { dht, peers } = discover(t, {});
  const hash = Buffer.from(INFO_HASH, 'hex');
  const give = (/** @type {string} */ host) => dht.emit('peer', { host, port: 1 }, hash, undefined);
  // The first question reads the machine's interfaces.
  give(PUBLIC);
  const before = cpuTime();
  for (let n = 0; n < 200; n += 1) give(`93.184.217.${n}`);
  const spent = cpuTime() - before;
  assert.equal(peers.length, 201);
  assert.ok(spent < 50, `${spent} ms`);
});
