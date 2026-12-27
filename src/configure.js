import { setAddressRules } from './address-rules.js';
import { checkMaxConnections, setMaxConnections } from './connections.js';
import { TorrentResolveError } from './errors.js';
import { checkPeerLimit, setPeerLimits } from './peer-limits.js';
import { checkResolvePeerNames, setResolvePeerNames } from './peer-name-setting.js';

const PEER_LIMITS = /** @type {const} */ (['maxPeersPerReply', 'maxPeersPerUdpRequest']);
const KEYS = new Set(['maxConnections', 'blockedNetworks', 'blockIpv6', 'resolvePeerNames', ...PEER_LIMITS]);

/**
 * Sets what holds for the whole program. A setting that is not given stays as it was, and if one value
 * is bad, none is set.
 *
 * `blockedNetworks` and `blockIpv6` hold for every tracker, peer and DHT node, those of the caller
 * too, from when it is next named or looked up. Connections that are open stay, and so do peers that
 * already wait to be connected to.
 *
 * `maxPeersPerReply` and `maxPeersPerUdpRequest` hold from the next reply or request on. A call made
 * after either has changed does not share a search with one made before, and nor does one after
 * `resolvePeerNames` has.
 * @param {{ maxConnections?: number, blockedNetworks?: string[], blockIpv6?: boolean,
 *   maxPeersPerReply?: number, maxPeersPerUdpRequest?: number, resolvePeerNames?: boolean }} options -
 *   `maxConnections` is the most peer connections open at once: a whole number from 1, 1,000 unless
 *   set. `blockedNetworks` lists IP addresses and networks such as `192.0.2.0/24` that are never
 *   connected to, and replaces the earlier list. `blockIpv6` refuses every IPv6 address that is not a
 *   mapped IPv4 one, and is off unless set. `maxPeersPerReply` is the most peers used of one reply of
 *   a tracker or DHT node: a whole number from 1 to 5,000, 200 unless set. Once set, trackers are
 *   also asked for that many, and for 50 before. `maxPeersPerUdpRequest` is the most that a UDP
 *   tracker is asked for, from 1 to 5,000: unless set, 200 at an IPv4 address and 60 at an IPv6 one,
 *   so that the reply fits in one packet. A higher number can make the reply get lost.
 *   `resolvePeerNames` has peers that an HTTP tracker lists by host name looked up and used, and is off
 *   unless set. Trackers then choose names that this computer looks up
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
  /** @type {Parameters<typeof setPeerLimits>[0]} */
  const limits = {};
  for (const name of PEER_LIMITS) if (keys.includes(name)) limits[name] = checkPeerLimit(name, options[name]);
  const names = keys.includes('resolvePeerNames') ? checkResolvePeerNames(options.resolvePeerNames) : undefined;
  // Checks both before it sets either.
  setAddressRules(rules);
  setPeerLimits(limits);
  if (names !== undefined) setResolvePeerNames(names);
  // Last, because it gives out slots at once.
  if (maxConnections !== undefined) setMaxConnections(maxConnections);
}
