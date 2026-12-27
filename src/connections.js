import net from 'node:net';
import { TorrentResolveError } from './errors.js';
import { ChangedHosts } from './changed-hosts.js';
import { LateList } from './late-list.js';

/**
 * Peer connections are counted over the whole process: every lookup takes a slot here before it
 * dials, so that many lookups at once cannot add up to more connections than the program allows.
 *
 * A connection that gets nowhere is late once its time limit has passed. It is left alone until a
 * peer waits that could have its place at once, and is then ended for that peer.
 */

const DEFAULT_MAX_CONNECTIONS = 1_000;
// The most one lookup holds, however high the limit is.
const MAX_PER_SHARE = 150;
// Peer addresses come from strangers, who can name one host with any number of ports.
const MAX_PER_HOST = 4;
// The last quarter of the limit is kept for shares holding fewer than this many slots. A socket
// left half-made keeps its slot after its lookup has ended, and without a reserve ended lookups
// could keep a new one from connecting to anyone.
const SMALL_SHARE = 10;
// A lookup that hears of a thousand peers at once must not dial them all, since most lookups need
// only one of them to answer.
const PACE_PLACES = 20;
const PACE_MS = 500;

let maxConnections = DEFAULT_MAX_CONNECTIONS;
let openSlots = 0;
/** @type {Map<string, number>} */
const slotsPerHost = new Map();
/** @type {Set<ConnectionShare>} shares with a request waiting, the next in turn first */
const waitingShares = new Set();
/** @type {LateList<Connection, ConnectionShare>} */
const lateConnections = new LateList(
  (connection) => connection.share,
  (connection) => {
    searchAgainFor(connection.hostKey);
    giveOutSlots();
  },
);
// Set while a connection is being ended, whose place must go to the peer it is ended for.
let ending = false;
// Counts the times a connection got further, to tell which of two got somewhere first.
let advances = 0;

/**
 * @typedef {Object} Slot
 * @property {() => void} release - the connection is gone
 * @property {(ms: number, end: () => void) => void} lateAfter - from `ms` from now on the connection is
 *   late, and `end` ends it. A new call replaces the earlier limit. If `ms` is not above 0, the
 *   connection is late, and has been for that long. `end` must release the slot before it returns
 * @property {(bytes: number) => void} received - how many bytes of metadata it has by now, in all
 */

/**
 * @typedef {(hostKey: string) => boolean} HasRoom whether that host may be connected to now
 */

/**
 * @typedef {Object} Request
 * @property {(hasRoom: HasRoom) => ({ hostKey: string }|null)} choose
 * @property {(hostKey: string) => boolean} waitsFor
 * @property {AbortSignal} signal
 * @property {(given: { chosen: any, slot: Slot }) => void} resolve
 * @property {(reason: Error) => void} reject
 */

/**
 * @param {unknown} value
 * @returns {number} the value, if it can be the most connections open at once
 */
export function checkMaxConnections(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    const got = typeof value === 'number' ? value : typeof value;
    throw new TorrentResolveError(`Invalid maxConnections: expected a whole number from 1, got ${got}`);
  }
  return value;
}

/** @param {number} value - one that `checkMaxConnections` gave */
export function setMaxConnections(value) {
  maxConnections = value;
  giveOutSlots();
}

/**
 * How fast one share may be given slots: 20, and 20 again 500 ms after the first of those. It
 * reads the monotonic clock, so setting the wall clock neither stalls it nor hurries it.
 */
class Pace {
  #places = PACE_PLACES;
  #firstSpentAt = 0;

  /** @returns {number} how many ms until a place is free, 0 if one is free now */
  wait() {
    if (this.#places === PACE_PLACES) return 0;
    const untilRefill = this.#firstSpentAt + PACE_MS - performance.now();
    if (untilRefill <= 0) this.#places = PACE_PLACES;
    return this.#places > 0 ? 0 : untilRefill;
  }

  /** Uses up a place that `wait` has reported free. */
  spend() {
    if (this.#places === PACE_PLACES) this.#firstSpentAt = performance.now();
    this.#places -= 1;
  }
}

/**
 * One open connection, counted until it is released.
 * @implements {Slot}
 */
class Connection {
  bytes = 0;
  /** When it got as far as `bytes`, as a count of the times any connection got further. */
  advancedAt = 0;
  #released = false;

  /**
   * @param {ConnectionShare} share
   * @param {string} key - what its host is counted under
   */
  constructor(share, key) {
    this.share = share;
    this.hostKey = key;
  }

  // Bound, as is each of these, because whoever holds a slot may pass its methods on alone.
  release = () => {
    if (this.#released) return;
    this.#released = true;
    lateConnections.delete(this);
    openSlots -= 1;
    const left = (slotsPerHost.get(this.hostKey) ?? 1) - 1;
    if (left === 0) slotsPerHost.delete(this.hostKey);
    else slotsPerHost.set(this.hostKey, left);
    this.share.closed(this);
    this.share.noteLastOne();
    if (left === MAX_PER_HOST - 1) searchAgainFor(this.hostKey);
    giveOutSlots();
  };

  /** @type {Slot['lateAfter']} */
  lateAfter = (ms, end) => {
    if (!this.#released) lateConnections.set(this, ms, end);
  };

  /** @type {Slot['received']} */
  received = (bytes) => {
    if (this.#released || !(bytes > this.bytes)) return;
    this.bytes = bytes;
    advances += 1;
    this.advancedAt = advances;
    // The one it passed may now be ended, if someone waits.
    if (this.share.overtakes(this)) giveOutSlots();
  };
}

/** One lookup's claim on the slots. */
class ConnectionShare {
  #held = 0;
  /** @type {Set<Connection>} those that have received some metadata */
  #advanced = new Set();
  // Of those, the one with the most, or the first to get there. It is not ended for being slow.
  /** @type {Connection|undefined} */
  #furthest;
  #pace = new Pace();
  /** @type {NodeJS.Timeout|undefined} set only while the pace holds something back */
  #paceTimer;
  #ended = false;
  /** @type {Set<Request>} in the order they came */
  #waiting = new Set();
  // What to search again for: something that waits for a host with room, a connection of its own to
  // end, or one of any lookup.
  #room = new ChangedHosts();
  #ownToEnd = new ChangedHosts();
  #anyToEnd = new ChangedHosts();
  // One abort listener per signal, however many requests wait on it: adding a listener to a
  // signal costs time in proportion to the listeners it already has.
  /** @type {Map<AbortSignal, { requests: Set<Request>, onAbort: () => void }>} */
  #watched = new Map();

  /**
   * Waits for a slot. What it is for is chosen only once it can be given.
   * @template {{ hostKey: string }} T
   * @param {(hasRoom: HasRoom) => (T|null)} choose - called whenever a slot can be given; returns what
   *   to connect to, on a host that has room, or null if there is nothing for now
   * @param {AbortSignal} signal
   * @param {(hostKey: string) => boolean} [waitsFor] - whether `choose` has anything on that host. It is
   *   asked often, for one host after another, so it must not search for the answer
   * @returns {Promise<{ chosen: T, slot: Slot }>}
   */
  take(choose, signal, waitsFor = () => true) {
    return new Promise((resolve, reject) => {
      if (this.#ended || signal.aborted) {
        reject(new Error('no connection slot: the lookup is over'));
        return;
      }
      const request = { choose, waitsFor, signal, resolve, reject };
      this.#waiting.add(request);
      this.#searchAll();
      this.#watch(request);
      waitingShares.add(this);
      this.#keepPaceTimer();
      giveOutSlots();
    });
  }

  /**
   * Says that there may be something new to choose. That gives other shares nothing to choose, so they
   * are not asked: it is called for every peer a stranger names.
   * @param {string} [host] - what the new one's host is counted under, if there is only one
   */
  look(host) {
    if (host === undefined) this.#searchAll();
    else this.searchAgainFor(host);
    do {
      while (openSlots < maxConnections && this.#waiting.size > 0 && this.grantNext()) {
        // each turn of the loop gives one slot
      }
    } while (this.exchange());
  }

  /** Rejects everything still waiting. Slots already given stay taken until released. */
  end() {
    this.#ended = true;
    for (const request of this.#waiting) this.#turnAway(request);
  }

  /**
   * Gives a slot to the oldest request that has something to choose, if this share may have one now.
   * @returns {boolean} whether a slot was given
   */
  grantNext() {
    if (!this.#mayHoldMore(openSlots) || this.#pace.wait() > 0 || !this.#mayFindRoom()) return false;
    if (this.#grant(hasRoom)) return true;
    this.#room.foundNothing();
    return false;
  }

  /**
   * Ends a late connection to give its place to a waiting request. Of those whose end lets one have
   * a place, the longest late is ended. For when no slot can be given without ending anything.
   * @returns {boolean} whether a slot was given
   */
  exchange() {
    if (this.#waiting.size === 0 || this.#pace.wait() > 0) return false;
    // Ending one of its own changes neither its count nor the program's, so what is kept for small
    // lookups does not matter.
    const ownAllowed = openSlots <= maxConnections && this.#held <= this.#most();
    const othersAllowed = openSlots <= maxConnections && this.#mayHoldMore(openSlots - 1);
    if (!ownAllowed && !othersAllowed) return false;
    // Whoever may end one of another lookup's may also end its own.
    const toEnd = othersAllowed ? this.#anyToEnd : this.#ownToEnd;
    if (!toEnd.areWorthSearching((host) => this.#waitsFor(host))) return false;
    const late = othersAllowed ? lateConnections.longestFirst : lateConnections.longestFirstIn(this);
    let mayFindRoom = this.#mayFindRoom();
    for (const connection of late) {
      if (connection.share.spares(connection)) continue;
      const { hostKey: host } = connection;
      const isFull = !hasRoom(host);
      const makeRoom = () => end(connection);
      if (mayFindRoom) {
        if (this.#grant((key) => (isFull && key === host) || hasRoom(key), makeRoom)) return true;
        this.#room.foundNothing();
        mayFindRoom = false;
      } else if (isFull && this.#waitsFor(host) && this.#grant((key) => key === host, makeRoom)) {
        // Where nothing waits for a host with room, only a connection on a full one can help.
        return true;
      }
    }
    // If something waits for a host with room, any connection that becomes late can give it its place.
    if (mayFindRoom) return false;
    this.#ownToEnd.foundNothing();
    if (othersAllowed) this.#anyToEnd.foundNothing();
    return false;
  }

  /**
   * A search that found nothing may now find something for what waits for this host.
   * @param {string} host
   */
  searchAgainFor(host) {
    this.#room.note(host);
    this.#ownToEnd.note(host);
    this.#anyToEnd.note(host);
  }

  #searchAll() {
    this.#room.noteAll();
    this.#ownToEnd.noteAll();
    this.#anyToEnd.noteAll();
  }

  /** @returns {boolean} false if it is known that nothing waits for a host with room */
  #mayFindRoom() {
    return this.#room.areWorthSearching((host) => hasRoom(host) && this.#waitsFor(host));
  }

  /** @param {string} host @returns {boolean} */
  #waitsFor(host) {
    for (const request of this.#waiting) if (request.waitsFor(host)) return true;
    return false;
  }

  /**
   * @param {Connection} connection - one that has just received more
   * @returns {boolean} whether it has passed the one that was furthest ahead, which is late and may now
   *   be ended
   */
  overtakes(connection) {
    this.#advanced.add(connection);
    const before = this.#furthest;
    if (before && connection.bytes <= before.bytes) return false;
    this.#furthest = connection;
    if (before === undefined || before === connection || !lateConnections.isLate(before)) return false;
    searchAgainFor(before.hostKey);
    return true;
  }

  /** @param {Connection} connection @returns {boolean} whether it must not be ended for being slow */
  spares(connection) {
    // With one connection, sparing it would let one slow peer keep all others out.
    return this.#held > 1 && this.#furthest === connection;
  }

  /** @param {Connection} connection - one of this share's that has been released */
  closed(connection) {
    this.#held -= 1;
    this.#advanced.delete(connection);
    if (this.#furthest !== connection) return;
    this.#furthest = undefined;
    for (const other of this.#advanced) {
      const best = this.#furthest;
      const ahead = !best || other.bytes > best.bytes;
      if (ahead || (other.bytes === best.bytes && other.advancedAt < best.advancedAt)) this.#furthest = other;
    }
  }

  /** The one furthest ahead is spared no longer once it is the only one left. */
  noteLastOne() {
    if (this.#held === 1 && this.#furthest) searchAgainFor(this.#furthest.hostKey);
  }

  /**
   * Gives a slot to the oldest request that has something to choose.
   * @param {HasRoom} room
   * @param {() => void} [makeRoom] - called once something is chosen, before its slot is opened
   * @returns {boolean} whether a slot was given
   */
  #grant(room, makeRoom) {
    for (const request of this.#waiting) {
      const chosen = request.choose(room);
      if (!chosen) continue;
      this.#pace.spend();
      this.#withdraw(request);
      makeRoom?.();
      request.resolve({ chosen, slot: this.#openSlot(chosen.hostKey) });
      return true;
    }
    return false;
  }

  /** The most this share may hold under the present limit. */
  #most() {
    // No single lookup may hold everything, or the ones started after it would wait for it to end.
    return Math.min(MAX_PER_SHARE, Math.max(1, Math.floor((maxConnections * 3) / 4)));
  }

  /** @param {number} open - how many connections the program has */
  #mayHoldMore(open) {
    if (this.#held >= this.#most()) return false;
    return this.#held < SMALL_SHARE || open < maxConnections - Math.floor(maxConnections / 4);
  }

  /** Starts or clears the timer that resumes giving slots when the pace allows. */
  #keepPaceTimer() {
    if (this.#waiting.size === 0) {
      clearTimeout(this.#paceTimer);
      this.#paceTimer = undefined;
      return;
    }
    // A timer already set is left to fire, even once the pace is due: it is what resumes the rest.
    const wait = this.#pace.wait();
    if (wait === 0) return;
    this.#paceTimer ??= setTimeout(() => {
      this.#paceTimer = undefined;
      giveOutSlots();
      // A timer can fire a little early, and then there is still something to wait for.
      this.#keepPaceTimer();
    }, Math.ceil(wait));
  }

  /** @param {string} key */
  #openSlot(key) {
    openSlots += 1;
    this.#held += 1;
    slotsPerHost.set(key, (slotsPerHost.get(key) ?? 0) + 1);
    return new Connection(this, key);
  }

  /** @param {Request} request */
  #watch(request) {
    let watch = this.#watched.get(request.signal);
    if (!watch) {
      /** @type {Set<Request>} */
      const requests = new Set();
      const onAbort = () => {
        for (const waiting of requests) this.#turnAway(waiting);
      };
      request.signal.addEventListener('abort', onAbort, { once: true });
      watch = { requests, onAbort };
      this.#watched.set(request.signal, watch);
    }
    watch.requests.add(request);
  }

  /** @param {Request} request - takes it out of every queue */
  #withdraw(request) {
    this.#waiting.delete(request);
    if (this.#waiting.size === 0) waitingShares.delete(this);
    const watch = this.#watched.get(request.signal);
    watch?.requests.delete(request);
    if (watch?.requests.size === 0) {
      request.signal.removeEventListener('abort', watch.onAbort);
      this.#watched.delete(request.signal);
    }
    this.#keepPaceTimer();
  }

  /** @param {Request} request */
  #turnAway(request) {
    this.#withdraw(request);
    request.reject(new Error('no connection slot: the lookup is over'));
  }
}

/**
 * @returns {ConnectionShare} one per lookup
 */
export function createConnectionShare() {
  return new ConnectionShare();
}

/** @type {HasRoom} */
const hasRoom = (key) => (slotsPerHost.get(key) ?? 0) < MAX_PER_HOST;

/** @param {string} host - for which a lookup that waits may now find a connection to end */
function searchAgainFor(host) {
  for (const share of waitingShares) share.searchAgainFor(host);
}

function giveOutSlots() {
  if (ending) return;
  // Every slot that can be given without ending anything goes first.
  do {
    while (openSlots < maxConnections && giveOneSlot()) {
      // each turn of the loop gives one slot
    }
  } while (exchangeOne());
}

/** @returns {boolean} whether a late connection was ended for a waiting request */
function exchangeOne() {
  if (lateConnections.longestFirst.length === 0) return false;
  for (const share of waitingShares) {
    if (!share.exchange()) continue;
    if (waitingShares.delete(share)) waitingShares.add(share);
    return true;
  }
  return false;
}

/** @param {Connection} connection - late, and to be ended for a peer that takes its place */
function end(connection) {
  ending = true;
  try {
    lateConnections.end(connection);
  } finally {
    ending = false;
  }
}

function giveOneSlot() {
  for (const share of waitingShares) {
    if (!share.grantNext()) continue;
    // To the back of the turn order, unless that was its last waiting request.
    if (waitingShares.delete(share)) waitingShares.add(share);
    return true;
  }
  return false;
}

/**
 * The name a host is counted under. One machine usually has a whole IPv6 /64 to pick addresses
 * from, and an IPv4 address can also be written as an IPv6 one.
 * @param {string} host
 * @returns {string}
 */
export function hostKey(host) {
  if (!net.isIPv6(host)) return host.toLowerCase();
  const groups = ipv6Groups(host);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Writes an address as the compact lists of trackers are read, so that one peer is not taken for two.
 * @param {string} address - a valid IP address
 * @returns {string} IPv4 as it is, and IPv6 in eight groups, with its zone after them if it has one
 */
export function writtenAddress(address) {
  if (!net.isIPv6(address)) return address;
  const zoneAt = address.indexOf('%');
  const groups = ipv6Groups(address).map((group) => group.toString(16));
  return groups.join(':') + (zoneAt < 0 ? '' : address.slice(zoneAt));
}

/**
 * @param {string} address - a valid IPv6 address
 * @returns {number[]} its eight 16-bit groups
 */
export function ipv6Groups(address) {
  // The URL parser rewrites every spelling into hex groups with at most one "::". It does not
  // take a zone, which names a local interface and not another host.
  const canonical = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split('::').map((part) => (part ? part.split(':') : []));
  const all = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return all.map((group) => Number.parseInt(group, 16));
}

/**
 * Takes over a socket that is still connecting and must not be closed yet, because closing one
 * can block the whole program on Windows. Nothing closes it early: it is destroyed if it
 * connects, and otherwise fails by itself. Its slot stays taken until then.
 * @param {import('node:net').Socket} socket
 * @param {Slot} [slot]
 * @returns {void}
 */
export function leaveHalfMade(socket, slot) {
  // Releasing a slot a second time does nothing, so every way a socket can end may call this.
  const release = () => slot?.release();
  socket.setTimeout(0);
  socket.unref();
  // Stays for the life of the socket, so that an error arriving late cannot throw.
  socket.on('error', release);
  socket.once('close', release);
  socket.once('connect', () => {
    socket.destroy();
    release();
  });
}

/**
 * What is being kept for lookups, so that tests can see that ended ones leave nothing behind.
 * @returns {{ waitingShares: number, hosts: number, late: number }} `late` counts the connections
 *   that are late or will be at a set time
 */
export function countKept() {
  return { waitingShares: waitingShares.size, hosts: slotsPerHost.size, late: lateConnections.size };
}
