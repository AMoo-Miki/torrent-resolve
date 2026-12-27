/**
 * The search for the metadata of one torrent, which the calls that want the same one share. Separate
 * searches would each announce to the trackers and dial the same peers, who often refuse a second
 * connection from one address. It runs for as long as any call waits for it.
 */
import { parseInfoBuffer } from './parse-torrent-buffer.js';
import { generatePeerId, USER_AGENT } from './client-identity.js';
import { WrongMetadataError } from './metadata-exchange.js';
import { createConnectionShare, hostKey } from './connections.js';
import { countRuleChanges } from './address-rules.js';
import { PeerQueue } from './peer-queue.js';
import { countLimitChanges } from './peer-limits.js';
import { countNameSettingChanges } from './peer-name-setting.js';

const PEER_TIMEOUT_MS = 8_000;
// A failed peer is retried after 5s, 10s, 20s, 40s, then once a minute. The ceiling matters
// because peer addresses are untrusted: a tracker or DHT node can name any host at all, so the
// retries must never add up to a flood aimed at someone who is not a peer.
const PEER_RETRY_BASE_MS = 5_000;
const PEER_RETRY_MAX_MS = 60_000;
// A call joins a search only while it is young. A tracker that answered is asked again after a
// minute at the earliest, and one that failed after 15 seconds and then ever later, so an older
// search can know less than a new one would find. One that has heard of no peer at all, as one that
// began while the network was down, is given up sooner.
const JOINABLE_MS = 60_000;
const JOINABLE_WITHOUT_PEERS_MS = 15_000;

/**
 * @typedef {Object} Wanted what a search is for
 * @property {string} infoHash - lowercase 40-char hex
 * @property {string[]} trackers
 * @property {string[]} magnetTrackers - those of `trackers` that only a magnet named
 * @property {string} [userAgent]
 * @property {any} dht - the shared DHT ('bittorrent-dht' ships no types)
 */

/**
 * @typedef {Object} Collaborators
 * @property {typeof import('./peer-discovery.js').PeerDiscovery} PeerDiscovery
 * @property {typeof import('./metadata-exchange.js').fetchMetadataFromPeer} fetchMetadataFromPeer
 */

/**
 * @typedef {Object} Waiter a call that waits for the outcome. One of the two is called, once
 * @property {(torrent: import('./parse-torrent-buffer.js').ParsedTorrent) => void} resolve - with
 *   the one object that all calls are given, which none may change
 * @property {(cause: unknown) => void} reject - the metadata is the right one, but not a torrent
 */

/**
 * The searches that can be joined, by what they were asked for. There is one for each DHT and set of
 * collaborators, and it is taken out when it ends or a newer one takes its place.
 * @type {Map<string, Set<SharedLookup>>}
 */
const joinable = new Map();

/**
 * Has `waiter` told the outcome of a search for `wanted`: of one that is running, if there is one to
 * join, and otherwise of a new one.
 * @param {Wanted} wanted
 * @param {Collaborators} deps
 * @param {Waiter} waiter
 * @returns {() => void} leaves the search, which ends at once when nobody waits for it any more
 * @throws what starting a new search throws
 */
export function joinLookup(wanted, deps, waiter) {
  const key = sharingKey(wanted);
  const running = key === null ? undefined : findLookup(key, wanted.dht, deps);
  if (running?.isJoinable) {
    const leave = running.join(waiter);
    running.hurry();
    return leave;
  }

  const lookup = new SharedLookup(wanted, deps);
  const leave = lookup.join(waiter);
  lookup.start();
  if (key !== null) offer(key, lookup, running);
  return leave;
}

/**
 * @param {Wanted} wanted
 * @returns {string|null} the same for calls that may share, if they also have the same DHT, and null
 *   for one that shares with nobody
 */
function sharingKey({ infoHash, trackers, magnetTrackers, userAgent = USER_AGENT }) {
  if (typeof userAgent !== 'string') return null;
  // A tracker can be anything that `URL` takes, and is read as the text that it gives.
  // Peers that wait in a search were checked by the rules of when they were named, so a call made
  // after a change must not join one from before it. Nor after a change of the limits on peers: the
  // queue of that search may hold too few, and its trackers were asked for another number. Nor after
  // names of peers were switched on or off.
  const changes = [countRuleChanges(), countLimitChanges(), countNameSettingChanges()];
  return JSON.stringify([infoHash, userAgent, trackers.map(String), magnetTrackers, ...changes]);
}

/** @param {string} key @param {unknown} dht @param {Collaborators} deps */
function findLookup(key, dht, deps) {
  for (const lookup of joinable.get(key) ?? []) if (lookup.dht === dht && lookup.deps === deps) return lookup;
  return undefined;
}

/**
 * @param {string} key
 * @param {SharedLookup} lookup - the one to join from now on
 * @param {SharedLookup} [older] - the one that was, which goes on for its own calls
 */
function offer(key, lookup, older) {
  const lookups = joinable.get(key) ?? new Set();
  joinable.set(key, lookups);
  if (older) lookups.delete(older);
  lookups.add(lookup);
  lookup.onEnd = () => {
    if (lookups.delete(lookup) && lookups.size === 0) joinable.delete(key);
  };
}

/** One search: discovery, the queue of peers, the connections to them and the retries. */
class SharedLookup {
  /** Set by whoever offers it to be joined. */
  onEnd = () => {};
  /** @type {Set<Waiter>} */
  #waiters = new Set();
  #ended = false;
  #startedAt = performance.now();
  #heardOfPeer = false;
  #controller = new AbortController();
  #share = createConnectionShare();
  #queue = new PeerQueue();
  #asking = false;
  /** @type {Map<import('./peer-queue.js').QueuedPeer, NodeJS.Timeout>} the peers that rest */
  #retries = new Map();
  /**
   * When those failed that rest for longer than the shortest wait, so that a call that joins does
   * not have to look through all that rest.
   * @type {Map<import('./peer-queue.js').QueuedPeer, number>}
   */
  #longRests = new Map();
  #infoHash;
  #peerId = generatePeerId();
  #discovery;

  /** @param {Wanted} wanted @param {Collaborators} deps */
  constructor({ infoHash, trackers, magnetTrackers, userAgent, dht }, deps) {
    this.dht = dht;
    this.deps = deps;
    this.#infoHash = infoHash;
    this.#discovery = new deps.PeerDiscovery({
      dht,
      infoHash,
      trackers,
      magnetTrackers,
      peerId: this.#peerId,
      port: dht.address().port,
      userAgent,
    });
  }

  /** Whether a call that comes now should join it, rather than start a new one. */
  get isJoinable() {
    const age = performance.now() - this.#startedAt;
    return !this.#ended && age < (this.#heardOfPeer ? JOINABLE_MS : JOINABLE_WITHOUT_PEERS_MS);
  }

  /** If starting fails, nothing is left of the search. */
  start() {
    try {
      this.#discovery.on('peer', (peer, source) => {
        this.#heardOfPeer = true;
        if (this.#queue.add(peer, source)) this.#askForSlot(hostKey(peer.host));
      });
      // Tracker warnings (bad/unreachable tracker) are informational only — never abort the attempt.
      this.#discovery.on('warning', () => {});
      this.#discovery.start();
    } catch (error) {
      this.#end();
      throw error;
    }
  }

  /**
   * @param {Waiter} waiter
   * @returns {() => void} leaves
   */
  join(waiter) {
    this.#waiters.add(waiter);
    return () => {
      // False once it has been told the outcome, and for a second time.
      if (this.#waiters.delete(waiter) && this.#waiters.size === 0) this.#end();
    };
  }

  /**
   * Has every peer that rests be due 5 seconds after it failed, or now if that has passed. A new
   * search would try it at once, and a call with little time cannot wait up to a minute. Its count of
   * failures stays.
   */
  hurry() {
    let due = false;
    for (const [peer, failedAt] of this.#longRests) {
      this.#longRests.delete(peer);
      clearTimeout(this.#retries.get(peer));
      const waitMs = failedAt + PEER_RETRY_BASE_MS - performance.now();
      if (waitMs > 0) {
        this.#retryAfter(peer, waitMs);
      } else {
        this.#retries.delete(peer);
        this.#queue.retry(peer);
        due = true;
      }
    }
    if (due) this.#askForSlot();
  }

  // One request at a time is open at the share, and the queue chooses its peer only once there is a
  // slot to give, so that the choice is made among all that are waiting by then.
  /** @param {string} [host] - of the one peer that now waits too, as `hostKey` gives it */
  #askForSlot(host) {
    if (this.#asking) {
      this.#share.look(host);
      return;
    }
    if (this.#queue.isEmpty) return;
    this.#asking = true;
    this.#share
      .take(
        (hasRoom) => this.#queue.next(hasRoom),
        this.#controller.signal,
        (host) => this.#queue.waitsFor(host),
      )
      .then(
        ({ chosen, slot }) => {
          this.#asking = false;
          // The search may have ended since the slot was given.
          if (this.#ended) {
            slot.release();
            return;
          }
          this.#tryPeer(chosen, slot);
          this.#askForSlot();
        },
        // Refused only when the search is over.
        () => {},
      );
  }

  /**
   * @param {import('./peer-queue.js').QueuedPeer} peer
   * @param {import('./connections.js').Slot} slot - the fetch's to release: a connection it has to
   *   leave behind still holds it
   */
  async #tryPeer(peer, slot) {
    try {
      const { host, port } = peer;
      const metadata = await this.deps.fetchMetadataFromPeer({ host, port }, this.#infoHash, this.#peerId, {
        signal: this.#controller.signal,
        timeoutMs: PEER_TIMEOUT_MS,
        slot,
        failures: peer.failures,
      });
      if (!this.#ended) this.#finish(metadata);
    } catch (error) {
      // Individual peer/connection failures are never fatal to the overall attempt — only
      // the calls' own timeouts are. They are often temporary too: a peer that is out of slots, or
      // that refuses a second connection from the same address while another search is talking to
      // it, can accept one seconds later. Nothing may name it again, so without a retry here a
      // small swarm that is briefly busy would leave the rest of the time idle. A peer that hands
      // over the wrong metadata is the exception: it would only send it again.
      if (this.#ended) return;
      if (error instanceof WrongMetadataError) this.#queue.useless(peer);
      else this.#retryLater(peer);
    }
  }

  /** @param {import('./peer-queue.js').QueuedPeer} peer */
  #retryLater(peer) {
    const delayMs = Math.min(PEER_RETRY_BASE_MS * 2 ** (this.#queue.failed(peer) - 1), PEER_RETRY_MAX_MS);
    if (delayMs > PEER_RETRY_BASE_MS) this.#longRests.set(peer, performance.now());
    this.#retryAfter(peer, delayMs);
  }

  /** @param {import('./peer-queue.js').QueuedPeer} peer @param {number} delayMs */
  #retryAfter(peer, delayMs) {
    const timer = setTimeout(() => {
      this.#retries.delete(peer);
      this.#longRests.delete(peer);
      this.#queue.retry(peer);
      this.#askForSlot(peer.hostKey);
    }, delayMs);
    this.#retries.set(peer, timer);
  }

  /** @param {Buffer} metadata - checked against the infohash, so every peer would send the same */
  #finish(metadata) {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    this.#end();

    let torrent;
    try {
      torrent = parseInfoBuffer(metadata);
    } catch (cause) {
      for (const waiter of waiters) waiter.reject(cause);
      return;
    }
    for (const waiter of waiters) waiter.resolve(torrent);
  }

  /** Stops everything, in this turn of the event loop. From now on no call can join. */
  #end() {
    if (this.#ended) return;
    this.#ended = true;
    this.onEnd();
    // Before the abort: the slots it frees must not go to this search's own waiting peers.
    this.#share.end();
    this.#controller.abort();
    for (const timer of this.#retries.values()) clearTimeout(timer);
    this.#retries.clear();
    this.#longRests.clear();
    this.#discovery.destroy();
  }
}
