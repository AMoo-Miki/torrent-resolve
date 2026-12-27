/** Hostile DNS answers, and what is left after a search, each in a process of its own. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChild } from './helpers/run-child.js';

test('a DNS answer that is malformed, cut short or holds 1,000 addresses gives at most one peer', async () => {
  const { peers } = await runChild('peer-names-case.js', ['hostile'], { timeoutMs: 30_000 });
  for (const host of peers) assert.match(host, /^11\./);
  assert.ok(peers.length <= 4, `${peers}`);
  assert.equal(peers.filter((host) => host.startsWith('11.1.')).length, 1);
});

test('a search that ends while names wait and run leaves nothing, and the script ends by itself', async () => {
  const startedAt = performance.now();
  const { asked, peers } = await runChild('peer-names-case.js', ['end'], { timeoutMs: 10_000 });
  assert.deepEqual([asked, peers], [4, []]);
  assert.ok(performance.now() - startedAt < 4_000, 'a lookup kept it running');
});
