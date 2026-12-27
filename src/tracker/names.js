/**
 * Looks up the names of trackers. `dns.lookup` runs on Node's thread pool, four at a time for the
 * whole program, a lookup cannot be stopped, and a stranger's magnet chooses the names. So lookups
 * are shared, remembered, rationed, and waited for only so long.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { TorrentResolveError } from '../errors.js';
import { isPublicAddress } from '../public-address.js';

const WAIT_MS = 5_000;
const ANSWER_KEPT_MS = 5 * 60_000;
// A failure that was slow to come is likely to be slow again, and holds a thread until it does.
const SLOW_FAILURE_MS = 5_000;
const FAILURE_KEPT_MS = 60_000;
const MAX_KEPT = 1_000;
// The pool has four threads, so one stays free for the rest of the program.
const MAX_RUNNING = 3;
// Fewer than all of them, so that one torrent lookup cannot hold up every other.
const MAX_RUNNING_PER_OWNER = 2;
// Of those, for names that are not `first`. A place always stays free for one that is, so that the
// names in magnets cannot hold up those of the callers' own trackers.
const MAX_REST_RUNNING = 2;
const MAX_REST_RUNNING_PER_OWNER = 1;
// The most addresses of one name that are kept, of the public ones and of the others: a stranger's name
// may have thousands.
const MAX_ADDRESSES = 10;

/** @typedef {{address: string, family: number}} Address */
/**
 * The address to use where only one can be, and the addresses to try where several can. `lostPublic`
 * says that the name has more public addresses than these.
 * @typedef {Address & {all: Address[], lostPublic: boolean}} Answer
 */
/** @typedef {{answer: Answer, error?: undefined} | {answer?: undefined, error: TorrentResolveError}} Outcome */
/** @typedef {{owner: object, startClock: () => void, settle: (outcome: Outcome) => void}} Caller */
/** @typedef {{running: boolean, callers: Set<Caller>}} Pending */
/**
 * `running` counts all of the owner's lookups, `runningRest` those that were not `first`.
 * @typedef {{running: number, runningRest: number, first: Set<string>, rest: Set<string>}} Turn
 */
/** @typedef {{name: string, owner: object, first: boolean}} Started */

/** Thrown when a lookup takes too long, whether it is still going on or has failed since. */
export class SlowLookupError extends TorrentResolveError {}

/**
 * @param {Address[]} addresses
 * @returns {Address[]} the first of them, with the first IPv4 one among them
 */
function cut(addresses) {
  const kept = addresses.slice(0, MAX_ADDRESSES);
  const ipv4 = addresses.find(({ family }) => family === 4);
  if (ipv4 && !kept.includes(ipv4)) kept[MAX_ADDRESSES - 1] = ipv4;
  return kept;
}

/**
 * Which addresses of a name to keep: some of the public ones, and some of the others.
 * @param {Address[]} found
 * @returns {{all: Address[], lostPublic: boolean}} `all` is in the order given
 */
function addressesToKeep(found) {
  /** @type {Address[]} */
  const open = [];
  /** @type {Address[]} */
  const others = [];
  for (const entry of found) (isPublicAddress(entry.address) ? open : others).push(entry);
  const kept = new Set([...cut(open), ...cut(others)]);
  const all = found.filter((entry) => kept.has(entry)).map(({ address, family }) => ({ address, family }));
  return { all, lostPublic: open.length > MAX_ADDRESSES };
}

/** The names that wait to be looked up, and whose turn it is. */
class LookupLine {
  constructor() {
    this._running = 0;
    this._runningRest = 0;
    /** @type {Map<object, Turn>} by owner, the one that has gone longest without a turn first */
    this._turns = new Map();
  }

  get empty() {
    return this._turns.size === 0;
  }

  /** @param {string} name @param {object} owner @param {boolean} first */
  join(name, owner, first) {
    const turn = this._turns.get(owner) ?? { running: 0, runningRest: 0, first: new Set(), rest: new Set() };
    this._turns.set(owner, turn);
    if (first) {
      turn.rest.delete(name);
      turn.first.add(name);
    } else if (!turn.first.has(name)) {
      turn.rest.add(name);
    }
  }

  /** @param {string} name @param {object} owner */
  leave(name, owner) {
    const turn = this._turns.get(owner);
    if (!turn) return;
    turn.first.delete(name);
    turn.rest.delete(name);
    this._forgetIfDone(owner, turn);
  }

  /**
   * Takes the next name out of every owner's line, if there is room to look it up.
   * @returns {Started|null}
   */
  start() {
    if (this._running >= MAX_RUNNING) return null;
    const able = [...this._turns].filter(([, turn]) => turn.running < MAX_RUNNING_PER_OWNER);
    const next =
      able.find(([, turn]) => turn.first.size > 0) ??
      (this._runningRest < MAX_REST_RUNNING
        ? able.find(([, turn]) => turn.rest.size > 0 && turn.runningRest < MAX_REST_RUNNING_PER_OWNER)
        : undefined);
    if (!next) return null;

    const [owner, turn] = next;
    const first = turn.first.size > 0;
    const name = /** @type {string} */ ((first ? turn.first : turn.rest).values().next().value);
    this._running += 1;
    turn.running += 1;
    if (!first) {
      this._runningRest += 1;
      turn.runningRest += 1;
    }
    this._turns.delete(owner);
    this._turns.set(owner, turn);
    for (const [waitingOwner] of [...this._turns]) this.leave(name, waitingOwner);
    return { name, owner, first };
  }

  /** @param {Started} started a lookup that has ended */
  end({ owner, first }) {
    const turn = /** @type {Turn} */ (this._turns.get(owner));
    this._running -= 1;
    turn.running -= 1;
    if (!first) {
      this._runningRest -= 1;
      turn.runningRest -= 1;
    }
    this._forgetIfDone(owner, turn);
  }

  /** @param {object} owner @param {Turn} turn */
  _forgetIfDone(owner, turn) {
    if (turn.running + turn.first.size + turn.rest.size === 0) this._turns.delete(owner);
  }
}

export class TrackerNames {
  /** @param {(hostname: string, options: {all: true}) => Promise<Address[]>} [lookup] */
  constructor(lookup = (hostname, options) => dns.lookup(hostname, options)) {
    this._lookup = lookup;
    /** @type {Map<string, {outcome: Outcome, until: number}>} the oldest first */
    this._kept = new Map();
    /** @type {Map<string, Pending>} the names that wait or are being looked up */
    this._pending = new Map();
    this._line = new LookupLine();
  }

  /** Whether no name waits or is being looked up. */
  get idle() {
    return this._pending.size === 0 && this._line.empty;
  }

  /**
   * @param {string} hostname a name, or an IP address with or without brackets
   * @param {Object} [opts]
   * @param {object} [opts.owner] stands for one torrent lookup
   * @param {AbortSignal} [opts.signal]
   * @param {boolean} [opts.first] to go ahead of the names that are not
   * @returns {Promise<Answer>}
   */
  async lookUp(hostname, { owner = this, signal, first = false } = {}) {
    if (signal?.aborted) throw new TorrentResolveError('aborted');
    const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const family = net.isIP(bare);
    if (family) return { address: bare, family, all: [{ address: bare, family }], lostPublic: false };

    const name = bare.toLowerCase();
    const kept = this._recall(name);
    if (kept) {
      if (kept.error) throw kept.error;
      return kept.answer;
    }

    const pending = this._pending.get(name) ?? { running: false, callers: new Set() };
    this._pending.set(name, pending);
    const answer = this._wait(name, pending, owner, signal);
    if (!pending.running) {
      this._line.join(name, owner, first);
      this._startWaiting();
    }
    return answer;
  }

  /**
   * Waits for the lookup, which is given up on after `WAIT_MS`. The time in line does not count: how
   * long that takes says nothing about the name, and its tracker must not be taken for a failed one.
   * @param {string} name
   * @param {Pending} pending
   * @param {object} owner
   * @param {AbortSignal} [signal]
   * @returns {Promise<Answer>}
   */
  _wait(name, pending, owner, signal) {
    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const stopWaiting = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      /** @type {Caller} */
      const caller = {
        owner,
        startClock: () => {
          timer = setTimeout(
            () => giveUp(new SlowLookupError(`Looking up ${name} took more than ${WAIT_MS / 1000} seconds`)),
            WAIT_MS,
          );
          timer.unref?.();
        },
        settle: (outcome) => {
          stopWaiting();
          if (outcome.error) reject(outcome.error);
          else resolve(outcome.answer);
        },
      };
      /** @param {Error} error */
      const giveUp = (error) => {
        stopWaiting();
        this._drop(name, pending, caller);
        reject(error);
      };
      const onAbort = () => giveUp(new TorrentResolveError('aborted'));
      if (pending.running) caller.startClock();
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.callers.add(caller);
    });
  }

  /**
   * A name whose lookup has not started leaves the line of an owner that no longer waits for it.
   * @param {string} name @param {Pending} pending @param {Caller} caller
   */
  _drop(name, pending, caller) {
    pending.callers.delete(caller);
    if (pending.running) return;
    if ([...pending.callers].some((other) => other.owner === caller.owner)) return;
    this._line.leave(name, caller.owner);
    if (pending.callers.size === 0) this._pending.delete(name);
  }

  _startWaiting() {
    for (let next = this._line.start(); next; next = this._line.start()) this._run(next);
  }

  /** @param {Started} started */
  _run(started) {
    const { name } = started;
    const pending = /** @type {Pending} */ (this._pending.get(name));
    pending.running = true;
    for (const caller of pending.callers) caller.startClock();
    /** @param {Outcome} outcome */
    const end = (outcome) => {
      this._line.end(started);
      this._pending.delete(name);
      this._remember(name, outcome);
      for (const caller of pending.callers) caller.settle(outcome);
      this._startWaiting();
    };
    this._ask(name).then(
      (answer) => end({ answer }),
      (error) => end({ error }),
    );
  }

  /**
   * IPv4 comes first because a UDP tracker's reply does not say which kind of peer addresses it
   * holds. That follows from the address it was reached on, and most trackers mean IPv4.
   * @param {string} name
   * @returns {Promise<Answer>} `all` is in the order the system gave, and `address` is the first IPv4 one
   *   in it, or else the first
   */
  async _ask(name) {
    const startedAt = performance.now();
    try {
      const found = await this._lookup(name, { all: true });
      const { all, lostPublic } = addressesToKeep(found);
      const best = all.find((entry) => entry.family === 4) ?? all[0];
      if (!best) throw new Error('the name has no address');
      return { ...best, all, lostPublic };
    } catch (cause) {
      const slow = performance.now() - startedAt > SLOW_FAILURE_MS;
      const Failure = slow ? SlowLookupError : TorrentResolveError;
      throw new Failure(`Failed to look up ${name}`, { cause });
    }
  }

  /** @param {string} name @param {Outcome} outcome */
  _remember(name, outcome) {
    if (outcome.error && !(outcome.error instanceof SlowLookupError)) return;
    const keptMs = outcome.error ? FAILURE_KEPT_MS : ANSWER_KEPT_MS;
    this._kept.set(name, { outcome, until: performance.now() + keptMs });
    if (this._kept.size > MAX_KEPT) this._kept.delete(/** @type {string} */ (this._kept.keys().next().value));
  }

  /** @param {string} name */
  _recall(name) {
    const kept = this._kept.get(name);
    if (!kept || performance.now() < kept.until) return kept?.outcome;
    this._kept.delete(name);
    return undefined;
  }
}

const trackerNames = new TrackerNames();

/**
 * @param {string} hostname
 * @param {Parameters<TrackerNames['lookUp']>[1] & {names?: TrackerNames}} [opts] `names` is for tests
 */
export function lookUpTrackerHost(hostname, { names = trackerNames, ...opts } = {}) {
  return names.lookUp(hostname, opts);
}
