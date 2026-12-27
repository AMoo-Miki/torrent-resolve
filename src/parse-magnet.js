import decodeMagnet from 'magnet-uri';

const MAGNET_RE = /^(stream-)?magnet:/;
const INFO_HASH_RE = /^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i; // hex, or the older base32 form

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
export function parseMagnet(input) {
  if (typeof input === 'string') {
    const uri = INFO_HASH_RE.test(input) ? `magnet:?xt=urn:btih:${input}` : input;
    if (MAGNET_RE.test(uri)) {
      const { infoHash, announce, dn } = decodeMagnet(uri);
      if (infoHash) return { infoHash, announce, dn };
    }
  }
  throw new Error('Invalid torrent identifier');
}
