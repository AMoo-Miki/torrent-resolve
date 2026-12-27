const MAGNET_RE = /^(stream-)?magnet:/;
const INFO_HASH_RE = /^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i; // hex, or the older base32 form
const BTIH_RE = /^urn:btih:(.{40}|.{32})/; // 40 characters where there are that many
const BASE32_RE = /^[a-z2-7]{32}$/i;
const BASE32_DIGITS = 'abcdefghijklmnopqrstuvwxyz234567';
// Encoded values that nothing here reads. A magnet where one of them is broken is still rejected.
const UNUSED_ENCODED = new Set(['xs', 'as', 'ws', 'kt', 'so']);

/**
 * @typedef {Object} ParsedMagnet
 * @property {string} infoHash - as written in the magnet, not yet validated as hex
 * @property {string[]} announce - the magnet's `tr` params, deduped
 * @property {string|undefined} dn - whatever the author of the link typed; never trustworthy
 */

/**
 * Parses a magnet URI, or a bare hex or base32 infohash. Throws when there is no v1 infohash.
 * @param {string} input
 * @returns {ParsedMagnet}
 */
export function readMagnetOrHash(input) {
  if (typeof input === 'string') {
    const uri = INFO_HASH_RE.test(input) ? `magnet:?xt=urn:btih:${input}` : input;
    if (MAGNET_RE.test(uri)) return readMagnet(uri);
  }
  throw new Error('Invalid torrent identifier');
}

/**
 * Reads only what is used, so that no value in a magnet can cost more than its own length.
 * @param {string} uri
 * @returns {ParsedMagnet}
 */
function readMagnet(uri) {
  /** @type {string|undefined} what follows `urn:btih:` in the last `xt` that has enough there */
  let hash;
  /** @type {string|undefined} */
  let dn;
  const announce = new Set();
  for (const [name, value] of parameters(uri)) {
    if (name === 'xt') {
      hash = BTIH_RE.exec(value)?.[1] ?? hash;
    } else if (name === 'tr') {
      const tracker = decodeURIComponent(value);
      if (tracker) announce.add(tracker);
    } else if (name === 'dn') {
      const text = decodeURIComponent(value).replace(/\+/g, ' ');
      dn = dn || text;
    } else if (UNUSED_ENCODED.has(name)) {
      decodeURIComponent(value);
    }
  }
  if (hash === undefined) throw new Error('Invalid torrent identifier');
  const infoHash = hash.length === 40 ? hash.toLowerCase() : base32ToHex(hash);
  return { infoHash, announce: [...announce], dn };
}

/**
 * @param {string} uri
 * @returns {Generator<[string, string]>} the name and value of each parameter that has exactly one `=`
 */
function* parameters(uri) {
  const query = uri.split('magnet:?', 2)[1] ?? '';
  for (const parameter of query.split('&')) {
    const [name, value, extra] = parameter.split('=', 3);
    if (value !== undefined && extra === undefined) yield [name, value];
  }
}

/** @param {string} text 32 characters @returns {string} the 40 hex characters they stand for */
function base32ToHex(text) {
  if (!BASE32_RE.test(text)) throw new Error('Invalid torrent identifier');
  let bits = 0n;
  for (const digit of text.toLowerCase()) bits = (bits << 5n) | BigInt(BASE32_DIGITS.indexOf(digit));
  return bits.toString(16).padStart(40, '0');
}
