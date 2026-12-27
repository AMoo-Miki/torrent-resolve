import { EventEmitter } from 'node:events';
import { TrackerClient } from './tracker/index.js';
import { listenForDhtPeers } from './dht-peers.js';
import { isAllowedAddress } from './address-rules.js';
import { USER_AGENT as DEFAULT_USER_AGENT } from './client-identity.js';

const DHT_RELOOKUP_INTERVAL_MS = 15_000;

/**
 * Sources peers for a single infoHash from both the shared warm DHT singleton and (if any
 * trackers were supplied) a per-call tracker client, emitted as `'peer'` events: each time a peer
 * is named, with who named it as the second argument — a tracker's URL, or a DHT node's address.
 * A peer at an address that may not be connected to is not emitted.
 * Also emits `'warning'` for non-fatal tracker issues (bad/unreachable
 * tracker) — callers should log these but never treat them as fatal to the overall attempt.
 */
export class PeerDiscovery extends EventEmitter {
  /**
   * @param {Object} opts
   * @param {any} opts.dht - the already-resolved shared warm DHT singleton (untyped: 'bittorrent-dht' ships no types)
   * @param {string} opts.infoHash - lowercase 40-char hex
   * @param {string[]} opts.trackers
   * @param {string[]} [opts.magnetTrackers] - those of `trackers` that only a magnet named
   * @param {Buffer} opts.peerId
   * @param {number} opts.port - informational only; this library never listens for incoming connections
   * @param {string} [opts.userAgent]
   */
  constructor({ dht, infoHash, trackers, magnetTrackers = [], peerId, port, userAgent = DEFAULT_USER_AGENT }) {
    super();
    this._dht = dht;
    this.infoHash = infoHash;
    this.trackers = trackers;
    this.magnetTrackers = magnetTrackers;
    this.peerId = peerId;
    this.port = port;
    this.userAgent = userAgent;

    /** @type {(() => void)|null} */
    this._stopDhtPeers = null;
    /** @type {NodeJS.Timeout|null} */
    this._dhtInterval = null;
    this._tracker = null;
    this._destroyed = false;
  }

  start() {
    this._stopDhtPeers = listenForDhtPeers(this._dht, this.infoHash, (peer, node) => this._emitPeer(peer, node));
    this._lookupDht();
    this._dhtInterval = setInterval(() => this._lookupDht(), DHT_RELOOKUP_INTERVAL_MS);
    this._dhtInterval.unref?.();

    if (this.trackers.length > 0) {
      this._tracker = new TrackerClient({
        infoHash: this.infoHash,
        peerId: this.peerId,
        announce: this.trackers,
        magnetTrackers: this.magnetTrackers,
        port: this.port,
        userAgent: this.userAgent,
      });
      this._tracker.on('warning', (/** @type {Error} */ err) => this.emit('warning', err));
      this._tracker.on(
        'peer',
        (
          /** @type {{host: string, port: number}} */ peer,
          /** @type {string} */ url,
          /** @type {boolean} */ byCaller,
        ) => this._emitPeer(peer, url, byCaller),
      );
      this._tracker.start();
    }
  }

  _lookupDht() {
    if (this._destroyed || !this._dht) return;
    this._dht.lookup(this.infoHash);
  }

  /**
   * @param {{host: string, port: number}} peer
   * @param {string|undefined} source
   * @param {boolean} [byCaller]
   */
  _emitPeer(peer, source, byCaller = false) {
    if (!isAllowedAddress(peer.host, { byCaller })) return;
    this.emit('peer', { host: peer.host, port: peer.port }, source);
  }

  /** Tears down per-call resources (tracker client, DHT listener/interval). Never touches the shared DHT itself. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._stopDhtPeers?.();
    if (this._dhtInterval) clearInterval(this._dhtInterval);
    if (this._tracker) this._tracker.destroy();
    this.removeAllListeners();
  }
}
