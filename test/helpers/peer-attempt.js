/** One attempt at a stub peer, and what became of it. */
import { fetchMetadataFromPeer } from '../../src/metadata-exchange.js';
import { startPeer } from './peer-stub.js';

export const PEER_ID = Buffer.alloc(20, 1);

export function countingSlot() {
  const slot = {
    released: 0,
    release() {
      slot.released += 1;
    },
    lateAfter() {},
    received() {},
  };
  return slot;
}

/**
 * @param {{ host: string, port: number, infoHash: string }} peer
 * @param {{ infoHash?: string, timeoutMs?: number, giveUpMs?: number }} [opts] `giveUpMs` aborts an
 *   attempt that has not ended by itself
 */
export async function attempt(peer, { infoHash = peer.infoHash, timeoutMs = 5_000, giveUpMs = 4_000 } = {}) {
  const slot = countingSlot();
  const controller = new AbortController();
  const giveUp = setTimeout(() => controller.abort(), giveUpMs);
  const started = performance.now();
  const outcome = await fetchMetadataFromPeer(peer, infoHash, PEER_ID, {
    timeoutMs,
    slot,
    signal: controller.signal,
  }).then(
    (value) => ({ state: 'resolved', value }),
    (error) => ({ state: 'rejected', message: error.message, name: error.constructor.name }),
  );
  clearTimeout(giveUp);
  return { ...outcome, ms: performance.now() - started, released: slot.released };
}

/** Starts a stub, makes one attempt at it, and closes it. */
export async function attemptAt(behaviour, opts) {
  const peer = await startPeer(behaviour);
  try {
    const outcome = await attempt(peer, opts);
    return { ...outcome, requests: peer.seen.requests.length };
  } finally {
    await peer.close();
  }
}
