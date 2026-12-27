/**
 * How many peers are used of one reply of a tracker or DHT node, and how many trackers are asked for.
 * Both hold for the whole program.
 */
import { TorrentResolveError } from './errors.js';

const DEFAULT_PER_REPLY = 200;
// As many as one search keeps of those from all DHT nodes together.
const MOST_SETTABLE = 5_000;
const ASKED_UNLESS_SET = 50;
// A UDP tracker's reply is one packet. With more peers than these it is sent in fragments, which some
// networks drop.
const DEFAULT_PER_UDP_REQUEST = { 4: 200, 6: 60 };
// More IPv6 peers than this can't fit in any UDP packet.
const MOST_OVER_UDP_IPV6 = 3_600;

/** @type {number|undefined} undefined while the program has not set it */
let perReply;
/** @type {number|undefined} */
let perUdpRequest;
let changes = 0;

/**
 * @param {'maxPeersPerReply'|'maxPeersPerUdpRequest'} name
 * @param {unknown} value
 * @returns {number} the value, if the setting can have it
 */
export function checkPeerLimit(name, value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MOST_SETTABLE) {
    const got = typeof value === 'number' ? value : typeof value;
    throw new TorrentResolveError(`Invalid ${name}: expected a whole number from 1 to ${MOST_SETTABLE}, got ${got}`);
  }
  return value;
}

/**
 * @param {{ maxPeersPerReply?: number, maxPeersPerUdpRequest?: number }} limits - as `checkPeerLimit`
 *   gave them. One that is left out stays as it was
 */
export function setPeerLimits({ maxPeersPerReply: reply = perReply, maxPeersPerUdpRequest: udp = perUdpRequest }) {
  if (reply === perReply && udp === perUdpRequest) return;
  perReply = reply;
  perUdpRequest = udp;
  changes += 1;
}

/** @returns {number} the most peers to use of one reply */
export const maxPeersPerReply = () => perReply ?? DEFAULT_PER_REPLY;

/** @returns {number} how many peers to ask an HTTP tracker for */
export const peersToAskFor = () => perReply ?? ASKED_UNLESS_SET;

/**
 * @param {number} family - 4 or 6, of the tracker's address
 * @returns {number} how many peers to ask a UDP tracker for
 */
export function peersToAskForOverUdp(family) {
  if (family === 6) {
    return Math.min(peersToAskFor(), perUdpRequest ?? DEFAULT_PER_UDP_REQUEST[6], MOST_OVER_UDP_IPV6);
  }
  return Math.min(peersToAskFor(), perUdpRequest ?? DEFAULT_PER_UDP_REQUEST[4]);
}

/**
 * @returns {number} how often a limit was changed. Unlike the limits themselves, it says whether one
 *   had another value at any time between two calls
 */
export const countLimitChanges = () => changes;

/** For tests: as if no limit had ever been set. */
export function resetPeerLimits() {
  if (perReply === undefined && perUdpRequest === undefined) return;
  perReply = undefined;
  perUdpRequest = undefined;
  changes += 1;
}
