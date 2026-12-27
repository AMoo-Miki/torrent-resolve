import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChild } from './helpers/run-child.js';

test('differs from magnet-uri only in the intended ways', async () => {
  const { compared, accepted, damaged, seen } = await runChild('magnet-differential.js', []);
  assert.ok(damaged >= 5000, `only ${damaged} damaged magnets`);
  assert.ok(accepted > compared / 4 && accepted < compared, `${accepted} of ${compared} accepted`);
  for (const [kind, count] of Object.entries(seen)) assert.ok(count > 0, `never saw: ${kind}`);
});
