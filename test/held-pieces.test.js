import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countHeldBytes, HeldPieces } from '../src/held-pieces.js';

const QUARTER = 16 * 1024 * 1024;

test('exactly 64 MB are held, and a byte more drops the longest waiting, never the one it is for', () => {
  const dropped = [];
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => new HeldPieces(() => dropped.push(name)));
  const quarter = Buffer.alloc(QUARTER);
  for (const holder of [a, b, c, d]) holder.keep(0, quarter);
  assert.deepEqual(dropped, []);
  assert.equal(countHeldBytes(), 4 * QUARTER);

  // `a` has waited longest, but the byte is its own.
  a.keep(1, Buffer.alloc(1));
  assert.deepEqual(dropped, ['b']);
  assert.equal(countHeldBytes(), 3 * QUARTER + 1);

  for (const holder of [a, b, c, d]) holder.release();
  assert.equal(countHeldBytes(), 0);
});

test('who makes room goes by the last new piece, not the first', () => {
  const dropped = [];
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((name) => new HeldPieces(() => dropped.push(name)));
  const quarter = Buffer.alloc(QUARTER);
  a.keep(0, Buffer.alloc(1));
  for (const holder of [b, c, d]) holder.keep(0, quarter);
  a.keep(1, Buffer.alloc(1));
  e.keep(0, quarter);
  assert.deepEqual(dropped, ['b']);
  for (const holder of [a, b, c, d, e]) holder.release();
});

test('a kept piece is a copy', () => {
  const holder = new HeldPieces(() => {});
  const piece = Buffer.from('abc');
  holder.keep(0, piece);
  piece.fill(0);
  assert.equal(holder.join().toString(), 'abc');
  holder.release();
});
