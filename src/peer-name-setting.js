/** Whether peers that are listed by host name are looked up. It holds for the whole program. */
import { kindOf } from './address-rules.js';
import { TorrentResolveError } from './errors.js';

let resolving = false;
let changes = 0;
/** @type {Set<() => void>} */
const listeners = new Set();

/**
 * @param {unknown} value
 * @returns {boolean} the value, if the setting can have it
 */
export function checkResolvePeerNames(value) {
  if (typeof value !== 'boolean') {
    throw new TorrentResolveError(`Invalid resolvePeerNames: expected true or false, got ${kindOf(value)}`);
  }
  return value;
}

/** @param {boolean} value - one that `checkResolvePeerNames` gave */
export function setResolvePeerNames(value) {
  if (value === resolving) return;
  resolving = value;
  changes += 1;
  for (const listener of [...listeners]) listener();
}

/** @returns {boolean} */
export const resolvesPeerNames = () => resolving;

/**
 * @returns {number} how often the setting was changed. Unlike the setting itself, it says whether it
 *   had another value at any time between two calls
 */
export const countNameSettingChanges = () => changes;

/**
 * @param {() => void} listener - called at each change
 * @returns {() => void} stops the calls
 */
export function onNameSettingChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
