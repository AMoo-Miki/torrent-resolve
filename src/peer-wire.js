/**
 * The bytes of a peer connection (BEP 3 and BEP 10): reading what arrives and writing the little
 * that is sent. It knows nothing of sockets or timers.
 */

const PROTOCOL = Buffer.from('\x13BitTorrent protocol', 'latin1');
const HANDSHAKE_LENGTH = PROTOCOL.length + 8 + 20 + 20;
const EXTENDED = 20;
// Far more than a piece of metadata and its dictionary, or any extended handshake, needs.
const MAX_EXTENDED_LENGTH = 32 * 1024;
// Our own id for ut_metadata: the peer puts it on what it sends us.
export const UT_METADATA_ID = 1;

/**
 * @typedef {Object} PeerHandshake
 * @property {Buffer} reserved - 8 bytes
 * @property {Buffer} infoHash - 20 bytes
 */

/**
 * Turns the bytes of a connection into the handshake and the extended messages. Every other message
 * is discarded as it arrives, however long it claims to be.
 */
export class PeerReader {
  /** @type {(handshake: PeerHandshake) => void} */
  #onHandshake;
  /** @type {(id: number, payload: Buffer) => void} */
  #onExtended;
  // Where the part being read is collected. Chunks are copied in, so none of them is held on to.
  #part = Buffer.alloc(HANDSHAKE_LENGTH);
  #filled = 0;
  /** @type {(part: Buffer) => void} what to do with the part once it is whole */
  #then = (part) => this.#takeHandshake(part);
  #toSkip = 0;
  #greeted = false;
  #failed = false;

  /**
   * @param {Object} handlers
   * @param {(handshake: PeerHandshake) => void} handlers.onHandshake
   * @param {(id: number, payload: Buffer) => void} handlers.onExtended
   */
  constructor({ onHandshake, onExtended }) {
    this.#onHandshake = onHandshake;
    this.#onExtended = onExtended;
  }

  /**
   * Takes the next bytes, cut anywhere. Throws if they break the protocol, and from then on reads
   * nothing.
   * @param {Buffer} chunk
   */
  read(chunk) {
    let at = 0;
    while (!this.#failed && at < chunk.length) {
      if (this.#toSkip > 0) {
        const skipped = Math.min(this.#toSkip, chunk.length - at);
        this.#toSkip -= skipped;
        at += skipped;
        continue;
      }
      const copied = chunk.copy(this.#part, this.#filled, at);
      this.#filled += copied;
      at += copied;
      if (!this.#greeted) this.#checkProtocol();
      if (this.#filled === this.#part.length) this.#then(this.#part);
    }
  }

  /**
   * @param {number} length
   * @param {(part: Buffer) => void} then
   */
  #expect(length, then) {
    this.#part = Buffer.allocUnsafe(length);
    this.#filled = 0;
    this.#then = then;
  }

  #expectLength() {
    this.#expect(4, (part) => this.#takeLength(part.readUInt32BE()));
  }

  /** @param {string} reason */
  #fail(reason) {
    this.#failed = true;
    throw new Error(reason);
  }

  #checkProtocol() {
    const seen = Math.min(this.#filled, PROTOCOL.length);
    if (PROTOCOL.compare(this.#part, 0, seen, 0, seen) !== 0) this.#fail('the peer speaks another protocol');
  }

  /** @param {Buffer} part */
  #takeHandshake(part) {
    this.#greeted = true;
    this.#expectLength();
    const reserved = part.subarray(PROTOCOL.length, PROTOCOL.length + 8);
    this.#onHandshake({ reserved, infoHash: part.subarray(PROTOCOL.length + 8, PROTOCOL.length + 28) });
  }

  /** @param {number} length */
  #takeLength(length) {
    // A length of 0 is a keep-alive, which has no type.
    if (length === 0) this.#expectLength();
    else this.#expect(1, (part) => this.#takeType(part[0], length - 1));
  }

  /**
   * @param {number} type
   * @param {number} rest - how many bytes of the message follow its type
   */
  #takeType(type, rest) {
    if (type === EXTENDED && rest + 1 > MAX_EXTENDED_LENGTH) this.#fail('an extended message of more than 32 KB');
    // An extended message without even an id says nothing.
    if (type !== EXTENDED || rest === 0) {
      this.#toSkip = rest;
      this.#expectLength();
      return;
    }
    this.#expect(rest, (part) => {
      this.#expectLength();
      this.#onExtended(part[0], part.subarray(1));
    });
  }
}

/**
 * @param {string} infoHash - 40 hex characters
 * @param {Buffer} peerId - 20 bytes
 */
export function handshakeMessage(infoHash, peerId) {
  const reserved = Buffer.alloc(8);
  reserved[5] = 0x10; // the extension protocol
  reserved[7] = 0x01; // DHT
  return Buffer.concat([PROTOCOL, reserved, Buffer.from(infoHash, 'hex'), peerId]);
}

/**
 * @param {number} id - the extended id
 * @param {string} dictionary - bencode in ASCII
 */
function extendedMessage(id, dictionary) {
  const message = Buffer.alloc(6 + dictionary.length);
  message.writeUInt32BE(2 + dictionary.length);
  message[4] = EXTENDED;
  message[5] = id;
  message.write(dictionary, 6, 'latin1');
  return message;
}

export const extendedHandshakeMessage = () => extendedMessage(0, `d1:md11:ut_metadatai${UT_METADATA_ID}eee`);

/**
 * @param {number} id - the id the peer gave for ut_metadata
 * @param {number} piece
 */
export const requestMessage = (id, piece) => extendedMessage(id, `d8:msg_typei0e5:piecei${piece}ee`);
