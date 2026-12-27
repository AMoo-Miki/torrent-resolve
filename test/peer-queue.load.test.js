import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChild } from './helpers/run-child.js';

test('twenty trackers that name 340,000 peers each neither fill the memory nor stall the program', async () => {
  const result = await runChild('peer-queue-load-case.js', [], { memoryMb: 256, timeoutMs: 180_000 });
  assert.equal(result.heard, 20 * 340_000);
  assert.ok(result.attempts > 0);
  assert.ok(result.longestStall < 1_000, `${result.longestStall} ms`);
});
