/** What a tracker that turns an announce down says about when to ask again. */
import { readBytes, readInteger } from '../bencode.js';

const NUMBER = /^[0-9]{1,9}$/;
// The one form of date that HTTP senders are to use, such as "Fri, 31 Dec 1999 23:59:59 GMT".
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * BEP 31's `retry in`: minutes, as an integer or a string of digits, or the string "never".
 * @param {Uint8Array} body checked bencode
 * @param {number|undefined} at where the value starts, if the reply has it
 * @returns {number|undefined} in ms, `Infinity` for never, or undefined if it says nothing usable
 */
export function readRetryIn(body, at) {
  if (at === undefined) return undefined;
  const bytes = readBytes(body, at);
  const text = bytes && Buffer.from(bytes.subarray(0, 10)).toString('latin1');
  if (text === 'never') return Number.POSITIVE_INFINITY;
  const minutes = text === null ? readInteger(body, at) : NUMBER.test(text) ? Number(text) : null;
  if (minutes === null || minutes <= 0) return undefined;
  // A number too large to hold must not turn into "never".
  return Math.min(minutes * 60_000, Number.MAX_SAFE_INTEGER);
}

/**
 * The `Retry-After` header (RFC 9110, section 10.2.3): seconds, or a date.
 * @param {string|null} value
 * @returns {number|undefined} in ms, or undefined if it says nothing usable or the date is past
 */
export function readRetryAfter(value) {
  if (value === null) return undefined;
  if (NUMBER.test(value)) return Number(value) * 1000;
  if (!HTTP_DATE.test(value)) return undefined;
  const waitMs = Date.parse(value) - Date.now();
  return waitMs > 0 ? waitMs : undefined;
}
