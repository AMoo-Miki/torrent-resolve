// Enough to say what is wrong, and too little for a tracker to fill a log or the memory with.
const MAX_TEXT_BYTES = 1024;

/**
 * The text of a message a tracker sent, for use in an error.
 * @param {Uint8Array} bytes
 * @returns {string} the first 1,024 bytes, read as UTF-8
 */
export function trackerText(bytes) {
  return Buffer.from(bytes.subarray(0, MAX_TEXT_BYTES)).toString('utf8');
}
