/**
 * Compares the magnet parser with the `magnet-uri` package, on random magnets and on the same ones
 * with characters and parameters changed. Every difference must be one of the intended ones. Run as
 * its own process, with a memory limit and a timeout, because `magnet-uri` can run out of memory.
 */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import decodeMagnet from 'magnet-uri';
import { readMagnetOrHash } from '../../src/parse-magnet.js';
import { SEED, seededRandom } from './bencode-trees.js';

const random = seededRandom(SEED);
/** @template T @param {T[]} list @returns {T} */
const pick = (list) => list[random(list.length)];
/** @param {number} count @param {string} alphabet */
const letters = (count, alphabet) => Array.from({ length: count }, () => pick([...alphabet])).join('');

const HEX = '0123456789abcdefABCDEF';
const BASE32 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const FIELDS = [
  'infoHash',
  'infoHashV2',
  'publicKey',
  'infoHashBuffer',
  'infoHashV2Buffer',
  'publicKeyBuffer',
  'name',
  'keywords',
  'announce',
  'urlList',
  'peerAddresses',
];
/** @param {string} name */
const isField = (name) => FIELDS.includes(name) || name in {};

const xt = () =>
  pick([
    () => `urn:btih:${letters(40, HEX)}`,
    () => `urn:btih:${letters(32, BASE32)}`,
    () => `urn:btih:${letters(pick([8, 33, 39, 41, 42]), HEX)}`,
    () => `urn:btmh:1220${letters(64, HEX)}`,
    () => `urn:btih:${letters(31, BASE32)}${pick(['1', '0', '!', '8'])}`,
  ])();

const text = () =>
  Array.from({ length: random(5) }, () => pick(['a', 'B', '+', '%20', '%2B', '%C3%A9', '.', ':', '/', '?', ' '])).join(
    '',
  );

const param = () =>
  pick([
    () => `xt=${xt()}`,
    () => `dn=${text()}`,
    () => `tr=${pick(['', 'udp%3A%2F%2Fa%3A1', 'udp://b:2', 'http%3A%2F%2Fc%2Fannounce', text()])}`,
    () => `${pick(['xs', 'as', 'ws', 'kt', 'ix', 'x.pe', 'x', ''])}=${pick([text(), `urn:btpk:${letters(64, HEX)}`])}`,
    () => `${pick([...FIELDS, '__proto__', 'constructor', 'toString'])}=${pick(['', text(), letters(40, HEX)])}`,
  ])();

function randomMagnet() {
  const params = Array.from({ length: random(7) }, param);
  if (random(4)) params.splice(random(params.length + 1), 0, `xt=${xt()}`);
  return `${pick(['', 'stream-'])}magnet:?${params.join('&')}`;
}

/** Changes a few characters. @param {string} magnet */
function damage(magnet) {
  let result = magnet;
  for (let changes = 1 + random(4); changes > 0; changes -= 1) {
    const at = random(result.length + 1);
    const insert = random(3) ? pick(['&', '=', '%', '+', '?', ':', '1', 'a', 'Z', '!', 'magnet:?', '\n', 'é', '']) : '';
    result = result.slice(0, at) + insert + result.slice(at + random(3));
  }
  return result;
}

/** What `readMagnetOrHash` gave when it used the package, or null where it threw. @param {string} input */
function parseOld(input) {
  if (!/^(stream-)?magnet:/.test(input)) return null;
  try {
    const { infoHash, announce, dn } = decodeMagnet(input);
    return infoHash ? { infoHash, announce, dn } : null;
  } catch {
    return null;
  }
}

/** @param {string} input */
function parseNew(input) {
  try {
    return readMagnetOrHash(input);
  } catch (error) {
    // Broken percent-encoding is a URIError. Everything else is refused on purpose.
    if (!(error instanceof URIError))
      assert.equal(/** @type {Error} */ (error).message, 'Invalid torrent identifier', input);
    return null;
  }
}

/** @param {string} input @returns {string[]} the parameters, as both parsers split them */
const paramsOf = (input) => input.split('magnet:?')[1]?.split('&') ?? [];

/** @param {string} input @param {(param: string) => boolean} unwanted */
const without = (input, unwanted) => {
  const parts = input.split('magnet:?');
  if (parts.length > 1) {
    parts[1] = parts[1]
      .split('&')
      .filter((one) => !unwanted(one))
      .join('&');
  }
  return parts.join('magnet:?');
};

/**
 * For an `xt`, whether what it gives is base32 with a character that is not. Undefined for any other
 * parameter, and for an `xt` that gives nothing. @param {string} one
 */
function badBase32(one) {
  const [name, value, ...rest] = one.split('=');
  if (name !== 'xt' || value === undefined || rest.length > 0) return undefined;
  if (/^urn:btih:.{40}/.test(value)) return false;
  const match = /^urn:btih:(.{32})/.exec(value);
  return match ? !/^[a-z2-7]{32}$/i.test(match[1]) : undefined;
}

/** Whether the xt that counts is such base32. @param {string} input */
const countsBadBase32 = (input) =>
  paramsOf(input)
    .map(badBase32)
    .findLast((bad) => bad !== undefined) === true;

const seen = { 'repeated dn': 0, 'empty tr': 0, 'base32 that is not': 0, 'parameter named like a field': 0 };

/** The old result with the intended changes made to it, and which of them applied. @param {string} input */
function intended(input) {
  /** @type {Array<keyof typeof seen>} */
  const kinds = [];
  const stripped = without(input, (one) => isField(one.split('=')[0]));
  if (stripped !== input) kinds.push('parameter named like a field');
  // The package decoded every xt, and threw on some characters, also in one that does not count.
  const readable = without(stripped, (one) => badBase32(one) === true);
  if (readable !== stripped) kinds.push('base32 that is not');
  let result = countsBadBase32(stripped) ? null : parseOld(readable);
  if (result && Array.isArray(result.dn)) {
    kinds.push('repeated dn');
    result = { ...result, dn: result.dn.find(Boolean) ?? '' };
  }
  if (result?.announce.includes('')) {
    kinds.push('empty tr');
    result = { ...result, announce: result.announce.filter(Boolean) };
  }
  return { result, kinds };
}

let compared = 0;
let accepted = 0;
/** @param {string} input */
function compare(input) {
  // The package expands `so` into a list, which can be any size.
  if (paramsOf(input).some((one) => one.startsWith('so='))) return false;
  compared += 1;
  const now = parseNew(input);
  if (now) accepted += 1;
  if (isDeepStrictEqual(now, parseOld(input))) return true;
  const { result, kinds } = intended(input);
  assert.ok(kinds.length > 0, `an unintended difference for ${JSON.stringify(input)}`);
  assert.deepEqual(now, result, `not the intended ${kinds} for ${JSON.stringify(input)}`);
  for (const kind of kinds) seen[kind] += 1;
  return true;
}

let damaged = 0;
for (let n = 0; n < 4000; n += 1) {
  const magnet = randomMagnet();
  compare(magnet);
  for (let copy = 0; copy < 3; copy += 1) {
    const changed = damage(magnet);
    if (changed !== magnet && compare(changed)) damaged += 1;
  }
}
process.stdout.write(JSON.stringify({ compared, accepted, damaged, seen }));
