/**
 * Sends one hostile packet to the shared DHT, from a node it asked or from a stranger, and then does
 * an ordinary lookup, which has to end and to leave the listeners as they were. It runs in its own
 * process, because such a packet can end or freeze it.
 *
 *   node dht-attack.js <packet> <asked|stranger>
 */
import { randomBytes } from 'node:crypto';
import bencode from 'bencode';
import { listenForDhtPeers } from '../../src/dht-peers.js';
import { getSharedDht, shutdownSharedDht } from '../../src/shared-dht.js';
import { compact, keepOffTheNetwork, pause, reply, stubNode, until } from './dht-stub.js';

const [name, from] = process.argv.slice(2);
const id = randomBytes(20);
const hash = randomBytes(20);
const raw = (text) => Buffer.from(text, 'latin1');
const query = (q, a) => bencode.encode({ t: 'aa', y: 'q', q, a: { id, ...a } });

const PACKETS = {
  'get_peers-integer': () => query('get_peers', { info_hash: 5 }),
  'find_node-integer': () => query('find_node', { target: 5 }),
  'announce-integer-token': () => query('announce_peer', { info_hash: hash, port: 1, token: 5 }),
  'y-is-a-dictionary': () => raw('d1:yd8:toStringi1eee'),
  'answer-integer-id': (asked) => bencode.encode({ t: asked.t, y: 'r', r: { id: 5 } }),
  'damaged-list': () => raw('l-3:'),
  'damaged-dictionary': () => raw('d-3:'),
};

keepOffTheNetwork();
let attacked = false;
const asked = await stubNode((message) => {
  if (Buffer.from(message.q).toString() !== 'get_peers') return undefined;
  if (from !== 'asked' || attacked) return reply(message, { id: asked.id, nodes: Buffer.alloc(0) });
  attacked = true;
  return PACKETS[name](message);
});
const honest = await stubNode((message) =>
  Buffer.from(message.q).toString() === 'get_peers'
    ? reply(message, { id: honest.id, values: [compact(4321)] })
    : undefined,
);

const dht = await getSharedDht({ dhtBootstrapNodes: [asked] });
const known = () => dht.toJSON().nodes.length;
await until(() => known() === 1, 'the first node');
/** The listeners of the DHT and of the socket it was given, by event. */
const listeners = () =>
  [dht, dht._rpc.socket.socket].map((emitter) =>
    Object.fromEntries(emitter.eventNames().map((event) => [String(event), emitter.listenerCount(event)])),
  );
const lookUp = (infoHash) => new Promise((resolve) => dht.lookup(infoHash, () => resolve(undefined)));
const before = listeners();

if (from === 'asked') {
  const attackedLookup = lookUp(randomBytes(20));
  await until(() => attacked, 'the packet to be sent');
  await attackedLookup;
} else {
  const stranger = await stubNode();
  // A stranger can't know a transaction id that is in use, so any will do.
  stranger.send(PACKETS[name]({ t: raw('zz') }), dht.address().port);
}
await pause(300);

dht.addNode({ host: honest.host, port: honest.port });
// By port: a node that left a query unanswered is no longer in the table.
await until(() => dht.toJSON().nodes.some((node) => node.port === honest.port), 'the honest node');
const peers = [];
const stop = listenForDhtPeers(dht, hash.toString('hex'), (peer) => peers.push(`${peer.host}:${peer.port}`));
await lookUp(hash);
await until(() => peers.length > 0, 'a peer');
stop();

console.log(JSON.stringify({ peers, before, after: listeners() }));
await shutdownSharedDht();
process.exit(0);
