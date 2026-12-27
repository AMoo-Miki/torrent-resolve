import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extendedHandshakeMessage, handshakeMessage, PeerReader, requestMessage } from '../src/peer-wire.js';
import { seededRandom } from './helpers/bencode-trees.js';
import { extended, handshake, KEEP_ALIVE, message, prefix } from './helpers/peer-stub.js';

const HASH = 'ab'.repeat(20);
const LIMIT = 32 * 1024;

/** A reader, and a list of all that it has handed over. */
function reader() {
  const got = [];
  const wire = new PeerReader({
    onHandshake: ({ reserved, infoHash }) =>
      got.push(['handshake', reserved.toString('hex'), infoHash.toString('hex')]),
    onExtended: (id, payload) => got.push(['extended', id, payload.toString('latin1')]),
  });
  return { got, read: (chunk) => wire.read(chunk) };
}

const STREAM = Buffer.concat([
  handshake(HASH),
  KEEP_ALIVE,
  message(5, 'abc'),
  extended(0, 'first'),
  // Ignored: it has no extended id.
  message(20),
  message(4, prefix(7)),
  extended(1, ''),
  message(99, 'x'.repeat(100_000)),
  extended(7, 'last'),
]);

const EXPECTED = [
  ['handshake', '0000000000100000', HASH],
  ['extended', 0, 'first'],
  ['extended', 1, ''],
  ['extended', 7, 'last'],
];

test('reads the handshake and the type 20 messages, and discards the rest', () => {
  const { got, read } = reader();
  read(STREAM);
  assert.deepEqual(got, EXPECTED);
});

test('gives the same for chunks cut anywhere, down to single bytes', () => {
  const single = reader();
  for (let i = 0; i < STREAM.length; i++) single.read(STREAM.subarray(i, i + 1));
  assert.deepEqual(single.got, EXPECTED);

  const random = seededRandom(7);
  for (let round = 0; round < 200; round++) {
    const { got, read } = reader();
    for (let at = 0; at < STREAM.length; ) {
      const end = at + 1 + random(round % 2 ? 9 : 40_000);
      read(STREAM.subarray(at, end));
      at = end;
    }
    assert.deepEqual(got, EXPECTED);
  }
});

test('holds on to no chunk: one that is changed afterwards changes nothing', () => {
  const { got, read } = reader();
  const whole = Buffer.concat([handshake(HASH), extended(2, 'kept bytes')]);
  const first = Buffer.from(whole.subarray(0, whole.length - 3));
  read(first);
  first.fill(0);
  read(whole.subarray(whole.length - 3));
  assert.deepEqual(got.at(-1), ['extended', 2, 'kept bytes']);
});

for (const [name, bytes] of [
  ['another first byte', Buffer.from([18])],
  ['another protocol name', Buffer.from('\x13BitTorrent protocoL')],
  ['a name that differs early', Buffer.from('\x13Bx')],
]) {
  test(`fails on ${name} as soon as it can be seen`, () => {
    const { got, read } = reader();
    assert.throws(() => read(bytes), /protocol/);
    read(STREAM);
    assert.deepEqual(got, [], 'nothing is read after an error');
  });
}

test('reads a type 20 message of 32 KB, and fails on one byte more without reading further', () => {
  const at = reader();
  at.read(handshake(HASH));
  at.read(extended(1, 'a'.repeat(LIMIT - 2)));
  assert.equal(at.got.at(-1)[2].length, LIMIT - 2);

  const over = reader();
  over.read(handshake(HASH));
  assert.throws(() => over.read(Buffer.concat([prefix(LIMIT + 1), Buffer.from([20])])), /32 KB/);
  over.read(extended(1, 'after'));
  assert.equal(over.got.length, 1);
});

test('a length is unsigned: 4 GB of another type is only skipped', () => {
  const { got, read } = reader();
  read(handshake(HASH));
  read(Buffer.concat([prefix(0xffffffff), Buffer.from([7])]));
  for (let i = 0; i < 100; i++) read(extended(1, 'still inside the long one'));
  assert.equal(got.length, 1);
});

test('writes the three messages that are sent', () => {
  const peerId = Buffer.alloc(20, 9);
  assert.deepEqual(
    handshakeMessage(HASH, peerId),
    Buffer.concat([
      Buffer.from('\x13BitTorrent protocol'),
      Buffer.from('0000000000100001', 'hex'),
      Buffer.from(HASH, 'hex'),
      peerId,
    ]),
  );
  assert.deepEqual(extendedHandshakeMessage(), extended(0, 'd1:md11:ut_metadatai1eee'));
  assert.deepEqual(requestMessage(200, 610), extended(200, 'd8:msg_typei0e5:piecei610ee'));
});
