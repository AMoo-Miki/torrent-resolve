/** The most peers taken from one reply. A reply can name hundreds of thousands. */
export const MAX_PEERS_PER_REPLY = 200;

/** @typedef {(count: number) => number} ChooseStart picks one of `count` entries, from 0 up */

/** @type {ChooseStart} */
const atRandom = (count) => Math.floor(Math.random() * count);

/**
 * Where to start reading a list. Starting anywhere in a list that is too long to take whole gives
 * each of its entries a chance, whatever order the tracker put them in.
 * @param {number} count how many entries the list has
 * @param {ChooseStart} [chooseStart]
 * @returns {number}
 */
export function startOfRun(count, chooseStart = atRandom) {
  return count > MAX_PEERS_PER_REPLY ? chooseStart(count) : 0;
}

/**
 * Decodes a BEP 23 compact IPv4 peer list: 6 bytes per peer (4-byte address, 2-byte port, both
 * big-endian). Throws if the buffer isn't a whole number of 6-byte entries rather than reading
 * past a truncated trailing entry. A longer list than is taken gives a run of its entries that
 * goes on from the first after the last.
 * @param {Uint8Array} buf
 * @param {ChooseStart} [chooseStart]
 * @returns {Array<{host: string, port: number}>} at most `MAX_PEERS_PER_REPLY` peers
 */
export function decodeCompactPeers4(buf, chooseStart) {
  if (buf.length % 6 !== 0) {
    throw new Error(`compact IPv4 peer list length ${buf.length} is not a multiple of 6`);
  }
  return decodeRun(buf, 6, ipv4Host, chooseStart);
}

/**
 * Decodes a BEP 7 compact IPv6 peer list: 18 bytes per peer (16-byte address, 2-byte port, both
 * big-endian). The host is rendered as 8 unbracketed colon-separated hex groups (a valid, if
 * uncompressed, textual IPv6 form) — bracket it (`[addr]:port`) at whichever call site renders a
 * combined host:port string, since a bare colon-joined host is ambiguous with a trailing port.
 * A longer list than is taken is treated as for IPv4.
 * @param {Uint8Array} buf
 * @param {ChooseStart} [chooseStart]
 * @returns {Array<{host: string, port: number}>} at most `MAX_PEERS_PER_REPLY` peers
 */
export function decodeCompactPeers6(buf, chooseStart) {
  if (buf.length % 18 !== 0) {
    throw new Error(`compact IPv6 peer list length ${buf.length} is not a multiple of 18`);
  }
  return decodeRun(buf, 18, ipv6Host, chooseStart);
}

/**
 * @param {Uint8Array} buf a whole number of entries, each an address and then a 2-byte port
 * @param {number} entryBytes
 * @param {(buf: Uint8Array, at: number) => string} hostAt
 * @param {ChooseStart} [chooseStart]
 */
function decodeRun(buf, entryBytes, hostAt, chooseStart) {
  const count = buf.length / entryBytes;
  const start = startOfRun(count, chooseStart);
  return Array.from({ length: Math.min(count, MAX_PEERS_PER_REPLY) }, (_, n) => {
    const at = ((start + n) % count) * entryBytes;
    const port = (buf[at + entryBytes - 2] << 8) | buf[at + entryBytes - 1];
    return { host: hostAt(buf, at), port };
  });
}

/** @param {Uint8Array} buf @param {number} at */
function ipv4Host(buf, at) {
  return `${buf[at]}.${buf[at + 1]}.${buf[at + 2]}.${buf[at + 3]}`;
}

/** @param {Uint8Array} buf @param {number} at */
function ipv6Host(buf, at) {
  const groups = [];
  for (let g = 0; g < 16; g += 2) {
    groups.push(((buf[at + g] << 8) | buf[at + g + 1]).toString(16));
  }
  return groups.join(':');
}
