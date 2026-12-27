/**
 * The peers that one search's trackers list by host name, until their addresses are known. Strangers
 * choose these names, so how many wait is limited, the trackers take turns, and each name is looked up
 * once for all that list it.
 */
import { writtenAddress } from '../connections.js';
import { countNameSettingChanges, onNameSettingChange, resolvesPeerNames } from '../peer-name-setting.js';
import { maxPeersPerReply } from '../peer-limits.js';
import { allowedAddresses } from './allowed-addresses.js';
import { lookUpTrackerHost } from './names.js';
import { leaveStrangerNames, lookUpStrangerNames } from './stranger-names.js';

const MIN_PER_LINE = 200;
const MAX_STRANGERS_WAITING = 5_000;
const FIRST_RETRY_MS = 15_000;
const MAX_RETRY_MS = 30 * 60_000;
// Endings of names that only a local network, or none, would know.
const LOCAL_ENDINGS = new Set([
  'local',
  'localhost',
  'localdomain',
  'internal',
  'intranet',
  'private',
  'lan',
  'home',
  'corp',
  'test',
  'onion',
]);
// The caller's names of all searches are one owner's, so that the system looks up one at a time, and
// the rest of its few threads stay free for trackers' names and the program.
const CALLERS_NAMES = {};

/**
 * @param {string} name in lower case, without a dot at the end
 * @returns {boolean} whether a stranger's name may be asked of the DNS servers
 */
function isPublicName(name) {
  const labels = name.split('.');
  const last = /** @type {string} */ (labels.at(-1));
  return labels.length > 1 && !LOCAL_ENDINGS.has(last) && !/^\d+$/.test(last) && !name.endsWith('.home.arpa');
}

/**
 * A name of one kind, a stranger's or the caller's, which is never looked up twice at once.
 * @typedef {Object} Name
 * @property {string} name
 * @property {boolean} byCaller
 * @property {Set<Entry>} entries - those that wait for its address in a line
 * @property {Map<string, Entry>} taken - those that the lookup that runs took out of their lines, by
 *   port and URL
 * @property {boolean} running
 * @property {NodeJS.Timeout|undefined} rest - set while it waits to be tried again
 * @property {number} failures - how many lookups in a row have failed
 */

/** @typedef {{port: number, url: string, changes: number, of: Name, line: Line}} Entry */

/**
 * What one tracker's URL has named of one kind.
 * @typedef {Object} Line
 * @property {string} url
 * @property {Map<string, Entry>} held - by port and name, the oldest first
 * @property {Set<Entry>} ready - those of them whose name can be looked up now
 * @property {number} running - the lookups that were started for this line
 */

/** The lines of one kind, by URL, the next in turn first. */
class Lines {
  /** @type {Map<string, Line>} */
  #byUrl = new Map();
  /** How many entries they hold together. */
  size = 0;

  /** @param {string} url */
  at(url) {
    const line = this.#byUrl.get(url) ?? { url, held: new Map(), ready: new Set(), running: 0 };
    this.#byUrl.set(url, line);
    return line;
  }

  /** @returns {Line|undefined} of those with a name to look up, the one with the fewest running */
  next() {
    let next;
    for (const line of this.#byUrl.values()) {
      if (line.ready.size > 0 && (!next || line.running < next.running)) next = line;
    }
    return next;
  }

  /** @returns {Line|undefined} */
  longest() {
    let longest;
    for (const line of this.#byUrl.values()) {
      if (!longest || line.held.size > longest.held.size) longest = line;
    }
    return longest;
  }

  /** @param {Line} line - which has had its turn */
  toBack(line) {
    this.#byUrl.delete(line.url);
    this.#byUrl.set(line.url, line);
  }

  /** @param {Line} line */
  forgetIfDone(line) {
    if (line.held.size === 0 && line.running === 0) this.#byUrl.delete(line.url);
  }

  clear() {
    this.#byUrl.clear();
    this.size = 0;
  }
}

/** @param {Entry} entry */
const keyOf = ({ port, of }) => `${port} ${of.name}`;

export class PeerNames {
  /** @type {Map<string, Name>} by kind and name */
  #names = new Map();
  #strangers = new Lines();
  #callers = new Lines();
  #maxPerLine = Math.max(MIN_PER_LINE, maxPeersPerReply());
  /** @type {AbortController|undefined} set while one of the caller's names is looked up */
  #callerLookup;
  #owner;
  #signal;

  /**
   * @param {Object} opts
   * @param {{_emitPeer: (peer: {host: string, port: number}, url: string, byCaller: boolean) => void}}
   *   opts.owner - is given each peer once its address is known
   * @param {AbortSignal} opts.signal - of the search: once aborted, no name is taken
   */
  constructor({ owner, signal }) {
    this.#owner = owner;
    this.#signal = signal;
  }

  /** For tests: how many entries wait, of strangers and of the caller. */
  get waiting() {
    return { strangers: this.#strangers.size, callers: this.#callers.size };
  }

  /**
   * @param {{name: string, port: number}} peer
   * @param {string} url - the tracker that named it
   * @param {boolean} byCaller - whether it counts as named by the caller
   */
  add({ name, port }, url, byCaller) {
    if (this.#signal.aborted || !resolvesPeerNames()) return;
    if (!byCaller && !isPublicName(name)) return;
    const lines = this.#linesOf(byCaller);
    const line = lines.at(url);
    const changes = countNameSettingChanges();
    const waiting = line.held.get(`${port} ${name}`);
    if (waiting) {
      waiting.changes = changes;
      return;
    }
    const of = this.#nameOf(name, byCaller);
    // Already being looked up for this tracker, and will get that answer.
    if (of.taken.get(`${port} ${url}`)?.changes === changes) {
      lines.forgetIfDone(line);
      return;
    }
    this.#hold({ port, url, changes, of, line });
    this.#keepWithinLimits(lines, line);
    this.#lookUp(byCaller);
  }

  /** Drops every name, cancels the lookups and clears the timers. */
  end() {
    leaveStrangerNames(this);
    this.#callerLookup?.abort();
    for (const of of this.#names.values()) clearTimeout(of.rest);
    this.#names.clear();
    this.#strangers.clear();
    this.#callers.clear();
  }

  hasStrangerName() {
    return this.#strangers.next() !== undefined;
  }

  takeStrangerName() {
    return this.#take(false);
  }

  /** @param {boolean} byCaller */
  #linesOf(byCaller) {
    return byCaller ? this.#callers : this.#strangers;
  }

  /** @param {string} name @param {boolean} byCaller @returns {Name} */
  #nameOf(name, byCaller) {
    const key = `${byCaller} ${name}`;
    let of = this.#names.get(key);
    if (!of) {
      of = { name, byCaller, entries: new Set(), taken: new Map(), running: false, rest: undefined, failures: 0 };
      this.#names.set(key, of);
    }
    return of;
  }

  /** @param {Entry} entry */
  #hold(entry) {
    const { of, line } = entry;
    if (line.held.has(keyOf(entry))) return;
    line.held.set(keyOf(entry), entry);
    of.entries.add(entry);
    if (!of.running && !of.rest) line.ready.add(entry);
    this.#linesOf(of.byCaller).size += 1;
  }

  /** @param {Entry} entry - taken out of its line */
  #unhold(entry) {
    const { of, line } = entry;
    line.held.delete(keyOf(entry));
    line.ready.delete(entry);
    of.entries.delete(entry);
    const lines = this.#linesOf(of.byCaller);
    lines.size -= 1;
    lines.forgetIfDone(line);
  }

  /** @param {Entry} entry - which is not to be looked up for any more */
  #drop(entry) {
    this.#unhold(entry);
    this.#forgetIfDone(entry.of);
  }

  /** @param {Name} of */
  #forgetIfDone(of) {
    if (of.entries.size > 0 || of.running) return;
    clearTimeout(of.rest);
    this.#names.delete(`${of.byCaller} ${of.name}`);
  }

  /** @param {Lines} lines @param {Line} line - that was just added to */
  #keepWithinLimits(lines, line) {
    const oldest = (/** @type {Line} */ of) => /** @type {Entry} */ (of.held.values().next().value);
    while (line.held.size > this.#maxPerLine) this.#drop(oldest(line));
    while (lines === this.#strangers && lines.size > MAX_STRANGERS_WAITING) {
      this.#drop(oldest(/** @type {Line} */ (lines.longest())));
    }
  }

  /** @param {boolean} byCaller - of the names that may now be looked up */
  #lookUp(byCaller) {
    if (byCaller) this.#lookUpCallers();
    else lookUpStrangerNames(this);
  }

  /**
   * Takes the next name, with all that waits for it. Entries from before a change of the setting are
   * dropped on the way.
   * @param {boolean} byCaller
   */
  #take(byCaller) {
    const lines = this.#linesOf(byCaller);
    const changes = countNameSettingChanges();
    for (let line = lines.next(); line; line = lines.next()) {
      const entry = /** @type {Entry} */ (line.ready.values().next().value);
      const { of } = entry;
      if (entry.changes !== changes) {
        this.#drop(entry);
        continue;
      }
      of.running = true;
      line.running += 1;
      lines.toBack(line);
      const taken = [...of.entries];
      for (const each of taken) {
        this.#unhold(each);
        of.taken.set(`${each.port} ${each.url}`, each);
      }
      const started = line;
      return {
        name: of.name,
        finish: (/** @type {string|null|undefined} */ address) => {
          started.running -= 1;
          lines.forgetIfDone(started);
          this.#finish(of, taken, changes, address);
        },
      };
    }
    return null;
  }

  /**
   * @param {Name} of
   * @param {Entry[]} taken - those that waited when the lookup started
   * @param {number} changes - of the setting, when it started
   * @param {string|null|undefined} address - undefined if the lookup failed
   */
  #finish(of, taken, changes, address) {
    of.running = false;
    of.taken.clear();
    const current = countNameSettingChanges();
    // Those named since wait in their lines. An answer from before a change of the setting is not used.
    const usable = changes === current;
    if (usable && address === undefined) this.#rest(of, taken);
    else if (usable) this.#answer(of, [...taken, ...of.entries], address);
    for (const entry of of.entries) if (!of.rest) entry.line.ready.add(entry);
    this.#forgetIfDone(of);
    this.#lookUp(of.byCaller);
  }

  /** @param {Name} of @param {Entry[]} entries @param {string|null|undefined} address */
  #answer(of, entries, address) {
    const current = countNameSettingChanges();
    for (const entry of entries) if (of.entries.has(entry)) this.#unhold(entry);
    if (!address) return;
    const host = writtenAddress(address);
    for (const { port, url, changes } of entries) {
      if (changes === current) this.#owner._emitPeer({ host, port }, url, of.byCaller);
    }
  }

  /** @param {Name} of @param {Entry[]} taken - which go back in line, to be tried again */
  #rest(of, taken) {
    of.failures += 1;
    const delayMs = Math.min(FIRST_RETRY_MS * 2 ** (of.failures - 1), MAX_RETRY_MS);
    of.rest = setTimeout(() => {
      of.rest = undefined;
      for (const entry of of.entries) entry.line.ready.add(entry);
      this.#lookUp(of.byCaller);
    }, delayMs);
    of.rest.unref?.();
    for (const entry of of.entries) entry.line.ready.delete(entry);
    const lines = this.#linesOf(of.byCaller);
    for (const entry of taken) {
      // The line may have been forgotten since, and another made for its URL.
      entry.line = lines.at(entry.url);
      this.#hold(entry);
    }
    // Only now: dropping the name's last entry forgets it, which must not happen while more go back.
    for (const { line } of taken) this.#keepWithinLimits(lines, line);
  }

  // One at a time for each search, which the system's lookup takes in turn with those of others.
  #lookUpCallers() {
    if (this.#callerLookup) return;
    const taken = this.#take(true);
    if (!taken) return;
    const controller = new AbortController();
    this.#callerLookup = controller;
    // Also takes a name that still waits for the system out of its line.
    const stopListening = onNameSettingChange(() => controller.abort());
    const end = (/** @type {string|null|undefined} */ address) => {
      stopListening();
      this.#callerLookup = undefined;
      if (!this.#signal.aborted) taken.finish(address);
    };
    lookUpTrackerHost(taken.name, { owner: CALLERS_NAMES, signal: controller.signal }).then(
      (answer) => end(callersAddress(taken.name, answer)),
      () => end(undefined),
    );
  }
}

/**
 * @param {string} name
 * @param {import('./names.js').Answer} answer
 * @returns {string|null} the address to use of a name that the caller's tracker gave, or null if it
 *   has none that may be used
 */
function callersAddress(name, answer) {
  try {
    return allowedAddresses(name, answer, true).answer.address;
  } catch {
    return null;
  }
}
