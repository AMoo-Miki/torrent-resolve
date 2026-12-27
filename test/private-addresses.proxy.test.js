/**
 * Trackers behind a proxy, which looks names up itself and connects where this program can't see. The
 * announces run in a process of their own, since Node reads the proxy settings when it starts. The
 * proxy is on 127.0.0.1, answers everything itself and passes nothing on.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import bencode from 'bencode';
import { compact } from './helpers/dht-stub.js';
import { PUBLIC } from './helpers/public-udp.js';
import { runSource } from './helpers/run-child.js';

const [MAJOR, MINOR] = process.versions.node.split('.').map(Number);
const HAS_ENV_PROXY = MAJOR > 24 || (MAJOR === 24 && MINOR >= 5) || (MAJOR === 22 && MINOR >= 21);

const PEERS = Buffer.concat([compact(1, '192.168.0.7'), compact(2, PUBLIC)]);
const url = (/** @type {string} */ path) => new URL(path, import.meta.url).href;

const SCRIPT = `
  import dns from 'node:dns/promises';
  import { EventEmitter } from 'node:events';
  import { announceHttp } from ${JSON.stringify(url('../src/tracker/http-tracker.js'))};
  import { PeerDiscovery } from ${JSON.stringify(url('../src/peer-discovery.js'))};
  import { configure } from ${JSON.stringify(url('../src/configure.js'))};

  const table = { 'public.test': '${PUBLIC}', 'private.test': '10.0.0.1' };
  dns.lookup = async (name) => {
    // Not found at first, and from then on at a private address.
    if (name === 'turns.test' && !table[name]) {
      table[name] = '10.0.0.1';
      throw Object.assign(new Error('not found here'), { code: 'ENOTFOUND' });
    }
    if (!table[name]) throw Object.assign(new Error('not found here'), { code: 'ENOTFOUND' });
    return [{ address: table[name], family: 4 }];
  };
  const opts = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881 };
  const announce = async (label, address, byCaller) => {
    try {
      const { local } = await announceHttp(address, { ...opts, byCaller });
      console.log(JSON.stringify({ label, ended: 'answered', local }));
    } catch (error) {
      const why = error.message + ' ' + error.cause?.message;
      console.log(JSON.stringify({ label, ended: why.includes('not allowed') ? 'not allowed' : 'failed' }));
    }
  };

  for (const host of ['10.0.0.1', '127.0.0.1', '[::1]', 'private.test', 'unseen.test', 'public.test']) {
    await announce('magnet ' + host, 'http://' + host + '/magnet', false);
  }
  for (const host of ['10.0.0.1', 'private.test', 'unseen.test', 'public.test']) {
    await announce('caller ' + host, 'http://' + host + '/caller', true);
  }
  await announce('magnet to a private address', 'http://public.test/to-private', false);
  await announce('magnet to a name not found here', 'http://public.test/to-unseen', false);
  await announce('caller to its own name, now private', 'http://turns.test/to-itself', true);
  configure({ blockedNetworks: ['10.0.0.0/8'] });
  await announce('caller private.test, blocked', 'http://private.test/blocked', true);
  configure({ blockedNetworks: [] });

  const discovery = new PeerDiscovery({
    dht: Object.assign(new EventEmitter(), { lookup() {} }),
    infoHash: 'ab'.repeat(20),
    trackers: ['http://unseen.test/peers'],
    peerId: Buffer.alloc(20),
    port: 6881,
  });
  const peers = [];
  // The timers of a lookup do not keep a process alive by themselves.
  const waiting = setTimeout(() => {}, 10_000);
  await new Promise((resolve) => {
    discovery.on('peer', (peer) => {
      peers.push(peer.host);
      if (peer.host === '${PUBLIC}') resolve();
    });
    discovery.start();
  });
  clearTimeout(waiting);
  discovery.destroy();
  console.log(JSON.stringify({ peers }));
`;

test('behind a proxy, only what was checked here or named by the caller is asked for', {
  skip: !HAS_ENV_PROXY && 'this Node has no NODE_USE_ENV_PROXY for node:http',
}, async (t) => {
  /** @type {string[]} */
  const asked = [];
  const proxy = http.createServer((req, res) => {
    const target = new URL(/** @type {string} */ (req.url));
    asked.push(`${target.host}${target.pathname}`);
    const to = {
      '/to-private': 'http://10.0.0.1/there',
      '/to-unseen': 'http://unseen.test/there',
      '/to-itself': '/there',
    }[target.pathname];
    if (to) res.writeHead(302, { location: to }).end();
    else res.end(bencode.encode({ interval: 900, peers: PEERS }));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const before = { ...process.env };
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  });
  for (const name of Object.keys(process.env)) {
    if (/^(https?|no)_proxy$/i.test(name)) delete process.env[name];
  }
  const { port } = /** @type {import('node:net').AddressInfo} */ (proxy.address());
  Object.assign(process.env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${port}` });

  const { results, failure } = await runSource(SCRIPT);
  assert.equal(failure, null);
  const peers = results.pop();
  assert.deepEqual(
    results.map(({ label, ended, local }) => [label, ended, local]),
    [
      ['magnet 10.0.0.1', 'not allowed', undefined],
      ['magnet 127.0.0.1', 'not allowed', undefined],
      ['magnet [::1]', 'not allowed', undefined],
      ['magnet private.test', 'not allowed', undefined],
      ['magnet unseen.test', 'failed', undefined],
      ['magnet public.test', 'answered', false],
      ['caller 10.0.0.1', 'answered', true],
      ['caller private.test', 'answered', true],
      ['caller unseen.test', 'answered', false],
      ['caller public.test', 'answered', false],
      ['magnet to a private address', 'not allowed', undefined],
      ['magnet to a name not found here', 'failed', undefined],
      ['caller to its own name, now private', 'answered', false],
      ['caller private.test, blocked', 'not allowed', undefined],
    ],
  );
  // A caller's tracker that only the proxy can find may be a public one.
  assert.deepEqual(peers.peers, [PUBLIC]);
  assert.deepEqual(asked, [
    'public.test/magnet',
    '10.0.0.1/caller',
    'private.test/caller',
    'unseen.test/caller',
    'public.test/caller',
    'public.test/to-private',
    'public.test/to-unseen',
    'turns.test/to-itself',
    'turns.test/there',
    'unseen.test/peers',
  ]);
});
