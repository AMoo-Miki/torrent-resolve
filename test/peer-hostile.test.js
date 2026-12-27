import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChild } from './helpers/run-child.js';

const run = (...args) => runChild('peer-case.js', args, { memoryMb: 256, timeoutMs: 40_000 });

for (const name of [
  'piece -1',
  'piece 99',
  'piece before the size',
  'empty ut_metadata message',
  'toString key in m',
]) {
  test(`${name}: the process stays, and an honest attempt works afterwards`, async () => {
    const result = await run('today', name);
    assert.ok(['resolved', 'rejected'].includes(result.state));
    assert.equal(result.released, 1);
    assert.equal(result.honest, true);
  });
}

/** Which kinds of value leave the attempt able to finish. Every other one ends it. */
const goesOn = {
  m: [],
  ut_metadata: ['integer'],
  metadata_size: [],
  msg_type: ['integer', 'negative', 'string', 'list', 'dictionary'],
  piece: ['integer', 'negative', 'string', 'list', 'dictionary'],
  total_size: ['integer', 'negative', 'string', 'list', 'dictionary'],
  'handshake keys': ['integer', 'negative', 'string', 'list', 'dictionary'],
  'piece message keys': ['integer', 'negative', 'string', 'list', 'dictionary'],
};

for (const [field, resolving] of Object.entries(goesOn)) {
  test(`${field} of every kind: the attempt ends or goes on, and the process stays`, async () => {
    const { states, honest } = await run('field', field);
    // A size of 3 is a valid announcement, but the peer's 100 bytes then fit no piece.
    for (const [kind, state] of Object.entries(states)) {
      assert.equal(state === 'resolved', resolving.includes(kind), `${field} as ${kind}: ${state}`);
    }
    assert.equal(honest, true);
  });
}

test('an extended handshake that is no dictionary ends the attempt, and the process stays', async () => {
  const { states, honest } = await run('not a message', 'handshake');
  assert.equal(Object.keys(states).length, 8);
  for (const [kind, state] of Object.entries(states)) assert.match(state, /^the peer /, kind);
  assert.equal(honest, true);
});

test('a metadata message that is no dictionary is ignored, and the piece that follows is taken', async () => {
  const { states, honest } = await run('not a message', 'piece');
  assert.equal(Object.keys(states).length, 8);
  for (const [kind, state] of Object.entries(states)) assert.equal(state, 'resolved', kind);
  assert.equal(honest, true);
});

test('a peer that cannot help ends the attempt for that reason, and not at its time limit', async () => {
  const outcomes = await run('hopeless');
  assert.equal(Object.keys(outcomes).length, 14);
  for (const [name, outcome] of Object.entries(outcomes)) {
    assert.equal(outcome.state, 'rejected', name);
    assert.match(outcome.text, /^the peer |^an extended message of more than 32 KB$/, name);
    assert.equal(outcome.released, 1, name);
  }
});

test('a handshake 16 deep, or of 2,000 values, is read', async () => {
  assert.deepEqual(await run('at the limits'), { '16 deep': 'resolved', '2,000 values': 'resolved' });
});

test('a size of 10,000,000 is accepted, and its first 16 pieces are asked for', async () => {
  assert.equal((await run('largest size')).requests, 16);
});

test('a type 20 message of exactly 32 KB is read', async () => {
  assert.deepEqual(await run('exactly 32 KB'), { state: 'resolved', equal: true });
});

for (const kind of ['have', 'keep-alive', 'useless extended message']) {
  test(`a ${kind} every 50 ms does not keep an attempt that makes no progress`, async () => {
    const result = await run('chatter', kind);
    assert.match(result.text, /timed out/);
    assert.ok(result.ms >= 390, `${result.ms} ms`);
    assert.equal(result.released, 1);
  });
}

for (const kind of ['wrong size', 'not asked for', 'already there']) {
  test(`a piece that is ${kind} is ignored, and does not restart the timer`, async () => {
    const result = await run('ignored pieces', kind);
    assert.match(result.text, /timed out/);
  });
}

for (const kind of ['not bencode', 'not a dictionary', 'bytes behind it']) {
  test(`metadata that matches the hash but is ${kind} is a TorrentResolveError`, async () => {
    assert.equal((await run('not a torrent', kind)).name, 'TorrentResolveError');
  });
}
