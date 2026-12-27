/**
 * Hands the peers of a shared DHT to whoever asked for their infohash, through one listener on the
 * DHT however many lookups there are.
 */

/** @typedef {{ host: string, port: number }} Peer */
/** @typedef {(peer: Peer, node: string|undefined) => void} Listener `node` is the address that gave the peer */
/** @typedef {{ listener: Listener }} Entry one call to listen, which can be ended */
/**
 * @typedef {Object} Registry
 * @property {Map<string, Set<Entry>>} byInfoHash
 * @property {(peer: Peer, infoHash: Buffer, node?: { address?: string, host?: string }|null) => void} onPeer
 */

/** @type {WeakMap<object, Registry>} */
const registries = new WeakMap();

/**
 * @param {any} dht
 * @returns {Registry}
 */
function openRegistry(dht) {
  /** @type {Registry['byInfoHash']} */
  const byInfoHash = new Map();
  /** @type {Registry['onPeer']} */
  const onPeer = (peer, infoHash, node) => {
    // A node that answered has an `address`, and one that was added by hand a `host`.
    const address = node?.address ?? node?.host;
    const entries = byInfoHash.get(infoHash.toString('hex'));
    if (!entries) return;
    // A copy, so that a listener may end or begin one. One that has been ended is not called.
    for (const entry of [...entries]) {
      if (entries.has(entry)) entry.listener(peer, address);
    }
  };
  const registry = { byInfoHash, onPeer };
  registries.set(dht, registry);
  dht.on('peer', onPeer);
  return registry;
}

/**
 * @param {any} dht
 * @param {string} infoHash 40 lowercase hex characters
 * @param {Listener} listener called for each `peer` event of the DHT for this infohash
 * @returns {() => void} ends it
 */
export function listenForDhtPeers(dht, infoHash, listener) {
  const registry = registries.get(dht) ?? openRegistry(dht);
  const entries = registry.byInfoHash.get(infoHash) ?? new Set();
  registry.byInfoHash.set(infoHash, entries);
  const entry = { listener };
  entries.add(entry);

  return () => {
    if (!entries.delete(entry) || entries.size > 0) return;
    registry.byInfoHash.delete(infoHash);
    if (registry.byInfoHash.size > 0) return;
    dht.removeListener('peer', registry.onPeer);
    registries.delete(dht);
  };
}
