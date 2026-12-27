/** Runs tasks, at most `limit` of them at a time. The others wait, and start in the order they came. */
export class Places {
  /** @param {number} limit */
  constructor(limit) {
    this._free = limit;
    /** @type {Array<() => Promise<unknown>>} */
    this._waiting = [];
  }

  /** @param {() => Promise<unknown>} task holds a place until its promise settles, either way */
  run(task) {
    this._waiting.push(task);
    this._startWaiting();
  }

  /** Forgets the tasks that have not started. */
  clear() {
    this._waiting.length = 0;
  }

  _startWaiting() {
    while (this._free > 0 && this._waiting.length > 0) {
      const task = /** @type {() => Promise<unknown>} */ (this._waiting.shift());
      this._free -= 1;
      task().finally(() => {
        this._free += 1;
        this._startWaiting();
      });
    }
  }
}
