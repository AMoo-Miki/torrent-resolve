import { createHash } from 'node:crypto';
import net from 'node:net';
import { leaveHalfMade } from './connections.js';
import { MetadataDownload } from './metadata-download.js';
import { handshakeMessage, PeerReader } from './peer-wire.js';

const DEFAULT_PEER_TIMEOUT_MS = 8_000;

/** A peer handed over metadata that is not what the infohash stands for. */
export class WrongMetadataError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'WrongMetadataError';
  }
}

/**
 * Connects to a single peer, performs the wire handshake, and requests the torrent metadata
 * via BEP 9 (ut_metadata). Resolves with the raw bytes of `info`, whose sha1 is the infohash.
 * The attempt has `timeoutMs` for each step forward: connecting, the peer's handshake, learning
 * the size, and every piece. Nothing else the peer sends buys it more time. Always tears down the
 * socket before settling, whether it succeeds, fails, or is aborted, with one exception: on Windows
 * a socket that is still connecting is handed to leaveHalfMade(), because closing it can block the
 * whole program.
 *
 * @param {{host: string, port: number}} peerAddr
 * @param {string} infoHash - lowercase 40-char hex
 * @param {Buffer} peerId - 20 bytes
 * @param {Object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal] - external cancellation (e.g. another peer already won)
 * @param {import('./connections.js').Slot} [opts.slot] - released when the connection is gone
 * @param {NodeJS.Platform} [opts.platform] - for tests
 * @returns {Promise<Buffer>}
 */
export function fetchMetadataFromPeer(peerAddr, infoHash, peerId, opts = {}) {
  const { timeoutMs = DEFAULT_PEER_TIMEOUT_MS, signal, slot, platform = process.platform } = opts;

  /** @type {Promise<Buffer>} */
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {import('node:net').Socket|null} */
    let socket = null;
    /** @type {NodeJS.Timeout|undefined} */
    let timer;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      download.end();
      closeSocket();
    };

    const closeSocket = () => {
      socket?.removeAllListeners();
      if (socket?.connecting && platform === 'win32') {
        leaveHalfMade(socket, slot);
        return;
      }
      socket?.destroy();
      slot?.release();
    };

    /** @param {Error} err */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    /** @param {Buffer} metadata */
    const verify = (metadata) => {
      if (createHash('sha1').update(metadata).digest('hex') !== infoHash) {
        fail(new WrongMetadataError(`${peerAddr.host}:${peerAddr.port} sent metadata that does not match ${infoHash}`));
        return;
      }
      settled = true;
      cleanup();
      resolve(metadata);
    };

    const timedOut = () => fail(new Error(`connection to ${peerAddr.host}:${peerAddr.port} timed out`));

    const restartTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(timedOut, timeoutMs);
    };

    const download = new MetadataDownload({
      infoHash,
      send: (message) => socket?.write(message),
      onProgress: restartTimer,
      onComplete: verify,
      onFailure: fail,
    });

    /**
     * An exception from a socket's listener would end the program, so it ends the attempt instead.
     * @template {unknown[]} Args
     * @param {(...args: Args) => void} listener
     * @returns {(...args: Args) => void}
     */
    const guarded =
      (listener) =>
      (...args) => {
        try {
          listener(...args);
        } catch (err) {
          fail(/** @type {Error} */ (err));
        }
      };

    const onAbort = () => fail(new Error('aborted: superseded by another peer or overall timeout'));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      socket = net.connect({ host: peerAddr.host, port: peerAddr.port });
    } catch (err) {
      // A port out of range, say: nothing was opened, but the slot and listener must go.
      return fail(/** @type {Error} */ (err));
    }
    // While connecting, the socket's own timer is the attempt's: nothing is read or written that
    // could put it off.
    socket.setTimeout(timeoutMs);
    socket.once('timeout', timedOut);
    socket.once('error', fail);
    const closed = () => fail(new Error(`${peerAddr.host}:${peerAddr.port} closed the connection`));
    socket.once('end', closed);
    socket.once('close', closed);

    socket.once(
      'connect',
      guarded(() => {
        const connected = /** @type {import('node:net').Socket} */ (socket);
        // It restarts on any traffic, so from here on the attempt has a timer of its own.
        connected.setTimeout(0);
        restartTimer();
        const reader = new PeerReader({
          onHandshake: (handshake) => download.handshake(handshake),
          onExtended: (id, payload) => download.extended(id, payload),
        });
        connected.on(
          'data',
          guarded((/** @type {Buffer} */ chunk) => reader.read(chunk)),
        );
        connected.write(handshakeMessage(infoHash, peerId));
      }),
    );
  });
}
