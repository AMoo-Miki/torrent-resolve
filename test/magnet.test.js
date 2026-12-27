import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { parseMagnet, TorrentResolveError, TorrentTimeoutError } from '../src/index.js';
import { resolveMagnetWith } from '../src/resolve-magnet.js';

const HEX = 'e75a1a6b922815d64cfa9b8904208d3a85143495';
const BASE32 = Buffer.from(HEX, 'hex')
  .reduce((bits, byte) => bits + byte.toString(2).padStart(8, '0'), '')
  .match(/.{5}/g)
  .map((bits) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(bits, 2)])
  .join('');
const MAGNET = `magnet:?xt=urn:btih:${HEX}`;

/**
 * @param {unknown} input
 * @returns {Error} what parseMagnet threw, checked to be the library's own error
 */
function rejection(input) {
  try {
    parseMagnet(/** @type {any} */ (input));
  } catch (error) {
    assert.ok(error instanceof TorrentResolveError, `${error}`);
    assert.equal(error.name, 'TorrentResolveError');
    return error;
  }
  return assert.fail(`accepted ${String(input).slice(0, 100)}`);
}

test('gives the infohash as lowercase hex, from hex in either case and from base32', () => {
  for (const hash of [HEX, HEX.toUpperCase(), BASE32, BASE32.toLowerCase()]) {
    assert.equal(parseMagnet(`magnet:?xt=urn:btih:${hash}`).infoHash, HEX);
  }
});

test('reads a stream-magnet: link', () => {
  assert.equal(parseMagnet(`stream-magnet:?xt=urn:btih:${HEX}`).infoHash, HEX);
});

test('gives every different tracker, decoded, in order, whether or not it is a URL', () => {
  const uri = `${MAGNET}&tr=udp%3A%2F%2Fb%3A2&tr=not%20a%20url&tr=udp%3A%2F%2Fa%3A1&tr=udp%3A%2F%2Fb%3A2`;
  assert.deepEqual(parseMagnet(uri).trackers, ['udp://b:2', 'not a url', 'udp://a:1']);
});

test('gives all of 150 trackers', () => {
  const trackers = Array.from({ length: 150 }, (_unused, i) => `udp://tracker-${i}:1`);
  assert.deepEqual(parseMagnet(MAGNET + trackers.map((tracker) => `&tr=${tracker}`).join('')).trackers, trackers);
});

test('gives no trackers where the link has none', () => {
  assert.deepEqual(parseMagnet(MAGNET).trackers, []);
});

test('untrustedName is the first dn that is not empty, empty when all are, and null without one', () => {
  const name = (/** @type {string} */ params) => parseMagnet(MAGNET + params).untrustedName;
  assert.equal(name(''), null);
  assert.equal(name('&dn='), '');
  assert.equal(name('&dn=&dn='), '');
  assert.equal(name('&dn=one&dn=two'), 'one');
  assert.equal(name('&dn=&dn=two'), 'two');
  assert.equal(name('&dn=a+b'), 'a b');
});

test('the result has exactly the three keys', () => {
  assert.deepEqual(Object.keys(parseMagnet(MAGNET)), ['infoHash', 'trackers', 'untrustedName']);
});

test('changing one result does not change the next', () => {
  const uri = `${MAGNET}&tr=udp://a:1&dn=n`;
  const first = parseMagnet(uri);
  first.trackers.push('udp://b:2');
  first.infoHash = '';
  first.untrustedName = 'changed';
  assert.deepEqual(parseMagnet(uri), { infoHash: HEX, trackers: ['udp://a:1'], untrustedName: 'n' });
});

test('rejects anything that is not a string, and says what it got', () => {
  for (const input of [undefined, null, 5, {}, Buffer.from(MAGNET), Object(MAGNET)]) {
    assert.equal(rejection(input).message, `Invalid magnet URI: expected a string, got ${typeof input}`);
  }
});

test('rejects a string that is not a magnet link, a bare infohash included', () => {
  for (const input of ['', 'some text', HEX, BASE32, ` ${MAGNET}`, `MAGNET:?xt=urn:btih:${HEX}`]) {
    const error = rejection(input);
    assert.equal(error.message, `Invalid magnet URI: ${JSON.stringify(input)}`);
    assert.equal(error.cause, undefined);
  }
});

test('rejects a magnet link that cannot be read, and keeps why as the cause', () => {
  const v2 = `magnet:?xt=urn:btmh:1220${'a'.repeat(64)}`;
  for (const input of ['magnet:?dn=x', v2, `${MAGNET}&tr=%zz`]) {
    const error = rejection(input);
    assert.equal(error.message, `Invalid magnet URI: ${JSON.stringify(input)}`);
    assert.ok(error.cause instanceof Error);
  }
  assert.ok(rejection(`${MAGNET}&tr=%zz`).cause instanceof URIError);
});

test('rejects 40 characters that are not hex as an invalid infohash', () => {
  const error = rejection(`magnet:?xt=urn:btih:${'z'.repeat(40)}`);
  assert.equal(
    error.message,
    `Invalid infoHash: expected a 40-character hex string (BEP 3 v1 only), got "${'z'.repeat(40)}"`,
  );
});

test('quotes only the first 200 characters of a bad link', () => {
  const link = (/** @type {number} */ length) => 'magnet:?dn='.padEnd(length, 'x');
  assert.equal(rejection(link(200)).message, `Invalid magnet URI: "${link(200)}"`);
  assert.equal(rejection(link(201)).message, `Invalid magnet URI: "${link(200)}"…`);
  for (const input of [link(1_000_000), 'x'.repeat(1_000_000)]) {
    assert.ok(rejection(input).message.length < 300);
  }
});

/** @returns {Promise<{infoHash: string, untrustedName: string|null|undefined}>} what a lookup hands on */
async function handedOn(/** @type {string} */ uri) {
  let infoHash = '';
  const deps = {
    getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
    PeerDiscovery: class extends EventEmitter {
      constructor(/** @type {{infoHash: string}} */ args) {
        super();
        infoHash = args.infoHash;
      }
      start() {}
      destroy() {}
    },
    fetchMetadataFromPeer: () => new Promise(() => {}),
  };
  const error = await resolveMagnetWith(uri, { timeoutSeconds: 0.01 }, /** @type {any} */ (deps)).catch((e) => e);
  assert.ok(error instanceof TorrentTimeoutError, `${error}`);
  return { infoHash, untrustedName: error.untrustedName };
}

test('agrees with what a lookup of the same magnet uses', async () => {
  const other = 'b'.repeat(40);
  const magnets = [
    MAGNET,
    `magnet:?xt=urn:btih:${HEX.toUpperCase()}`,
    `magnet:?xt=urn:btih:${BASE32}`,
    `magnet:?xt=urn:btih:${BASE32.toLowerCase()}`,
    `stream-magnet:?xt=urn:btih:${HEX}`,
    `magnet:?xt=urn:btih:${HEX}ff`,
    `magnet:?xt=urn:btih:${HEX}&xt=urn:btih:${other}`,
    `magnet:?xt=urn:btmh:1220${'a'.repeat(64)}&xt=urn:btih:${HEX}`,
    `${MAGNET}&dn=`,
    `${MAGNET}&dn=&dn=`,
    `${MAGNET}&dn=one`,
    `${MAGNET}&dn=one&dn=two`,
    `${MAGNET}&dn=&dn=two`,
    `${MAGNET}&dn=a+b%2Bc%20d`,
    `${MAGNET}&dn=%C3%A9`,
    `${MAGNET}&dn=a=b`,
    `${MAGNET}&dn`,
    `${MAGNET}&DN=upper`,
    `${MAGNET}&tr=udp://a:1&dn=named`,
    `${MAGNET}&dn=first&magnet:?dn=second`,
  ];
  assert.equal(new Set(magnets).size, 20);
  for (const uri of magnets) {
    const { infoHash, untrustedName } = parseMagnet(uri);
    assert.deepEqual({ infoHash, untrustedName }, await handedOn(uri), uri);
  }
});
