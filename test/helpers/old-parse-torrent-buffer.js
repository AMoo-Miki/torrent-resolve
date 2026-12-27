/**
 * The torrent parser as it was when it decoded everything with the `bencode` package, kept so the
 * current one can be compared with it. Give it damaged input only in a process that can be lost.
 * It joined paths by the rules of the machine it ran on. Here it always follows those of Windows, so
 * that the comparison is the same everywhere.
 */
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import bencode from 'bencode';

const { join, sep } = win32;

/**
 * @typedef {Object} ParsedTorrent
 * @property {string} name
 * @property {string} infoHash - lowercase 40-char hex
 * @property {Date|null} created - null when absent, which it always is for metadata from a peer
 * @property {number} length - total size in bytes
 * @property {any[]} files
 * @property {boolean} private - BEP 27 flag
 * @property {string[]} announce - deduped, in file order
 */

const textDecoder = new TextDecoder();

/** Bencoded strings arrive as bytes. Throws a TypeError for a list, dict or integer. @param {any} bytes */
const toText = (bytes) => textDecoder.decode(bytes);

/**
 * @param {unknown} present
 * @param {string} fieldName
 */
function ensure(present, fieldName) {
  if (!present) throw new Error(`Torrent field is missing or malformed: ${fieldName}`);
}

/**
 * Parses a bencoded torrent: either a whole .torrent file, or the bare `{ info }` wrapper that
 * ut_metadata emits. Throws if it is not valid bencode or a required field is missing or malformed.
 *
 * The bytes are untrusted. This function only computes the infohash; comparing it with an expected
 * one is up to whoever asked for a specific torrent.
 * @param {Uint8Array} buffer
 * @returns {ParsedTorrent}
 */
export function parseTorrentBuffer(buffer) {
  const torrent = bencode.decode(buffer);
  const info = torrent?.info;

  ensure(info, 'info');
  ensure(info['name.utf-8'] || info.name, 'info.name');
  ensure(info['piece length'], "info['piece length']");
  ensure(ArrayBuffer.isView(info.pieces), 'info.pieces');
  if (info.files) {
    ensure(Array.isArray(info.files) && info.files.length > 0, 'info.files');
    for (const file of info.files) {
      ensure(typeof file.length === 'number', 'info.files[].length');
      ensure(file['path.utf-8'] || file.path, 'info.files[].path');
    }
  } else {
    ensure(typeof info.length === 'number', 'info.length');
  }
  assertUnusedFieldsWellFormed(torrent);

  const name = toText(info['name.utf-8'] || info.name);

  let length = 0;
  const files = (info.files || [info]).map((/** @type {any} */ file) => {
    /** @type {string[]} */
    const parts = [name]
      .concat(file['path.utf-8'] || file.path || [])
      .map((/** @type {any} */ part) => (ArrayBuffer.isView(part) ? toText(part) : part));
    const offset = length;
    length += file.length;
    return {
      // Joining from the root is what contains a hostile path: ".." components cannot climb above
      // it, so once the leading separator is dropped the result is always relative and inside.
      path: join(sep, ...parts).slice(1),
      name: parts[parts.length - 1],
      length: file.length,
      offset,
    };
  });

  return {
    name,
    infoHash: createHash('sha1').update(bencode.encode(info)).digest('hex'),
    created: torrent['creation date'] ? new Date(torrent['creation date'] * 1000) : null,
    length,
    // Paths came out with the host's separator and were then turned to forward slashes.
    files: files.map((file) => ({ ...file, path: file.path.split(sep).join('/') })),
    private: Boolean(info.private),
    announce: readAnnounce(torrent),
  };
}

/**
 * `announce-list` (BEP 12) wins over `announce` whenever it has any entries. Its tiers are flattened.
 * @param {any} torrent
 * @returns {string[]}
 */
function readAnnounce(torrent) {
  const tiers = torrent['announce-list'];
  /** @type {string[]} */
  const urls = [];
  if (Array.isArray(tiers) && tiers.length > 0) {
    for (const tier of tiers) {
      for (const url of tier) urls.push(toText(url));
    }
  } else if (torrent.announce) {
    urls.push(toText(torrent.announce));
  }
  return [...new Set(urls)];
}

/**
 * Checks fields that are never returned. A file whose `url-list` is an integer is damaged or
 * hostile, and rejecting it beats returning the parts that happened to survive.
 * @param {any} torrent
 */
function assertUnusedFieldsWellFormed(torrent) {
  if (torrent['created by']) toText(torrent['created by']);

  const urlList = torrent['url-list'];
  if (urlList && !ArrayBuffer.isView(urlList)) urlList.map(toText);
}
