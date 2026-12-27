/**
 * Runs one case of a peer that misbehaves, named by the argument, and prints what happened. Run as
 * its own process, with a memory limit and a timeout, because such bytes can freeze or crash it.
 */
import { attemptAt } from './peer-attempt.js';
import {
  extended,
  extendedHandshake,
  handshake,
  HAVE,
  honestAnswer,
  honestGreeting,
  infoOfSize,
  KEEP_ALIVE,
  metadataMessage,
  PIECE,
  pieceMessage,
  pieceOf,
  prefix,
  startPeer,
} from './peer-stub.js';

/** Whether an honest attempt works afterwards, which also says that the process is still there. */
async function honestWorks() {
  const metadata = infoOfSize(PIECE + 100);
  const outcome = await attemptAt({ metadata });
  return outcome.state === 'resolved' && metadata.equals(outcome.value);
}

/** A peer that sends `data` right after its handshake and then only waits. */
const afterHandshake = (data) => ({
  greet: (peer) => {
    peer.send(handshake(peer.infoHash));
    peer.send(data);
  },
});

/** Waits for a whole turn of the event loop, so that a late exception has its chance. */
const pause = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

/** Metadata of one piece whose peer first answers with `odd`, then properly. */
const oddThenHonest = (odd) => ({
  onRequest: (piece, peer) => {
    peer.send(odd(peer));
    honestAnswer(piece, peer);
  },
});

const today = {
  'piece -1': oddThenHonest((peer) => pieceMessage(-1, peer.metadata)),
  'piece 99': oddThenHonest((peer) => pieceMessage(99, peer.metadata)),
  'piece before the size': afterHandshake(
    Buffer.concat([extendedHandshake({ size: null }), pieceMessage(0, Buffer.from('abc'))]),
  ),
  'empty ut_metadata message': afterHandshake(Buffer.concat([extendedHandshake({ size: 'i100e' }), extended(1, '')])),
  'toString key in m': afterHandshake(extendedHandshake({ id: 'd8:toStringi1ee', size: 'i100e' })),
};

const DICTIONARY = 'd9:__proto__i1e6:lengthi1e8:toStringi1ee';
const VALUES = {
  integer: 'i3e',
  negative: 'i-3e',
  string: '3:abc',
  list: 'li1ee',
  dictionary: DICTIONARY,
};
const TOP_KEYS = '9:__proto__i1e6:lengthi1e8:toStringi1e';

/** Every field of the two messages we read, as the text of an odd value. */
const fields = {
  m: (value) => ({ greet: greetWith({ m: value }) }),
  ut_metadata: (value) => ({ greet: greetWith({ id: value }) }),
  metadata_size: (value) => ({ greet: greetWith({ size: value }) }),
  msg_type: (value) => oddPiece(`d8:msg_type${value}5:piecei0ee`),
  piece: (value) => oddPiece(`d8:msg_typei1e5:piece${value}e`),
  total_size: (value) => oddPiece(`d8:msg_typei1e5:piecei0e10:total_size${value}e`),
  'handshake keys': () => ({ greet: greetWith({ more: TOP_KEYS }) }),
  'piece message keys': () => oddPiece(`d${TOP_KEYS}8:msg_typei1e5:piecei0ee`),
};

function greetWith(odd) {
  return (peer) => {
    peer.send(handshake(peer.infoHash));
    peer.send(extendedHandshake({ size: `i${peer.metadata.length}e`, ...odd }));
  };
}

function oddPiece(text) {
  return oddThenHonest((peer) => metadataMessage(text, peer.metadata));
}

/** Peers whose attempt has to end at once. */
const hopeless = {
  'wrong protocol name': { greet: (peer) => peer.send(handshake(peer.infoHash, { protocol: 'BitTorrent protocoL' })) },
  'wrong protocol name, seen from its first bytes': { greet: (peer) => peer.send(Buffer.from('\x13HTTP')) },
  'another infohash': { greet: (peer) => peer.send(handshake('b'.repeat(40))) },
  'no extension bit': { greet: (peer) => peer.send(handshake(peer.infoHash, { reserved5: 0 })) },
  'no ut_metadata': afterHandshake(extendedHandshake({ id: null, size: 'i100e' })),
  'id 0': afterHandshake(extendedHandshake({ id: 'i0e', size: 'i100e' })),
  'id 256': afterHandshake(extendedHandshake({ id: 'i256e', size: 'i100e' })),
  'no size': afterHandshake(extendedHandshake({ size: null })),
  'size 0': afterHandshake(extendedHandshake({ size: 'i0e' })),
  'size 10,000,001': afterHandshake(extendedHandshake({ size: 'i10000001e' })),
  'a handshake that is not bencode': afterHandshake(extended(0, 'nonsense')),
  'a handshake 17 deep': afterHandshake(
    extendedHandshake({ size: 'i100e', more: `1:x${'l'.repeat(16)}${'e'.repeat(16)}` }),
  ),
  'a handshake of 2,001 values': afterHandshake(
    extendedHandshake({ size: 'i100e', more: `1:xl${'i1e'.repeat(1996)}e` }),
  ),
  'a type 20 message of 32 KB and one byte': afterHandshake(Buffer.concat([prefix(32 * 1024 + 1), Buffer.from([20])])),
};

/** A type 20 message of exactly `length` bytes that is an extended handshake. */
function paddedHandshake(size, length) {
  const bare = extendedHandshake({ size: `i${size}e`, more: '1:p' }).length - 4;
  let padding = length - bare;
  while (bare + `${padding}:`.length + padding > length) padding -= 1;
  const data = extendedHandshake({ size: `i${size}e`, more: `1:p${padding}:${'p'.repeat(padding)}` });
  if (data.length !== length + 4) throw new Error('the padding is off');
  return data;
}

/** What can stand where the dictionary of an extended message belongs. */
const NOT_MESSAGES = {
  'an integer': 'i5e',
  'a list': 'li1ee',
  'a string': '3:abc',
  nothing: '',
  'no bencode': 'nonsense',
  'a list of negative length': 'l-3:',
  'a dictionary of negative length': 'd-3:',
  'a dictionary with no end': 'd8:msg_type',
};

const cases = {
  'not a message': async (which) => {
    const states = {};
    for (const [kind, text] of Object.entries(NOT_MESSAGES)) {
      const behaviour = which === 'handshake' ? afterHandshake(extended(0, text)) : oddPiece(text);
      const outcome = await attemptAt(behaviour, { timeoutMs: 3_000 });
      states[kind] = outcome.state === 'resolved' ? 'resolved' : outcome.message;
    }
    await pause();
    return { states, honest: await honestWorks() };
  },
  today: async (name) => {
    const outcome = await attemptAt(today[name], { timeoutMs: 300 });
    await pause();
    return { state: outcome.state, released: outcome.released, honest: await honestWorks() };
  },
  field: async (name) => {
    const states = {};
    for (const [kind, value] of Object.entries(VALUES)) {
      const outcome = await attemptAt(fields[name](value), { timeoutMs: 300 });
      states[kind] = outcome.state === 'resolved' ? 'resolved' : outcome.message;
    }
    await pause();
    return { states, honest: await honestWorks() };
  },
  hopeless: async () => {
    const outcomes = {};
    for (const [name, behaviour] of Object.entries(hopeless)) {
      const { state, message: text, released } = await attemptAt(behaviour, { timeoutMs: 3_000 });
      outcomes[name] = { state, text, released };
    }
    return outcomes;
  },
  'at the limits': async () => {
    const metadata = infoOfSize(100);
    const atLimits = {
      '16 deep': `1:x${'l'.repeat(15)}${'e'.repeat(15)}`,
      '2,000 values': `1:xl${'i1e'.repeat(1995)}e`,
    };
    const states = {};
    for (const [name, more] of Object.entries(atLimits)) {
      states[name] = (await attemptAt({ metadata, greet: greetWith({ more }) })).state;
    }
    return states;
  },
  'largest size': async () => {
    const outcome = await attemptAt(afterHandshake(extendedHandshake({ size: 'i10000000e' })), { timeoutMs: 400 });
    return { requests: outcome.requests };
  },
  'exactly 32 KB': async () => {
    const metadata = infoOfSize(100);
    const outcome = await attemptAt({ metadata, ...afterHandshake(paddedHandshake(metadata.length, 32 * 1024)) });
    return { state: outcome.state, equal: metadata.equals(outcome.value ?? Buffer.alloc(0)) };
  },
  chatter: async (kind) => {
    const noise = { have: HAVE, 'keep-alive': KEEP_ALIVE, 'useless extended message': extended(9, 'de') }[kind];
    const outcome = await attemptAt(
      {
        greet: (peer) => {
          peer.send(handshake(peer.infoHash));
          peer.every(50, () => peer.send(noise));
        },
      },
      { timeoutMs: 400, giveUpMs: 3_000 },
    );
    return { text: outcome.message, ms: outcome.ms, released: outcome.released };
  },
  'ignored pieces': async (kind) => {
    const metadata = infoOfSize(2 * PIECE + 100);
    const useless = {
      'wrong size': () => pieceMessage(1, Buffer.alloc(PIECE - 1)),
      'not asked for': () => pieceMessage(40, Buffer.alloc(PIECE)),
      'already there': () => pieceMessage(0, pieceOf(metadata, 0)),
    }[kind];
    const outcome = await attemptAt(
      {
        metadata,
        onRequest: (piece, peer) => {
          if (piece !== 0) return;
          honestAnswer(piece, peer);
          peer.every(50, () => peer.send(useless()));
        },
      },
      { timeoutMs: 400, giveUpMs: 3_000 },
    );
    return { text: outcome.message };
  },
  'not a torrent': async (kind) => {
    const { resolveByInfoHash } = await import('../../src/resolve-magnet.js');
    const metadata = Buffer.from(
      { 'not bencode': 'hello', 'not a dictionary': 'i5e', 'bytes behind it': `${infoOfSize(100)}x` }[kind],
    );
    const peer = await startPeer({ metadata, greet: honestGreeting });
    const { EventEmitter } = await import('node:events');
    class Discovery extends EventEmitter {
      start() {
        this.emit('peer', { host: peer.host, port: peer.port });
      }
      destroy() {}
    }
    const deps = {
      getSharedDht: async () => ({ address: () => ({ port: 1 }) }),
      PeerDiscovery: Discovery,
      fetchMetadataFromPeer: (await import('../../src/metadata-exchange.js')).fetchMetadataFromPeer,
    };
    const args = { infoHash: peer.infoHash, magnetAnnounce: [], untrustedName: null, opts: { timeoutSeconds: 3 } };
    const outcome = await resolveByInfoHash(args, deps).then(
      () => ({ name: 'resolved' }),
      (error) => ({ name: error.name }),
    );
    await pause();
    await peer.close();
    return outcome;
  },
};

const [name, argument] = process.argv.slice(2);
process.stdout.write(JSON.stringify(await cases[name](argument)));
