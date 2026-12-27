import net from 'node:net';
import { findKeys, isList, items, readBytes, readInteger, scan } from '../bencode.js';
import { ipv6Groups } from '../connections.js';
import { TorrentResolveError } from '../errors.js';
import { percentEncodeBytes } from './url-encode.js';
import { decodeCompactPeers4, decodeCompactPeers6, MAX_PEERS_PER_REPLY, startOfRun } from './compact-peers.js';
import { trackerText } from './tracker-text.js';
import { lookUpTrackerHost, SlowLookupError } from './names.js';
import { readRetryAfter, readRetryIn } from './retry-hints.js';

const REQUEST_TIMEOUT_MS = 15_000;
// As many as `fetch` itself follows.
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// A tracker response is a small bencoded dict; nothing legitimate approaches this. Caps the
// amount of untrusted data buffered into memory from a server we don't control.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// BEP 15's sentinel for "total torrent size unknown", sent as decimal text over HTTP for the
// same reason as the UDP path — this library never downloads pieces, so `left` never has a real
// value to report.
const LEFT_UNKNOWN_DECIMAL = '18446744073709551615';

// The longest way to write an IP address: IPv6 ending in a dotted IPv4 address.
const MAX_ADDRESS_BYTES = 45;

/**
 * @typedef {Object} HttpAnnounceOpts
 * @property {Buffer} infoHash - 20 raw bytes
 * @property {Buffer} peerId - 20 raw bytes
 * @property {number} port
 * @property {string} [userAgent]
 * @property {AbortSignal} [signal]
 * @property {(warning: Error) => void} [onWarning] - called (without failing the announce) if
 *   the tracker sends a non-fatal `warning message` alongside a still-usable peer list
 * @property {object} [owner] - stands for one torrent lookup, for its share of the name lookups
 * @property {boolean} [first] - to have the name looked up ahead of those that are not
 * @property {import('./names.js').TrackerNames} [names] - test-only: looks the name up
 */

/**
 * Announces to a single HTTP/HTTPS tracker (BEP 3). A `failure reason` in the response is a
 * hard error for this tracker (rejects); a `warning message` is reported via `opts.onWarning`
 * but the returned peers are still valid.
 * @param {string} announceUrl
 * @param {HttpAnnounceOpts} opts
 * @returns {Promise<{ peers: Array<{host: string, port: number}>, interval: number|null }>}
 */
export async function announceHttp(announceUrl, opts) {
  const requestUrl = buildRequestUrl(announceUrl, opts);
  await awaitHostName(requestUrl, opts);

  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await fetchFollowing(requestUrl, { ...opts, signal });
  } catch (cause) {
    throw new TorrentResolveError(`Failed to reach HTTP tracker ${announceUrl}`, { cause });
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    const error = new TorrentResolveError(`HTTP tracker ${announceUrl} responded with HTTP ${response.status}`);
    throw Object.assign(error, { retryAfterMs: readRetryAfter(response.headers.get('retry-after')) });
  }

  const body = await readBodyWithCap(response, announceUrl);

  try {
    scan(body);
  } catch (cause) {
    throw new TorrentResolveError(`Failed to decode response from HTTP tracker ${announceUrl}`, { cause });
  }
  const found = findKeys(body, 0, [
    'failure reason',
    'retry in',
    'warning message',
    'interval',
    'min interval',
    'peers',
    'peers6',
  ]);
  if (!found) {
    throw new TorrentResolveError(`HTTP tracker ${announceUrl} did not respond with a bencoded dictionary`);
  }

  const failure = readStringAt(body, found['failure reason']);
  if (failure) {
    const error = new TorrentResolveError(`HTTP tracker ${announceUrl} reported a failure: ${trackerText(failure)}`);
    throw Object.assign(error, { retryAfterMs: readRetryIn(body, found['retry in']) });
  }

  const warning = readStringAt(body, found['warning message']);
  if (warning) {
    opts.onWarning?.(
      new TorrentResolveError(`HTTP tracker ${announceUrl} reported a warning: ${trackerText(warning)}`),
    );
  }

  const intervalAt = found.interval ?? found['min interval'];
  const rawInterval = intervalAt === undefined ? null : readInteger(body, intervalAt);
  const interval = rawInterval !== null && rawInterval > 0 ? rawInterval : null;

  const peers = shareBetweenFamilies(
    readPeers(body, found.peers, decodeCompactPeers4),
    readPeers(body, found.peers6, decodeCompactPeers6),
  );

  return { peers, interval };
}

/**
 * Follows redirects as `fetch` does, except that it looks each new host's name up first. Otherwise a
 * tracker could send any number of announces on to names that never answer.
 * @param {string} requestUrl
 * @param {HttpAnnounceOpts} opts
 * @returns {Promise<Response>}
 */
async function fetchFollowing(requestUrl, opts) {
  let url = requestUrl;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(url, {
      signal: opts.signal,
      redirect: 'manual',
      // An empty User-Agent header is worse than none at all — some trackers treat a blank
      // value as a bot signal, whereas an absent header just falls back to fetch's own default.
      headers: opts.userAgent ? { 'user-agent': opts.userAgent } : undefined,
    });
    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;

    await response.body?.cancel().catch(() => {});
    if (redirects === MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
    // Headers arrive with one character for each byte.
    const next = new URL(Buffer.from(location, 'latin1').toString('utf8'), url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new Error(`redirected to an unsupported protocol: ${next.protocol}`);
    }
    url = next.href;
    await awaitHostName(url, opts);
  }
}

/**
 * `fetch` looks names up itself, on the same thread pool, and offers no way to change that. Looking
 * the name up first means it is rationed and waited for only so long, and the operating system then
 * usually has the answer ready for `fetch`. A lookup that fails quickly does not stop the announce:
 * `fetch` may go through a proxy, which looks names up on a machine that can. One that is slow does,
 * because `fetch` would hold another thread for as long.
 * @param {string} requestUrl
 * @param {HttpAnnounceOpts} opts
 */
async function awaitHostName(requestUrl, opts) {
  if (!URL.canParse(requestUrl)) return; // `fetch` says what is wrong with it
  try {
    await lookUpTrackerHost(new URL(requestUrl).hostname, opts);
  } catch (error) {
    if (opts.signal?.aborted || error instanceof SlowLookupError) throw error;
  }
}

/**
 * @param {string} announceUrl
 * @param {HttpAnnounceOpts} opts
 * @returns {string}
 */
function buildRequestUrl(announceUrl, opts) {
  if (opts.infoHash.length !== 20) throw new Error(`infoHash must be 20 raw bytes, got ${opts.infoHash.length}`);
  if (opts.peerId.length !== 20) throw new Error(`peerId must be 20 raw bytes, got ${opts.peerId.length}`);

  const params = [
    `info_hash=${percentEncodeBytes(opts.infoHash)}`,
    `peer_id=${percentEncodeBytes(opts.peerId)}`,
    `port=${opts.port}`,
    'uploaded=0',
    'downloaded=0',
    `left=${LEFT_UNKNOWN_DECIMAL}`,
    'compact=1',
    'numwant=50',
    'event=started', // the only announce this library ever makes per attempt
  ].join('&');

  // What follows a "#" is never sent, and a space at the end would become part of the path.
  const base = announceUrl.trim().replace(/#.*/s, '');
  return base + (base.includes('?') ? '&' : '?') + params;
}

/**
 * @param {Response} response
 * @param {string} announceUrl
 * @returns {Promise<Uint8Array>}
 */
async function readBodyWithCap(response, announceUrl) {
  if (!response.body) {
    throw new TorrentResolveError(`HTTP tracker ${announceUrl} sent an empty response body`);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel(`exceeded ${MAX_RESPONSE_BYTES} byte cap`).catch(() => {});
        throw new TorrentResolveError(
          `Refusing to read response from HTTP tracker ${announceUrl}: exceeded ${MAX_RESPONSE_BYTES} byte cap`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * @param {Uint8Array} body
 * @param {number|undefined} at where the value starts, if the reply has it
 * @returns {Uint8Array|null} null if there is no string of bytes there
 */
function readStringAt(body, at) {
  return at === undefined ? null : readBytes(body, at);
}

/**
 * Reads `peers` or `peers6`, in either of its forms. Anything else names no peers.
 * @param {Uint8Array} body
 * @param {number|undefined} at
 * @param {(compact: Uint8Array) => Array<{host: string, port: number}>} decodeCompact
 */
function readPeers(body, at, decodeCompact) {
  if (at === undefined) return [];
  const compact = readBytes(body, at);
  if (compact) return decodeCompact(compact);
  return isList(body, at) ? readListedPeers(body, at) : [];
}

/**
 * Takes the usable entries of a list of peers, up to `MAX_PEERS_PER_REPLY`. In a longer list the
 * search for them starts part of the way in, and goes on from the first entry after the last.
 * @param {Uint8Array} body checked bencode
 * @param {number} at where the list starts
 * @param {import('./compact-peers.js').ChooseStart} [chooseStart]
 * @returns {Array<{host: string, port: number}>}
 */
export function readListedPeers(body, at, chooseStart) {
  const entries = Array.from(items(body, at));
  const start = startOfRun(entries.length, chooseStart);
  const peers = [];
  for (let n = 0; n < entries.length && peers.length < MAX_PEERS_PER_REPLY; n += 1) {
    const peer = readListedPeer(body, entries[(start + n) % entries.length]);
    if (peer) peers.push(peer);
  }
  return peers;
}

/**
 * A host name is refused: connections are counted per address, which a name would get around.
 * @param {Uint8Array} body
 * @param {number} at
 * @returns {{host: string, port: number}|null} null unless this is a dictionary with an IP address
 *   and a port that can be connected to
 */
function readListedPeer(body, at) {
  const found = findKeys(body, at, ['ip', 'port']);
  if (found?.ip === undefined || found.port === undefined) return null;

  const address = readBytes(body, found.ip);
  const port = readInteger(body, found.port);
  if (!address || address.length > MAX_ADDRESS_BYTES || port === null || port < 1 || port > 0xffff) return null;

  // One character for each byte, so that no other bytes can read as an address.
  const host = Buffer.from(address).toString('latin1');
  // A zone names one of this machine's own interfaces, which no tracker can know.
  const family = net.isIP(host);
  if (family === 0 || host.includes('%')) return null;
  // Written as in a compact list, so that one peer is not taken for two.
  if (family === 4) return { host, port };
  const groups = ipv6Groups(host).map((group) => group.toString(16));
  return { host: groups.join(':'), port };
}

/**
 * Each family is sure of half of what is taken from a reply, and may use what the other leaves.
 * @param {Array<{host: string, port: number}>} peers4
 * @param {Array<{host: string, port: number}>} peers6
 */
function shareBetweenFamilies(peers4, peers6) {
  const room4 = Math.max(MAX_PEERS_PER_REPLY / 2, MAX_PEERS_PER_REPLY - peers6.length);
  return [...peers4.slice(0, room4), ...peers6].slice(0, MAX_PEERS_PER_REPLY);
}
