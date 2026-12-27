/**
 * Looks up the names that strangers give for peers. A `Resolver` asks the DNS servers for exactly the
 * name, without the hosts file or search domains, on none of the threads that `dns.lookup` shares, and
 * can be stopped. What holds for the whole program is here: how many run at once, and how often a
 * name is asked for.
 */
import { Resolver } from 'node:dns/promises';
import { isAllowedAddress, isIpv6Blocked } from '../address-rules.js';
import { countNameSettingChanges } from '../peer-name-setting.js';

const MAX_RUNNING = 16;
const MAX_RUNNING_PER_SEARCH = 4;
// However many names magnets bring, a DNS server is not sent a steady flood of them.
const ALLOWANCE = 50;
const REFILL_PER_SECOND = 5;
// The resolver's own limit is not exact, so a lookup is also stopped from here.
const GIVE_UP_MS = 5_000;
// A resolver reads the system's DNS servers only when it is made.
const RESOLVER_LASTS_MS = 30_000;

export const makeResolver = () => new Resolver({ timeout: 2_500, tries: 2 });

/**
 * @typedef {Object} Taken a name that a search gives to be looked up
 * @property {string} name
 * @property {(address: string|null|undefined) => void} finish - with the address to use, null if the
 *   name has none that may be used, or undefined if the lookup failed. Not called once the search
 *   has left
 */

/**
 * @typedef {Object} Search whose names are looked up
 * @property {() => boolean} hasStrangerName
 * @property {() => Taken|null} takeStrangerName
 */

/** @typedef {Pick<import('node:dns/promises').Resolver, 'resolve4'|'resolve6'|'cancel'>} DnsResolver */
/** @typedef {{resolver: DnsResolver, madeAt: number}} Kept */
/** @typedef {{stopped: boolean, stop: () => void}} Lookup */

/** @type {() => DnsResolver} */
let make = makeResolver;
/** @type {Kept[]} resolvers that run nothing */
let idle = [];
let tokens = ALLOWANCE;
let filledAt = performance.now();
/** @type {NodeJS.Timeout|undefined} set while a name waits for the allowance */
let timer;
let running = 0;
/** @type {Set<Search>} those that may have a name to look up */
const waiting = new Set();
/** @type {Map<Search, Set<Lookup>>} the lookups of each search that run */
const lookups = new Map();
/** @type {WeakMap<Search, number>} when each search last had a place, as a count of the places given */
const lastPlace = new WeakMap();
let places = 0;

/** @param {Search} search - which may have a new name to look up */
export function lookUpStrangerNames(search) {
  waiting.add(search);
  startLookups();
}

/** @param {Search} search - which is over: its lookups are cancelled */
export function leaveStrangerNames(search) {
  waiting.delete(search);
  for (const lookup of lookups.get(search) ?? []) lookup.stop();
  lookups.delete(search);
  if (waiting.size === 0) stopWaking();
}

/**
 * For tests: the allowance is full again, and resolvers are made by `makeOne`.
 * @param {() => DnsResolver} [makeOne]
 */
export function resetStrangerNames(makeOne = makeResolver) {
  make = makeOne;
  idle = [];
  tokens = ALLOWANCE;
  filledAt = performance.now();
  stopWaking();
}

function stopWaking() {
  clearTimeout(timer);
  timer = undefined;
}

/** @returns {Search|undefined} of those that may start a lookup, the one longest without a place */
function nextSearch() {
  let next;
  for (const search of waiting) {
    if ((lookups.get(search)?.size ?? 0) >= MAX_RUNNING_PER_SEARCH) continue;
    if (!search.hasStrangerName()) waiting.delete(search);
    else if (!next || (lastPlace.get(search) ?? 0) < (lastPlace.get(next) ?? 0)) next = search;
  }
  return next;
}

/** @returns {boolean} whether the allowance has room for one more name, which is not yet taken */
function mayAsk() {
  const now = performance.now();
  tokens = Math.min(ALLOWANCE, tokens + ((now - filledAt) * REFILL_PER_SECOND) / 1_000);
  filledAt = now;
  if (tokens >= 1) return true;
  timer ??= setTimeout(
    () => {
      timer = undefined;
      startLookups();
    },
    Math.ceil(((1 - tokens) * 1_000) / REFILL_PER_SECOND),
  );
  timer.unref?.();
  return false;
}

function startLookups() {
  while (running < MAX_RUNNING) {
    const search = nextSearch();
    if (!search || !mayAsk()) return;
    const taken = search.takeStrangerName();
    if (!taken) continue;
    tokens -= 1;
    places += 1;
    lastPlace.set(search, places);
    start(search, taken);
  }
}

/** @returns {Kept} a resolver that runs nothing and has read the servers not long ago */
function takeResolver() {
  const now = performance.now();
  idle = idle.filter(({ madeAt }) => now - madeAt < RESOLVER_LASTS_MS);
  return idle.pop() ?? { resolver: make(), madeAt: now };
}

/** @param {Search} search @param {Taken} taken */
function start(search, { name, finish }) {
  const own = lookups.get(search) ?? new Set();
  lookups.set(search, own);
  /** @type {Kept|undefined} */
  let kept;
  const lookup = {
    stopped: false,
    stop: () => {
      lookup.stopped = true;
      kept?.resolver.cancel();
    },
  };
  own.add(lookup);
  running += 1;
  const limit = setTimeout(lookup.stop, GIVE_UP_MS);
  limit.unref?.();
  const changesAtStart = countNameSettingChanges();
  const maySendMore = () => !lookup.stopped && countNameSettingChanges() === changesAtStart;

  const end = (/** @type {string|null|undefined} */ address) => {
    clearTimeout(limit);
    running -= 1;
    if (kept) idle.push(kept);
    own.delete(lookup);
    // Gone if the search has left.
    if (lookups.get(search) === own) {
      if (own.size === 0) lookups.delete(search);
      finish(address);
    }
    startLookups();
  };
  // As a promise also where making the resolver throws.
  const asked = (async () => {
    kept = takeResolver();
    return findPublicAddress(kept.resolver, name, maySendMore);
  })();
  asked.then(end, () => end(undefined));
}

/**
 * @param {DnsResolver} resolver
 * @param {string} name
 * @param {() => boolean} maySendMore whether another question may still be asked
 * @returns {Promise<string|null>} the first address that a stranger may name, or null if the name has
 *   none
 * @throws if that can't be told now
 */
async function findPublicAddress(resolver, name, maySendMore) {
  const firstAllowed = (/** @type {string[]} */ found) => found.find((address) => isAllowedAddress(address));
  let found;
  try {
    found = firstAllowed(await resolver.resolve4(name));
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === 'ENOTFOUND') return null;
    if (code !== 'ENODATA') throw error;
  }
  if (found) return found;
  if (isIpv6Blocked()) return null;
  if (!maySendMore()) throw new Error(`the lookup of ${name} was stopped`);
  try {
    return firstAllowed(await resolver.resolve6(name)) ?? null;
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === 'ENOTFOUND' || code === 'ENODATA') return null;
    throw error;
  }
}
