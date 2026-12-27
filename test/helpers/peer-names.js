/** What the tests of peers listed by name share. */
import dns from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { TrackerClient } from '../../src/tracker/index.js';
import { makeResolver, resetStrangerNames } from '../../src/tracker/stranger-names.js';
import { startDnsStub } from './dns-stub.js';

/** Fails a test that would ask the system's DNS servers. */
export const noDns = () =>
  resetStrangerNames(() => {
    throw new Error('this test asks no DNS server');
  });

/**
 * Has strangers' names asked of a stub, with the resolvers the program makes.
 * @param {import('node:test').TestContext} t
 * @param {Parameters<typeof startDnsStub>[0]} answer
 */
export async function stubDns(t, answer) {
  const stub = await startDnsStub(answer);
  resetStrangerNames(() => {
    const resolver = makeResolver();
    resolver.setServers([`127.0.0.1:${stub.port}`]);
    return resolver;
  });
  t.after(() => {
    noDns();
    stub.close();
  });
  return stub;
}

/**
 * Answers the lookups of the system from a table. A name that is not in it gets no answer while the
 * test runs.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string[]>} table
 * @returns {string[]} the names that were looked up
 */
export function systemNames(t, table) {
  const looked = [];
  const hanging = [];
  t.mock.method(dns, 'lookup', (/** @type {string} */ name) => {
    looked.push(name);
    if (!table[name]) return new Promise((_resolve, reject) => hanging.push(reject));
    return Promise.resolve(table[name].map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  });
  t.after(() => {
    for (const reject of hanging) reject(new Error('the test is over'));
  });
  return looked;
}

/**
 * A client with no trackers of its own, told what its trackers name.
 * @param {import('node:test').TestContext} t
 */
export function namingClient(t) {
  const client = new TrackerClient({ infoHash: 'a'.repeat(40), peerId: Buffer.alloc(20), announce: [], port: 6881 });
  t.after(() => client.destroy());
  const peers = [];
  client.on('peer', (peer, url, byCaller) => peers.push({ ...peer, url, byCaller }));
  return {
    client,
    peers,
    hosts: () => peers.map(({ host }) => host),
    /** @param {string[]} names */
    name: (names, { url = 'http://tracker/announce', byCaller = false, port = 6881 } = {}) =>
      client._emitPeers(
        names.map((name) => ({ name, port })),
        url,
        byCaller,
      ),
  };
}

/** @param {() => boolean} done @param {string} what @param {number} [ms] */
export async function until(done, what, ms = 5_000) {
  const end = Date.now() + ms;
  while (!done()) {
    assert.ok(Date.now() < end, `waited too long for ${what}`);
    await sleep(5);
  }
}
