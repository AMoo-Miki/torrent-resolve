import net from 'node:net';
import { findKeys, isList, items, readBytes, readInteger, scan } from '../bencode.js';
import { writtenAddress } from '../connections.js';
import { TorrentResolveError } from '../errors.js';
import { isRedirect, redirectTarget } from '../redirects.js';
import { percentEncodeBytes } from './url-encode.js';
import { decodeCompactPeers4, decodeCompactPeers6, startOfRun } from './compact-peers.js';
import { maxPeersPerReply, peersToAskFor } from '../peer-limits.js';
import { resolvesPeerNames } from '../peer-name-setting.js';
import { trackerText } from './tracker-text.js';
import { lookUpTrackerHost, SlowLookupError } from './names.js';
import { allowedAddresses } from './allowed-addresses.js';
import { get, readBody, ReplyTooLargeError } from './http-request.js';
import { readRetryAfter, readRetryIn } from './retry-hints.js';

const REQUEST_TIMEOUT_MS = 15_000;

// A tracker response is a small bencoded dict; nothing legitimate approaches this. Caps the
// amount of untrusted data buffered into memory from a server we don't control.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// BEP 15's sentinel for "total torrent size unknown", sent as decimal text over HTTP for the
// same reason as the UDP path — this library never downloads pieces, so `left` never has a real
// value to report.
const LEFT_UNKNOWN_DECIMAL = '18446744073709551615';

// The longest a host name can be, without the dot that may end it.
const MAX_NAME_BYTES = 253;
// Labels of letters, digits, "-" and "_", with dots between them.
const HOST_NAME = /^[a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63})*$/i;

/** @typedef {{host: string, port: number} | {name: string, port: number}} ListedPeer */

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
 * @property {boolean} [byCaller] - that the caller named this tracker, so that it may be at a private
 *   address or the machine's own
 * @property {import('./names.js').TrackerNames} [names] - test-only: looks the name up
 */

/**
 * Announces to a single HTTP/HTTPS tracker (BEP 3). A `failure reason` in the response is a
 * hard error for this tracker (rejects); a `warning message` is reported via `opts.onWarning`
 * but the returned peers are still valid.
 * @param {string} announceUrl
 * @param {HttpAnnounceOpts} opts
 * @returns {Promise<{ peers: ListedPeer[], interval: number|null, local: boolean }>}
 *   `local` says that every redirect stayed on the URL's host, and that the built-in rules refuse all
 *   the addresses that the last request was given
 */
export async function announceHttp(announceUrl, opts) {
  const requestUrl = buildRequestUrl(announceUrl, opts);
  const host = await findHost(requestUrl, opts);

  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const { body, local } = await askTracker(announceUrl, requestUrl, host, { ...opts, signal });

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

  return { peers, interval, local };
}

/**
 * @param {string} announceUrl
 * @param {string} requestUrl
 * @param {Host} host the addresses of the tracker's name
 * @param {HttpAnnounceOpts & {signal: AbortSignal}} opts
 * @returns {Promise<{body: Uint8Array, local: boolean}>} the body of a reply with status 200
 */
async function askTracker(announceUrl, requestUrl, host, opts) {
  let response;
  let local;
  try {
    ({ response, local } = await getFollowing(requestUrl, host, opts));
  } catch (cause) {
    const why = opts.signal.aborted ? opts.signal.reason : cause;
    throw new TorrentResolveError(`Failed to reach HTTP tracker ${announceUrl}`, { cause: why });
  }

  try {
    if (response.statusCode !== 200) {
      const error = new TorrentResolveError(`HTTP tracker ${announceUrl} responded with HTTP ${response.statusCode}`);
      throw Object.assign(error, { retryAfterMs: readRetryAfter(response.headers['retry-after'] ?? null) });
    }
    return { body: await readReply(response, announceUrl, opts.signal), local };
  } finally {
    response.destroy();
  }
}

/**
 * @param {import('node:http').IncomingMessage} response
 * @param {string} announceUrl
 * @param {AbortSignal} signal
 */
async function readReply(response, announceUrl, signal) {
  try {
    return await readBody(response, { limit: MAX_RESPONSE_BYTES, signal });
  } catch (cause) {
    if (cause instanceof ReplyTooLargeError) {
      throw new TorrentResolveError(
        `Refusing to read response from HTTP tracker ${announceUrl}: exceeded ${MAX_RESPONSE_BYTES} byte cap`,
      );
    }
    const why = signal.aborted ? signal.reason : cause;
    throw new TorrentResolveError(`Failed to read the response from HTTP tracker ${announceUrl}`, { cause: why });
  }
}

/**
 * Follows redirects as `fetch` does, looking each new host's name up first. A redirect to another host
 * is the tracker's word and not the caller's, and so is every one after it, also back again. While
 * they stay on the host, what was found for it first holds: whoever runs the tracker may change what
 * its name stands for, and so choose what is asked of a device in the caller's network.
 * @param {string} requestUrl
 * @param {Host} first
 * @param {HttpAnnounceOpts & {signal: AbortSignal}} opts
 * @returns {Promise<{response: import('node:http').IncomingMessage, local: boolean}>} the first reply
 *   that is not a redirect
 */
async function getFollowing(requestUrl, first, opts) {
  let url = new URL(requestUrl);
  const { hostname } = url;
  let host = first;
  let stayed = true;
  for (let redirects = 0; ; redirects += 1) {
    const response = await get(url, { found: host.found, userAgent: opts.userAgent, signal: opts.signal });
    const { location } = response.headers;
    if (!isRedirect(response.statusCode, location)) return { response, local: stayed && host.local };

    response.destroy();
    url = redirectTarget(location, url, redirects);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`redirected to an unsupported protocol: ${url.protocol}`);
    }
    stayed &&= url.hostname === hostname;
    host = stayed ? askRulesAgain(hostname, host) : await findHost(url.href, { ...opts, byCaller: false });
  }
}

/**
 * The rules may have been set since the host was found.
 * @param {string} hostname
 * @param {Host} host
 * @returns {Host} with those of its addresses that are still allowed
 */
function askRulesAgain(hostname, { found, local }) {
  if (!found.answer) return { found, local };
  return { found: { answer: allowedAddresses(hostname, found.answer, local).answer }, local };
}

/**
 * What a request to a host may connect to, and whether the built-in rules refuse all of that.
 * @typedef {{found: import('./http-request.js').Found, local: boolean}} Host
 */

/**
 * Looks the name up before the request, so that the lookup is rationed and waited for only so long,
 * and the request connects to what was found, less what may not be connected to. A lookup that fails
 * quickly does not stop the caller's announce: it may go through a proxy, which looks names up on a
 * machine that can. A stranger's does, since the proxy could know the name as one of its own network.
 * One that is slow stops either.
 * @param {string} requestUrl
 * @param {HttpAnnounceOpts} opts
 * @returns {Promise<Host>}
 */
async function findHost(requestUrl, opts) {
  // The request says what is wrong with such a URL.
  if (!URL.canParse(requestUrl)) return { found: {}, local: false };
  const { hostname } = new URL(requestUrl);
  const byCaller = opts.byCaller === true;
  let looked;
  try {
    looked = await lookUpTrackerHost(hostname, opts);
  } catch (error) {
    if (opts.signal?.aborted || error instanceof SlowLookupError || !byCaller) throw error;
    return { found: { error: /** @type {Error} */ (error) }, local: false };
  }
  const { answer, local } = allowedAddresses(hostname, looked, byCaller);
  return { found: { answer }, local };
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
    `numwant=${peersToAskFor()}`,
    'event=started', // the only announce this library ever makes per attempt
  ].join('&');

  // What follows a "#" is never sent, and a space at the end would become part of the path.
  const base = announceUrl.trim().replace(/#.*/s, '');
  return base + (base.includes('?') ? '&' : '?') + params;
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
 * @returns {ListedPeer[]}
 */
function readPeers(body, at, decodeCompact) {
  if (at === undefined) return [];
  const compact = readBytes(body, at);
  if (compact) return decodeCompact(compact);
  return isList(body, at) ? readListedPeers(body, at) : [];
}

/**
 * Takes the usable entries of a list of peers, up to `maxPeersPerReply()`. In a longer list the
 * search for them starts part of the way in, and goes on from the first entry after the last.
 * @param {Uint8Array} body checked bencode
 * @param {number} at where the list starts
 * @param {import('./compact-peers.js').ChooseStart} [chooseStart]
 * @returns {ListedPeer[]}
 */
export function readListedPeers(body, at, chooseStart) {
  const entries = Array.from(items(body, at));
  const start = startOfRun(entries.length, chooseStart);
  const most = maxPeersPerReply();
  const peers = [];
  for (let n = 0; n < entries.length && peers.length < most; n += 1) {
    const peer = readListedPeer(body, entries[(start + n) % entries.length]);
    if (peer) peers.push(peer);
  }
  return peers;
}

/**
 * @param {Uint8Array} body
 * @param {number} at
 * @returns {ListedPeer|null} null unless this is a dictionary with a port that can be connected to and
 *   an IP address, or, with `resolvePeerNames` on, a host name
 */
function readListedPeer(body, at) {
  const found = findKeys(body, at, ['ip', 'port']);
  if (found?.ip === undefined || found.port === undefined) return null;

  const address = readBytes(body, found.ip);
  const port = readInteger(body, found.port);
  // One more than a name's bytes, for the dot that may end it.
  if (!address || address.length > MAX_NAME_BYTES + 1 || port === null || port < 1 || port > 0xffff) return null;

  // One character for each byte, so that no other bytes can read as an address or a name.
  const host = Buffer.from(address).toString('latin1');
  if (net.isIP(host) === 0) return resolvesPeerNames() ? readName(host, port) : null;
  // A zone names one of this machine's own interfaces, which no tracker can know.
  return host.includes('%') ? null : { host: writtenAddress(host), port };
}

/**
 * @param {string} text
 * @param {number} port
 * @returns {{name: string, port: number}|null} null unless it is a host name
 */
function readName(text, port) {
  const name = text.endsWith('.') ? text.slice(0, -1) : text;
  if (name.length > MAX_NAME_BYTES || !HOST_NAME.test(name)) return null;
  return { name: name.toLowerCase(), port };
}

/**
 * Each family is sure of half of what is taken from a reply, and may use what the other leaves.
 * @param {ListedPeer[]} peers4
 * @param {ListedPeer[]} peers6
 */
function shareBetweenFamilies(peers4, peers6) {
  const most = maxPeersPerReply();
  const room4 = Math.max(Math.ceil(most / 2), most - peers6.length);
  return [...peers4.slice(0, room4), ...peers6].slice(0, most);
}
