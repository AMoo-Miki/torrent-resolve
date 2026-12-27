import { readMagnetOrHash } from './parse-magnet.js';
import { assertValidInfoHash } from './validate.js';
import { TorrentResolveError } from './errors.js';

const MAGNET_RE = /^(stream-)?magnet:/;
// A link is as long as its author likes, and error messages end up in logs.
const MAX_QUOTED_CHARACTERS = 200;

/**
 * @typedef {Object} ParsedMagnet
 * @property {string} infoHash - lowercase 40-char hex
 * @property {string[]} trackers - every different tracker in the link, decoded, in order. They are
 *   whatever the author of the link typed, and need not be usable URLs
 * @property {string|null} untrustedName - the link's `dn`: whatever its author typed, never verified.
 *   The first that is not empty, `''` when all are, `null` when there is none
 */

/**
 * Reads what a magnet link says. Nothing is looked up, so none of it is verified: the trackers and
 * the name are whatever the author of the link typed. Every tracker in the link is returned, though
 * `resolveMagnet` uses at most 100 of them. A parameter whose value has an `=` that is not written as
 * `%3D` is skipped, as `resolveMagnet` does too.
 *
 * @param {string} uri - a `magnet:` or `stream-magnet:` URI. A bare infohash is not one
 * @returns {ParsedMagnet}
 * @throws {TorrentResolveError} when `uri` is not a magnet URI with a v1 infohash
 */
export function parseMagnet(uri) {
  if (typeof uri !== 'string') {
    throw new TorrentResolveError(`Invalid magnet URI: expected a string, got ${typeof uri}`);
  }
  if (!MAGNET_RE.test(uri)) throw invalidMagnet(uri);
  let parsed;
  try {
    parsed = readMagnetOrHash(uri);
  } catch (cause) {
    throw invalidMagnet(uri, { cause });
  }
  return {
    infoHash: assertValidInfoHash(parsed.infoHash),
    trackers: parsed.announce,
    untrustedName: parsed.dn ?? null,
  };
}

/**
 * @param {string} uri
 * @param {ErrorOptions} [options]
 * @returns {TorrentResolveError} an error that quotes no more than the start of the link
 */
function invalidMagnet(uri, options) {
  const cut = uri.length > MAX_QUOTED_CHARACTERS ? '…' : '';
  const quoted = JSON.stringify(uri.slice(0, MAX_QUOTED_CHARACTERS));
  return new TorrentResolveError(`Invalid magnet URI: ${quoted}${cut}`, options);
}
