/**
 * The socket of the DHT. It is open to anyone and stays open between lookups, while the packages
 * behind it trust whatever arrives. So the only thing they are given is an answer to a question that
 * was asked, written anew from the few parts of it that are used. Nothing else gets through, which
 * also means that nobody is answered and nothing is stored for strangers.
 */
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { isAllowedAddress } from './address-rules.js';
import { decodeSmall, findKeys, readBytes } from './bencode.js';
import { maxPeersPerReply } from './peer-limits.js';
import { startOfRun } from './tracker/compact-peers.js';

const QUERY_LIFETIME_MS = 5_000;
const MAX_OPEN_QUERIES = 5_000;
// Far more than any real answer needs.
const ANSWER_LIMITS = { maxDepth: 16, maxItems: 2_000 };
const TRANSACTION_ID_BYTES = 2;
const NODE_ID_BYTES = 20;
const NODE_BYTES = 26;
const PEER_BYTES = 6;
const MAX_ERROR_TEXT_BYTES = 256;
// Says that we answer no queries, so that nodes don't keep us in their tables (BEP 43).
const READ_ONLY = Buffer.from('2:roi1e');
// What the key "t" takes up in front of its value: "1:t".
const T_KEY_BYTES = 3;

/**
 * The queries that are still waiting for an answer, known by where they went and their transaction id.
 * There are never more than `MAX_OPEN_QUERIES`, and none for longer than `QUERY_LIFETIME_MS`.
 */
class OpenQueries {
  /** @type {Map<string, { to: string, due: number }>} the oldest first */
  #queries = new Map();
  /** @type {Map<string, number>} how many queries are open to each address and port */
  #perTarget = new Map();
  // No query is due before this, so that most packets don't have to look at any.
  #noneDueBefore = Number.POSITIVE_INFINITY;

  /** @param {string} to address and port @param {Buffer} id */
  add(to, id) {
    const key = queryKey(to, id);
    this.#remove(key);
    if (this.#queries.size === MAX_OPEN_QUERIES) {
      this.#remove(/** @type {string} */ (this.#queries.keys().next().value));
    }
    const due = performance.now() + QUERY_LIFETIME_MS;
    this.#queries.set(key, { to, due });
    this.#perTarget.set(to, (this.#perTarget.get(to) ?? 0) + 1);
    this.#noneDueBefore = Math.min(this.#noneDueBefore, due);
  }

  /** @param {string} to */
  hasAnyTo(to) {
    return this.#perTarget.has(to);
  }

  /**
   * @param {string} to
   * @param {Uint8Array} id
   * @returns {boolean} whether such a query was open
   */
  close(to, id) {
    return this.#remove(queryKey(to, id));
  }

  /** Forgets the queries that have waited too long. */
  expire() {
    const now = performance.now();
    if (now < this.#noneDueBefore) return;
    this.#noneDueBefore = Number.POSITIVE_INFINITY;
    for (const [key, { due }] of this.#queries) {
      if (due > now) {
        this.#noneDueBefore = due;
        return;
      }
      this.#remove(key);
    }
  }

  /** @param {string} key */
  #remove(key) {
    const query = this.#queries.get(key);
    if (!query) return false;
    this.#queries.delete(key);
    const left = /** @type {number} */ (this.#perTarget.get(query.to)) - 1;
    if (left === 0) this.#perTarget.delete(query.to);
    else this.#perTarget.set(query.to, left);
    return true;
  }
}

/** @param {string} to @param {Uint8Array} id */
const queryKey = (to, id) => `${to} ${Buffer.from(id).toString('hex')}`;

/**
 * Reads a packet that is about to be sent.
 * @param {Buffer} packet
 * @returns {{ id: Buffer, packet: Buffer }|null} for a query, its transaction id and the packet to send
 *   in its place; null for anything else
 */
function readOurQuery(packet) {
  try {
    const at = findKeys(packet, 0, ['t', 'y']);
    if (at?.t === undefined || at.y === undefined) return null;
    const id = readBytes(packet, at.t);
    if (text(readBytes(packet, at.y)) !== 'q' || id?.length !== TRANSACTION_ID_BYTES) return null;
    // Keys are in order, and of those the package writes only "t" and "y" come after "ro".
    const split = at.t - T_KEY_BYTES;
    return {
      id: Buffer.from(id),
      packet: Buffer.concat([packet.subarray(0, split), READ_ONLY, packet.subarray(split)]),
    };
  } catch {
    // Not bencode, so not a query of ours.
    return null;
  }
}

/** @param {unknown} value @returns {value is Uint8Array} */
const isString = (value) => value instanceof Uint8Array;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value) && !isString(value);

/** @param {unknown} value @returns {string} the value read byte for character, or "" if it is no string */
const text = (value) => (isString(value) ? Buffer.from(value).toString('latin1') : '');

/** @param {string} text */
const ascii = (text) => Buffer.from(text, 'latin1');

/** @param {Uint8Array} value as a bencoded string */
const encodeString = (value) => Buffer.concat([ascii(`${value.length}:`), value]);

/** @param {Uint8Array} body the value of the key "r" or "e" @param {Uint8Array} id @param {'r'|'e'} type */
const answerPacket = (body, id, type) =>
  Buffer.concat([ascii(`d1:${type}`), body, ascii('1:t'), encodeString(id), ascii(`1:y1:${type}e`)]);

/** @param {Uint8Array} node an entry of "nodes": its id, its IPv4 address and its port */
const mayBeAsked = (node) => isAllowedAddress(node.subarray(NODE_ID_BYTES, NODE_ID_BYTES + 4).join('.'));

/**
 * @param {unknown} nodes
 * @returns {Uint8Array[]} the key and the whole entries of nodes that may be asked, or nothing
 */
function nodesEntry(nodes) {
  if (!isString(nodes)) return [];
  const whole = Array.from({ length: Math.floor(nodes.length / NODE_BYTES) }, (_, n) =>
    nodes.subarray(n * NODE_BYTES, (n + 1) * NODE_BYTES),
  );
  const taken = whole.filter(mayBeAsked);
  if (taken.length === 0) return [];
  return [ascii('5:nodes'), encodeString(Buffer.concat(taken))];
}

/**
 * @param {unknown} values
 * @returns {Uint8Array[]} the key and the peers that are taken, or nothing
 */
function valuesEntry(values) {
  if (!Array.isArray(values)) return [];
  const peers = values.filter((value) => isString(value) && value.length === PEER_BYTES);
  if (peers.length === 0) return [];
  const start = startOfRun(peers.length);
  const taken = Array.from({ length: Math.min(peers.length, maxPeersPerReply()) }, (_, n) =>
    encodeString(peers[(start + n) % peers.length]),
  );
  return [ascii('6:valuesl'), ...taken, ascii('e')];
}

/**
 * @param {unknown} r
 * @returns {Buffer|null} null unless it names the node that answered
 */
function responseBody(r) {
  if (!isRecord(r) || !isString(r.id) || r.id.length !== NODE_ID_BYTES) return null;
  return Buffer.concat([
    ascii('d2:id'),
    encodeString(r.id),
    ...nodesEntry(r.nodes),
    ...valuesEntry(r.values),
    ascii('e'),
  ]);
}

/** @param {unknown} e */
function errorBody(e) {
  const list = Array.isArray(e) ? e : [];
  const code = list.find((item) => typeof item === 'number');
  const reason = list.find(isString) ?? Buffer.alloc(0);
  return Buffer.concat([
    // A number too large to be held exactly can't be written back as an integer.
    ascii(`li${Number.isSafeInteger(code) ? code : 0}e`),
    encodeString(reason.subarray(0, MAX_ERROR_TEXT_BYTES)),
    ascii('e'),
  ]);
}

/**
 * Takes a packet from someone who was asked something.
 * @param {Buffer} packet
 * @param {string} from address and port
 * @param {OpenQueries} queries the one that this answers is closed, so that only its first answer counts
 * @returns {Buffer|null} the packet to hand on in its place, or null to drop it
 */
function acceptAnswer(packet, from, queries) {
  let message;
  try {
    message = decodeSmall(packet, ANSWER_LIMITS).value;
  } catch {
    return null;
  }
  if (!isRecord(message)) return null;
  const { t, y, r, e } = message;
  const type = text(y);
  if (type !== 'r' && type !== 'e') return null;
  if (!isString(t) || !queries.close(from, t)) return null;
  if (type === 'e') return answerPacket(errorBody(e), t, type);
  const body = responseBody(r);
  return body && answerPacket(body, t, type);
}

/**
 * What the DHT is given in place of a UDP socket. It wraps a real one and leaves it unchanged,
 * because Node calls the real `send` again for packets that were queued before the socket was ready.
 */
class DhtSocket extends EventEmitter {
  #socket = dgram.createSocket('udp4');
  #queries = new OpenQueries();

  constructor() {
    super();
    this.#socket.on('listening', () => this.emit('listening'));
    this.#socket.on('error', (err) => this.emit('error', err));
    this.#socket.on('close', () => this.emit('close'));
    this.#socket.on('message', (packet, rinfo) => this.#receive(packet, rinfo));
  }

  /** @param {any[]} args */
  bind(...args) {
    this.#socket.bind(...args);
  }

  address() {
    return this.#socket.address();
  }

  /** @param {() => void} [callback] */
  close(callback) {
    this.#socket.close(callback);
  }

  /**
   * @param {Buffer} buf
   * @param {number} offset
   * @param {number} length
   * @param {number} port
   * @param {string} address
   * @param {(err: Error|null, bytes?: number) => void} [callback]
   */
  send(buf, offset, length, port, address, callback) {
    this.#queries.expire();
    // The nodes that others name are checked where they are read. What is left is the caller's own, so
    // only the settings hold. Nothing is sent to a blocked one, which is then like a node that says
    // nothing.
    if (net.isIP(address) !== 0 && !isAllowedAddress(address, { byCaller: true })) {
      process.nextTick(() => callback?.(null, length));
      return;
    }
    try {
      const query = readOurQuery(buf.subarray(offset, offset + length));
      if (query) {
        this.#socket.send(query.packet, 0, query.packet.length, port, address, callback);
        this.#queries.add(`${address}:${Number(port)}`, query.id);
      } else {
        this.#socket.send(buf, offset, length, port, address, callback);
      }
    } catch (err) {
      // The packages expect to hear of a failure from the callback, and some call from a timer.
      process.nextTick(() => callback?.(/** @type {Error} */ (err)));
    }
  }

  /** @param {Buffer} packet @param {import('node:dgram').RemoteInfo} rinfo */
  #receive(packet, rinfo) {
    this.#queries.expire();
    const from = `${rinfo.address}:${rinfo.port}`;
    // Checked before the bytes are looked at, so that a stranger's packet costs next to nothing.
    if (!this.#queries.hasAnyTo(from)) return;
    const answer = acceptAnswer(packet, from, this.#queries);
    if (!answer) return;
    try {
      this.emit('message', answer, rinfo);
    } catch (cause) {
      // A fault of ours or of the packages. Without a code it is reported as a warning.
      this.emit('error', new Error('Handling an answer from the DHT failed', { cause }));
    }
  }
}

/** @returns {DhtSocket} for the `socket` option of `bittorrent-dht` */
export function createDhtSocket() {
  return new DhtSocket();
}
