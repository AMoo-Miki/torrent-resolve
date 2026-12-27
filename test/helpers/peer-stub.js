/**
 * A peer on a loopback address that speaks just enough of the protocol for a test to say exactly
 * which bytes it sends. It writes and reads them by itself, so that it shares no code with what it
 * tests.
 */
import net from 'node:net';
import { createHash } from 'node:crypto';

export const PIECE = 16_384;
/** The extended id the stub asks to be addressed with: not ours, so that a mix-up shows. */
export const STUB_ID = 3;

/** @param {Uint8Array|string} data */
export const sha1 = (data) => createHash('sha1').update(data).digest('hex');

/** @param {Buffer|string} data */
const bytes = (data) => (typeof data === 'string' ? Buffer.from(data, 'latin1') : data);

/** @param {number} length */
export function prefix(length) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(length);
  return buffer;
}

/** @param {number} type @param {Buffer|string} [payload] */
export const message = (type, payload = '') => {
  const body = Buffer.concat([Buffer.from([type]), bytes(payload)]);
  return Buffer.concat([prefix(body.length), body]);
};

/** @param {number} id @param {Buffer|string} payload */
export const extended = (id, payload) => message(20, Buffer.concat([Buffer.from([id]), bytes(payload)]));

export const KEEP_ALIVE = prefix(0);
export const HAVE = message(4, prefix(0));

/** @param {string} infoHash @param {{ reserved5?: number, protocol?: string }} [odd] */
export function handshake(infoHash, { reserved5 = 0x10, protocol = 'BitTorrent protocol' } = {}) {
  const reserved = Buffer.alloc(8);
  reserved[5] = reserved5;
  return Buffer.concat([
    Buffer.from([19]),
    Buffer.from(protocol),
    reserved,
    Buffer.from(infoHash, 'hex'),
    Buffer.alloc(20, 2),
  ]);
}

/** The extended handshake, from the text of each value, so that any of them can be of any kind. */
export function extendedHandshake({ m, id = `i${STUB_ID}e`, size, more = '' } = {}) {
  const mapping = m ?? (id === null ? 'de' : `d11:ut_metadata${id}e`);
  const announced = size === undefined || size === null ? '' : `13:metadata_size${size}`;
  return extended(0, `d1:m${mapping}${announced}${more}e`);
}

/** A message of BEP 9 to us, whose extended id is 1. */
export const metadataMessage = (text, trailer = Buffer.alloc(0)) => extended(1, Buffer.concat([bytes(text), trailer]));

/** @param {number} piece @param {Buffer} data */
export const pieceMessage = (piece, data) => metadataMessage(`d8:msg_typei1e5:piecei${piece}ee`, data);

/** @param {number} piece */
export const refusal = (piece) => metadataMessage(`d8:msg_typei2e5:piecei${piece}ee`);

/** @param {Buffer} metadata @param {number} piece */
export const pieceOf = (metadata, piece) => metadata.subarray(piece * PIECE, (piece + 1) * PIECE);

/** A valid info dictionary of exactly `size` bytes. @param {number} size @param {string} [fill] */
export function infoOfSize(size, fill = 'x') {
  const head = 'd6:lengthi5e4:name1:n12:piece lengthi1e6:pieces';
  let length = size - head.length - 3;
  while (head.length + `${length}:`.length + length + 1 > size) length -= 1;
  const info = Buffer.from(`${head}${length}:${fill.repeat(length)}e`);
  if (info.length !== size) throw new Error(`no info of ${size} bytes`);
  return info;
}

/** Calls `take` with each message the client sends, its handshake first. */
function readClient(socket, take) {
  let held = Buffer.alloc(0);
  let greeted = false;
  socket.on('data', (chunk) => {
    held = Buffer.concat([held, chunk]);
    for (;;) {
      const size = greeted ? 4 + (held.length >= 4 ? held.readUInt32BE() : 0) : 68;
      if (held.length < size || (greeted && held.length < 4)) return;
      const whole = held.subarray(0, size);
      held = held.subarray(size);
      take(greeted ? whole.subarray(4) : whole, !greeted);
      greeted = true;
    }
  });
}

/** @param {Buffer} body @returns {number|null} the piece a request of BEP 9 asks for */
function requestedPiece(body) {
  if (body[0] !== 20 || body[1] === 0) return null;
  const found = /^d8:msg_typei0e5:piecei(\d+)ee$/.exec(body.subarray(2).toString('latin1'));
  return found ? Number(found[1]) : null;
}

/**
 * @param {Object} [behaviour]
 * @param {Buffer} [behaviour.metadata] what it has and, unless told otherwise, hands over
 * @param {string} [behaviour.host]
 * @param {(peer: any) => void} [behaviour.greet] called with the client's handshake
 * @param {(piece: number, peer: any, id: number) => void} [behaviour.onRequest]
 */
export async function startPeer({ metadata = infoOfSize(100), host = '127.0.0.1', greet, onRequest } = {}) {
  const sockets = new Set();
  const timers = new Set();
  const seen = { connections: 0, requests: [], ids: [], sent: [] };

  const server = net.createServer((socket) => {
    seen.connections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.setNoDelay(true);
    const peer = {
      socket,
      metadata,
      infoHash: sha1(metadata),
      send: (data) => socket.writable && socket.write(data),
      every: (ms, run) => {
        const timer = setInterval(run, ms);
        timers.add(timer);
        socket.on('close', () => clearInterval(timer));
      },
    };
    readClient(socket, (body, isHandshake) => {
      if (isHandshake) {
        peer.infoHash = body.subarray(28, 48).toString('hex');
        (greet ?? honestGreeting)(peer);
        return;
      }
      seen.sent.push(Buffer.from(body));
      const piece = requestedPiece(body);
      if (piece === null) return;
      seen.requests.push(piece);
      seen.ids.push(body[1]);
      (onRequest ?? honestAnswer)(piece, peer, body[1]);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return {
    host,
    port: server.address().port,
    infoHash: sha1(metadata),
    seen,
    close: () => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export function honestGreeting(peer) {
  peer.send(handshake(peer.infoHash));
  peer.send(extendedHandshake({ size: `i${peer.metadata.length}e` }));
}

export function honestAnswer(piece, peer) {
  peer.send(pieceMessage(piece, pieceOf(peer.metadata, piece)));
}
