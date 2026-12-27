/**
 * The peers of one lookup, and which to connect to next. Whoever names a peer is a stranger who can
 * name any number of false ones, so each source has a line of its own and the lines take turns.
 *
 * A line holds what its source has named, whether that waits or is being tried. So a source that
 * names too much pushes out only what it named itself, and a peer that others named too stays in
 * their lines.
 */
import { isIP } from 'node:net';
import { hostKey } from './connections.js';
import { maxPeersPerReply } from './peer-limits.js';

// The least that a line has room for, however few peers of one reply are used: a source names peers
// in many replies.
const MIN_PER_SOURCE = 200;
// DHT nodes can be any number, and share this many.
const MAX_FROM_NODES = 5_000;
// A magnet can name a hundred trackers, so their lines have a limit together too. None is shortened
// below the least that a line has room for.
const MAX_FROM_TRACKERS = 50_000;
// Neither new peers nor retries can keep the other from being tried.
const RETRY_EVERY = 4;
const MAX_USELESS_REMEMBERED = 5_000;

/**
 * @typedef {Object} QueuedPeer
 * @property {string} host
 * @property {number} port
 * @property {string} hostKey - what the connections to its host are counted under
 * @property {'new'|'trying'|'resting'|'due'|'useless'} state - `resting` until its retry is due. It
 *   waits to be tried while it is `new` or `due`
 * @property {number} failures - how many tries in a row have failed
 * @property {Set<SourceLine>} lines - of the sources that named it
 */

/** @typedef {(hostKey: string) => boolean} HasRoom whether that host may be connected to now */

/** Peers that wait, whose hosts take turns. */
class HostTurns {
  /** @type {Map<string, Set<QueuedPeer>>} by host, the next in turn first */
  #byHost = new Map();

  get isEmpty() {
    return this.#byHost.size === 0;
  }

  /** @param {QueuedPeer} peer */
  add(peer) {
    const peers = this.#byHost.get(peer.hostKey);
    if (peers) peers.add(peer);
    else this.#byHost.set(peer.hostKey, new Set([peer]));
  }

  /** @param {QueuedPeer} peer @returns {boolean} whether it was there */
  remove(peer) {
    const peers = this.#byHost.get(peer.hostKey);
    if (!peers?.delete(peer)) return false;
    if (peers.size === 0) this.#byHost.delete(peer.hostKey);
    return true;
  }

  /**
   * @param {HasRoom} hasRoom
   * @returns {QueuedPeer|undefined} the first peer of the first host in turn that has room, whose turn
   *   that was
   */
  next(hasRoom) {
    for (const [key, peers] of this.#byHost) {
      if (!hasRoom(key)) continue;
      this.#byHost.delete(key);
      this.#byHost.set(key, peers);
      return peers.values().next().value;
    }
    return undefined;
  }
}

/** What one source has named. */
class SourceLine {
  /** @type {Set<QueuedPeer>} the one it named first in front */
  named = new Set();
  // Those of them that wait.
  new = new HostTurns();
  due = new HostTurns();

  /**
   * @param {string|undefined} source
   * @param {LinesByLength} among - the lines whose limit this one counts towards
   */
  constructor(source, among) {
    this.source = source;
    this.among = among;
  }

  /** The peer it named first. */
  get oldest() {
    return /** @type {QueuedPeer} */ (this.named.values().next().value);
  }
}

/**
 * Lines that have a limit together, by their length, so that the longest is found without a search.
 */
class LinesByLength {
  /** @type {Set<SourceLine>[]} */
  #byLength = [];
  #longest = 0;
  // How much the lines hold together.
  #total = 0;
  #most;
  #spared;

  /**
   * @param {number} most - how much they may hold together
   * @param {number} spared - a line no longer than this gives up nothing, even if they hold more
   */
  constructor(most, spared) {
    this.#most = most;
    this.#spared = spared;
  }

  /** @returns {SourceLine|undefined} the line that has to give up a peer, if one has to */
  get overfull() {
    if (this.#total <= this.#most || this.#longest <= this.#spared) return undefined;
    return this.#byLength[this.#longest].values().next().value;
  }

  /** @param {SourceLine} line @param {number} before - its length until now */
  resized(line, before) {
    const after = line.named.size;
    this.#total += after - before;
    this.#byLength[before]?.delete(line);
    if (after > 0) {
      this.#byLength[after] ??= new Set();
      this.#byLength[after].add(line);
    }
    this.#longest = Math.max(this.#longest, after);
    while (this.#longest > 0 && !this.#byLength[this.#longest]?.size) this.#longest -= 1;
  }
}

/**
 * It is told of every peer that is named and of how each try ends, and says which to connect to next.
 *
 * It knows a peer while someone's line holds it or it is being tried or rests, and the latest that
 * were useless. Any other is new when it is named again.
 */
export class PeerQueue {
  /** @type {Map<string, QueuedPeer>} by port and host */
  #peers = new Map();
  /** @type {Map<string|undefined, SourceLine>} */
  #lines = new Map();
  #nodeLines = new LinesByLength(MAX_FROM_NODES, 0);
  #trackerLines = new LinesByLength(MAX_FROM_TRACKERS, MIN_PER_SOURCE);
  // Fixed for the life of the queue: what a lower setting left no room for would be lost.
  #maxPerSource = Math.max(MIN_PER_SOURCE, maxPeersPerReply());
  /** The lines in which something waits, the next in turn first. */
  #turns = { new: /** @type {Set<SourceLine>} */ (new Set()), due: /** @type {Set<SourceLine>} */ (new Set()) };
  /**
   * In how many places something of a host waits, over all lines. Many lines can name the same few
   * hosts, and when none has room this says so without a look at every line.
   * @type {Map<string, number>}
   */
  #waitingPerHost = new Map();
  #newSinceRetry = 0;
  /** @type {Set<QueuedPeer>} the oldest first */
  #useless = new Set();

  /** Whether nothing waits to be connected to. */
  get isEmpty() {
    return this.#turns.new.size === 0 && this.#turns.due.size === 0;
  }

  /**
   * @param {{ host: string, port: number }} peer
   * @param {string} [source] - who named it: a tracker's URL, or a DHT node's address
   * @returns {boolean} whether it now waits in a line that it was not in
   */
  add({ host, port }, source) {
    const address = addressOf({ host, port });
    let peer = this.#peers.get(address);
    if (peer?.state === 'useless') return false;
    const line = this.#lines.get(source) ?? this.#newLine(source);
    if (peer?.lines.has(line)) return false;

    if (!peer) {
      peer = { host, port, hostKey: hostKey(host), state: 'new', failures: 0, lines: new Set() };
      this.#peers.set(address, peer);
    }
    if (line.named.size === this.#maxPerSource) this.#drop(line);
    this.#lines.set(source, line);
    peer.lines.add(line);
    line.named.add(peer);
    line.among.resized(line, line.named.size - 1);
    const overfull = line.among.overfull;
    if (overfull) this.#drop(overfull);
    return this.#wait(peer, line);
  }

  /**
   * Gives the next peer to try. Every fourth is a retry, if there is one to give.
   * @param {HasRoom} hasRoom
   * @returns {QueuedPeer|null} null if no host that has a peer waiting has room
   */
  next(hasRoom) {
    if (!this.#anyHostHas(hasRoom)) return null;
    const retryIsDue = this.#newSinceRetry >= RETRY_EVERY - 1;
    const peer = retryIsDue
      ? (this.#take('due', hasRoom) ?? this.#take('new', hasRoom))
      : (this.#take('new', hasRoom) ?? this.#take('due', hasRoom));
    if (!peer) return null;
    this.#newSinceRetry = peer.state === 'due' ? 0 : this.#newSinceRetry + 1;
    this.#stopWaiting(peer);
    peer.state = 'trying';
    return peer;
  }

  /** @param {string} hostKey @returns {boolean} whether a peer on that host waits, found without a search */
  waitsFor(hostKey) {
    return this.#waitingPerHost.has(hostKey);
  }

  /**
   * The try failed, and the peer may be tried again.
   * @param {QueuedPeer} peer - as `next` gave it
   * @returns {number} how many tries in a row have failed
   */
  failed(peer) {
    peer.state = 'resting';
    peer.failures += 1;
    return peer.failures;
  }

  /**
   * The wait after a failure is over.
   * @param {QueuedPeer} peer
   */
  retry(peer) {
    if (peer.state !== 'resting') return;
    peer.state = 'due';
    for (const line of peer.lines) this.#wait(peer, line);
    this.#forgetIfDropped(peer);
  }

  /**
   * The try showed that the peer is not to be tried again.
   * @param {QueuedPeer} peer
   */
  useless(peer) {
    for (const line of peer.lines) this.#remove(peer, line);
    peer.state = 'useless';
    this.#useless.add(peer);
    if (this.#useless.size <= MAX_USELESS_REMEMBERED) return;
    const oldest = /** @type {QueuedPeer} */ (this.#useless.values().next().value);
    this.#useless.delete(oldest);
    this.#peers.delete(addressOf(oldest));
  }

  /** @param {string|undefined} source - a DHT node if it is an IP address, and else a tracker */
  #newLine(source) {
    const isNode = source !== undefined && isIP(source) !== 0;
    return new SourceLine(source, isNode ? this.#nodeLines : this.#trackerLines);
  }

  /** @param {QueuedPeer} peer @param {SourceLine} line @returns {boolean} whether it waits */
  #wait(peer, line) {
    if (peer.state !== 'new' && peer.state !== 'due') return false;
    line[peer.state].add(peer);
    this.#turns[peer.state].add(line);
    this.#waitingPerHost.set(peer.hostKey, (this.#waitingPerHost.get(peer.hostKey) ?? 0) + 1);
    return true;
  }

  /** @param {QueuedPeer} peer @param {Iterable<SourceLine>} [lines] - those it no longer waits in */
  #stopWaiting(peer, lines = peer.lines) {
    if (peer.state !== 'new' && peer.state !== 'due') return;
    for (const line of lines) {
      if (!line[peer.state].remove(peer)) continue;
      if (line[peer.state].isEmpty) this.#turns[peer.state].delete(line);
      const left = /** @type {number} */ (this.#waitingPerHost.get(peer.hostKey)) - 1;
      if (left > 0) this.#waitingPerHost.set(peer.hostKey, left);
      else this.#waitingPerHost.delete(peer.hostKey);
    }
  }

  /** @param {HasRoom} hasRoom @returns {boolean} whether a host with room has something waiting */
  #anyHostHas(hasRoom) {
    for (const key of this.#waitingPerHost.keys()) if (hasRoom(key)) return true;
    return false;
  }

  /**
   * @param {'new'|'due'} state
   * @param {HasRoom} hasRoom
   * @returns {QueuedPeer|undefined} the next that waits in the first line in turn that has one to give
   */
  #take(state, hasRoom) {
    const turns = this.#turns[state];
    for (const line of turns) {
      const peer = line[state].next(hasRoom);
      if (!peer) continue;
      turns.delete(line);
      turns.add(line);
      return peer;
    }
    return undefined;
  }

  /** Takes the peer that a source named first out of its line. @param {SourceLine} line */
  #drop(line) {
    const peer = line.oldest;
    this.#remove(peer, line);
    this.#forgetIfDropped(peer);
  }

  /** @param {QueuedPeer} peer @param {SourceLine} line */
  #remove(peer, line) {
    this.#stopWaiting(peer, [line]);
    peer.lines.delete(line);
    line.named.delete(peer);
    line.among.resized(line, line.named.size + 1);
    if (line.named.size === 0) this.#lines.delete(line.source);
  }

  /** One that is being tried or rests stays known, or it could be tried twice at once. @param {QueuedPeer} peer */
  #forgetIfDropped(peer) {
    if (peer.lines.size === 0 && (peer.state === 'new' || peer.state === 'due')) this.#peers.delete(addressOf(peer));
  }
}

/** @param {{ host: string, port: number }} peer */
const addressOf = ({ host, port }) => `${port} ${host}`;
