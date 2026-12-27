/**
 * Run in its own process. `node peer-names-case.js <case>` prints JSON once the case is done, and then
 * has to end by itself.
 */
import { configure } from '../../src/configure.js';
import { TrackerClient } from '../../src/tracker/index.js';
import { makeResolver, resetStrangerNames } from '../../src/tracker/stranger-names.js';
import { dnsReply, startDnsStub } from './dns-stub.js';

const [kind] = process.argv.slice(2);

/** Replies that a stranger's DNS server could send. */
const HOSTILE = {
  'malformed.example': (query) => Buffer.concat([query.subarray(0, 2), Buffer.alloc(40, 0xff)]),
  'short.example': (query, end) => dnsReply(query, end, ['11.0.0.1']).subarray(0, -3),
  'thousand.example': (query, end) =>
    dnsReply(
      query,
      end,
      Array.from({ length: 1_000 }, (_, i) => `11.1.${i >> 8}.${i & 255}`),
    ),
  'lies.example': (query, end) => {
    const reply = dnsReply(query, end, ['11.0.0.1']);
    reply.writeUInt16BE(0xffff, 6);
    return reply;
  },
};

const stub = await startDnsStub((name) => HOSTILE[name] ?? 'hang');
resetStrangerNames(() => {
  const resolver = makeResolver();
  resolver.setServers([`127.0.0.1:${stub.port}`]);
  return resolver;
});
configure({ resolvePeerNames: true });
const client = new TrackerClient({ infoHash: 'a'.repeat(40), peerId: Buffer.alloc(20), announce: [], port: 1 });
const peers = [];
client.on('peer', (peer) => peers.push(peer.host));
const names = kind === 'hostile' ? Object.keys(HOSTILE) : Array.from({ length: 40 }, (_, i) => `h${i}.example`);
await client._emitPeers(
  names.map((name) => ({ name, port: 1 })),
  'http://tracker/',
  false,
);
// Long enough for the answers, and for the hanging ones to be under way.
await new Promise((resolve) => setTimeout(resolve, kind === 'hostile' ? 6_000 : 200));
const asked = stub.asked.length;
client.destroy();
// Left open, since closing it would fail the queries that the client has to cancel itself.
stub.unref();
console.log(JSON.stringify({ asked, peers }));
