import net from 'node:net';

// The IPv4 ranges that are not part of the public internet.
/** @type {[string, number][]} */
const REFUSED_IPV4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  // IBM Cloud's internal services. The addresses look public, but aren't announced to the internet.
  ['161.26.0.0', 16],
  ['166.8.0.0', 14],
  // Azure's internal service, which every machine there can reach at this address.
  ['168.63.129.16', 32],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

// Two lists, because an IPv6 rule that takes in the mapped form of IPv4 also catches plain IPv4.
const refusedIpv4 = new net.BlockList();
const refusedIpv6 = new net.BlockList();
// Global unicast, and the two forms outside it that stand for an IPv4 address. Whatever else IPv6
// holds is refused by not being here.
const reachableIpv6 = new net.BlockList();

reachableIpv6.addSubnet('2000::', 3, 'ipv6');
reachableIpv6.addSubnet('::ffff:0:0', 96, 'ipv6');
reachableIpv6.addSubnet('64:ff9b::', 96, 'ipv6');

refusedIpv6.addSubnet('2001::', 23, 'ipv6');
refusedIpv6.addSubnet('2001:db8::', 32, 'ipv6');
refusedIpv6.addSubnet('3fff::', 20, 'ipv6');

/**
 * The IPv6 networks whose addresses stand for those of an IPv4 network.
 * @param {string} address - dotted IPv4
 * @param {number} prefix - from 0 to 32
 * @returns {[string, number][]} the address and prefix of each
 */
export function ipv6FormsOf(address, prefix) {
  // The mapped form and NAT64 carry the IPv4 address in the last 32 bits, and 6to4 in those after 2002.
  const [a, b, c, d] = address.split('.').map((part) => Number(part).toString(16).padStart(2, '0'));
  return [
    [`::ffff:${address}`, 96 + prefix],
    [`64:ff9b::${address}`, 96 + prefix],
    [`2002:${a}${b}:${c}${d}::`, 16 + prefix],
  ];
}

for (const [address, prefix] of REFUSED_IPV4) {
  refusedIpv4.addSubnet(address, prefix, 'ipv4');
  for (const [form, length] of ipv6FormsOf(address, prefix)) refusedIpv6.addSubnet(form, length, 'ipv6');
}

/**
 * Tells whether a value is an IP address on the public internet. Nothing is looked up, and whatever
 * is in doubt is not public.
 * @param {unknown} address
 * @returns {boolean}
 */
export function isPublicAddress(address) {
  // net.isIP turns other values into strings, which runs their own code. A zone names a local
  // interface.
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = net.isIP(address);
  if (family === 4) return !refusedIpv4.check(address, 'ipv4');
  if (family !== 6) return false;
  return reachableIpv6.check(address, 'ipv6') && !refusedIpv6.check(address, 'ipv6');
}
