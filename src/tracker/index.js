import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { announceUdp } from './udp-tracker.js';
import { announceHttp } from './http-tracker.js';
import { Places } from './places.js';
import { PeerNames } from './peer-names.js';

// Trackers ask for a re-announce cadence via the `interval` field in their announce response
// (BEP 3 / BEP 15, in seconds) — typically 1800s. A single global timer, shared across every
// tracker regardless of what each one actually asked for, structurally cannot honor that: it can
// only ever apply one flat cadence to all of them. Ignoring the returned interval in favor of a
// short flat one (this used to be 15s) means announcing dozens of times over a session to a
// tracker that asked for once, which risks being rate-limited or banned — indistinguishable, from
// the outside, from "the library stopped finding peers". So each tracker gets its own
// self-scheduling loop, timed from its own most recent response.
const MIN_REANNOUNCE_INTERVAL_MS = 60_000; // floor — never hammer a tracker that asked for less
const MAX_REANNOUNCE_INTERVAL_MS = 30 * 60_000; // ceiling
// Used when a tracker's response carried no interval at all. Matches upstream bittorrent-tracker's
// DEFAULT_ANNOUNCE_INTERVAL.
const DEFAULT_REANNOUNCE_INTERVAL_MS = 30 * 60_000;
// Most lookups end within minutes, so a tracker that fails once is asked again soon, and one that
// goes on failing less and less often.
const FIRST_RETRY_MS = 15_000;
const MAX_BACKOFF_MS = 30 * 60_000;
// The most a tracker can ask to be left alone for, short of asking never to be asked again.
const MAX_ASKED_WAIT_MS = 24 * 60 * 60_000;
// Up to this share of a wait is added at random, so that many lookups do not ask at the same moment.
const RETRY_JITTER = 0.1;
// Each announce holds a socket, and a stranger chose how many trackers a magnet names and which.
// Those share this many places, so that they cannot hold up everything else.
const MAX_MAGNET_ANNOUNCES = 50;
// A reply can name thousands, and many trackers can answer at once. So the peers of replies longer
// than this are handed on in portions, one in each turn of the event loop, whichever tracker's it is.
const PEERS_PER_TURN = 500;

/**
 * @typedef {Object} AnnounceOpts
 * @property {Buffer} infoHash - 20 raw bytes
 * @property {Buffer} peerId - 20 raw bytes
 * @property {number} port
 * @property {string} [userAgent]
 * @property {AbortSignal} signal
 * @property {(warning: Error) => void} onWarning
 */

/**
 * Fans out to every supplied tracker URL, each on its own independent self-scheduling
 * announce loop timed from that tracker's own returned `interval` (clamped to
 * [MIN_REANNOUNCE_INTERVAL_MS, MAX_REANNOUNCE_INTERVAL_MS], defaulting to
 * DEFAULT_REANNOUNCE_INTERVAL_MS when absent) — never a single shared cadence, so a slow or dead
 * tracker only ever delays itself, and a tracker that asked for a long interval isn't hammered
 * at some shorter one anyway.
 *
 * A tracker that fails is asked again after a wait that doubles with each failure in a row, or
 * after the longer time it asked for itself. One that says never, or whose URL cannot be announced
 * to, is not asked again.
 *
 * The exception is the trackers named in `magnetTrackers`: at most `MAX_MAGNET_ANNOUNCES` of them
 * are being announced to at once, and an announce that is due waits its turn.
 *
 * Emits:
 *  - `'peer'` — `{host: string, port: number}`, the tracker's URL, and whether the peer counts as
 *    named by the caller, emitted as each response arrives, each time a peer is named. It does if the
 *    tracker is one of the caller's and is itself at an address that the built-in rules refuse. A peer
 *    that was listed by name is emitted once its address is known
 *  - `'warning'` — `Error`, for one tracker's failure; never fatal to the others
 */
export class TrackerClient extends EventEmitter {
  /**
   * @param {Object} opts
   * @param {string} opts.infoHash - lowercase 40-char hex
   * @param {Buffer} opts.peerId - 20 raw bytes
   * @param {string[]} opts.announce - tracker announce URLs
   * @param {string[]} [opts.magnetTrackers] - those of `announce` that only a magnet named
   * @param {number} opts.port
   * @param {string} [opts.userAgent]
   * @param {number} [opts.reannounceIntervalMs] - test-only: when set, every tracker
   *   re-announces on this fixed interval instead, ignoring both its own returned interval and
   *   the floor/ceiling clamp. Production code never sets this; it exists so tests don't have to
   *   wait real minutes for a real cadence.
   * @param {{min?: number, max?: number, fallback?: number}} [opts.reannounceClampMs] -
   *   test-only: overrides the floor/ceiling/no-interval-fallback bounds (each in ms) used when
   *   reannounceIntervalMs is not set, so a real (not overridden) tracker interval can still be
   *   observed on a fast, distinguishable cadence in a test. Production code never sets this;
   *   the real bounds are MIN/MAX/DEFAULT_REANNOUNCE_INTERVAL_MS below.
   */
  constructor({
    infoHash,
    peerId,
    announce,
    magnetTrackers = [],
    port,
    userAgent,
    reannounceIntervalMs,
    reannounceClampMs,
  }) {
    super();
    this._infoHashBuf = Buffer.from(infoHash, 'hex');
    this._peerId = peerId;
    this._announceUrls = announce;
    this._magnetTrackers = new Set(magnetTrackers);
    this._magnetPlaces = new Places(MAX_MAGNET_ANNOUNCES);
    this._port = port;
    this._userAgent = userAgent;
    this._reannounceIntervalMsOverride = reannounceIntervalMs;
    this._reannounceClampMs = reannounceClampMs;

    this._destroyed = false;
    this._controller = new AbortController();
    this._names = new PeerNames({ owner: this, signal: this._controller.signal });
    /** @type {Map<string, NodeJS.Timeout>} one independent reannounce timer per tracker URL */
    this._timers = new Map();
    /** @type {Map<string, number>} how often in a row each tracker has failed */
    this._failures = new Map();
    /** @type {Promise<void>} the turn of the event loop that the last portion in line waits for */
    this._lastTurn = Promise.resolve();
  }

  start() {
    if (this._destroyed) return;
    // The caller's own trackers go first, so that their names are looked up before the magnet's.
    const magnets = this._announceUrls.filter((url) => this._magnetTrackers.has(url));
    const callers = this._announceUrls.filter((url) => !this._magnetTrackers.has(url));
    for (const url of [...callers, ...magnets]) this._scheduleAnnounce(url, 0);
  }

  /**
   * @param {string} url
   * @param {number} delayMs
   */
  _scheduleAnnounce(url, delayMs) {
    if (this._destroyed) return;
    const timer = setTimeout(() => {
      if (this._magnetTrackers.has(url)) this._magnetPlaces.run(() => this._announceAndReschedule(url));
      else this._announceAndReschedule(url);
    }, delayMs);
    timer.unref?.();
    this._timers.set(url, timer);
  }

  /**
   * @param {string} url
   * @returns {Promise<void>} settles when this announce has ended, however it ended
   */
  _announceAndReschedule(url) {
    return this._announceOne(url).then(
      (nextDelayMs) => {
        this._failures.delete(url);
        this._scheduleAnnounce(url, nextDelayMs);
      },
      (err) => {
        if (!this._destroyed) this.emit('warning', err instanceof Error ? err : new Error(String(err)));
        this._scheduleRetry(url, err);
      },
    );
  }

  /**
   * @param {string} url
   * @param {{retryAfterMs?: number}|null|undefined} err what the announce failed with
   */
  _scheduleRetry(url, err) {
    const askedMs = err?.retryAfterMs ?? 0;
    if (askedMs === Number.POSITIVE_INFINITY) return;
    const failures = (this._failures.get(url) ?? 0) + 1;
    this._failures.set(url, failures);
    this._scheduleAnnounce(url, this._reannounceIntervalMsOverride ?? retryDelayMs(failures, askedMs));
  }

  /**
   * Announces once to a single tracker and emits its peers as soon as this call resolves —
   * never held back for any other tracker's loop.
   * @param {string} url
   * @returns {Promise<number>} the delay, in ms, before this same tracker should be
   *   re-announced to
   */
  async _announceOne(url) {
    let protocol;
    try {
      protocol = new URL(url).protocol;
    } catch (cause) {
      const error = new Error(`invalid tracker URL ${JSON.stringify(url)}`, { cause });
      throw Object.assign(error, { retryAfterMs: Number.POSITIVE_INFINITY });
    }

    const opts = {
      infoHash: this._infoHashBuf,
      peerId: this._peerId,
      port: this._port,
      userAgent: this._userAgent,
      signal: this._controller.signal,
      owner: this,
      // The caller's own trackers are looked up first, and may be at a private address.
      first: !this._magnetTrackers.has(url),
      byCaller: !this._magnetTrackers.has(url),
      onWarning: (/** @type {Error} */ warning) => {
        if (!this._destroyed) this.emit('warning', warning);
      },
    };

    let result;
    if (protocol === 'udp:') {
      result = await announceUdp(url, opts);
    } else if (protocol === 'http:' || protocol === 'https:') {
      result = await announceHttp(url, opts);
    } else {
      const error = new Error(`unsupported tracker protocol for ${JSON.stringify(url)}`);
      throw Object.assign(error, { retryAfterMs: Number.POSITIVE_INFINITY });
    }

    // A caller's tracker may be a public one that anyone runs, whose peers are a stranger's word.
    await this._emitPeers(result.peers, url, opts.byCaller && result.local);

    if (this._reannounceIntervalMsOverride != null) return this._reannounceIntervalMsOverride;
    return clampReannounceIntervalMs(result.interval, this._reannounceClampMs);
  }

  /**
   * Emits the peers of one reply, until the client is destroyed. Those of a long one wait in line with
   * the long replies of other trackers, which take turns.
   * @param {import('./http-tracker.js').ListedPeer[]} peers
   * @param {string} url - the tracker that named them
   * @param {boolean} byCaller
   */
  async _emitPeers(peers, url, byCaller) {
    for (let from = 0; from < peers.length; from += PEERS_PER_TURN) {
      if (peers.length > PEERS_PER_TURN) {
        this._lastTurn = this._lastTurn.then(() => nextTurn());
        await this._lastTurn;
      }
      if (this._destroyed) return;
      for (const peer of peers.slice(from, from + PEERS_PER_TURN)) {
        if ('name' in peer) this._names.add(peer, url, byCaller);
        else this._emitPeer(peer, url, byCaller);
      }
    }
  }

  /**
   * @param {{host: string, port: number}} peer
   * @param {string} url - the tracker that named it
   * @param {boolean} byCaller
   */
  _emitPeer(peer, url, byCaller) {
    // A tracker response is untrusted input; a decoded entry can claim any host/port at all.
    // Port 0 isn't a connectable port under any circumstance, so it's never worth a wasted
    // connection attempt downstream.
    if (!peer.host || !Number.isInteger(peer.port) || peer.port <= 0 || peer.port > 0xffff) return;

    this.emit('peer', peer, url, byCaller);
  }

  /** Aborts any in-flight announces, stops every per-tracker reannounce timer, and drops all
   *  listeners. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    this._magnetPlaces.clear();
    this._controller.abort();
    this._names.end();
    this.removeAllListeners();
  }
}

/**
 * @param {number} failures - how many announces in a row have failed, this one included
 * @param {number} askedMs - how long the tracker asked to be left alone, or 0
 * @returns {number} the wait before asking again, in ms
 */
function retryDelayMs(failures, askedMs) {
  const backoffMs = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
  const waitMs = Math.min(Math.max(backoffMs, askedMs), MAX_ASKED_WAIT_MS);
  return waitMs * (1 + Math.random() * RETRY_JITTER);
}

/**
 * @param {number|null|undefined} intervalSeconds - a tracker's returned `interval`, or
 *   null/undefined if it didn't send one
 * @param {{min?: number, max?: number, fallback?: number}} [bounds] - test-only override of the
 *   real MIN/MAX/DEFAULT_REANNOUNCE_INTERVAL_MS bounds below
 * @returns {number} the reannounce delay, in ms
 */
export function clampReannounceIntervalMs(intervalSeconds, bounds = {}) {
  const min = bounds.min ?? MIN_REANNOUNCE_INTERVAL_MS;
  const max = bounds.max ?? MAX_REANNOUNCE_INTERVAL_MS;
  const fallback = bounds.fallback ?? DEFAULT_REANNOUNCE_INTERVAL_MS;
  // Neither call site can produce NaN/Infinity today (UDP always reads a real u32; HTTP guards
  // with typeof === 'number' && > 0), but this is exported module surface, not a value only
  // ever seen coming from those two call sites — and Math.max/Math.min with NaN produce NaN,
  // which setTimeout coerces to a 1ms delay. That's exactly the hammering this whole change
  // exists to prevent, so it's worth guarding here rather than trusting every future caller.
  if (!Number.isFinite(intervalSeconds)) return fallback;
  const ms = /** @type {number} */ (intervalSeconds) * 1000;
  return Math.min(Math.max(ms, min), max);
}
