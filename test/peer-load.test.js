import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChild } from './helpers/run-child.js';

const run = (...args) => runChild('peer-load-case.js', args, { memoryMb: 256, timeoutMs: 60_000 });

const MB = 1024 * 1024;

test('nothing is set aside for the 10 MB that each of 100 peers announces', async () => {
  const { held, grown, processGrown } = await run('announced', '100');
  assert.equal(held, 0);
  assert.ok(grown < 8 * MB, `${grown} bytes`);
  // The peers are in this process too, so this bounds what they and the attempts take together.
  assert.ok(processGrown < 100 * MB, `${processGrown} bytes`);
});

test('100 peers that send all but the last piece of 10 MB each do not grow the process by what they send', async () => {
  const { mostHeld, processGrown, tookAll, ended } = await run('sent');
  assert.ok(mostHeld <= 64 * MB, `${mostHeld} bytes held`);
  // 1 GB is sent, and the process was measured to grow by about 150 MB.
  assert.ok(processGrown < 400 * MB, `${processGrown} bytes`);
  assert.equal(tookAll + ended, 100);
  assert.ok(ended >= 90, `${ended} attempts made room`);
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

test('a magnet with 20,000 trackers that name 20,000 peers: the limits hold, the timeout is on time, nothing is left', async () => {
  const result = await runChild('flood-case.js', [], { memoryMb: 256, timeoutMs: 60_000 });
  assert.equal(result.error, 'TorrentTimeoutError');
  assert.ok(result.elapsedMs >= 5_990, `${result.elapsedMs} ms`);
  // What could make it late is work, and that is measured, so that a busy machine does not matter.
  assert.ok(result.cpuMs < 4_000, `${result.cpuMs} ms of work`);
  // 100 trackers of the magnet, 50 of them at a time.
  assert.equal(result.announces, 100);
  assert.equal(result.mostAsking, 50);
  // One lookup holds 150, and goes on to other peers as these get nowhere.
  assert.equal(result.mostOpen, 150);
  assert.ok(result.peers > 150, `${result.peers} peers`);
  assert.equal(result.dialedAfterTheEnd, 0);
  assert.deepEqual(result.left, []);
});
