import { hostKey } from '../../src/connections.js';

/**
 * Waits for a slot to connect to one host.
 * @param {ReturnType<typeof import('../../src/connections.js').createConnectionShare>} share
 * @param {string} host
 * @param {AbortSignal} signal
 */
export function takeHost(share, host, signal) {
  const key = hostKey(host);
  const choose = (hasRoom) => (hasRoom(key) ? { hostKey: key } : null);
  return share.take(choose, signal, (host) => host === key).then(({ slot }) => slot);
}
