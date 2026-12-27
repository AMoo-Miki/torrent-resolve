import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import DHT from 'bittorrent-dht';
import { createDhtSocket } from './dht-socket.js';

/**
 * Module-level warm DHT singleton. Lazily created on first use and kept alive across calls
 * within the same process — bittorrent-dht explicitly supports concurrent lookups on one
 * instance, so reusing it instead of creating a fresh DHT per call avoids re-bootstrapping
 * the routing table (from router.bittorrent.com etc) every time, which is the main cost in
 * DHT peer discovery. It only asks: its socket lets no query from others through. Not destroyed
 * automatically; call shutdownSharedDht() to close it.
 *
 * `ready` is untyped because 'bittorrent-dht' ships no types. `cacheFile` is the one the DHT was
 * created with, if any, remembered so that shutdownSharedDht() can write the routing table back to
 * where it was read from.
 * @type {{ ready: Promise<any>, cacheFile: string|null }|null}
 */
let shared = null;

/**
 * Returns the shared warm DHT instance, creating and bootstrapping it on first call.
 *
 * No disk I/O happens unless `dhtCacheFile` is passed on the *first* call that creates the
 * singleton (subsequent calls reuse the already-running instance and ignore new cache options).
 *
 * @param {Object} [opts]
 * @param {string} [opts.dhtCacheFile] - optional path to persist/restore routing table nodes
 *   across process restarts, via bittorrent-dht's documented toJSON()/addNode() mechanism.
 *   Off by default — this is the one deliberate exception to "no filesystem writes." Read on
 *   this call, written back out by shutdownSharedDht() if this call is the one that created the
 *   singleton.
 * @param {Array<{host: string, port: number}>} [opts.dhtBootstrapNodes] - extra nodes to seed
 *   the routing table with (e.g. extracted from another client's warm cache). Generic — the
 *   library has no knowledge of where these came from.
 * @returns {Promise<any>} rejects if the DHT can't be started, and the next call then tries again
 */
export function getSharedDht(opts = {}) {
  if (!shared) {
    const created = { ready: createDht(opts), cacheFile: opts.dhtCacheFile ?? null };
    shared = created;
    created.ready.catch(() => {
      // After a shutdown there may be a newer one by now, which has to stay.
      if (shared === created) shared = null;
    });
  }
  return shared.ready;
}

/**
 * @param {{ dhtCacheFile?: string, dhtBootstrapNodes?: Array<{host: string, port: number}> }} [opts]
 */
async function createDht({ dhtCacheFile, dhtBootstrapNodes } = {}) {
  const dht = new DHT({ socket: createDhtSocket() });
  // A socket can report an error at any time, and one that nobody listens for ends the program.
  dht.on('error', () => {});

  try {
    // listen() must complete before any addNode() call. bittorrent-dht's underlying k-rpc
    // socket auto-binds on its first outbound send — which addNode triggers immediately (it
    // pings the node to verify it's alive before adding it to the routing table) — so calling
    // addNode first leaves the socket already bound by the time this listen() tries to bind it
    // explicitly, and that throws ERR_SOCKET_ALREADY_BOUND. This isn't a hypothetical: it fires
    // on every real dhtCacheFile/dhtBootstrapNodes entry, which is exactly why it went
    // unnoticed — the loops below are silent no-ops on an empty list.
    /** @type {Promise<void>} */
    const listening = new Promise((resolve, reject) => {
      dht.once('error', reject);
      // The package passes most errors of the socket on as warnings, and then never listens.
      dht.once('warning', reject);
      dht.listen(0, () => {
        dht.removeListener('error', reject);
        dht.removeListener('warning', reject);
        resolve();
      });
    });
    await listening;

    if (dhtCacheFile) {
      const cachedNodes = await readCacheFile(dhtCacheFile);
      for (const node of cachedNodes) dht.addNode(node);
    }
    if (dhtBootstrapNodes) {
      for (const node of dhtBootstrapNodes) {
        if (isAddress(withNumericPort(node))) dht.addNode(node);
      }
    }
  } catch (err) {
    // Whatever this function opens, it closes — including on its own failure path. Without
    // this, a DHT instance that fails partway through setup is out of anyone's reach and
    // its socket leaks for the life of the process. The cleanup itself is best-effort: a
    // secondary failure here must never replace/mask the real error being propagated.
    await new Promise((resolve) => dht.destroy(resolve)).catch(() => {});
    throw err;
  }

  return dht;
}

/**
 * @param {string} path
 * @returns {Promise<Array<{host: string, port: number}>>} the entries that are an address, and
 *   nothing else of them: a node given with an id would be taken into the table without being asked
 */
async function readCacheFile(path) {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    const nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
    return nodes
      .filter(isAddress)
      .map((/** @type {{host: string, port: number}} */ { host, port }) => ({ host, port }));
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return [];
    // A corrupt/unreadable cache file should never break resolution — just skip it.
    return [];
  }
}

/**
 * A port of a bootstrap node may be written as a string of digits.
 * @param {any} entry
 */
function withNumericPort(entry) {
  const { host, port } = entry ?? {};
  return { host, port: typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : port };
}

/** @param {any} entry */
function isAddress(entry) {
  const { host, port } = entry ?? {};
  // Looking up a name with a NUL in it throws, in a place where it can't be caught.
  if (typeof host !== 'string' || host === '' || host.includes('\0')) return false;
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Writes `dht`'s current routing table to `dhtCacheFile` atomically: the content is written to
 * a sibling temp file first, then moved into place with a single rename. A rename within the
 * same directory is atomic at the filesystem level, so a reader never observes a half-written
 * file, and two writers racing on the same path can never interleave into a corrupt hybrid —
 * the final content is always exactly one complete write or the other, never a mix. The temp
 * filename includes the pid and a random suffix so concurrent writers don't collide on it
 * either, even before the rename.
 *
 * An empty table never replaces a file that is there. A DHT that was closed before any node had
 * answered knows nothing yet, and what an earlier one saved is worth more than that.
 * @param {any} dht
 * @param {string} dhtCacheFile
 */
async function persistDhtCache(dht, dhtCacheFile) {
  const { nodes } = dht.toJSON();
  if (nodes.length === 0) {
    // `wx` fails when the file exists, without a moment in between for another writer.
    await writeFile(dhtCacheFile, JSON.stringify({ nodes }), { encoding: 'utf8', flag: 'wx' });
    return;
  }
  const tmpPath = `${dhtCacheFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await writeFile(tmpPath, JSON.stringify({ nodes }), 'utf8');
  try {
    await rename(tmpPath, dhtCacheFile);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Destroys the shared DHT singleton, closing its UDP socket. Optional — a caller that never
 * calls this simply keeps the warm cache (and the open socket) for the life of the process.
 *
 * Peer connections that were still being made on Windows are left alone. Closing them can block
 * the whole program for a long time. They end by themselves, usually within half a minute, but
 * after heavy use a script can need up to two minutes to end.
 *
 * If the singleton was created with `opts.dhtCacheFile`, this writes the current routing table
 * back to that same path first (best-effort — a failure to persist never prevents shutdown from
 * completing, same as a corrupt cache file never prevents startup). A table that is still empty
 * leaves an existing file as it is. Calling this concurrently or
 * more than once is safe: the module-level state is captured and cleared synchronously before
 * any `await`, so only the first caller actually persists/destroys — the rest see the singleton
 * already gone and return immediately. A DHT that is still starting is closed once it has started.
 * @returns {Promise<void>}
 */
export async function shutdownSharedDht() {
  if (!shared) return;
  const { ready, cacheFile } = shared;
  shared = null;
  const dht = await ready.catch(() => null);
  if (!dht) return; // it failed to start, and closed what it had opened

  if (cacheFile) {
    await persistDhtCache(dht, cacheFile).catch(() => {});
  }
  await new Promise((resolve) => dht.destroy(resolve));
}
