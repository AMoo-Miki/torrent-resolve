import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMagnet } from '../src/parse-magnet.js';

const HEX = 'e75a1a6b922815d64cfa9b8904208d3a85143495';
const BASE32 = Buffer.from(HEX, 'hex')
  .reduce((bits, byte) => bits + byte.toString(2).padStart(8, '0'), '')
  .match(/.{5}/g)
  .map((bits) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(bits, 2)])
  .join('');

test('reads hex and base32 infohashes, from a magnet or on their own, as lowercase hex', () => {
  for (const hash of [HEX, HEX.toUpperCase(), BASE32]) {
    assert.equal(parseMagnet(`magnet:?xt=urn:btih:${hash}`).infoHash, HEX);
    assert.equal(parseMagnet(`stream-magnet:?xt=urn:btih:${hash}`).infoHash, HEX);
    assert.equal(parseMagnet(hash).infoHash, HEX);
  }
});

test('returns decoded, deduped trackers and the dn', () => {
  const uri = `magnet:?xt=urn:btih:${HEX}&dn=a+b%20c&tr=udp%3A%2F%2Fa%3A1&tr=udp%3A%2F%2Fa%3A1&tr=udp%3A%2F%2Fb%3A2`;
  assert.deepEqual(parseMagnet(uri), { infoHash: HEX, announce: ['udp://a:1', 'udp://b:2'], dn: 'a b c' });
  assert.deepEqual(parseMagnet(`magnet:?xt=urn:btih:${HEX}`), { infoHash: HEX, announce: [], dn: undefined });
});

test('takes the v1 hash from a hybrid magnet', () => {
  assert.equal(parseMagnet(`magnet:?xt=urn:btmh:1220${'a'.repeat(64)}&xt=urn:btih:${HEX}`).infoHash, HEX);
});

test('throws without a v1 infohash, on broken escapes, and on anything that is not a string', () => {
  const inputs = ['', 'magnet:?dn=x', `magnet:?xt=urn:btmh:1220${'a'.repeat(64)}`, `magnet:?xt=urn:btih:${HEX}&dn=%zz`];
  // Text around a valid magnet or infohash, then values that hold a valid infohash without being text.
  inputs.push(` magnet:?xt=urn:btih:${HEX}`, `${HEX}0`, `0${HEX}`);
  for (const input of [...inputs, undefined, null, 5, {}, { infoHash: HEX }, Buffer.from(HEX, 'hex'), [HEX]]) {
    assert.throws(() => parseMagnet(/** @type {any} */ (input)));
  }
});
