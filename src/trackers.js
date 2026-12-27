import { isValidTrackerUrl } from './validate.js';

/** The most trackers taken from a magnet, which can name any number and was written by a stranger. */
export const MAX_MAGNET_TRACKERS = 100;
// Finding out that text is no URL costs far more than writing it.
const MAX_MAGNET_URLS_PARSED = 1_000;
// The longest name DNS allows, a colon and a port. The time `new URL` takes for a host that is not
// ASCII grows with the square of its length: 4,000 characters take 28 ms.
const MAX_MAGNET_HOST_LENGTH = 253 + 6;

/**
 * Merges a magnet's own announce list with caller-supplied extra trackers, then removes
 * anything matching the denylist. Pure function — no I/O, easy to unit test in isolation.
 *
 * Denylist matching is an exact, case-insensitive comparison of the trimmed URL string (not
 * a hostname or substring match) — deterministic and unambiguous, so it can't be bypassed by
 * a trivial case change, and can't accidentally over-match unrelated trackers on the same host.
 *
 * Only the first `MAX_MAGNET_TRACKERS` usable trackers that the magnet alone names are kept, and no
 * more than `MAX_MAGNET_URLS_PARSED` of its URLs are parsed, none with a host too long to exist. The caller's own are never cut. When
 * the magnet names one of them too, the caller's spelling is used: paths and passkeys can depend on
 * upper and lower case, and the magnet's copy may not even be a usable URL.
 *
 * @param {Object} opts
 * @param {string[]} [opts.magnetAnnounce] - trackers parsed from the magnet's own `tr` params
 * @param {string[]} [opts.extraTrackers] - caller-supplied extra trackers
 * @param {string[]} [opts.denylist] - trackers to exclude
 * @returns {string[]} deduped, denylist-filtered, syntactically-valid tracker URLs, in first-seen order
 */
export function buildTrackerList({ magnetAnnounce = [], extraTrackers = [], denylist = [] } = {}) {
  const denied = new Set(denylist.map(normalize));

  /** @type {Map<string, string>} the caller's usable trackers, as the caller wrote them */
  const callers = new Map();
  for (const url of extraTrackers) {
    const key = normalize(url);
    if (!callers.has(key) && !denied.has(key) && isValidTrackerUrl(url)) callers.set(key, url);
  }

  const listed = new Set();
  /** @type {string[]} */
  const result = [];
  let parsed = 0;
  let magnetOnly = 0;
  for (const url of magnetAnnounce) {
    const key = normalize(url);
    if (listed.has(key) || denied.has(key)) continue;

    const callersOwn = callers.get(key);
    if (callersOwn === undefined) {
      if (magnetOnly === MAX_MAGNET_TRACKERS || parsed === MAX_MAGNET_URLS_PARSED) continue;
      if (hasOverlongHost(url)) continue;
      parsed += 1;
      if (!isValidTrackerUrl(url)) continue;
      magnetOnly += 1;
    }
    listed.add(key);
    result.push(callersOwn ?? url);
  }
  for (const [key, url] of callers) if (!listed.has(key)) result.push(url);
  return result;
}

/**
 * @param {string[]} trackers - a list made by `buildTrackerList`
 * @param {string[]} [extraTrackers] - the caller's, as given to it
 * @returns {string[]} those in the list that the caller did not pass in
 */
export function magnetOnlyTrackers(trackers, extraTrackers = []) {
  const callerKeys = new Set(Array.from(extraTrackers, normalize));
  return trackers.filter((url) => !callerKeys.has(normalize(url)));
}

/**
 * Finds the host the way `new URL` does, which drops tabs and line breaks anywhere and leading
 * spaces, and takes any number of slashes of either kind before the host.
 * @param {string} url
 */
function hasOverlongHost(url) {
  if (typeof url !== 'string' || url.length <= MAX_MAGNET_HOST_LENGTH) return false;
  const authority = /^[\0- ]*[a-z][a-z0-9+.-]*:[/\\]*([^/\\?#]*)/i.exec(url.replace(/[\t\n\r]/g, ''))?.[1] ?? '';
  return authority.length - (authority.lastIndexOf('@') + 1) > MAX_MAGNET_HOST_LENGTH;
}

/** @param {string} url */
function normalize(url) {
  return typeof url === 'string' ? url.trim().toLowerCase() : '';
}
