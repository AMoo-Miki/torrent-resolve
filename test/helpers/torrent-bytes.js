/**
 * Writes bencode by hand, so that a test can say exactly which bytes a torrent has: keys stay in the
 * order given and may repeat, and `raw` puts any text where a value goes.
 */
import { createHash } from 'node:crypto';

/** @param {string|Uint8Array} text bytes that stand for a value, right or wrong */
export const raw = (text) => ({ raw: Buffer.from(text) });

/** A dictionary as a list of pairs, for repeated keys and names such as __proto__. @param {Array<[string, any]>} list */
export const pairs = (list) => ({ pairs: list });

/** @param {any} value an integer, a string, bytes, a list, `raw`, `pairs` or a plain object @returns {Buffer} */
export function encode(value) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  const write = (/** @type {any} */ item) => {
    if (typeof item === 'number') chunks.push(Buffer.from(`i${BigInt(item)}e`));
    else if (typeof item === 'string' || item instanceof Uint8Array) {
      const bytes = Buffer.from(item);
      chunks.push(Buffer.from(`${bytes.length}:`), bytes);
    } else if (item.raw) chunks.push(item.raw);
    else if (Array.isArray(item)) {
      chunks.push(Buffer.from('l'));
      for (const entry of item) write(entry);
      chunks.push(Buffer.from('e'));
    } else {
      chunks.push(Buffer.from('d'));
      for (const [key, entry] of item.pairs ?? Object.entries(item)) {
        if (entry === undefined) continue;
        write(key);
        write(entry);
      }
      chunks.push(Buffer.from('e'));
    }
  };
  write(value);
  return Buffer.concat(chunks);
}

/** @param {Uint8Array} bytes */
export const sha1 = (bytes) => createHash('sha1').update(bytes).digest('hex');
