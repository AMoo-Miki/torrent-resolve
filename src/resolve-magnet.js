import { readMagnetOrHash } from './parse-magnet.js';
import { parseInfoBuffer } from './parse-torrent-buffer.js';
import { assertValidInfoHash, assertValidTimeoutSeconds } from './validate.js';
import { TorrentResolveError, TorrentTimeoutError } from './errors.js';
import { buildTrackerList, magnetOnlyTrackers } from './trackers.js';
import { generatePeerId } from './client-identity.js';
import { getSharedDht } from './shared-dht.js';
import { PeerDiscovery } from './peer-discovery.js';
import { fetchMetadataFromPeer, WrongMetadataError } from './metadata-exchange.js';
import { createConnectionShare } from './connections.js';
import { PeerQueue } from './peer-queue.js';

const DEFAULT_TIMEOUT_SECONDS = 600; // 10 minutes
const PEER_TIMEOUT_MS = 8_000;
// A failed peer is retried after 5s, 10s, 20s, 40s, then once a minute. The ceiling matters
// because peer addresses are untrusted: a tracker or DHT node can name any host at all, so the
// retries must never add up to a flood aimed at someone who is not a peer.
const PEER_RETRY_BASE_MS = 5_000;
const PEER_RETRY_MAX_MS = 60_000;

/**
 * Real collaborators used in production. Tests pass a fake `deps` object into
 * resolveByInfoHash to exercise the retry/timeout/teardown orchestration below without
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
    throw new TorrentResolveError(`Invalid magnet URI: ${JSON.stringify(magnetUri)}`, { cause });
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
  // Read once: it is needed twice, and not everything that can be iterated can be iterated again.
  const extraTrackers = [...(opts.trackers ?? [])];
  const trackerList = buildTrackerList({
    magnetAnnounce,
    extraTrackers,
    denylist: opts.denylist ?? [],
  });

  const peerId = generatePeerId();
  const dht = await deps.getSharedDht({
    dhtCacheFile: opts.dhtCacheFile,
    dhtBootstrapNodes: opts.dhtBootstrapNodes,
  });
  const port = dht.address().port;

  const discovery = new deps.PeerDiscovery({
    dht,
    infoHash,
    trackers: trackerList,
    magnetTrackers: magnetOnlyTrackers(trackerList, extraTrackers),
    peerId,
    port,
    userAgent: opts.userAgent,
  });
  const controller = new AbortController();
  const startedAt = Date.now();

  /** @type {(buf: Buffer) => void} */
  let winResolve;
  /** @type {Promise<Buffer>} */
  const winner = new Promise((resolve) => {
    winResolve = resolve;
  });

  /** @type {Set<NodeJS.Timeout>} */
  const retryTimers = new Set();

  const share = createConnectionShare();
  const queue = new PeerQueue();
  let asking = false;

  // One request at a time is open at the share, and the queue chooses its peer only once there is a
  // slot to give, so that the choice is made among all that are waiting by then.
  const askForSlot = () => {
    if (asking) {
      share.look();
      return;
    }
    if (queue.isEmpty) return;
    asking = true;
    share
      .take((hasRoom) => queue.next(hasRoom), controller.signal)
      .then(
        ({ chosen, slot }) => {
          asking = false;
          tryPeer(chosen, slot);
          askForSlot();
        },
        // Refused only when the lookup is over.
        () => {},
      );
  };

  /**
   * @param {import('./peer-queue.js').QueuedPeer} peer
   * @param {import('./connections.js').Slot} slot - the fetch's to release: a connection it has to
   *   leave behind still holds it
   */
  const tryPeer = async (peer, slot) => {
    try {
      const { host, port } = peer;
      const buf = await deps.fetchMetadataFromPeer({ host, port }, infoHash, peerId, {
        signal: controller.signal,
        timeoutMs: PEER_TIMEOUT_MS,
        slot,
        failures: peer.failures,
      });
      winResolve(buf);
    } catch (error) {
      // Individual peer/connection failures are never fatal to the overall attempt — only
      // exhausting the timeout budget below is. They are often temporary too: a peer that is
      // out of slots, or that refuses a second connection from the same address while another
      // resolve is talking to it, can accept one seconds later. Nothing may name it again, so
      // without a retry here a small swarm that is briefly busy would leave the rest of the
      // budget idle. A peer that hands over the wrong metadata is the exception: it would only
      // send it again.
      if (controller.signal.aborted) return;
      if (error instanceof WrongMetadataError) queue.useless(peer);
      else retryLater(peer);
    }
  };

  /** @param {import('./peer-queue.js').QueuedPeer} peer */
  const retryLater = (peer) => {
    const delayMs = Math.min(PEER_RETRY_BASE_MS * 2 ** (queue.failed(peer) - 1), PEER_RETRY_MAX_MS);
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      queue.retry(peer);
      askForSlot();
    }, delayMs);
    retryTimers.add(timer);
  };

  discovery.on('peer', (peer, source) => {
    if (queue.add(peer, source)) askForSlot();
  });
  // Tracker warnings (bad/unreachable tracker) are informational only — never abort the attempt.
  discovery.on('warning', () => {});

  discovery.start();

  let timeoutId;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new TorrentTimeoutError(`Timed out after ${timeoutSeconds}s resolving infoHash ${infoHash}`, {
          infoHash,
          name: untrustedName,
          elapsedMs: Date.now() - startedAt,
        }),
      );
    }, timeoutSeconds * 1000);
  });

  let resultBuf;
  try {
    resultBuf = await Promise.race([winner, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
    // Before the abort: the slots it frees must not go to this lookup's own waiting peers.
    share.end();
    controller.abort();
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    discovery.destroy();
  }

  let parsedResult;
  try {
    parsedResult = parseInfoBuffer(resultBuf);
  } catch (cause) {
    // The bytes match the infohash, so every peer would send the same ones.
    throw new TorrentResolveError(`The metadata for ${infoHash} is not a valid torrent`, { cause });
  }
  return {
    name: parsedResult.name,
    // The one asked for, which the bytes were checked against.
    infoHash,
    length: parsedResult.length,
    files: parsedResult.files,
    private: parsedResult.private,
    trackers: trackerList,
  };
}
