/** For following redirects one at a time, so that each address can be checked before it is asked. */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// As many as `fetch` follows.
const MAX_REDIRECTS = 20;

/**
 * Whether a reply says to go elsewhere.
 * @param {number|undefined} status
 * @param {string|null|undefined} location - the header
 * @returns {location is string}
 */
export function isRedirect(status, location) {
  return REDIRECT_STATUSES.has(Number(status)) && typeof location === 'string';
}

/**
 * @param {string} location - the header, in which each character is one byte
 * @param {URL} from - what was asked for
 * @param {number} followed - how many redirects led there
 * @returns {URL} where to go
 * @throws {Error} if that is no URL, or one redirect too many
 */
export function redirectTarget(location, from, followed) {
  if (followed === MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
  return new URL(Buffer.from(location, 'latin1').toString('utf8'), from);
}
