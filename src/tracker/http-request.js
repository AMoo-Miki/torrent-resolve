/**
 * One request of an HTTP announce, and the reading of its reply. `fetch` looks names up itself, so
 * that the address it connects to need not be the one looked up before. `node:http` asks us.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { pipeline, Transform } from 'node:stream';
import { pipeline as finishPipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { trackerText } from './tracker-text.js';

// Ports of other protocols, which a URL must not make this program speak to. Copied from the
// "bad port" table of https://fetch.spec.whatwg.org/#port-blocking
const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const MAX_ENCODINGS = 5;
// What packed bytes may take beyond the limit on the unpacked ones. Data that does not compress grows
// a little when it is packed.
const PACKING_OVERHEAD_BYTES = 64 * 1024;
// Every piece of a body costs far more than its bytes: 2 MB sent one byte at a time took 1 GB of memory.
const MAX_PIECES = 20_000;

/**
 * What looking up a host's name gave: its addresses, or why there are none.
 * @typedef {{answer?: import('./names.js').Answer, error?: Error}} Found
 */

export class ReplyTooLargeError extends Error {}

/**
 * Sends a GET through an agent of its own, so that no other request of the program has a say in
 * which address is connected to.
 * @param {URL} url
 * @param {{found: Found, userAgent?: string, signal: AbortSignal}} opts `found` is for the URL's host
 * @returns {Promise<http.IncomingMessage>} as soon as the headers of the reply are there
 */
export function get(url, { found, userAgent, signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    refuseUrl(url);
    const transport = url.protocol === 'https:' ? https : http;
    const { agent, socket } = ownAgent(transport, answerWith(url.hostname, found));
    const options = {
      agent,
      headers: {
        accept: '*/*',
        'accept-encoding': 'gzip, deflate',
        // Some trackers take a blank User-Agent for a bot.
        'user-agent': trimHeader(userAgent) || 'node',
        connection: 'close',
      },
      // To try the next address when one does not connect. The types of Node 22 do not name it.
      autoSelectFamily: true,
    };
    const request = transport.request(url, options);
    // `http.request` takes a signal too, but while a proxy has not yet made a tunnel, the request
    // then says nothing and the socket to the proxy stays open.
    const onAbort = () => {
      reject(signal.reason);
      request.destroy();
      socket()?.destroy();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const stopListening = () => signal.removeEventListener('abort', onAbort);

    request.on('response', (response) => {
      stopListening();
      // It may be destroyed unread, and an error that comes then must have somewhere to go.
      response.on('error', () => {});
      resolve(response);
    });
    // These stay on: an error can also come after the reply.
    request.on('error', (error) => {
      stopListening();
      reject(error);
    });
    request.on('close', () => {
      stopListening();
      reject(new Error('the connection closed without a reply'));
    });
    request.end();
  });
}

/**
 * An agent for one request, with the options of the shared one, so that the program's proxy settings
 * and the certificates it trusts apply. Their time limit does not: it is 5 seconds unless the program
 * sets another, and would end a request through a slow proxy long before ours.
 * @param {typeof http | typeof https} transport
 * @param {import('node:net').LookupFunction} lookup
 * @returns {{agent: http.Agent, socket: () => import('node:net').Socket|undefined}} `socket` gives the
 *   one the agent has opened, also before the request has it
 */
function ownAgent(transport, lookup) {
  // The types do not name an agent's options.
  const { options } = /** @type {any} */ (transport.globalAgent);
  const agent = /** @type {any} */ (new transport.Agent({ ...options, keepAlive: false, timeout: 0, lookup }));
  /** @type {import('node:net').Socket|undefined} */
  let opened;
  const connect = agent.createConnection;
  agent.createConnection = (/** @type {any[]} */ ...args) => {
    opened = connect.apply(agent, args);
    return opened;
  };
  return { agent, socket: () => opened };
}

/** @param {URL} url */
function refuseUrl(url) {
  if (url.username || url.password) throw new Error('the URL holds a user name or password');
  if (url.port && BAD_PORTS.has(Number(url.port))) throw new Error(`bad port: ${url.port}`);
}

/**
 * Takes the blanks and line ends off both ends, as `fetch` does.
 * @param {string|undefined} value
 */
function trimHeader(value) {
  return String(value ?? '').replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
}

/**
 * Answers for the host with the addresses already found. Any other name can only be a proxy's.
 * @param {string} hostname as in a URL
 * @param {Found} found
 * @returns {import('node:net').LookupFunction}
 */
function answerWith(hostname, { answer, error }) {
  const own = hostname.replace(/^\[|\]$/g, '');
  return (name, options, callback) => {
    if (name !== own) {
      dns.lookup(name, options, callback);
      return;
    }
    // Never before the lookup has returned, which whoever asked does not expect.
    process.nextTick(() => {
      if (!answer) {
        callback(/** @type {Error} */ (error), '');
        return;
      }
      // The program can have set a family for all its requests.
      const family = Number(String(options.family ?? 0).replace('IPv', ''));
      const fitting = answer.all.filter((entry) => entry.family === family);
      if (options.all) {
        callback(
          null,
          (fitting.length > 0 ? fitting : answer.all).map((entry) => ({ ...entry })),
        );
      } else {
        const one = fitting[0] ?? answer;
        callback(null, one.address, one.family);
      }
    });
  };
}

/**
 * Reads and unpacks the body of a reply, and stops as soon as it is too large.
 * @param {http.IncomingMessage} response
 * @param {{limit: number, signal: AbortSignal}} opts `limit` is on the unpacked bytes
 * @returns {Promise<Buffer>}
 */
export async function readBody(response, { limit, signal }) {
  const unpackers = unpackersFor(response.headers['content-encoding']);
  const packedLimit = limit + PACKING_OVERHEAD_BYTES;
  /** @type {any[]} */
  const stages = [response, atMost(unpackers.length > 0 ? packedLimit : limit, MAX_PIECES)];
  for (const [i, unpacker] of unpackers.entries()) {
    // Every layer is limited, or one could grow without end while the next gives nothing.
    stages.push(unpacker(), atMost(i < unpackers.length - 1 ? packedLimit : limit));
  }
  /** @type {Buffer[]} */
  const chunks = [];
  stages.push(async (/** @type {AsyncIterable<Buffer>} */ source) => {
    for await (const chunk of source) chunks.push(chunk);
  });
  await finishPipeline(stages, { signal });
  return Buffer.concat(chunks);
}

/** @type {Map<string, () => any>} */
const UNPACKERS = new Map(
  /** @type {Array<[string, () => any]>} */ ([
    ['gzip', () => zlib.createGunzip()],
    ['x-gzip', () => zlib.createGunzip()],
    ['deflate', () => inflate],
  ]),
);

/**
 * @param {string|undefined} header `content-encoding`, which names the encodings as they were applied
 * @returns {Array<() => any>} what unpacks them, the last applied first
 */
function unpackersFor(header = '') {
  const names = header
    .split(',')
    .map((name) => name.trim().toLowerCase())
    // "identity" says that nothing was done to the body.
    .filter((name) => name !== '' && name !== 'identity');
  if (names.length > MAX_ENCODINGS) throw new Error(`more than ${MAX_ENCODINGS} content encodings`);
  return names.reverse().map((name) => {
    const unpacker = UNPACKERS.get(name);
    if (!unpacker) throw new Error(`unsupported content encoding: ${trackerText(Buffer.from(name, 'latin1'))}`);
    return unpacker;
  });
}

/**
 * "deflate" means with a zlib header, but some servers send it without one.
 * @param {AsyncIterable<Buffer>} source
 */
async function* inflate(source) {
  const rest = source[Symbol.asyncIterator]();
  const first = await rest.next();
  // A zlib header says deflate in the low half of its first byte.
  const zlibHeader = !first.done && (first.value[0] & 0x0f) === 0x08;
  const inflater = zlibHeader ? zlib.createInflate() : zlib.createInflateRaw();
  async function* whole() {
    if (!first.done) yield first.value;
    yield* { [Symbol.asyncIterator]: () => rest };
  }
  // What goes wrong reaches the reader of the inflater.
  pipeline(whole(), inflater, () => {});
  yield* inflater;
}

/**
 * @param {number} limit
 * @param {number} [maxPieces]
 * @returns {Transform} passes bytes on until there are more than `limit`, or in too many pieces
 */
function atMost(limit, maxPieces = Number.POSITIVE_INFINITY) {
  let total = 0;
  let pieces = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      total += chunk.length;
      pieces += 1;
      if (total > limit) done(new ReplyTooLargeError());
      else if (pieces > maxPieces) done(new Error('the reply comes in too many pieces'));
      else done(null, chunk);
    },
  });
}
