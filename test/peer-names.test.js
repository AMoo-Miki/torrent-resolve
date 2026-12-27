/**
 * Peers that an HTTP tracker lists by host name. No test asks a real DNS server or leaves the machine.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import bencode from 'bencode';
import { countRuleChanges, isAllowedAddress } from '../src/address-rules.js';
import { configure } from '../src/configure.js';
import { fetchMetadataFromPeer } from '../src/metadata-exchange.js';
import { countLimitChanges, maxPeersPerReply, resetPeerLimits } from '../src/peer-limits.js';
import { PeerDiscovery } from '../src/peer-discovery.js';
import { resolveByInfoHash } from '../src/resolve-magnet.js';
import { announceHttp, readListedPeers } from '../src/tracker/http-tracker.js';
import { TorrentResolveError } from '../src/errors.js';
import { sendBencoded, startHttpTrackerStub } from './helpers/http-tracker-stub.js';
import { namingClient, noDns, stubDns, systemNames, until } from './helpers/peer-names.js';
import { startPeer } from './helpers/peer-stub.js';

noDns();
afterEach(() => {
  resetPeerLimits();
  configure({ blockedNetworks: [], blockIpv6: false, resolvePeerNames: false });
});

const INFO_HASH = 'a'.repeat(40);
const on = () => configure({ resolvePeerNames: true });
const fakeDht = () => Object.assign(new EventEmitter(), { lookup() {}, address: () => ({ port: 12345 }) });
const list = (/** @type {Array<{ip: string, port: number}>} */ peers) => Buffer.from(bencode.encode(peers));
const named = (/** @type {string[]} */ names, port = 6881) => names.map((ip) => ({ ip, port }));

/** A tracker of the caller's on 127.0.0.1 that lists what `peers` gives. */
async function tracker(t, peers, fields = {}) {
  const seen = { requests: 0 };
  const stub = await startHttpTrackerStub((_request, response) => {
    seen.requests += 1;
    sendBencoded(response, { interval: 900, peers: peers(), ...fields });
  });
  t.after(() => stub.close());
  return { url: stub.url, seen };
}

/** The peers that one search hears of. */
function discover(t, trackers) {
  const discovery = new PeerDiscovery({
    dht: fakeDht(),
    infoHash: INFO_HASH,
    trackers,
    peerId: Buffer.alloc(20),
    port: 6881,
  });
  t.after(() => discovery.destroy());
  const peers = [];
  discovery.on('peer', ({ host, port }) => peers.push(`${host} ${port}`));
  discovery.on('warning', (warning) => assert.fail(warning));
  discovery.start();
  return { discovery, peers };
}

/** A call for one torrent, with a real search and real connections. */
function call(t, trackers, fetch = fetchMetadataFromPeer, infoHash = INFO_HASH) {
  const dht = fakeDht();
  const controller = new AbortController();
  const deps = { getSharedDht: async () => dht, PeerDiscovery, fetchMetadataFromPeer: fetch };
  const args = { infoHash, magnetAnnounce: [], untrustedName: null };
  const promise = resolveByInfoHash({ ...args, opts: { trackers, signal: controller.signal } }, deps);
  promise.catch(() => {});
  t.after(async () => {
    controller.abort();
    await Promise.allSettled([promise]);
  });
  return promise;
}

test('off, a list with names and addresses gives the addresses only, and nothing is looked up', async (t) => {
  const looked = systemNames(t, { peer0: ['127.0.0.1'] });
  const stub = await tracker(t, () => [...named(['peer0', 'peer.example.com']), { ip: '127.0.0.3', port: 1 }]);
  const { peers } = discover(t, [stub.url]);
  await until(() => peers.length > 0, 'the address');
  await sleep(50);
  assert.deepEqual(peers, ['127.0.0.3 1']);
  assert.deepEqual(looked, []);
});

test('on, a peer listed by name is looked up, connected to, and gives the metadata', async (t) => {
  on();
  const peer = await startPeer();
  t.after(() => peer.close());
  systemNames(t, { peer1: ['127.0.0.1'] });
  const stub = await tracker(t, () => named(['peer1'], peer.port));
  const torrent = await call(t, [stub.url], fetchMetadataFromPeer, peer.infoHash);
  assert.equal(torrent.name, 'n');
  assert.equal(peer.seen.connections, 1);
});

test('resolvePeerNames takes true and false, and refuses anything else', () => {
  for (const value of [true, false]) assert.doesNotThrow(() => configure({ resolvePeerNames: value }));
  for (const [value, got] of [
    [1, 'number'],
    ['true', 'string'],
    [null, 'null'],
    [undefined, 'undefined'],
  ]) {
    assert.throws(
      () => configure(/** @type {any} */ ({ resolvePeerNames: value })),
      (error) =>
        error instanceof TorrentResolveError &&
        error.message === `Invalid resolvePeerNames: expected true or false, got ${got}`,
    );
  }
});

test('one bad setting next to good ones sets none, whichever of them is bad', () => {
  const good = { blockedNetworks: ['11.9.0.0/16'], maxPeersPerReply: 300, resolvePeerNames: true };
  const bad = { blockedNetworks: ['nonsense'], maxPeersPerReply: 0, resolvePeerNames: 1 };
  for (const [name, value] of Object.entries(bad)) {
    const before = [countRuleChanges(), countLimitChanges()];
    assert.throws(
      () => configure(/** @type {any} */ ({ ...good, [name]: value })),
      (error) => error instanceof TorrentResolveError && error.message.startsWith(`Invalid ${name}: `),
    );
    assert.equal(maxPeersPerReply(), 200);
    assert.equal(isAllowedAddress('11.9.0.1'), true);
    assert.deepEqual([countRuleChanges(), countLimitChanges()], before);
    assert.deepEqual(readListedPeers(list(named(['peer.example.com'])), 0), [], `${name}: names stay off`);
  }
});

const read = (/** @type {string} */ ip) => readListedPeers(list(named([ip])), 0);
const label = 'a'.repeat(63);
const LONGEST = `${label}.${label}.${label}.${'b'.repeat(61)}`;

test('a name is read in lower case and without its last dot, up to 253 bytes', () => {
  on();
  assert.equal(LONGEST.length, 253);
  for (const [ip, name] of [
    ['PEER.Example.com.', 'peer.example.com'],
    ['peer1', 'peer1'],
    ['a_b-c.d', 'a_b-c.d'],
    [LONGEST, LONGEST],
    [`${LONGEST}.`, LONGEST],
  ]) {
    assert.deepEqual(read(ip), [{ name, port: 6881 }], ip);
  }
});

test('what is not a name or an address is skipped', () => {
  on();
  for (const ip of [
    '',
    `${LONGEST}c`,
    `${'a'.repeat(64)}.example`,
    'peer.example..',
    '.peer.example',
    'peer..example',
    '.',
    'peer .example',
    'peer\0.example',
    'pe\xe9r.example',
    'peer%.example',
    'http://peer.example/',
    'peer.example:80',
    'fe80::1%eth0',
    '1.2.3.4%1',
  ]) {
    assert.deepEqual(read(ip), [], JSON.stringify(ip));
  }
});

test('a name counts towards maxPeersPerReply, and does not while the setting is off', () => {
  configure({ maxPeersPerReply: 2 });
  const peers = list(named(['a.example', 'b.example', '11.0.0.1', '11.0.0.2']));
  const first = () => 0;
  assert.deepEqual(
    readListedPeers(peers, 0, first).map(({ host }) => host),
    ['11.0.0.1', '11.0.0.2'],
  );
  on();
  assert.deepEqual(
    readListedPeers(peers, 0, first).map((peer) => peer.name),
    ['a.example', 'b.example'],
  );
});

test('announceHttp hands on the names of both lists with the addresses', async (t) => {
  on();
  const stub = await tracker(t, () => named(['a.example', '11.0.0.1']), {
    peers6: named(['b.example'], 2),
  });
  const { peers } = await announceHttp(stub.url, {
    infoHash: Buffer.alloc(20),
    peerId: Buffer.alloc(20),
    port: 1,
    byCaller: true,
  });
  assert.deepEqual(peers, [
    { name: 'a.example', port: 6881 },
    { host: '11.0.0.1', port: 6881 },
    { name: 'b.example', port: 2 },
  ]);
});

const ownAddress = Object.values(os.networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find(({ internal, family }) => !internal && family === 'IPv4')?.address;

test("a stranger's name that leads to a refused address gives no peer", async (t) => {
  on();
  const table = {
    'loop.example': ['127.0.0.1'],
    'private.example': ['10.0.0.1'],
    'metadata.example': ['169.254.169.254'],
    'loop6.example': ['::1'],
    'mapped.example': ['::ffff:10.0.0.1'],
    'own.example': [ownAddress ?? '127.0.0.2'],
  };
  const dns = await stubDns(t, (name, type) => {
    const v6 = table[name].filter((address) => address.includes(':'));
    const v4 = table[name].filter((address) => !address.includes(':'));
    const given = type === 'A' ? v4 : v6;
    return given.length > 0 ? given : 'ENODATA';
  });
  const { name, peers } = namingClient(t);
  await name(Object.keys(table));
  await until(() => dns.asked.length === 12, 'both kinds to be asked');
  await sleep(50);
  assert.deepEqual(peers, []);
});

test("a stranger's name gives its first public address, also from AAAA when A has none", async (t) => {
  on();
  const dns = await stubDns(t, (name, type) => {
    if (name === 'both.example') return ['10.0.0.1', '11.0.0.1', '11.0.0.2'];
    return type === 'A' ? ['192.168.0.1'] : ['fd00::1', '2a00:1450::1'];
  });
  const { name, hosts } = namingClient(t);
  await name(['both.example', 'six.example']);
  await until(() => hosts().length === 2, 'both');
  await sleep(50);
  assert.deepEqual(hosts().sort(), ['11.0.0.1', '2a00:1450:0:0:0:0:0:1']);
  assert.deepEqual(dns.asked.sort(), ['A both.example', 'A six.example', 'AAAA six.example']);
});

test("a local tracker of the caller's names a local peer, which is used, and only public addresses if any", async (t) => {
  on();
  systemNames(t, { localpeer: ['127.0.0.5'], mixedpeer: ['127.0.0.6', '11.0.0.6'] });
  const stub = await tracker(t, () => named(['localpeer', 'mixedpeer']));
  const { peers } = discover(t, [stub.url]);
  await until(() => peers.length === 2, 'both');
  assert.deepEqual(peers.sort(), ['11.0.0.6 6881', '127.0.0.5 6881']);
});

test("a stranger's name that only a local network would know is not asked", async (t) => {
  on();
  const dns = await stubDns(t, () => ['11.0.0.1']);
  const { name, peers } = namingClient(t);
  const local = ['router', 'nas.local', 'x.localhost', 'x.localdomain', 'x.internal', 'x.intranet', 'x.private'];
  await name([...local, 'x.lan', 'x.home', 'x.corp', 'x.test', 'x.onion', 'x.home.arpa', '1.2.3.4', '127.1']);
  await name(['peer.example.com']);
  await until(() => peers.length === 1, 'the public one');
  await sleep(50);
  assert.deepEqual(dns.asked, ['A peer.example.com']);
});

test('the same, as a tracker writes them, with capitals and a last dot', async (t) => {
  on();
  const dns = await stubDns(t, () => ['11.0.0.1']);
  const { client, peers } = namingClient(t);
  const read = readListedPeers(list(named(['NAS.LOCAL.', '1.2.3.4.', 'PEER.example.com', 'peer.example.com.'])), 0);
  await client._emitPeers(read, 'http://tracker/announce', false);
  await until(() => peers.length > 0, 'the peer');
  await sleep(50);
  assert.equal(peers.length, 1);
  assert.deepEqual(dns.asked, ['A peer.example.com']);
});

test("one URL that is first public and then local leaves the first name a stranger's", async (t) => {
  on();
  const looked = systemNames(t, { 'x.example': ['127.0.0.7'] });
  const dns = await stubDns(t, () => ['11.0.0.7']);
  const { name, peers } = namingClient(t);
  await name(['x.example']);
  await name(['x.example'], { byCaller: true });
  await until(() => peers.length === 2, 'both');
  assert.deepEqual(peers.map(({ host, byCaller }) => `${host} ${byCaller}`).sort(), [
    '11.0.0.7 false',
    '127.0.0.7 true',
  ]);
  assert.deepEqual([looked, dns.asked], [['x.example'], ['A x.example']]);
});

test('blockedNetworks and blockIpv6 hold for what a name leads to, also when set while it is asked', async (t) => {
  on();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const dns = await stubDns(t, async (name, type) => {
    await held;
    if (name === 'blocked.example') return type === 'A' ? ['11.9.0.1'] : 'ENODATA';
    return type === 'A' ? 'ENODATA' : ['2a00:1450::1'];
  });
  const { name, peers } = namingClient(t);
  await name(['blocked.example', 'six.example']);
  await until(() => dns.asked.length === 2, 'the questions');
  configure({ blockedNetworks: ['11.9.0.0/16'], blockIpv6: true });
  release();
  await sleep(150);
  assert.deepEqual(peers, []);
  assert.deepEqual(dns.asked.sort(), ['A blocked.example', 'A six.example']);
});

test('the connection goes to the address that was checked, after one lookup', async (t) => {
  on();
  let answers = 0;
  t.mock.method((await import('node:dns/promises')).default, 'lookup', async () => {
    answers += 1;
    return [{ address: answers === 1 ? '127.0.0.8' : '127.0.0.9', family: 4 }];
  });
  const stub = await tracker(t, () => named(['rebinding']));
  const dialed = [];
  call(
    t,
    [stub.url],
    async ({ host }) => {
      dialed.push(host);
      return new Promise(() => {});
    },
    'b'.repeat(40),
  );
  await until(() => dialed.length > 0, 'the connection');
  await sleep(50);
  assert.deepEqual(dialed, ['127.0.0.8']);
  assert.equal(answers, 1);
});

test('100 names that lead to one address give at most 4 connections to it', async (t) => {
  on();
  const names = Array.from({ length: 100 }, (_, i) => `one${i}`);
  systemNames(t, Object.fromEntries(names.map((name) => [name, ['127.0.0.10']])));
  const stub = await tracker(t, () => names.map((ip, i) => ({ ip, port: 1000 + i })));
  const dialed = [];
  call(
    t,
    [stub.url],
    async ({ host }) => {
      dialed.push(host);
      return new Promise(() => {});
    },
    'c'.repeat(40),
  );
  await until(() => dialed.length >= 4, 'the connections');
  await sleep(700);
  assert.deepEqual(dialed, Array(4).fill('127.0.0.10'));
});

test('an IPv6 peer listed by name and also in peers6 is one peer', async (t) => {
  on();
  systemNames(t, { peer6: ['::1'] });
  const stub = await tracker(t, () => named(['peer6'], 5), {
    peers6: Buffer.from([...Array(15).fill(0), 1, 0, 5]),
  });
  const dialed = [];
  call(
    t,
    [stub.url],
    async ({ host }) => {
      dialed.push(host);
      return new Promise(() => {});
    },
    'd'.repeat(40),
  );
  await until(() => dialed.length > 0, 'the connection');
  await sleep(100);
  assert.deepEqual(dialed, ['0:0:0:0:0:0:0:1']);
});

test("a zone that a caller's local name gives is kept", async (t) => {
  on();
  systemNames(t, { zoned: ['fe80::1%eth0'] });
  const stub = await tracker(t, () => named(['zoned']));
  const { peers } = discover(t, [stub.url]);
  await until(() => peers.length > 0, 'the peer');
  assert.deepEqual(peers, ['fe80:0:0:0:0:0:0:1%eth0 6881']);
});

test('50 names in one reply, each answered in 10 ms, all reach the queue within a second', async (t) => {
  on();
  await stubDns(t, async () => {
    await sleep(10);
    return ['11.0.0.1'];
  });
  const { name, peers } = namingClient(t);
  const startedAt = performance.now();
  await name(Array.from({ length: 50 }, (_, i) => `n${i}.example`));
  await until(() => peers.length === 50, 'all of them');
  assert.ok(performance.now() - startedAt < 1_000);
});
