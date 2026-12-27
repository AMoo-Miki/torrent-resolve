/** Seeded random values to compare our bencode reader with the `bencode` package. */

export const SEED = 0x5eed;

/** mulberry32: small, and the same sequence everywhere. @param {number} seed */
export function seededRandom(seed) {
  let state = seed >>> 0;
  /** @param {number} below @returns {number} an integer from 0 up to, not including, `below` */
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * below);
  };
}

/** @typedef {(below: number) => number} Random */

/** @param {Random} random */
const randomKey = (random) =>
  Array.from({ length: random(5) }, () => ['a', 'b', 'z', '0', '7', ' ', 'é', '✓'][random(8)]).join('');

/** @param {Random} random @param {number} depth @returns {any} */
function randomValue(random, depth) {
  const kind = random(depth < 4 ? 4 : 2);
  if (kind === 0) return Uint8Array.from({ length: random(12) }, () => random(256));
  if (kind === 1) return (random(2) ? 1 : -1) * random(10 ** random(16));
  if (kind === 2) return Array.from({ length: random(5) }, () => randomValue(random, depth + 1));
  return Object.fromEntries(
    Array.from({ length: random(5) }, () => [randomKey(random), randomValue(random, depth + 1)]),
  );
}

/** @param {number} count */
export function* randomTrees(count) {
  const random = seededRandom(SEED);
  for (let i = 0; i < count; i += 1) yield randomValue(random, 0);
}

/** How `bencode` spells a key that we spell with one character for each byte. @param {string} key */
export function asBencodeKey(key) {
  const raw = Buffer.from(key, 'latin1');
  const text = new TextDecoder().decode(raw);
  return text.includes('\uFFFD') ? raw.toString('hex') : text;
}

/**
 * Makes a decoded value comparable whichever reader produced it: dictionaries get a prototype, strings
 * become Buffers, -0 becomes 0, and keys are spelled the way `toKey` says.
 * @param {any} value
 * @param {(key: string) => string} [toKey]
 * @returns {any}
 */
export function plain(value, toKey = (key) => key) {
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'number') return value + 0;
  if (Array.isArray(value)) return value.map((item) => plain(item, toKey));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [toKey(key), plain(item, toKey)]));
}
