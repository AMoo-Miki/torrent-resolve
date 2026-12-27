import net from 'node:net';
import os from 'node:os';
import { TorrentResolveError } from './errors.js';
import { ipv6FormsOf, isPublicAddress } from './public-address.js';

/**
 * Which addresses the program may connect to: public ones, less the machine's own and those the
 * caller blocks. The rules hold for the whole program.
 */

// IPv6 addresses change while a program runs. A reading takes tens of milliseconds on Windows, too
// long to take one for every question.
const READING_LASTS_MS = 30_000;
const MAX_QUOTED = 100;

const mappedAddresses = new net.BlockList();
mappedAddresses.addSubnet('::ffff:0:0', 96, 'ipv6');

/** @param {string} address - a valid IPv6 address */
function isMapped(address) {
  return mappedAddresses.check(address, 'ipv6');
}

/** @typedef {{ address: string, prefix: number, family: 'ipv4'|'ipv6' }} Network */

/**
 * The addresses of some networks. An IPv4 network also holds the IPv6 addresses that stand for its
 * own. An IPv6 network never holds a mapped address, which is connected to over IPv4.
 */
class AddressSet {
  // Three lists, because a BlockList asked about one family can answer from a rule of the other.
  #ipv4 = new net.BlockList();
  #standingForIpv4 = new net.BlockList();
  #ipv6 = new net.BlockList();

  /** @param {Network[]} networks */
  constructor(networks) {
    for (const { address, prefix, family } of networks) {
      if (family === 'ipv6') {
        this.#ipv6.addSubnet(address, prefix, 'ipv6');
        continue;
      }
      this.#ipv4.addSubnet(address, prefix, 'ipv4');
      for (const [form, length] of ipv6FormsOf(address, prefix)) {
        this.#standingForIpv4.addSubnet(form, length, 'ipv6');
      }
    }
  }

  /** @param {string} address - a valid IP address without a zone */
  has(address) {
    if (net.isIPv4(address)) return this.#ipv4.check(address, 'ipv4');
    if (this.#standingForIpv4.check(address, 'ipv6')) return true;
    return !isMapped(address) && this.#ipv6.check(address, 'ipv6');
  }
}

// Connecting to one of these reaches the machine itself.
const unspecified = new AddressSet([
  { address: '0.0.0.0', prefix: 32, family: 'ipv4' },
  { address: '::', prefix: 128, family: 'ipv6' },
]);

let blocked = new AddressSet([]);
let ipv6Blocked = false;
let ruleChanges = 0;
let own = new AddressSet([]);
/** @type {number|undefined} on the monotonic clock, which setting the wall clock does not move */
let ownReadAt;

/** @returns {AddressSet} the machine's own addresses, and not the networks they are in */
function readOwnAddresses() {
  /** @type {Network[]} */
  const networks = [];
  for (const { address } of Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? [])) {
    // Node lists an interface address of a kind it doesn't know too, with words in place of an address.
    const version = net.isIP(address);
    if (version === 4) networks.push({ address, prefix: 32, family: 'ipv4' });
    if (version === 6) networks.push({ address, prefix: 128, family: 'ipv6' });
  }
  return new AddressSet(networks);
}

/** @returns {AddressSet} */
function ownAddresses() {
  const now = performance.now();
  if (ownReadAt === undefined || now - ownReadAt >= READING_LASTS_MS) {
    // Set before reading, so that a reading that fails is not tried again at once.
    ownReadAt = now;
    try {
      own = readOwnAddresses();
    } catch {
      // The last good reading stays, and the other rules hold without one.
    }
  }
  return own;
}

/** @param {string} address - a valid IP address without a zone */
function isBlockedByCaller(address) {
  if (ipv6Blocked && net.isIPv6(address) && !isMapped(address)) return true;
  if (blocked.has(address)) return true;
  return unspecified.has(address) && (blocked.has('127.0.0.1') || blocked.has('::1'));
}

/**
 * Tells whether the program may connect to an address. Whatever is in doubt is refused.
 * @param {unknown} address
 * @param {{ byCaller?: boolean }} [from] - `byCaller` says that the caller named the address, and not a
 *   stranger. Only what the program blocks holds for such a one: it may be private, or the machine's own
 * @returns {boolean}
 */
export function isAllowedAddress(address, { byCaller = false } = {}) {
  if (byCaller !== true) {
    // Only a string is public.
    if (!isPublicAddress(address)) return false;
    const text = /** @type {string} */ (address);
    return !isBlockedByCaller(text) && !ownAddresses().has(text);
  }
  if (typeof address !== 'string' || net.isIP(address) === 0) return false;
  // A zone names a local interface, and the settings hold for all of them.
  return !isBlockedByCaller(address.split('%')[0]);
}

/** @returns {boolean} whether every IPv6 address but a mapped one is refused */
export const isIpv6Blocked = () => ipv6Blocked;

/** @returns {number} how often the settings have been set, to tell whether they may have changed */
export function countRuleChanges() {
  return ruleChanges;
}

/**
 * @param {unknown} value
 * @returns {string} what kind of thing it is, found without running any of its code
 */
export function kindOf(value) {
  return value === null ? 'null' : typeof value;
}

/**
 * @param {string} entry
 * @param {string} problem
 * @returns {TorrentResolveError}
 */
function badEntry(entry, problem) {
  return new TorrentResolveError(`Invalid blockedNetworks: "${entry.slice(0, MAX_QUOTED)}" ${problem}`);
}

/**
 * Reads an address, or a network written as an address and a prefix length.
 * @param {unknown} entry
 * @returns {Network}
 */
function parseNetwork(entry) {
  if (typeof entry !== 'string') {
    throw new TorrentResolveError(`Invalid blockedNetworks: expected each entry to be a string, got ${kindOf(entry)}`);
  }
  const [address, length, ...rest] = entry.split('/');
  // A zone names a local interface, and a rule holds for all of them.
  const version = address.includes('%') ? 0 : net.isIP(address);
  if (version === 0 || rest.length > 0) throw badEntry(entry, 'is not an IP address or network');

  const bits = version === 4 ? 32 : 128;
  const prefix = length === undefined ? bits : Number(length);
  if (length !== undefined && (!/^(0|[1-9]\d*)$/.test(length) || prefix > bits)) {
    throw badEntry(entry, `needs a prefix length from 0 to ${bits}`);
  }
  if (version === 4) return { address, prefix, family: 'ipv4' };
  // Also with a prefix under 96: whoever writes ::ffff:10.0.0.0/8 means the IPv4 network, which that
  // is not.
  if (isMapped(address)) throw badEntry(entry, 'is a mapped network: write it as IPv4');
  return { address, prefix, family: 'ipv6' };
}

/**
 * Sets the rules that hold for the whole program. Nothing changes unless everything given is good. A
 * setting whose key is missing stays as it was.
 * @param {{ blockedNetworks?: string[], blockIpv6?: boolean }} rules - `blockedNetworks` lists IP
 *   addresses and networks such as `192.0.2.0/24`, and replaces the earlier list; `blockIpv6`
 *   refuses every IPv6 address that is not a mapped IPv4 one
 * @returns {void}
 */
export function setAddressRules(rules) {
  let nextBlocked = blocked;
  let nextIpv6Blocked = ipv6Blocked;
  const setsNetworks = Object.hasOwn(rules, 'blockedNetworks');
  const setsIpv6 = Object.hasOwn(rules, 'blockIpv6');
  if (setsNetworks) {
    const list = rules.blockedNetworks;
    if (!Array.isArray(list)) {
      throw new TorrentResolveError(`Invalid blockedNetworks: expected an array, got ${kindOf(list)}`);
    }
    // Array.from reads a hole as undefined, where map would pass over it.
    nextBlocked = new AddressSet(Array.from(list, parseNetwork));
  }
  if (setsIpv6) {
    const value = rules.blockIpv6;
    if (typeof value !== 'boolean') {
      throw new TorrentResolveError(`Invalid blockIpv6: expected true or false, got ${kindOf(value)}`);
    }
    nextIpv6Blocked = value;
  }
  blocked = nextBlocked;
  ipv6Blocked = nextIpv6Blocked;
  if (setsNetworks || setsIpv6) ruleChanges += 1;
}
