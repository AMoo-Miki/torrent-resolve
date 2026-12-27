import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChild } from './helpers/run-child.js';

test('differs from the old parser only in the intended ways, over 8,000 valid and changed torrents', async () => {
  const tally = await runChild('torrent-differential.js', []);
  assert.equal(tally.cases, 8000);
  // Each kind of outcome must actually have happened, or the comparison proves little.
  assert.ok(tally.equal > 2000, JSON.stringify(tally));
  for (const kind of ['bothReject', 'infoHash', 'length', 'date', 'zero', 'loose', 'trailing', 'device', 'drive']) {
    assert.ok(tally[kind] > 5, JSON.stringify(tally));
  }
});
