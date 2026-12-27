/**
 * A bencode reader for bytes from strangers. It checks before it builds, and it lets a caller take
 * only the parts it needs, so that what a sender claims never decides how much work is done.
 */

const INTEGER = 0x69; // i
const LIST = 0x6c; // l
const DICTIONARY = 0x64; // d
const END = 0x65; // e
const COLON = 0x3a;
const PLUS = 0x2b;
const MINUS = 0x2d;
const DOT = 0x2e;

// Deeper than any real torrent or reply, and shallow enough for code that walks a value to recurse.
const MAX_DEPTH = 256;

// What an open list or dictionary expects next.
const ITEM = 0;
const KEY = 1;
const VALUE = 2;

/**
 * @typedef {Uint8Array | number | BencodeValue[] | { [key: string]: BencodeValue }} BencodeValue
 */

/** @param {number} position @param {string} reason */
const malformed = (position, reason) => new Error(`Malformed bencode at position ${position}: ${reason}`);

/** @param {number} byte */
const isDigit = (byte) => byte >= 0x30 && byte <= 0x39;

/**
 * Where the bytes of the string at `at` start and end. Throws unless all of them are there.
 * @param {Uint8Array} bytes
 * @param {number} at
 */
function stringSpan(bytes, at) {
  let colon = at;
  let length = 0;
  for (; isDigit(bytes[colon]); colon += 1) length = length * 10 + (bytes[colon] - 0x30);
  if (colon === at || bytes[colon] !== COLON) throw malformed(at, 'a string needs a length and a colon');
  const start = colon + 1;
  if (length > bytes.length - start) throw malformed(at, 'a string is longer than the input');
  return { start, end: start + length };
}

/**
 * The position after the integer that starts at `at`. A fraction may be anything up to the first "e",
 * and there may be no digits at all, because torrents with such damaged fields are in use.
 * @param {Uint8Array} bytes
 * @param {number} at
 */
function integerEnd(bytes, at) {
  let pos = at + 1;
  if (bytes[pos] === PLUS || bytes[pos] === MINUS) pos += 1;
  while (isDigit(bytes[pos])) pos += 1;
  if (bytes[pos] === DOT) pos = bytes.indexOf(END, pos);
  if (bytes[pos] !== END) throw malformed(at, 'not an integer, or it has no end');
  return pos + 1;
}

/** @param {Uint8Array} bytes @param {number} start @param {number} end */
const latin1 = (bytes, start, end) =>
  Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString('latin1');

/**
 * Checks one value completely, without building anything.
 * @param {Uint8Array} bytes
 * @param {number} [at] the position of the value's first byte
 * @returns {number} the position after the value
 */
export function scan(bytes, at = 0) {
  /** @type {number[]} what each open list or dictionary expects next, the innermost last */
  const open = [];
  let pos = at;
  for (;;) {
    const byte = bytes[pos];
    const expects = open[open.length - 1];
    if (byte === END && (expects === ITEM || expects === KEY)) {
      open.pop();
      pos += 1;
    } else if (expects === KEY && !isDigit(byte)) {
      throw malformed(pos, 'a dictionary key must be a string');
    } else if (byte === LIST || byte === DICTIONARY) {
      if (open.length === MAX_DEPTH) throw malformed(pos, `nested deeper than ${MAX_DEPTH}`);
      open.push(byte === LIST ? ITEM : KEY);
      pos += 1;
      continue;
    } else if (byte === INTEGER) {
      pos = integerEnd(bytes, pos);
    } else if (isDigit(byte)) {
      pos = stringSpan(bytes, pos).end;
    } else {
      throw malformed(pos, 'no value starts here');
    }

    // A value has just ended.
    if (open.length === 0) return pos;
    const parent = open[open.length - 1];
    if (parent !== ITEM) open[open.length - 1] = parent === KEY ? VALUE : KEY;
  }
}

/** @param {Uint8Array} bytes @param {number} at */
export const isList = (bytes, at) => bytes[at] === LIST;

/** @param {Uint8Array} bytes @param {number} at */
export const isDictionary = (bytes, at) => bytes[at] === DICTIONARY;

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {Uint8Array|null} a view of the string's bytes, or null if the value is not a string
 */
export function readBytes(bytes, at) {
  if (!isDigit(bytes[at])) return null;
  const { start, end } = stringSpan(bytes, at);
  return bytes.subarray(start, end);
}

/**
 * Numbers beyond 2^53 are rounded, and whatever follows a dot is ignored.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {number|null} null if the value is not an integer
 */
export function readInteger(bytes, at) {
  if (bytes[at] !== INTEGER) return null;
  integerEnd(bytes, at);
  const negative = bytes[at + 1] === MINUS;
  let pos = negative || bytes[at + 1] === PLUS ? at + 2 : at + 1;
  let value = 0;
  for (; isDigit(bytes[pos]); pos += 1) value = value * 10 + (bytes[pos] - 0x30);
  return negative && value !== 0 ? -value : value;
}

/**
 * The positions of a list's items. Yields nothing if the value is not a list.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {Generator<number, void, void>}
 */
export function* items(bytes, at) {
  if (!isList(bytes, at)) return;
  let pos = at + 1;
  while (bytes[pos] !== END) {
    const next = scan(bytes, pos);
    yield pos;
    pos = next;
  }
}

/**
 * Finds the values of some of a dictionary's keys. A name matches a key that has one byte for each of
 * its characters (latin1), and the last repeat of a key wins.
 * @template {string} Name
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {readonly Name[]} names
 * @returns {Partial<Record<Name, number>>|null} the position of each value that is present, in an
 *   object without a prototype; null if the value is not a dictionary
 */
export function findKeys(bytes, at, names) {
  if (!isDictionary(bytes, at)) return null;
  const wanted = new Set(/** @type {readonly string[]} */ (names));
  /** @type {Partial<Record<Name, number>>} */
  const found = Object.create(null);
  let pos = at + 1;
  while (bytes[pos] !== END) {
    const { start, end } = stringSpan(bytes, pos);
    const key = latin1(bytes, start, end);
    if (wanted.has(key)) found[/** @type {Name} */ (key)] = end;
    pos = scan(bytes, end);
  }
  return found;
}

/**
 * Checks one value from the start of `bytes` and builds it: strings as views, lists as arrays, and
 * dictionaries as objects without a prototype, with one character in a key for each byte.
 * @param {Uint8Array} bytes
 * @param {{ maxDepth: number, maxItems: number }} limits how deeply lists and dictionaries may nest,
 *   and how many values there may be, counting every list and dictionary but no key
 * @returns {{ value: BencodeValue, end: number }} `end` is the position after the value
 */
export function decodeSmall(bytes, { maxDepth, maxItems }) {
  scan(bytes);
  let count = 0;

  /**
   * @param {number} at
   * @param {number} depth the depth of this value, if it is a list or a dictionary
   * @returns {{ value: BencodeValue, end: number }}
   */
  const build = (at, depth) => {
    count += 1;
    // Both limits are written so that a missing one refuses rather than allows.
    if (!(count <= maxItems)) throw new Error(`Bencode has more than ${maxItems} values, at position ${at}`);
    if (isDigit(bytes[at])) {
      const { start, end } = stringSpan(bytes, at);
      return { value: bytes.subarray(start, end), end };
    }
    if (bytes[at] === INTEGER) {
      return { value: /** @type {number} */ (readInteger(bytes, at)), end: integerEnd(bytes, at) };
    }
    if (!(depth <= maxDepth)) throw new Error(`Bencode is nested deeper than ${maxDepth}, at position ${at}`);

    let pos = at + 1;
    if (isList(bytes, at)) {
      /** @type {BencodeValue[]} */
      const list = [];
      while (bytes[pos] !== END) {
        const item = build(pos, depth + 1);
        list.push(item.value);
        pos = item.end;
      }
      return { value: list, end: pos + 1 };
    }
    /** @type {{ [key: string]: BencodeValue }} */
    const dictionary = Object.create(null);
    while (bytes[pos] !== END) {
      const { start, end } = stringSpan(bytes, pos);
      const entry = build(end, depth + 1);
      dictionary[latin1(bytes, start, end)] = entry.value;
      pos = entry.end;
    }
    return { value: dictionary, end: pos + 1 };
  };

  return build(0, 1);
}
