/**
 * Which of a set of things have a time limit, and of those past theirs, which has been past it
 * longest. A thing is late from the moment its limit passes until it gets one that has not.
 */

/**
 * @typedef {Object} Limit
 * @property {() => void} end - ends the thing
 * @property {NodeJS.Timeout|undefined} timer - set while the limit is still to come
 * @property {number|undefined} since - on the monotonic clock, set while the thing is late
 */

/** @template T */
export class LateList {
  /** @type {Map<T, Limit>} */
  #limits = new Map();
  /** @type {T[]} those that are late, the longest first */
  #late = [];
  #onLate;

  /** @param {() => void} onLate - called when something has become late */
  constructor(onLate) {
    this.#onLate = onLate;
  }

  /** How many are late or will be at a set time. */
  get size() {
    return this.#limits.size;
  }

  /** @returns {readonly T[]} those that are late, the longest first */
  get longestFirst() {
    return this.#late;
  }

  /**
   * Replaces the limit of `item`.
   * @param {T} item
   * @param {number} ms - from now; if not above 0, the item is late, and has been for that long
   * @param {() => void} end
   */
  set(item, ms, end) {
    const limit = this.#limits.get(item) ?? { end, timer: undefined, since: undefined };
    this.#limits.set(item, limit);
    limit.end = end;
    clearTimeout(limit.timer);
    const due = performance.now() + ms;
    if (ms > 0) {
      this.#leave(item, limit);
      limit.timer = setTimeout(() => this.#becomeLate(item, limit, due), Math.ceil(ms));
    } else if (limit.since === undefined) {
      this.#becomeLate(item, limit, due);
    } else if (due < limit.since) {
      // One that was late already keeps its place, unless it is now said to have been late longer.
      this.#leave(item, limit);
      this.#enter(item, limit, due);
    }
  }

  /** Forgets the limit of `item`, if it has one. @param {T} item */
  delete(item) {
    const limit = this.#limits.get(item);
    if (!limit) return;
    clearTimeout(limit.timer);
    this.#leave(item, limit);
    this.#limits.delete(item);
  }

  /** Forgets the limit of `item` and ends it, so that it is ended once. @param {T} item */
  end(item) {
    const limit = this.#limits.get(item);
    this.delete(item);
    limit?.end();
  }

  /** @param {T} item @param {Limit} limit @param {number} since */
  #becomeLate(item, limit, since) {
    this.#enter(item, limit, since);
    this.#onLate();
  }

  /** @param {T} item @param {Limit} limit @param {number} since */
  #enter(item, limit, since) {
    limit.since = since;
    let low = 0;
    let high = this.#late.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (/** @type {number} */ (this.#limits.get(this.#late[middle])?.since) <= since) low = middle + 1;
      else high = middle;
    }
    this.#late.splice(low, 0, item);
  }

  /** @param {T} item @param {Limit} limit */
  #leave(item, limit) {
    if (limit.since === undefined) return;
    limit.since = undefined;
    this.#late.splice(this.#late.indexOf(item), 1);
  }
}
