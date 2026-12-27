import { createHash } from 'node:crypto';
import { findKeys, isList, items, readBytes, readInteger, scan } from './bencode.js';

/**
 * @typedef {Object} TorrentFile
 * @property {string} path - relative and separated by forward slashes, whatever machine it is on,
 *   with `./` in front of what would be a drive letter on Windows
 * @property {string} name - the last part of the path as the torrent wrote it, or the torrent's name
 * @property {number} length
 * @property {number} offset
 */

/**
 * @typedef {Object} ParsedTorrent
 * @property {string} name
 * @property {string} infoHash - lowercase 40-char hex
 * @property {Date|null} created - null when absent, which it always is for metadata from a peer
 * @property {number} length - total size in bytes
 * @property {TorrentFile[]} files
 * @property {boolean} private - BEP 27 flag
 * @property {string[]} announce - deduped, in file order
 */

/**
 * @typedef {Object} FileEntry
 * @property {number} length
 * @property {number|undefined} pathAt - where the path is; a single-file torrent needs none
 */

/** @typedef {Partial<Record<'name'|'name.utf-8'|'files'|'length'|'path'|'path.utf-8', number>>} InfoKeys */

// Every file's path repeats the torrent's name, so a few megabytes of input can ask for gigabytes of
// paths. This is what all names and paths may add up to, far more than a real torrent needs.
const MAX_PATH_BYTES = 16 * 1024 * 1024;

// As many as a Set can hold: one more throws a RangeError.
const MAX_TRACKERS = 2 ** 24;

const textDecoder = new TextDecoder();

/**
 * @param {unknown} present
 * @param {string} fieldName
 * @returns {asserts present}
 */
function ensure(present, fieldName) {
  if (!present) throw new Error(`Torrent field is missing or malformed: ${fieldName}`);
}

/**
 * For the fields where 0 means the same as not being there.
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 * @returns {at is undefined}
 */
const isAbsentOrZero = (bytes, at) => at === undefined || readInteger(bytes, at) === 0;

/**
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 * @param {string} field
 */
function readString(bytes, at, field) {
  const value = at === undefined ? null : readBytes(bytes, at);
  ensure(value, field);
  return value;
}

/**
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 * @param {string} field
 */
const readText = (bytes, at, field) => textDecoder.decode(readString(bytes, at, field));

/**
 * A size in bytes. It has to be written as a plain whole number, because a rounded or cut off size
 * would pass for a real one.
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 * @param {string} field
 */
function readLength(bytes, at, field) {
  ensure(at !== undefined, field);
  const written = Buffer.from(bytes.subarray(at, scan(bytes, at))).toString('latin1');
  ensure(/^i-?\d+e$/.test(written), field);
  const length = /** @type {number} */ (readInteger(bytes, at));
  ensure(length >= 0 && Number.isSafeInteger(length), field);
  return length;
}

/**
 * The positions of a path's parts. A path is a list of them, or a single one.
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 */
function* pathParts(bytes, at) {
  if (at === undefined) return;
  if (isList(bytes, at)) yield* items(bytes, at);
  else yield at;
}

/**
 * The dictionaries that describe the files: the items of `files`, or `info` itself without one.
 * @param {Uint8Array} bytes
 * @param {InfoKeys} info
 * @returns {Generator<{ keys: InfoKeys, where: string }, void, void>}
 */
function* fileDictionaries(bytes, info) {
  if (isAbsentOrZero(bytes, info.files)) {
    yield { keys: info, where: 'info' };
    return;
  }
  let count = 0;
  for (const at of items(bytes, info.files)) {
    const keys = findKeys(bytes, at, ['length', 'path', 'path.utf-8']);
    ensure(keys, 'info.files[]');
    count += 1;
    yield { keys, where: 'info.files[]' };
  }
  // Also true when `files` is not a list at all.
  ensure(count > 0, 'info.files');
}

/**
 * Checks every file, and that all their names and paths stay within the limit, before any path is
 * built.
 * @param {Uint8Array} bytes
 * @param {InfoKeys} info
 * @param {number} nameBytes
 * @returns {{ entries: FileEntry[], totalLength: number }}
 */
function measureFiles(bytes, info, nameBytes) {
  /** @type {FileEntry[]} */
  const entries = [];
  let totalLength = 0;
  let pathBytes = 0;
  const count = (/** @type {number} */ size) => {
    // One more than the bytes, so that empty names and parts count too.
    pathBytes += size + 1;
    if (pathBytes > MAX_PATH_BYTES) {
      throw new Error('Torrent names and paths add up to more than 16 MB: info.name and info.files[].path');
    }
  };

  for (const { keys, where } of fileDictionaries(bytes, info)) {
    const length = readLength(bytes, keys.length, `${where}.length`);
    totalLength += length;
    ensure(Number.isSafeInteger(totalLength), `${where}.length`);

    const pathAt = keys['path.utf-8'] ?? keys.path;
    // A single-file torrent is its name; only a file in a list has to have a path.
    ensure(pathAt !== undefined || keys === info, `${where}.path`);

    count(nameBytes);
    for (const at of pathParts(bytes, pathAt)) count(readString(bytes, at, `${where}.path`).length);
    entries.push({ length, pathAt });
  }
  return { entries, totalLength };
}

/**
 * Follows one name or path part from the pieces reached so far. Both kinds of slash separate, and
 * ".." never goes above the start, so it cannot be used to climb out of a folder. `path.join`
 * is not used: what it does depends on the machine, on Windows it can leave ".." in place, and its
 * time grows with the length of the path times the number of "..".
 * @param {string[]} pieces
 * @param {string} part
 */
function followPart(pieces, part) {
  for (const [piece] of part.matchAll(/[^/\\]+/g)) {
    if (piece === '..') pieces.pop();
    else if (piece !== '.') pieces.push(piece);
  }
}

/**
 * Builds one file of the list from a path that has been checked.
 * @param {Uint8Array} bytes
 * @param {string} torrentName
 * @param {FileEntry} entry
 * @param {number} offset
 * @returns {TorrentFile}
 */
function buildFile(bytes, torrentName, { length, pathAt }, offset) {
  let name = torrentName;
  /** @type {string[]} */
  const pieces = [];
  followPart(pieces, torrentName);
  for (const at of pathParts(bytes, pathAt)) {
    name = readText(bytes, at, 'info.files[].path');
    followPart(pieces, name);
  }
  // On Windows, `path.resolve(folder, 'C:/x')` is not inside the folder, but with "./" in front it is.
  const path = (/^[a-z]:/i.test(pieces[0]) ? './' : '') + pieces.join('/');
  return { path, name, length, offset };
}

/**
 * @param {Uint8Array} bytes
 * @param {InfoKeys} info
 * @param {Uint8Array} nameBytes the torrent's name
 */
function readFiles(bytes, info, nameBytes) {
  const { entries, totalLength } = measureFiles(bytes, info, nameBytes.length);

  const name = textDecoder.decode(nameBytes);
  let offset = 0;
  const files = entries.map((entry) => {
    const file = buildFile(bytes, name, entry, offset);
    offset += entry.length;
    return file;
  });
  return { name, length: totalLength, files };
}

/**
 * @param {Uint8Array} bytes
 * @param {number|undefined} at
 */
function readCreated(bytes, at) {
  const seconds = at === undefined ? null : readInteger(bytes, at);
  if (!seconds) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * `announce-list` (BEP 12) wins over `announce` whenever it has any entries. Its tiers are flattened.
 * @param {Uint8Array} bytes
 * @param {number|undefined} listAt
 * @param {number|undefined} announceAt
 * @returns {string[]}
 */
function readAnnounce(bytes, listAt, announceAt) {
  const tiers = listAt === undefined ? [] : Array.from(items(bytes, listAt));
  /** @type {Set<string>} */
  const urls = new Set();
  for (const tier of tiers) {
    // An empty string in the place of a tier holds no trackers, and is let through.
    if (!isList(bytes, tier)) ensure(readBytes(bytes, tier)?.length === 0, 'announce-list');
    for (const at of items(bytes, tier)) {
      ensure(urls.size < MAX_TRACKERS, 'announce-list');
      urls.add(readText(bytes, at, 'announce-list'));
    }
  }
  if (tiers.length === 0 && !isAbsentOrZero(bytes, announceAt)) urls.add(readText(bytes, announceAt, 'announce'));
  return Array.from(urls);
}

/**
 * Checks fields that are never returned. A file whose `url-list` is an integer is damaged or
 * hostile, and rejecting it beats returning the parts that happened to survive.
 * @param {Uint8Array} bytes
 * @param {number|undefined} createdByAt
 * @param {number|undefined} urlListAt
 */
function assertUnusedFieldsWellFormed(bytes, createdByAt, urlListAt) {
  if (!isAbsentOrZero(bytes, createdByAt)) readString(bytes, createdByAt, 'created by');
  if (isAbsentOrZero(bytes, urlListAt)) return;
  if (!isList(bytes, urlListAt)) {
    readString(bytes, urlListAt, 'url-list');
    return;
  }
  for (const at of items(bytes, urlListAt)) readString(bytes, at, 'url-list');
}

/**
 * The `info` dictionary at `at`: finds its fields and checks the ones that must be there.
 * @param {Uint8Array} bytes checked bencode
 * @param {number} at
 */
function readInfo(bytes, at) {
  const info = findKeys(bytes, at, [
    'name',
    'name.utf-8',
    'piece length',
    'pieces',
    'files',
    'length',
    'path',
    'path.utf-8',
    'private',
  ]);
  ensure(info, 'info');

  const nameBytes = readString(bytes, info['name.utf-8'] ?? info.name, 'info.name');
  ensure(!isAbsentOrZero(bytes, info['piece length']), "info['piece length']");
  readString(bytes, info.pieces, 'info.pieces');
  return { info, nameBytes };
}

/**
 * What a result says about the torrent that comes from its `info`.
 * @param {Uint8Array} bytes checked bencode
 * @param {number} at where `info` is
 * @param {ReturnType<typeof readInfo>} read
 */
function describeInfo(bytes, at, { info, nameBytes }) {
  const { name, length, files } = readFiles(bytes, info, nameBytes);
  return {
    name,
    // Of the bytes as they are: encoding the decoded dictionary again can give others.
    infoHash: createHash('sha1')
      .update(bytes.subarray(at, scan(bytes, at)))
      .digest('hex'),
    length,
    files,
    private: !isAbsentOrZero(bytes, info.private),
  };
}

/**
 * Parses a bencoded .torrent file. Throws an Error if it is not valid bencode or a field is missing or malformed.
 * Bytes after the end of the torrent are ignored.
 *
 * The bytes are untrusted. This function only computes the infohash; comparing it with an expected
 * one is up to whoever asked for a specific torrent.
 * @param {Uint8Array} buffer
 * @returns {ParsedTorrent}
 */
export function parseTorrentBuffer(buffer) {
  scan(buffer);
  const torrent = findKeys(buffer, 0, ['info', 'announce', 'announce-list', 'creation date', 'created by', 'url-list']);
  const infoAt = torrent?.info;
  ensure(infoAt !== undefined, 'info');
  const read = readInfo(buffer, infoAt);
  assertUnusedFieldsWellFormed(buffer, torrent?.['created by'], torrent?.['url-list']);

  return {
    ...describeInfo(buffer, infoAt, read),
    created: readCreated(buffer, torrent?.['creation date']),
    announce: readAnnounce(buffer, torrent?.['announce-list'], torrent?.announce),
  };
}

/**
 * Parses a bare `info` dictionary, as peers hand it over (BEP 9). Throws an Error like
 * parseTorrentBuffer, and also if anything follows the dictionary.
 *
 * The bytes are untrusted, and the infohash is only computed here, not compared.
 * @param {Uint8Array} bytes
 * @returns {ParsedTorrent}
 */
export function parseInfoBuffer(bytes) {
  if (scan(bytes) !== bytes.length) throw new Error('Torrent has bytes after the end of info');
  return { ...describeInfo(bytes, 0, readInfo(bytes, 0)), created: null, announce: [] };
}
