/**
 * The pieces of metadata that have arrived and are not verified yet. A peer decides how much it
 * sends and when it stops, so the total is limited over the whole program.
 */

const MAX_HELD_BYTES = 64 * 1024 * 1024;

let heldBytes = 0;
/** @type {Set<HeldPieces>} those holding pieces, the longest without a new one first */
const holders = new Set();

/** The pieces one attempt holds. */
export class HeldPieces {
  /** @type {Uint8Array[]} */
  #pieces = [];
  #bytes = 0;
  /** @type {() => void} */
  #onEvicted;

  /** @param {() => void} onEvicted - called when these pieces were dropped to make room for others */
  constructor(onEvicted) {
    this.#onEvicted = onEvicted;
  }

  /**
   * Keeps a copy of a piece. If that would pass the limit, others are dropped first, starting with
   * the one that has gone longest without a new piece.
   * @param {number} index
   * @param {Uint8Array} piece
   */
  keep(index, piece) {
    for (const other of holders) {
      if (heldBytes + piece.length <= MAX_HELD_BYTES) break;
      if (other === this) continue;
      other.release();
      other.#onEvicted();
    }
    // Not from Node's shared pool, where one small piece would keep a whole slab alive.
    const copy = Buffer.allocUnsafeSlow(piece.length);
    copy.set(piece);
    this.#pieces[index] = copy;
    this.#bytes += copy.length;
    heldBytes += copy.length;
    holders.delete(this);
    holders.add(this);
  }

  /** @returns {Buffer} all the pieces as one, once every one of them is there */
  join() {
    return Buffer.concat(this.#pieces);
  }

  /** Gives back what is held. */
  release() {
    heldBytes -= this.#bytes;
    this.#bytes = 0;
    this.#pieces = [];
    holders.delete(this);
  }
}

/** @returns {number} for tests, so that they can see that ended attempts leave nothing behind */
export function countHeldBytes() {
  return heldBytes;
}
