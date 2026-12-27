/** DHT nodes on 127.0.0.1 that say whatever a test wants them to. */
import dgram from 'node:dgram';
import dns from 'node:dns';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import bencode from 'bencode';

/**
 * Makes every name fail to resolve, so that the DHT's own bootstrap nodes are never reached.
 * It lasts as long as the process.
 */
export function keepOffTheNetwork() {
  const lookup = dns.lookup;
  dns.lookup = /** @type {any} */ (
    (host, ...rest) => {
      // Node itself refuses a NUL, by throwing, and so it must here.
      if (isIP(host) || String(host).includes('\0')) return lookup(host, ...rest);
      process.nextTick(rest.at(-1), Object.assign(new Error(`no names here: ${host}`), { code: 'ENOTFOUND' }));
    }
  );
}

/** The address and port of a peer or node as BEP 5 packs them. */
export function compact(port, address = '127.0.0.1') {
  const bytes = Buffer.from([...address.split('.').map(Number), 0, 0]);
  bytes.writeUInt16BE(port, 4);
  return bytes;
}

/** @param {{ t: Buffer }} query @param {object} r */
export const reply = (query, r) => bencode.encode({ t: query.t, y: 'r', r });

/**
 * @param {(query: any, node: any) => Uint8Array|null|undefined} [answer] what to send back for a query;
 *   left out, or returning undefined, gives a bare answer with the node's id, and null gives nothing
 */
export async function stubNode(answer = () => undefined) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(undefined)));
  const node = {
    id: randomBytes(20),
    port: socket.address().port,
    host: '127.0.0.1',
    /** @type {Buffer[]} every packet that arrived */
    received: [],
    send: (bytes, port) => socket.send(bytes, port, '127.0.0.1'),
    close: () => new Promise((resolve) => socket.close(() => resolve(undefined))),
  };
  socket.on('message', (bytes, rinfo) => {
    node.received.push(bytes);
    const query = bencode.decode(bytes);
    if (Buffer.from(query.y).toString() !== 'q') return;
    const response = answer(query, node);
    if (response !== null) node.send(response ?? reply(query, { id: node.id }), rinfo.port);
  });
  return node;
}

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `done()` is true, and fails if that takes too long. */
export async function until(done, what, ms = 5_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
