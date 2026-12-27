import { setAddressRules } from './address-rules.js';
import { checkMaxConnections, setMaxConnections } from './connections.js';
import { TorrentResolveError } from './errors.js';

const KEYS = new Set(['maxConnections', 'blockedNetworks', 'blockIpv6']);

/**
 * Sets what holds for the whole program. A setting that is not given stays as it was, and if one value
 * is bad, none is set.
 *
 * `blockedNetworks` and `blockIpv6` hold for every tracker, peer and DHT node, those of the caller
 * too, from when it is next named or looked up. Connections that are open stay, and so do peers that
 * already wait to be connected to.
 * @param {{ maxConnections?: number, blockedNetworks?: string[], blockIpv6?: boolean }} options -
 *   `maxConnections` is the most peer connections open at once: a whole number from 1, 1,000 unless
 *   set. `blockedNetworks` lists IP addresses and networks such as `192.0.2.0/24` that are never
 *   connected to, and replaces the earlier list. `blockIpv6` refuses every IPv6 address that is not a
 *   mapped IPv4 one, and is off unless set
 * @returns {void}
 */
export function configure(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TorrentResolveError('Invalid options: configure expects an object');
  }
  const keys = Reflect.ownKeys(options);
  const unknown = keys.find((key) => typeof key !== 'string' || !KEYS.has(key));
  if (unknown !== undefined) {
    throw new TorrentResolveError(`Unknown option: ${String(unknown)}`);
  }

  const maxConnections = keys.includes('maxConnections') ? checkMaxConnections(options.maxConnections) : undefined;
  /** @type {Parameters<typeof setAddressRules>[0]} */
  const rules = {};
  if (keys.includes('blockedNetworks')) rules.blockedNetworks = options.blockedNetworks;
  if (keys.includes('blockIpv6')) rules.blockIpv6 = options.blockIpv6;
  // Checks both before it sets either.
  setAddressRules(rules);
  // Last, because it gives out slots at once.
  if (maxConnections !== undefined) setMaxConnections(maxConnections);
}
