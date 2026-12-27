import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChild } from './helpers/run-child.js';

test('at 5,000, a hundred full trackers neither fill the memory nor stall the program', async (t) => {
  const result = await runChild('peers-per-reply-load-case.js', [], { memoryMb: 256, timeoutMs: 180_000 });
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.heard, 100 * 5_000 + 50);
  assert.equal(result.held, 50_000);
  assert.equal(result.heldOfTheShort, 50);
  assert.ok(result.attempts > 0);
  assert.ok(result.longestStall < 1_000, `${result.longestStall} ms`);
});
