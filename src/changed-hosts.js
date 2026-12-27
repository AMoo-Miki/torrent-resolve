/**
 * Saves repeating a search that found nothing. Every event of every lookup sets off a search through
 * what waits, and most find nothing, so once one has, only the hosts are noted for which the answer may
 * have changed since.
 */

// Past this many, searching everything costs no more than going through them.
const MAX_NOTED = 1_000;

export class ChangedHosts {
  /** @type {Set<string>|undefined} undefined while the answer may have changed for any host */
  #hosts;

  /** The answer may have changed for this host. @param {string} host */
  note(host) {
    this.#hosts?.add(host);
    if (this.#hosts && this.#hosts.size > MAX_NOTED) this.#hosts = undefined;
  }

  /** The answer may have changed for any host. */
  noteAll() {
    this.#hosts = undefined;
  }

  /** A search has found nothing for any host. */
  foundNothing() {
    this.#hosts = new Set();
  }

  /**
   * @param {(host: string) => boolean} matters - whether a change for that host can help
   * @returns {boolean} whether a new search may find something
   */
  areWorthSearching(matters) {
    if (!this.#hosts) return true;
    if (this.#hosts.size === 0) return false;
    for (const host of this.#hosts) if (matters(host)) return true;
    this.#hosts.clear();
    return false;
  }
}
