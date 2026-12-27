import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChild } from './helpers/run-child.js';

const run = (...args) => runChild('peer-load-case.js', args, { memoryMb: 256, timeoutMs: 60_000 });

const MB = 1024 * 1024;

test('nothing is set aside for the 10 MB that each of 20 peers announces', async () => {
  const { held, grown } = await run('announced');
  assert.equal(held, 0);
  assert.ok(grown < 8 * MB, `${grown} bytes`);
});

test('at most 64 MB are held, and the attempt that has waited longest makes room', async () => {
  const result = await run('eviction');
  // All but the last of 611 pieces.
  const one = 610 * 16_384;
  for (const held of result.held) assert.ok(held <= 64 * MB, `${held} bytes`);
  assert.equal(result.held[5], 6 * one);
  assert.equal(result.held[6], 6 * one);
  assert.deepEqual(result.afterSeven, ['rejected', ...Array(6).fill('waiting')]);
  assert.deepEqual(result.states, ['rejected', 'rejected', ...Array(5).fill('waiting')]);
  assert.equal(result.eighth, 'resolved');
  assert.equal(result.equal, true);
  assert.equal(result.heldAfterwards, 5 * one);
  assert.equal(result.heldAtTheEnd, 0);
});

for (const ending of [
  'success',
  'wrong protocol',
  'another infohash, and more in the same chunk',
  'no size',
  'wrong metadata',
  'refused three times',
  'peer closes',
  'peer resets',
  'timeout',
  'abort while holding a piece',
  'abort while waiting to ask again',
  'abort while connecting',
  'nobody listens',
  'bad port',
]) {
  test(`nothing is left behind after: ${ending}`, async () => {
    const { state, ...left } = await run('ending', ending);
    assert.equal(state, ending === 'success' ? 'resolved' : 'rejected');
    assert.deepEqual(left, { released: 1, held: 0, abortListeners: 0, socketListeners: 0, timers: 0 });
  });
}

for (const [kind, name] of [
  ['no metadata', 'have no metadata'],
  ['no pieces', 'announce a size and never send a piece'],
]) {
  test(`a good peer behind 150 that ${name} is reached within 10 seconds`, async (t) => {
    const result = await run(kind);
    if (result.skipped) return t.skip('127.0.0.2 cannot be reached here');
    assert.equal(result.name, 'n');
  });
}
