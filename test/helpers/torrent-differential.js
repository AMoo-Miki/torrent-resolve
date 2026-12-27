/**
 * Compares the parser with the one that used the `bencode` package, on random torrents and on the
 * same ones with fields and bytes changed. Every difference must be one of the intended ones, and is
 * checked against the input's own bytes. Run as its own process, with a memory limit and a timeout,
 * because `bencode` can run away on damaged input.
 */
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import bencode from 'bencode';
import { findKeys, items, readInteger, scan } from '../../src/bencode.js';
import { parseTorrentBuffer } from '../../src/parse-torrent-buffer.js';
import { SEED, seededRandom } from './bencode-trees.js';
import { parseTorrentBuffer as parseOld } from './old-parse-torrent-buffer.js';
import { encode, pairs, raw, sha1 } from './torrent-bytes.js';

// The position of a string `bencode` read whose length is signed or has a dot, or whose bytes are not
// all there.
let looseString = false;
const readString = bencode.decode.buffer;
bencode.decode.buffer = () => {
  const { data, position } = bencode.decode;
  const colon = data.indexOf(0x3a, position);
  const header = Buffer.from(data.subarray(position, Math.max(position, colon))).toString('latin1');
  if (colon !== -1 && !(/^\d+$/.test(header) && colon + 1 + Number(header) <= data.length)) looseString = true;
  const result = readString();
  if (bencode.decode.position <= position) throw new Error('bencode stopped advancing');
  return result;
};

const random = seededRandom(SEED);
/** @template T @param {T[]} list @returns {T} */
const pick = (list) => list[random(list.length)];
const PLAIN = ['a', 'b', '.', ' ', 'é', '✓'];
// Most words are free of separators, so that most torrents have paths that both parsers give alike.
const word = () => {
  const letters = random(4) ? PLAIN : [...PLAIN, '/', '\\', 'CON:', 'C:'];
  return Array.from({ length: random(6) }, () => pick(letters)).join('');
};
const path = () => (random(8) ? Array.from({ length: random(4) }, () => pick([word(), word(), '..', ''])) : word());
/** @template T @param {T} value @returns {T|undefined} */
const sometimes = (value) => (random(3) ? undefined : value);

function randomFile() {
  return { length: random(1_000_000), path: path(), 'path.utf-8': sometimes(path()) };
}

function randomTorrent() {
  const multi = random(2) === 0;
  const info = {
    name: word(),
    'name.utf-8': sometimes(word()),
    'piece length': 1 + random(100_000),
    pieces: 'x'.repeat(20 * random(3)),
    private: sometimes(random(2)),
    length: multi ? undefined : random(1_000_000),
    files: multi ? Array.from({ length: 1 + random(4) }, randomFile) : undefined,
  };
  return {
    announce: sometimes(word()),
    'announce-list': sometimes(Array.from({ length: random(3) }, () => [word(), 'x'].slice(random(3)))),
    'created by': sometimes(word()),
    'creation date': sometimes(random(2_000_000_000)),
    'url-list': sometimes(random(2) ? word() : [word()]),
    info: shuffled(info),
  };
}

/** Half the torrents keep their keys sorted, as they should be. @param {Record<string, any>} dictionary */
function shuffled(dictionary) {
  const entries = Object.entries(dictionary).sort(([a], [b]) => (a < b ? -1 : 1));
  if (random(2)) return pairs(entries);
  if (entries.length > 1 && random(2)) entries.push(pick(entries));
  return pairs(entries.sort(() => random(3) - 1));
}

const ODD = () =>
  pick([
    0,
    -5,
    7,
    '',
    'ab',
    [],
    [1],
    ['a'],
    [['a']],
    {},
    { a: 1 },
    { toString: 1, valueOf: 1 },
    undefined,
    raw('+1:a'),
    raw('1.0:a'),
    raw('i-0e'),
    raw('i+5e'),
    raw('i1.9e'),
    raw('ie'),
    raw('i9007199254740992e'),
    raw(`i${'9'.repeat(400)}e`),
    8_640_000_000_001,
  ]);

/** Puts an odd value into one field, at whatever depth the walk stops. @param {any} node */
function changeField(node) {
  if (node?.pairs) {
    const entry = pick(/** @type {Array<[string, any]>} */ (node.pairs));
    if (entry === undefined) return;
    if (typeof entry[1] === 'object' && !entry[1]?.raw && random(2)) changeField(entry[1]);
    else entry[1] = ODD();
  } else if (Array.isArray(node) && node.length > 0) {
    const i = random(node.length);
    if (typeof node[i] === 'object' && !node[i]?.raw && random(2)) changeField(node[i]);
    else node[i] = ODD() ?? 0;
  } else if (node && typeof node === 'object') {
    const key = pick(Object.keys(node));
    if (key === undefined) return;
    if (typeof node[key] === 'object' && !node[key]?.raw && random(2)) changeField(node[key]);
    else node[key] = ODD();
  }
}

/**
 * Puts an odd value where a size, a name or a path is read, which changes spread over every field
 * seldom reach.
 * @param {any} torrent
 */
function changeSizeOrName(torrent) {
  const entry = (/** @type {any} */ dictionary, /** @type {string} */ key) =>
    dictionary.pairs.findLast((/** @type {[string, any]} */ pair) => pair[0] === key);
  const info = torrent.info;
  const files = entry(info, 'files')?.[1];
  const target = files ? pick(/** @type {any[]} */ (files)) : null;
  const key = pick(['length', 'name', 'name.utf-8', 'path', 'path.utf-8']);
  if (target && (key === 'length' || key.startsWith('path'))) target[key] = ODD();
  else {
    const found = entry(info, key);
    if (found) found[1] = ODD();
    else info.pairs.push([key, ODD()]);
  }
}

const ALPHABET = Buffer.from('0123456789:ilde+-.');

/** @param {Buffer} input */
function changeBytes(input) {
  for (let changes = 1 + random(3); changes > 0; changes -= 1) {
    input[random(input.length)] = random(2) ? random(256) : ALPHABET[random(ALPHABET.length)];
  }
  return input;
}

/** @param {(input: Uint8Array) => any} parse @param {Uint8Array} input */
function outcome(parse, input) {
  try {
    return { result: parse(input), error: null };
  } catch (error) {
    return { result: null, error: /** @type {Error} */ (error) };
  }
}

/** @param {Uint8Array} input @param {number} at */
const text = (input, at) => Buffer.from(input.subarray(at, scan(input, at))).toString('latin1');

/** The positions of `info`, of the file list's items, and of the dictionaries that describe files. */
function layout(/** @type {Uint8Array} */ input) {
  const top = findKeys(input, 0, ['info', 'creation date']) ?? {};
  const info = top.info === undefined ? {} : (findKeys(input, top.info, ['files', 'length']) ?? {});
  const list = info.files === undefined ? [] : [...items(input, info.files)];
  const files = list.length > 0 ? list : [top.info];
  return { top, info, files };
}

/** Whether some length that is read is not a plain whole number from 0 to 2^53 - 1, alone or in total. */
function hasBadLength(/** @type {Uint8Array} */ input) {
  let total = 0n;
  for (const at of layout(input).files) {
    const length = at === undefined ? undefined : findKeys(input, at, ['length'])?.length;
    if (length === undefined) continue;
    const written = text(input, length);
    if (!/^i-?\d+e$/.test(written)) return true;
    const value = BigInt(written.slice(1, -1));
    total += value;
    if (value < 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) return true;
  }
  return false;
}

/** Whether some name or path field holds 0. */
function hasZeroNameOrPath(/** @type {Uint8Array} */ input) {
  const { top, files } = layout(input);
  const names = /** @type {const} */ (['name', 'name.utf-8', 'path', 'path.utf-8']);
  return [top.info, ...files].some((at) => {
    const found = at === undefined ? null : findKeys(input, at, names);
    return names.some((name) => found?.[name] !== undefined && readInteger(input, found[name]) === 0);
  });
}

const DEVICE_WITH_COLON = /(^|[/\\])(con|prn|aux|nul|com\d|lpt\d):/i;

/**
 * Which intended change turns the old path of a file into the new one, or null if none does.
 * @param {string} before
 * @param {string} now
 */
function pathChange(before, now) {
  const trimmed = (/** @type {string} */ path) => path.replace(/\/$/, '');
  const resolved = (/** @type {string} */ path) => trimmed(posix.normalize(`/${path}`).slice(1));
  if (now === trimmed(before)) return 'trailing';
  // Such a device name kept the old join from resolving anything.
  return DEVICE_WITH_COLON.test(before) && now === resolved(before) ? 'device' : null;
}

/** @type {Record<string, number>} */
const tally = {
  cases: 0,
  equal: 0,
  bothReject: 0,
  infoHash: 0,
  length: 0,
  date: 0,
  zero: 0,
  loose: 0,
  trailing: 0,
  device: 0,
  drive: 0,
};

/** @param {Uint8Array} input @param {string} message */
function compare(input, message) {
  looseString = false;
  const before = outcome(parseOld, input);
  const now = outcome(parseTorrentBuffer, input);
  tally.cases += 1;
  if (now.error) assert.equal(now.error.constructor, Error, `${now.error.stack}. ${message}`);

  if (before.error) {
    // The old parser could not turn some dictionaries into a number. They are dates that are no dates.
    if (now.result && /primitive value/.test(before.error.message)) {
      assert.equal(now.result.created, null, message);
      tally.date += 1;
      return;
    }
    assert.ok(now.error, `only the new parser accepts: ${before.error.message}. ${message}`);
    tally.bothReject += 1;
    return;
  }

  if (now.error) {
    const reason = now.error.message;
    if (/Malformed bencode/.test(reason)) {
      assert.ok(looseString, `${reason}. ${message}`);
      tally.loose += 1;
    } else if (/name|path/.test(reason) && hasZeroNameOrPath(input)) {
      tally.zero += 1;
    } else {
      assert.match(reason, /length$/, message);
      assert.ok(hasBadLength(input), `${reason}. ${message}`);
      tally.length += 1;
    }
    return;
  }

  // The old parser passed -0 on as a size.
  assert.ok(!hasBadLength(input), message);
  const expected = {
    ...before.result,
    length: before.result.length + 0,
    files: before.result.files.map((/** @type {any} */ file) => ({ ...file, length: file.length + 0 })),
  };
  const { top } = layout(input);
  const info = Buffer.from(input.subarray(top.info, scan(input, /** @type {number} */ (top.info))));
  if (expected.infoHash !== now.result.infoHash) {
    // Only when encoding the decoded info again does not give its own bytes.
    assert.ok(!info.equals(Buffer.from(bencode.encode(bencode.decode(info)))), message);
    tally.infoHash += 1;
    expected.infoHash = now.result.infoHash;
  }
  assert.equal(now.result.infoHash, sha1(info), message);
  if (now.result.created === null && expected.created !== null) {
    const written = top['creation date'] === undefined ? '' : text(input, top['creation date']);
    assert.ok(Number.isNaN(expected.created.getTime()) || written[0] !== 'i', `date ${written}. ${message}`);
    tally.date += 1;
    expected.created = null;
  }
  for (const [i, file] of expected.files.entries()) {
    const path = now.result.files[i]?.path;
    if (path === file.path) continue;
    const drive = /^\.\/[a-z]:/i.test(path);
    const rest = drive ? path.slice(2) : path;
    const change = rest === file.path ? null : pathChange(file.path, rest);
    assert.ok(
      change || rest === file.path,
      `path ${JSON.stringify(file.path)} became ${JSON.stringify(path)}. ${message}`,
    );
    if (drive) tally.drive += 1;
    if (change) tally[change] += 1;
    file.path = path;
  }
  assert.ok(isDeepStrictEqual(now.result, expected), message);
  tally.equal += 1;
}

for (let i = 0; i < 2000; i += 1) {
  const torrent = randomTorrent();
  const valid = encode(torrent);
  compare(valid, `seed ${SEED}, valid ${i}: ${valid.toString('hex')}`);
  for (let changes = 1 + random(2); changes > 0; changes -= 1) changeField(torrent);
  const fields = encode(torrent);
  compare(fields, `seed ${SEED}, fields ${i}: ${fields.toString('hex')}`);
  const damaged = changeBytes(Buffer.from(valid));
  compare(damaged, `seed ${SEED}, bytes ${i}: ${damaged.toString('hex')}`);
  const other = randomTorrent();
  changeSizeOrName(other);
  const sizes = encode(other);
  compare(sizes, `seed ${SEED}, sizes and names ${i}: ${sizes.toString('hex')}`);
}

process.stdout.write(JSON.stringify(tally));
