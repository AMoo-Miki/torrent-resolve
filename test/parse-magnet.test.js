import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readMagnetOrHash } from '../src/parse-magnet.js';
import { runSource } from './helpers/run-child.js';

const HEX = 'e75a1a6b922815d64cfa9b8904208d3a85143495';
const BASE32 = Buffer.from(HEX, 'hex')
  .reduce((bits, byte) => bits + byte.toString(2).padStart(8, '0'), '')
  .match(/.{5}/g)
  .map((bits) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(bits, 2)])
  .join('');

test('reads hex and base32 infohashes, from a magnet or on their own, as lowercase hex', () => {
  for (const hash of [HEX, HEX.toUpperCase(), BASE32]) {
    assert.equal(readMagnetOrHash(`magnet:?xt=urn:btih:${hash}`).infoHash, HEX);
    assert.equal(readMagnetOrHash(`stream-magnet:?xt=urn:btih:${hash}`).infoHash, HEX);
    assert.equal(readMagnetOrHash(hash).infoHash, HEX);
  }
});

test('returns decoded, deduped trackers and the dn', () => {
  const uri = `magnet:?xt=urn:btih:${HEX}&dn=a+b%20c&tr=udp%3A%2F%2Fa%3A1&tr=udp%3A%2F%2Fa%3A1&tr=udp%3A%2F%2Fb%3A2`;
  assert.deepEqual(readMagnetOrHash(uri), { infoHash: HEX, announce: ['udp://a:1', 'udp://b:2'], dn: 'a b c' });
  assert.deepEqual(readMagnetOrHash(`magnet:?xt=urn:btih:${HEX}`), { infoHash: HEX, announce: [], dn: undefined });
});

test('takes the v1 hash from a hybrid magnet', () => {
  assert.equal(readMagnetOrHash(`magnet:?xt=urn:btmh:1220${'a'.repeat(64)}&xt=urn:btih:${HEX}`).infoHash, HEX);
});

test('throws without a v1 infohash, on broken escapes, and on anything that is not a string', () => {
  const inputs = ['', 'magnet:?dn=x', `magnet:?xt=urn:btmh:1220${'a'.repeat(64)}`, `magnet:?xt=urn:btih:${HEX}&dn=%zz`];
  // Text around a valid magnet or infohash, then values that hold a valid infohash without being text.
  inputs.push(` magnet:?xt=urn:btih:${HEX}`, `${HEX}0`, `0${HEX}`);
  for (const input of [...inputs, undefined, null, 5, {}, { infoHash: HEX }, Buffer.from(HEX, 'hex'), [HEX]]) {
    assert.throws(() => readMagnetOrHash(/** @type {any} */ (input)));
  }
});

/** @param {string} query what follows the infohash's parameter */
const withHash = (query) => readMagnetOrHash(`magnet:?xt=urn:btih:${HEX}&${query}`);

test('a huge file selection costs nothing, because it is not read', async () => {
  const source = `
    import { readMagnetOrHash } from ${JSON.stringify(new URL('../src/parse-magnet.js', import.meta.url).href)};
    console.log(JSON.stringify(readMagnetOrHash('magnet:?xt=urn:btih:${HEX}&so=0-4294967290').infoHash));
  `;
  const { results, failure } = await runSource(source);
  assert.equal(failure, null);
  assert.deepEqual(results, [HEX]);
});

test('dn is the first one that is not empty, as a string', () => {
  assert.equal(withHash('dn=first&dn=second').dn, 'first');
  assert.equal(withHash('dn=&dn=second&dn=third').dn, 'second');
  assert.equal(withHash('dn=first&dn=').dn, 'first');
});

test('dn is empty when every one is, and undefined when there is none', () => {
  assert.equal(withHash('dn=').dn, '');
  assert.equal(withHash('dn=&dn=').dn, '');
  assert.equal(withHash('x=1').dn, undefined);
});

test('every plus in a dn is a space, also one that was percent-encoded', () => {
  assert.equal(withHash('dn=a+b%2Bc%20d').dn, 'a b c d');
});

test('empty trackers are left out, wherever they are', () => {
  assert.deepEqual(withHash('tr=&tr=udp://a:1&tr=&tr=udp://b:2&tr=udp://a:1&tr=').announce, ['udp://a:1', 'udp://b:2']);
});

test('takes 40 characters as hex and otherwise 32 as base32, in either case, ignoring the rest', () => {
  const xt = (/** @type {string} */ value) => readMagnetOrHash(`magnet:?xt=${value}`).infoHash;
  for (const hash of [HEX, HEX.toUpperCase(), BASE32, BASE32.toLowerCase()]) {
    assert.equal(xt(`urn:btih:${hash}`), HEX);
  }
  assert.equal(xt(`urn:btih:${HEX}ff`), HEX);
  assert.equal(xt(`urn:btih:${BASE32}AAAAAAA`), HEX);
  // 42 characters are the first 40 as hex, whatever they are. The caller checks that they are hex.
  assert.equal(xt(`urn:btih:${'Z'.repeat(42)}`), 'z'.repeat(40));
});

test('the last xt that fits counts', () => {
  const other = 'b'.repeat(40);
  const hashes = (/** @type {string[]} */ ...values) =>
    readMagnetOrHash(`magnet:?${values.map((value) => `xt=${value}`).join('&')}`).infoHash;
  assert.equal(hashes(`urn:btih:${HEX}`, `urn:btih:${other}`), other);
  assert.equal(hashes(`urn:btih:${other}`, `urn:btih:${BASE32}`), HEX);
  for (const unfit of ['urn:btih:abc', `urn:btmh:1220${'a'.repeat(64)}`, '', 'urn:sha1:x']) {
    assert.equal(hashes(`urn:btih:${HEX}`, unfit), HEX);
  }
  // Only the one that counts is decoded.
  assert.equal(hashes(`urn:btih:${'1'.repeat(32)}`, `urn:btih:${HEX}`), HEX);
});

test('xt is not percent-decoded, and its prefix is matched as written', () => {
  for (const xt of [`urn%3Abtih%3A${HEX}`, `URN:BTIH:${HEX}`, ` urn:btih:${HEX}`]) {
    assert.throws(() => readMagnetOrHash(`magnet:?xt=${xt}`), /Invalid torrent identifier/);
  }
});

test('rejects base32 with a character that is not base32', () => {
  for (const bad of ['0', '1', '8', '9', '!', '=', 'é', '%']) {
    for (const at of [0, 15, 31]) {
      const hash = BASE32.slice(0, at) + bad + BASE32.slice(at + 1);
      // `=` would split the parameter, which leaves no xt at all: rejected either way.
      assert.throws(() => readMagnetOrHash(`magnet:?xt=urn:btih:${hash}`), /Invalid torrent identifier/, hash);
      const later = `magnet:?xt=urn:btih:${HEX}&xt=urn:btih:${hash}`;
      // The split at `=` skips the later parameter, so the earlier hash stands.
      if (bad === '=') assert.equal(readMagnetOrHash(later).infoHash, HEX);
      else assert.throws(() => readMagnetOrHash(later), /Invalid torrent identifier/, later);
    }
  }
});

test('broken percent-encoding rejects the magnet only in a parameter that is decoded', () => {
  for (const name of ['tr', 'dn', 'xs', 'as', 'ws', 'kt', 'so']) {
    for (const value of ['%', '%zz', '%C3']) assert.throws(() => withHash(`${name}=${value}`), `${name}=${value}`);
  }
  for (const name of ['x', 'ix', 'x.pe', 'TR', '__proto__', 'constructor']) {
    assert.equal(withHash(`${name}=%zz`).infoHash, HEX, name);
  }
  assert.throws(() => readMagnetOrHash('magnet:?xt=%zz'), /Invalid torrent identifier/);
});

test('parameters with unusual names, or without exactly one =, change nothing', () => {
  const expected = { infoHash: HEX, announce: ['udp://a:1'], dn: 'n' };
  const odd = ['__proto__=1', 'constructor=2', 'toString=3', 'announce=udp://b:2', `infoHash=${'b'.repeat(40)}`];
  odd.push('name=x', 'dn', 'tr', 'dn=a=b', 'tr=udp://c:3=', 'so=%zz=1', '', '=', '=x');
  for (const param of odd) {
    const uri = `magnet:?xt=urn:btih:${HEX}&${param}&tr=udp://a:1&${param}&dn=n`;
    assert.deepEqual(readMagnetOrHash(uri), expected, param);
  }
});

test('reads the parameters between the first magnet:? and the next', () => {
  assert.deepEqual(withHash('dn=a&magnet:?dn=b&tr=udp://a:1'), { infoHash: HEX, announce: [], dn: 'a' });
  assert.throws(() => readMagnetOrHash(`magnet:x=1&xt=urn:btih:${HEX}`), /Invalid torrent identifier/);
});

test('an infoHash parameter is not an infohash', () => {
  assert.throws(() => readMagnetOrHash(`magnet:?infoHash=${HEX}`), /Invalid torrent identifier/);
});
