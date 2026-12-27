/**
 * Peers of 10 MB, in a process of their own so that what they hold does not count against whoever
 * connects to them. Each sends all but its last piece. It refuses that one first, so that being asked
 * for it again shows that everything sent before has been taken in.
 *
 * Prints the infohash and the ports as one line of JSON, then a line for each peer once that happens.
 * Ends when its input does.
 */
import { honestAnswer, infoOfSize, PIECE, refusal, startPeer } from './peer-stub.js';

const metadata = infoOfSize(10_000_000);
const last = Math.ceil(metadata.length / PIECE) - 1;

const peers = [];
for (let n = 0; n < Number(process.argv[2]); n += 1) {
  let asked = 0;
  peers.push(
    await startPeer({
      metadata,
      onRequest: (piece, stub) => {
        if (piece !== last) honestAnswer(piece, stub);
        else if (++asked === 1) stub.send(refusal(piece));
        else console.log('took all but the last');
      },
    }),
  );
}
console.log(JSON.stringify({ infoHash: peers[0].infoHash, ports: peers.map((peer) => peer.port) }));
process.stdin.on('end', () => process.exit(0)).resume();
