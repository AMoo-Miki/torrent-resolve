import { readMagnetOrHash } from './parse-magnet.js';
import { assertValidInfoHash, assertValidSignal, assertValidTimeoutSeconds } from './validate.js';
import { quoteInput, TorrentResolveError, TorrentTimeoutError } from './errors.js';
import { buildTrackerList, magnetOnlyTrackers } from './trackers.js';
import { getSharedDht } from './shared-dht.js';
import { PeerDiscovery } from './peer-discovery.js';
import { fetchMetadataFromPeer } from './metadata-exchange.js';
import { joinLookup } from './shared-lookup.js';
import { throwIfAborted, untilAborted, whenAborted } from './abort.js';

const DEFAULT_TIMEOUT_SECONDS = 600; // 10 minutes
// Node ends a longer timer after 1 ms.
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Real collaborators used in production. Tests pass a fake `deps` object into
 * resolveByInfoHash to exercise the retry/timeout/teardown orchestration without
 * touching the network, DHT, or any real sockets.
 */
const defaultDeps = { getSharedDht, PeerDiscovery, fetchMetadataFromPeer };

/**
 * @typedef {Object} MagnetTorrentInfo
 * @property {string} name - verified via BEP 9's sha1 check, NOT the magnet's untrusted `dn`
 * @property {string} infoHash - lowercase 40-char hex
 * @property {number} length - total size in bytes
 * @property {import('./parse-torrent-buffer.js').TorrentFile[]} files
 * @property {boolean} private - BEP 27 flag. Only knowable after metadata arrives (it's inside
 *   the info dict, delivered alongside name/length/etc via BEP 9) — by definition too late to
 *   have skipped DHT/trackers for a private torrent, since discovering peers via DHT/trackers is
 *   how the metadata got fetched in the first place. Informational only; does not change how
 *   this call itself was resolved.
 * @property {string[]} trackers - the enriched tracker list actually used for discovery: the
 *   magnet's own announce list plus opts.trackers, minus opts.denylist and invalid-scheme
 *   entries, with at most 100 that only the magnet names (see trackers.js). Reflects what was
 *   attempted, not which trackers actually responded — no liveness filtering is done.
 */

/**
 * @typedef {Object} TrackerOptions
 * @property {string[]} [trackers] - extra tracker announce URLs, merged with the magnet's own
 * @property {string[]} [denylist] - tracker URLs to exclude from the merged list
 * @property {number} [timeoutSeconds=600] - total budget to keep retrying before giving up
 * @property {string} [dhtCacheFile] - optional on-disk DHT routing-table cache path (opt-in; see shared-dht.js)
 * @property {Array<{host: string, port: number}>} [dhtBootstrapNodes] - extra DHT seed nodes
 * @property {string} [userAgent] - overrides client-identity.js's default for tracker HTTP announces
 * @property {AbortSignal|null} [signal] - cancels the call, which rejects with the signal's reason
 */

/**
 * Resolves a magnet URI to verified torrent metadata via DHT + BitTorrent trackers (BEP 9).
 * @param {string} magnetUri
 * @param {TrackerOptions} [opts]
 * @returns {Promise<MagnetTorrentInfo>}
 */
export async function resolveMagnet(magnetUri, opts = {}) {
  return resolveMagnetWith(magnetUri, opts);
}

/**
 * `resolveMagnet` with its collaborators passed in, so that tests can replace them.
 * @param {string} magnetUri
 * @param {TrackerOptions} [opts]
 * @param {typeof defaultDeps} [deps]
 * @returns {Promise<MagnetTorrentInfo>}
 */
export async function resolveMagnetWith(magnetUri, opts = {}, deps = defaultDeps) {
  if (typeof magnetUri !== 'string') {
    throw new TorrentResolveError(`Invalid magnet URI: expected a string, got ${typeof magnetUri}`);
  }
  let parsed;
  try {
    parsed = readMagnetOrHash(magnetUri);
  } catch (cause) {
    throw new TorrentResolveError(`Invalid magnet URI: ${quoteInput(magnetUri)}`, { cause });
  }

  return resolveByInfoHash(
    {
      infoHash: assertValidInfoHash(parsed.infoHash),
      magnetAnnounce: parsed.announce,
      untrustedName: parsed.dn ?? null,
      opts,
    },
    deps,
  );
}

/**
 * Resolves a raw infohash to verified torrent metadata via DHT + BitTorrent trackers (BEP 9).
 * Unlike resolveMagnet, `opts.trackers` is mandatory here — a bare hash has no trackers of its
 * own, so without any supplied, resolution would depend on DHT alone, which this library
 * intentionally does not allow silently.
 * @param {string} hash
 * @param {TrackerOptions & { trackers: string[] }} opts
 * @returns {Promise<MagnetTorrentInfo>}
 */
export async function resolveInfoHash(hash, opts) {
  const infoHash = assertValidInfoHash(hash);
  if (!Array.isArray(opts?.trackers) || opts.trackers.length === 0) {
    throw new TorrentResolveError('resolveInfoHash requires a non-empty opts.trackers array');
  }

  return resolveByInfoHash({
    infoHash,
    magnetAnnounce: [],
    untrustedName: null,
    opts,
  });
}

/**
 * One call: checks its options, then waits for the search, which it shares with the other calls that
 * want the same, until there is an outcome, its own time is up or its own signal is aborted.
 * @param {Object} args
 * @param {string} args.infoHash
 * @param {string[]} args.magnetAnnounce
 * @param {string|null} args.untrustedName
 * @param {TrackerOptions} args.opts
 * @param {typeof defaultDeps} [deps]
 * @returns {Promise<MagnetTorrentInfo>}
 */
export async function resolveByInfoHash({ infoHash, magnetAnnounce, untrustedName, opts }, deps = defaultDeps) {
  const timeoutSeconds = assertValidTimeoutSeconds(opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  const signal = assertValidSignal(opts.signal);
  // Read once: it is needed twice, and not everything that can be iterated can be iterated again.
  const extraTrackers = [...(opts.trackers ?? [])];
  const trackerList = buildTrackerList({
    magnetAnnounce,
    extraTrackers,
    denylist: opts.denylist ?? [],
  });
  throwIfAborted(signal);

  const dht = await untilAborted(
    deps.getSharedDht({
      dhtCacheFile: opts.dhtCacheFile,
      dhtBootstrapNodes: opts.dhtBootstrapNodes,
    }),
    signal,
  );
  // It can be aborted after the DHT has started and before this goes on.
  throwIfAborted(signal);

  const wanted = {
    infoHash,
    trackers: trackerList,
    magnetTrackers: magnetOnlyTrackers(trackerList, extraTrackers),
    userAgent: opts.userAgent,
    dht,
  };
  const torrent = await awaitLookup(wanted, deps, { timeoutSeconds, signal, untrustedName });

  return {
    name: torrent.name,
    // The one asked for, which the bytes were checked against.
    infoHash,
    length: torrent.length,
    // Copies, so that what one caller changes, no other sees.
    files: torrent.files.map((file) => ({ ...file })),
    private: torrent.private,
    trackers: trackerList,
  };
}

/**
 * Waits for a search as one call of it. The call leaves the search when its time is up or it is
 * cancelled, and keeps no timer and no listener once it has an outcome.
 * @param {import('./shared-lookup.js').Wanted} wanted
 * @param {typeof defaultDeps} deps
 * @param {{ timeoutSeconds: number, signal: AbortSignal|null, untrustedName: string|null }} call
 * @returns {Promise<import('./parse-torrent-buffer.js').ParsedTorrent>}
 */
function awaitLookup(wanted, deps, { timeoutSeconds, signal, untrustedName }) {
  const { infoHash } = wanted;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    let stopListening = () => {};
    const done = () => {
      clearTimeout(timer);
      stopListening();
    };

    const leave = joinLookup(wanted, deps, {
      resolve: (torrent) => {
        done();
        resolve(torrent);
      },
      reject: (cause) => {
        done();
        reject(new TorrentResolveError(`The metadata for ${infoHash} is not a valid torrent`, { cause }));
      },
    });
    const giveUp = (/** @type {unknown} */ reason) => {
      done();
      leave();
      reject(reason);
    };

    const timedOut = () => {
      const message = `Timed out after ${timeoutSeconds}s resolving infoHash ${infoHash}`;
      const elapsedMs = Date.now() - startedAt;
      giveUp(new TorrentTimeoutError(message, { infoHash, name: untrustedName, elapsedMs }));
    };
    /** @param {number} ms */
    const limit = (ms) => {
      const part = Math.min(ms, LONGEST_TIMER_MS);
      timer = setTimeout(() => (ms > part ? limit(ms - part) : timedOut()), part);
    };
    limit(timeoutSeconds * 1000);
    stopListening = whenAborted(signal, giveUp);
  });
}
