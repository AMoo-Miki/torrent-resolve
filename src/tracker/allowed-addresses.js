import { isAllowedAddress } from '../address-rules.js';
import { TorrentResolveError } from '../errors.js';

/**
 * Leaves of what a tracker's name stands for only what may be connected to. What was looked up is not
 * changed, so that the rules are asked each time.
 *
 * A name that has any address open to a stranger is not a local one, whoever gave it: the caller may
 * have it from a public list, and whoever runs the tracker could add an address of the caller's network
 * to it. The addresses that only a caller may name are used if there is nothing else, and never if that
 * can't be told because some public ones were not kept.
 * @param {string} hostname as in a URL
 * @param {import('./names.js').Answer} answer
 * @param {boolean} byCaller whether the caller named this host, and not a stranger
 * @returns {{answer: import('./names.js').Answer, local: boolean}} `answer.all` holds the allowed
 *   addresses, and `answer.address` the first IPv4 one of them, or the first IPv6 one if there is no
 *   IPv4 one. `local` says that they are allowed only because the caller named the host
 * @throws {TorrentResolveError} if no address may be connected to
 */
export function allowedAddresses(hostname, answer, byCaller) {
  const open = answer.all.filter(({ address }) => isAllowedAddress(address));
  const local = open.length === 0;
  const mayBeLocal = byCaller && !answer.lostPublic;
  const all = local ? answer.all.filter(({ address }) => isAllowedAddress(address, { byCaller: mayBeLocal })) : open;
  const best = all.find((entry) => entry.family === 4) ?? all[0];
  if (!best) throw new TorrentResolveError(`The address of ${hostname} is not allowed`);
  return { answer: { address: best.address, family: best.family, all, lostPublic: answer.lostPublic }, local };
}
