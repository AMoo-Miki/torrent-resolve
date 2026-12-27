import net from 'node:net';
import { TorrentResolveError } from './errors.js';

/**
 * Peer connections are counted over the whole process: every lookup takes a slot here before it
 * dials, so that many lookups at once cannot add up to more connections than the program allows.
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

/** @typedef {{ release: () => void }} Slot */

/**
 * @typedef {Object} Request
 * @property {string} hostKey
 * @property {AbortSignal} signal
 * @property {(slot: Slot) => void} resolve
 * @property {(reason: Error) => void} reject
 */

/**
 * Sets the limits that hold for the whole program.
 * @param {{ maxConnections?: number }} options - `maxConnections` is the most peer connections open
 *   at once: a whole number from 1, 1,000 unless set
 * @returns {void}
 */
export function configure(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TorrentResolveError('Invalid options: configure expects an object');
  }
  const keys = Reflect.ownKeys(options);
  const unknown = keys.find((key) => key !== 'maxConnections');
  if (unknown !== undefined) {
    throw new TorrentResolveError(`Unknown option: ${String(unknown)}`);
  }
  if (keys.length === 0) return;

  const value = options.maxConnections;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    const got = typeof value === 'number' ? value : typeof value;
    throw new TorrentResolveError(`Invalid maxConnections: expected a whole number from 1, got ${got}`);
  }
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

/** One lookup's claim on the slots. */
class ConnectionShare {
  #held = 0;
  #pace = new Pace();
  /** @type {NodeJS.Timeout|undefined} set only while the pace holds something back */
  #paceTimer;
  #ended = false;
  /** @type {Set<Request>} in the order they came */
  #waiting = new Set();
  // One abort listener per signal, however many requests wait on it: adding a listener to a
  // signal costs time in proportion to the listeners it already has.
  /** @type {Map<AbortSignal, { requests: Set<Request>, onAbort: () => void }>} */
  #watched = new Map();

  /**
   * Waits for a slot to connect to `host`.
   * @param {string} host
   * @param {AbortSignal} signal
   * @returns {Promise<Slot>}
   */
  take(host, signal) {
    return new Promise((resolve, reject) => {
      if (this.#ended || signal.aborted) {
        reject(new Error('no connection slot: the lookup is over'));
        return;
      }
      const request = { hostKey: hostKey(host), signal, resolve, reject };
      this.#waiting.add(request);
      this.#watch(request);
      waitingShares.add(this);
      this.#keepPaceTimer();
      giveOutSlots();
    });
  }

  /** Rejects everything still waiting. Slots already given stay taken until released. */
  end() {
    this.#ended = true;
    for (const request of this.#waiting) this.#turnAway(request);
  }

  /**
   * Gives a slot to the oldest request whose host has room, if this share may have one now.
   * @returns {boolean} whether a slot was given
   */
  grantNext() {
    if (!this.#mayHoldMore() || this.#pace.wait() > 0) return false;
    for (const request of this.#waiting) {
      if ((slotsPerHost.get(request.hostKey) ?? 0) >= MAX_PER_HOST) continue;
      this.#pace.spend();
      this.#withdraw(request);
      request.resolve(this.#openSlot(request.hostKey));
      return true;
    }
    return false;
  }

  #mayHoldMore() {
    // No single lookup may hold everything, or the ones started after it would wait for it to end.
    const most = Math.min(MAX_PER_SHARE, Math.max(1, Math.floor((maxConnections * 3) / 4)));
    if (this.#held >= most) return false;
    return this.#held < SMALL_SHARE || openSlots < maxConnections - Math.floor(maxConnections / 4);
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
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        openSlots -= 1;
        this.#held -= 1;
        const left = (slotsPerHost.get(key) ?? 1) - 1;
        if (left === 0) slotsPerHost.delete(key);
        else slotsPerHost.set(key, left);
        giveOutSlots();
      },
    };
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

function giveOutSlots() {
  while (openSlots < maxConnections && giveOneSlot()) {
    // each turn of the loop gives one slot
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
function hostKey(host) {
  if (!net.isIPv6(host)) return host.toLowerCase();
  const groups = ipv6Groups(host);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * @param {string} address - a valid IPv6 address
 * @returns {number[]} its eight 16-bit groups
 */
function ipv6Groups(address) {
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
 * @returns {{ waitingShares: number, hosts: number }}
 */
export function countKept() {
  return { waitingShares: waitingShares.size, hosts: slotsPerHost.size };
}
