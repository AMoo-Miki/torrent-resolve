/**
 * What is said to one peer to get the metadata from it (BEP 9), from its handshake to the last
 * piece. It reads what the peer says and decides what to answer; the connection is someone else's.
 */
import { decodeSmall } from './bencode.js';
import { HeldPieces } from './held-pieces.js';
import { extendedHandshakeMessage, requestMessage, UT_METADATA_ID } from './peer-wire.js';

const PIECE_LENGTH = 16 * 1024;
const MAX_METADATA_SIZE = 10_000_000;
// Transmission queues 64 requests and refuses the rest.
const MAX_OPEN_REQUESTS = 16;
const RETRY_REFUSED_MS = 1_000;
const MAX_REFUSALS = 3;
// Reading one costs far more than sending it. An honest peer can refuse 16 pieces three times.
const MAX_MESSAGES_WITHOUT_PROGRESS = 100;
// Both kinds of message are a flat dictionary or close to it.
const LIMITS = { maxDepth: 16, maxItems: 2_000 };

const DATA = 1;
const REJECT = 2;

/**
 * A value under a key of a decoded dictionary.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown} undefined if `value` is not a dictionary
 */
function field(value, key) {
  // Only dictionaries are decoded without a prototype.
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== null) return undefined;
  return /** @type {Record<string, unknown>} */ (value)[key];
}

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {value is number} whether it is a whole number from 1 to `max`
 */
const isCount = (value, max) => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= max;

/** @typedef {{ refusals: number, retry: NodeJS.Timeout|undefined }} Request */

export class MetadataDownload {
  #infoHash;
  #send;
  #onProgress;
  #onSize;
  #onPiece;
  #onComplete;
  #onFailure;
  #held;
  /** @type {number|undefined} the peer's id for ut_metadata, once it has given a usable one */
  #peerUtMetadataId;
  #size = 0;
  #pieceCount = 0;
  #nextPiece = 0;
  #received = 0;
  #receivedBytes = 0;
  /** @type {Map<unknown, Request>} by piece */
  #open = new Map();
  #messagesSinceProgress = 0;
  #ended = false;

  /**
   * @param {Object} opts
   * @param {string} opts.infoHash - 40 hex characters
   * @param {(message: Buffer) => void} opts.send
   * @param {() => void} opts.onProgress - the peer has moved the download forward
   * @param {(size: number) => void} opts.onSize - the size of the metadata is known
   * @param {(bytes: number) => void} opts.onPiece - a piece has arrived, though not the last one, and
   *   this many bytes are there in all
   * @param {(metadata: Buffer) => void} opts.onComplete - all pieces are there, not yet verified
   * @param {(reason: Error) => void} opts.onFailure - this peer will not get us the metadata
   */
  constructor({ infoHash, send, onProgress, onSize, onPiece, onComplete, onFailure }) {
    this.#infoHash = infoHash;
    this.#send = send;
    this.#onProgress = onProgress;
    this.#onSize = onSize;
    this.#onPiece = onPiece;
    this.#onComplete = onComplete;
    this.#onFailure = onFailure;
    this.#held = new HeldPieces(() => onFailure(new Error('dropped to make room for the pieces of other peers')));
  }

  /** @param {import('./peer-wire.js').PeerHandshake} handshake */
  handshake({ reserved, infoHash }) {
    if (this.#ended) return;
    if (infoHash.toString('hex') !== this.#infoHash) {
      this.#onFailure(new Error('the peer answered for another torrent'));
    } else if ((reserved[5] & 0x10) === 0) {
      this.#onFailure(new Error('the peer does not support extensions'));
    } else {
      this.#progress();
      this.#send(extendedHandshakeMessage());
    }
  }

  /**
   * @param {number} id
   * @param {Buffer} payload
   */
  extended(id, payload) {
    if (this.#ended) return;
    this.#messagesSinceProgress += 1;
    if (this.#messagesSinceProgress > MAX_MESSAGES_WITHOUT_PROGRESS) {
      this.#onFailure(new Error('the peer keeps sending messages that are of no use'));
      return;
    }
    if (id === 0) this.#extendedHandshake(payload);
    else if (id === UT_METADATA_ID) this.#metadataMessage(payload);
  }

  /** Drops the pieces and stops asking. Whatever arrives afterwards is ignored. */
  end() {
    this.#ended = true;
    for (const request of this.#open.values()) clearTimeout(request.retry);
    this.#open.clear();
    this.#held.release();
  }

  #progress() {
    this.#messagesSinceProgress = 0;
    this.#onProgress();
  }

  /** @param {Buffer} payload */
  #extendedHandshake(payload) {
    const first = this.#peerUtMetadataId === undefined;
    let dictionary;
    try {
      dictionary = decodeSmall(payload, LIMITS).value;
    } catch (cause) {
      // Once a download is under way, a broken message is no reason to give it up.
      if (first) this.#onFailure(new Error('the peer sent a malformed extended handshake', { cause }));
      return;
    }
    const id = field(field(dictionary, 'm'), 'ut_metadata');
    if (!isCount(id, 255)) {
      if (first) this.#onFailure(new Error('the peer does not support ut_metadata'));
      return;
    }
    this.#peerUtMetadataId = id;
    if (first) this.#start(field(dictionary, 'metadata_size'));
  }

  /** @param {unknown} size - as the peer announced it */
  #start(size) {
    if (!isCount(size, MAX_METADATA_SIZE)) {
      this.#onFailure(new Error('the peer has no metadata, or too much'));
      return;
    }
    this.#size = size;
    this.#pieceCount = Math.ceil(size / PIECE_LENGTH);
    this.#progress();
    this.#onSize(size);
    // Being told can end the download.
    if (!this.#ended) this.#askForMore();
  }

  #askForMore() {
    while (this.#open.size < MAX_OPEN_REQUESTS && this.#nextPiece < this.#pieceCount) {
      this.#open.set(this.#nextPiece, { refusals: 0, retry: undefined });
      this.#ask(this.#nextPiece);
      this.#nextPiece += 1;
    }
  }

  /** @param {number} piece */
  #ask(piece) {
    this.#send(requestMessage(/** @type {number} */ (this.#peerUtMetadataId), piece));
  }

  /** @param {Buffer} payload a dictionary, followed by the piece if it is data */
  #metadataMessage(payload) {
    let decoded;
    try {
      decoded = decodeSmall(payload, LIMITS);
    } catch {
      return;
    }
    const type = field(decoded.value, 'msg_type');
    const piece = field(decoded.value, 'piece');
    const request = this.#open.get(piece);
    // One that was refused is not asked for until it has been asked for again.
    if (request === undefined || request.retry !== undefined) return;
    if (type === DATA) this.#take(/** @type {number} */ (piece), payload.subarray(decoded.end));
    else if (type === REJECT) this.#refused(/** @type {number} */ (piece), request);
  }

  /**
   * @param {number} piece one that is asked for
   * @param {Buffer} data
   */
  #take(piece, data) {
    const isLast = piece === this.#pieceCount - 1;
    if (data.length !== (isLast ? this.#size - piece * PIECE_LENGTH : PIECE_LENGTH)) return;
    this.#held.keep(piece, data);
    // Making room for it drops the pieces of another peer, and what follows from that can end this
    // download, whose new piece is then kept by nothing that would give it up.
    if (this.#ended) {
      this.#held.release();
      return;
    }
    this.#open.delete(piece);
    this.#received += 1;
    this.#receivedBytes += data.length;
    this.#progress();
    if (this.#received === this.#pieceCount) {
      this.#onComplete(this.#held.join());
      return;
    }
    this.#onPiece(this.#receivedBytes);
    // Being told can end the download.
    if (!this.#ended) this.#askForMore();
  }

  /**
   * @param {number} piece
   * @param {Request} request
   */
  #refused(piece, request) {
    request.refusals += 1;
    if (request.refusals === MAX_REFUSALS) {
      this.#onFailure(new Error(`the peer refused piece ${piece} of the metadata ${MAX_REFUSALS} times`));
      return;
    }
    request.retry = setTimeout(() => {
      request.retry = undefined;
      this.#ask(piece);
    }, RETRY_REFUSED_MS);
  }
}
