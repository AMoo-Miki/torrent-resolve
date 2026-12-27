import { parseTorrentBuffer } from './parse-torrent-buffer.js';
import { assertHttpsUrl, assertValidSignal } from './validate.js';
import { TorrentResolveError } from './errors.js';
import { USER_AGENT } from './client-identity.js';
import { isRedirect, redirectTarget } from './redirects.js';
import { throwIfAborted, untilAborted, whenAborted } from './abort.js';

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024; // 4 MB — real-world .torrent files are near-always <1MB
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
// `AbortSignal.timeout` takes up to 2^32 - 1, but aborts after 1 ms if this is passed.
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const LONGEST_TAKEN_MS = 2 ** 32 - 1;

/**
 * @typedef {Object} TorrentFileInfo
 * @property {string} name
 * @property {string} infoHash - lowercase 40-char hex
 * @property {Date|null} created
 * @property {number} length - total size in bytes
 * @property {import('./parse-torrent-buffer.js').TorrentFile[]} files
 * @property {boolean} private - BEP 27 flag
 * @property {string[]} trackers - the .torrent's own announce list, as embedded (no
 *   enrichment/denylist applies on this path — that's a resolveMagnet/resolveInfoHash concept)
 */

/**
 * Downloads a .torrent file over HTTPS and parses it.
 * @param {string} httpsUrl
 * @param {Object} [opts]
 * @param {string} [opts.userAgent]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.fetchTimeoutMs]
 * @param {AbortSignal|null} [opts.signal] - cancels the call, which rejects with the signal's reason
 * @returns {Promise<TorrentFileInfo>}
 */
export async function resolveTorrentFile(httpsUrl, opts = {}) {
  const url = assertHttpsUrl(httpsUrl);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const userAgent = opts.userAgent ?? USER_AGENT;
  const signal = assertValidSignal(opts.signal);

  const buffer = await downloadWithSizeCap(url, {
    userAgent,
    maxBytes,
    timeoutMs: opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
    signal,
  });

  let parsed;
  try {
    parsed = parseTorrentBuffer(buffer);
  } catch (cause) {
    throw new TorrentResolveError(`Failed to parse .torrent file from ${url}`, { cause });
  }

  return {
    name: parsed.name,
    infoHash: parsed.infoHash,
    created: parsed.created,
    length: parsed.length,
    files: parsed.files,
    private: parsed.private,
    trackers: parsed.announce,
  };
}

/**
 * Downloads within a time limit, and stops when the caller's signal is aborted.
 * @param {URL} url
 * @param {{ userAgent: string, maxBytes: number, timeoutMs: number, signal: AbortSignal|null }} opts
 * @returns {Promise<Buffer>}
 */
async function downloadWithSizeCap(url, { userAgent, maxBytes, timeoutMs, signal }) {
  let timeout;
  try {
    // Refuses a bad limit, and its timer does not keep the program alive.
    const isTooLong = Number.isInteger(timeoutMs) && timeoutMs > LONGEST_TIMER_MS && timeoutMs <= LONGEST_TAKEN_MS;
    timeout = AbortSignal.timeout(isTooLong ? LONGEST_TIMER_MS : timeoutMs);
  } catch (cause) {
    throw new TorrentResolveError(`Failed to fetch ${url}`, { cause });
  }
  throwIfAborted(signal);

  // `fetch` takes no signal but a native one of its own realm, so it is given one that both abort.
  const controller = new AbortController();
  const timedOut = () => controller.abort(timeout.reason);
  timeout.addEventListener('abort', timedOut, { once: true });
  const stopListening = whenAborted(signal, () => controller.abort());
  try {
    // The reason is taken from the caller's signal: the error of `fetch` can be another.
    return await untilAborted(download(url, { userAgent, maxBytes, signal: controller.signal }), signal);
  } finally {
    stopListening();
    timeout.removeEventListener('abort', timedOut);
    // Closes the connection of a response that was refused with its body unread.
    controller.abort();
  }
}

/**
 * Follows redirects as `fetch` does, but only to `https:`. What is downloaded can't be checked against
 * anything, so whoever could change it on the way could pass off another torrent.
 * @param {URL} first
 * @param {{ userAgent: string, signal: AbortSignal }} opts
 * @returns {Promise<Response>} the first reply that is not a redirect
 */
async function fetchFollowing(first, { userAgent, signal }) {
  let url = first;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(url, { signal, headers: { 'User-Agent': userAgent }, redirect: 'manual' });
    const location = response.headers.get('location');
    if (!isRedirect(response.status, location)) return response;

    await response.body?.cancel().catch(() => {});
    url = redirectTarget(location, url, redirects);
    if (url.protocol !== 'https:') throw new Error(`redirected to ${url.protocol}, and only https: is followed`);
  }
}

/**
 * @param {URL} url
 * @param {{ userAgent: string, maxBytes: number, signal: AbortSignal }} opts
 * @returns {Promise<Buffer>}
 */
async function download(url, { userAgent, maxBytes, signal }) {
  let response;
  try {
    response = await fetchFollowing(url, { userAgent, signal });
  } catch (cause) {
    throw new TorrentResolveError(`Failed to fetch ${url}`, { cause });
  }

  if (!response.ok) {
    throw new TorrentResolveError(`Failed to fetch ${url}: HTTP ${response.status}`);
  }
  if (!response.body) {
    throw new TorrentResolveError(`Failed to fetch ${url}: empty response body`);
  }

  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    // Abort before reading anything if the server is honest about an oversized body.
    await response.body.cancel().catch(() => {});
    throw new TorrentResolveError(
      `Refusing to download ${url}: declared content-length ${contentLength} exceeds ${maxBytes} byte cap`,
    );
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel(`exceeded ${maxBytes} byte cap`).catch(() => {});
        throw new TorrentResolveError(`Refusing to download ${url}: exceeded ${maxBytes} byte cap`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}
