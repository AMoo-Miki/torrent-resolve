/**
 * Which DHT nodes the program asks. Nothing leaves the machine: public and private addresses are
 * stood in for by 127.0.0.1, while the rules stay in force.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { configure } from '../src/configure.js';
import { getSharedDht, shutdownSharedDht } from '../src/shared-dht.js';
import { compact, keepOffTheNetwork, pause, reply, stubNode, until } from './helpers/dht-stub.js';
import { PUBLIC, PUBLIC_2, standForPublicUdp } from './helpers/public-udp.js';

keepOffTheNetwork();
const udp = standForPublicUdp();

const nodes = /** @type {Array<Awaited<ReturnType<typeof stubNode>>>} */ ([]);
const stub = async (/** @type {Parameters<typeof stubNode>[0]} */ answer) => {
  const node = await stubNode(answer);
  nodes.push(node);
  return node;
};

afterEach(async () => {
  await shutdownSharedDht();
  await Promise.all(nodes.splice(0).map((node) => node.close()));
  configure({ blockedNetworks: [], blockIpv6: false });
});

const isGetPeers = (/** @type {any} */ query) => Buffer.from(query.q).toString() === 'get_peers';
const lookUp = (/** @type {any} */ dht) => new Promise((resolve) => dht.lookup(randomBytes(20), resolve));
const sentTo = (/** @type {string} */ address) => udp.sent.filter((entry) => entry.startsWith(`${address}:`));

/**
 * A node that names three others: two at public addresses and one at `address`.
 * @param {string} address
 */
async function nodeNaming(address) {
  const open = [await stub(), await stub()];
  const other = await stub();
  const named = Buffer.concat(
    [
      [open[0], PUBLIC],
      [other, address],
      [open[1], PUBLIC_2],
    ].flatMap(([node, host]) => [/** @type {any} */ (node).id, compact(/** @type {any} */ (node).port, String(host))]),
  );
  const first = await stub((query, node) =>
    isGetPeers(query) ? reply(query, { id: node.id, nodes: named }) : undefined,
  );
  return { first, open, other };
}

async function dhtKnowing(/** @type {{host: string, port: number}} */ node) {
  const dht = await getSharedDht({ dhtBootstrapNodes: [{ host: node.host, port: node.port }] });
  await until(() => dht.toJSON().nodes.some((known) => known.port === node.port), 'the node to be added');
  return dht;
}

for (const address of ['10.0.0.1', '127.0.0.1', '192.168.1.1']) {
  test(`of the nodes a node names, the one at ${address} is not asked`, async () => {
    const { first, open, other } = await nodeNaming(address);
    await lookUp(await dhtKnowing(first));
    assert.ok(
      open.every((node) => node.received.length > 0),
      'the public ones are asked',
    );
    assert.equal(other.received.length, 0);
  });
}

test('a node in a blocked public network is not asked', async () => {
  const { first, open, other } = await nodeNaming('11.1.1.1');
  configure({ blockedNetworks: ['11.0.0.0/8'] });
  await lookUp(await dhtKnowing(first));
  assert.ok(open.every((node) => node.received.length > 0));
  assert.equal(other.received.length, 0);
  assert.deepEqual(sentTo('11.1.1.1'), []);
});

test('nothing is sent to a bootstrap node in a blocked network, and a lookup still ends', async () => {
  configure({ blockedNetworks: ['127.0.0.0/8'] });
  const node = await stub();
  const dht = await getSharedDht({ dhtBootstrapNodes: [{ host: node.host, port: node.port }] });
  await lookUp(dht);
  assert.equal(node.received.length, 0);
});

test('bootstrap entries that can be no address are passed over, and digits for a port are taken', async () => {
  const good = [await stub(), await stub()];
  const bad = await stub();
  const entries = /** @type {any[]} */ ([
    { host: `${bad.host}\0`, port: bad.port },
    null,
    5,
    { port: bad.port },
    { host: '', port: bad.port },
    { host: bad.host, port: 99_999 },
    { host: bad.host, port: '99999' },
    { host: bad.host, port: '0' },
    { host: good[0].host, port: good[0].port },
    { host: good[1].host, port: String(good[1].port) },
  ]);
  await getSharedDht({ dhtBootstrapNodes: entries });
  await until(() => good.every((node) => node.received.length > 0), 'the good entries to be asked');
  await pause(100);
  assert.equal(bad.received.length, 0);
});
