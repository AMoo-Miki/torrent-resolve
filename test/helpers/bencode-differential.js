/**
 * Compares `scan` and `decodeSmall` with the `bencode` package on damaged input. Run as its own
 * process, with a memory limit and a timeout, because `bencode` can run away on such input.
 */
import assert from 'node:assert/strict';
import bencode from 'bencode';
import { decodeSmall, scan } from '../../src/bencode.js';
import { asBencodeKey, plain, randomTrees, SEED, seededRandom } from './bencode-trees.js';

// The position of the first string `bencode` read that breaks the rules for one: a length that is not
// plain digits, or bytes that are not all there. These are the only things it may accept and we may not.
/** @type {number|null} */
let firstLooseString = null;
const readString = bencode.decode.buffer;
bencode.decode.buffer = () => {
  const { data, position } = bencode.decode;
  const colon = data.indexOf(0x3a, position);
  const header = Buffer.from(data.subarray(position, Math.max(position, colon))).toString('latin1');
  if (colon !== -1 && !(/^\d+$/.test(header) && colon + 1 + Number(header) <= data.length)) {
    firstLooseString ??= position;
  }
  const result = readString();
  // A negative length can send it backwards for ever.
  if (bencode.decode.position <= position) throw new Error('bencode stopped advancing');
  return result;
};

/** @param {Uint8Array} input */
function theirs(input) {
  firstLooseString = null;
  try {
    return { value: bencode.decode(input), end: bencode.decode.position };
  } catch {
    return null;
  }
}

/** @param {Uint8Array} input */
function ours(input) {
  try {
    return { end: scan(input), error: null };
  } catch (error) {
    return { end: null, error: String(error) };
  }
}

const ALPHABET = Buffer.from('0123456789:ilde+-.');
const random = seededRandom(SEED + 1);
const tally = { cases: 0, bothAccept: 0, bothReject: 0, onlyBencode: 0 };

for (const tree of randomTrees(2000)) {
  const input = Buffer.from(bencode.encode(tree));
  for (let changes = 1 + random(3); changes > 0; changes -= 1) {
    input[random(input.length)] = random(2) ? random(256) : ALPHABET[random(ALPHABET.length)];
  }
  const message = `seed ${SEED}, case ${tally.cases}: ${input.toString('hex')}`;
  const mine = ours(input);
  const other = theirs(input);

  if (mine.end !== null) {
    assert.ok(other, `only scan accepts. ${message}`);
    assert.equal(mine.end, other.end, message);
    const { value, end } = decodeSmall(input, { maxDepth: 256, maxItems: Number.POSITIVE_INFINITY });
    assert.equal(end, mine.end, message);
    assert.deepStrictEqual(plain(value, asBencodeKey), plain(other.value), message);
    tally.bothAccept += 1;
  } else if (other) {
    // Both read alike up to the first loose string, so that is where we must have stopped.
    assert.notEqual(firstLooseString, null, `${mine.error}. ${message}`);
    assert.match(mine.error, new RegExp(`at position ${firstLooseString}:`), message);
    tally.onlyBencode += 1;
  } else {
    tally.bothReject += 1;
  }
  tally.cases += 1;
}

process.stdout.write(JSON.stringify(tally));
