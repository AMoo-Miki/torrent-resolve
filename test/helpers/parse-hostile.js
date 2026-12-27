/**
 * Builds one large or damaged torrent, named by the argument, parses it, and prints what happened.
 * Run as its own process, with a memory limit and a timeout.
 */
import { parseTorrentBuffer } from '../../src/parse-torrent-buffer.js';
import { resolveTorrentFile } from '../../src/torrent-file.js';
import { cpuTime } from './cpu-time.js';
import { encode, raw } from './torrent-bytes.js';

const LIMIT = 16 * 1024 * 1024;

/** @param {Record<string, any>} info */
const torrent = (info) => encode({ info: { name: 'n', 'piece length': 1, pieces: 'x', ...info } });

/** @param {number} count @param {string} part @returns a list of `count` equal strings */
const repeated = (count, part) => raw(`l${`${part.length}:${part}`.repeat(count)}e`);

const file = (/** @type {any} */ path) => ({ length: 0, path });

/** @type {Record<string, () => Uint8Array>} */
const cases = {
  // One file with no path: the name and one more for it.
  nameAtLimit: () => torrent({ name: 'a'.repeat(LIMIT - 1), length: 0 }),
  nameOverLimit: () => torrent({ name: 'a'.repeat(LIMIT), length: 0 }),
  // Sixteen files of 1 MiB each: an empty name and one more for it, then one part and one more.
  pathsAtLimit: () => torrent({ name: '', files: Array(16).fill(file(['a'.repeat(1024 * 1024 - 2)])) }),
  pathsOverLimit: () =>
    torrent({
      name: '',
      files: [...Array(15).fill(file(['a'.repeat(1024 * 1024 - 2)])), file(['a'.repeat(1024 * 1024 - 1)])],
    }),
  emptyPartsAtLimit: () => torrent({ name: '', files: [file(repeated(LIMIT - 1, ''))] }),
  emptyPartsOverLimit: () => torrent({ name: '', files: [file(repeated(LIMIT, ''))] }),
  longNameManyFiles: () => torrent({ name: 'a'.repeat(1_000_000), files: Array(5000).fill(file(['b'])) }),
  millionParts: () => torrent({ files: [file(repeated(1_000_000, 'abcdefghijklmnop'))] }),
  millionShortParts: () => torrent({ files: [file(repeated(1_000_000, 'a'))] }),
  manyDotDot: () =>
    torrent({
      files: [file(raw(`l${1024 * 1024}:${'a'.repeat(1024 * 1024)}${'1:b2:..'.repeat(100_000)}e`))],
    }),
  bothPathForms: () =>
    torrent({
      files: Array.from({ length: 100_000 }, (_, i) => ({ length: 1, path: ['old'], 'path.utf-8': [`f${i}`] })),
    }),
  onlySeparators: () => torrent({ files: [file(['/'.repeat(10_000_000)])] }),
  negativeLengthList: () => Buffer.from('l-3:'),
  negativeLengthDictionary: () => Buffer.from('d-3:'),
  negativeLengthInInfo: () => Buffer.from('d4:infod-3:'),
};

/** Torrents that are given to `resolveTorrentFile`, as a server's reply that the caller lets be large. */
const downloads = {
  // One more part than 16 MB holds, at 2 bytes each in the file.
  millionsOfEmptyParts: () => torrent({ name: '', files: [file(repeated(17_000_000, ''))] }),
  // 100 bytes of which none is UTF-8, repeated in front of 320,000 paths.
  longInvalidNameManyFiles: () =>
    torrent({ name: Buffer.alloc(1_000, 0xff), files: raw(`l${'d6:lengthi0e4:pathl1:bee'.repeat(320_000)}e`) }),
};

/** @param {Uint8Array} body */
async function download(body) {
  globalThis.fetch = async () => new Response(Buffer.from(body));
  try {
    const result = await resolveTorrentFile('https://example.com/a.torrent', { maxBytes: 64 * 1024 * 1024 });
    return { files: result.files.length };
  } catch (error) {
    const { name, cause } = /** @type {any} */ (error);
    return { error: name, message: cause?.message };
  }
}

if (process.argv[2] in downloads) {
  process.stdout.write(JSON.stringify(await download(downloads[process.argv[2]]())));
  process.exit(0);
}

const input = cases[process.argv[2]]();
let outcome;
const started = cpuTime();
try {
  const result = parseTorrentBuffer(input);
  const cpuMs = cpuTime() - started;
  const last = result.files.at(-1);
  outcome = { files: result.files.length, pathLength: result.files[0].path.length, last, cpuMs };
} catch (error) {
  const { name, message } = /** @type {Error} */ (error);
  outcome = { error: name, message };
}
process.stdout.write(JSON.stringify(outcome));
