/**
 * Which addresses are kept of a tracker's name that has too many. In a file of its own, because it moves
 * the clock by which the machine's own addresses are read again.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { isAllowedAddress } from '../src/address-rules.js';
import { configure } from '../src/configure.js';
import { isPublicAddress } from '../src/public-address.js';
import { allowedAddresses } from '../src/tracker/allowed-addresses.js';
import { TrackerNames } from '../src/tracker/names.js';
import { PUBLIC } from './helpers/public-udp.js';

/** @param {string[]} addresses */
const found = (addresses) => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

test('of a name with too many addresses no other kind is used than if all had been kept', async (t) => {
  /** @type {Array<[number[], (i: number) => string]>} */
  const kinds = [
    [[0, 1, 11], (i) => `10.0.0.${i}`],
    [[0, 1, 11], (i) => `fd00::${i}`],
    [[0, 1, 10, 11], (i) => `2606:4700::${i}`],
    [[0, 1, 10, 11], (i) => `2a00:1450::${i}`],
    [[0, 1, 10, 11], (i) => `93.184.216.${i}`],
  ];
  /** @type {string[][]} */
  let lists = [[]];
  for (const [counts, write] of kinds) {
    const some = counts.map((count) => Array.from({ length: count }, (_, i) => write(i + 1)));
    lists = lists.flatMap((list) => some.map((more) => [...list, ...more]));
  }
  const names = [];
  for (const list of lists.filter((one) => one.length > 0).flatMap((one) => [one, one.toReversed()])) {
    const all = found(list);
    const open = list.filter((address) => isPublicAddress(address)).length;
    const kept = await new TrackerNames(async () => all).lookUp('many.test');
    names.push({ list, open, others: list.length - open, full: { ...all[0], all, lostPublic: false }, kept });
  }

  const read = os.networkInterfaces;
  const clock = performance.now.bind(performance);
  let shift = 0;
  t.mock.method(performance, 'now', () => clock() + shift);
  /** @type {string[]|null} */
  let own = null;
  t.mock.method(os, 'networkInterfaces', () => (own ? { eth0: found(own) } : read()));
  /**
   * Lifts the blocks, and sets the machine's own addresses.
   * @param {string[]|null} addresses null for what they really are
   */
  const setOwn = (addresses) => {
    configure({ blockedNetworks: [], blockIpv6: false });
    own = addresses;
    shift += 30_000;
    // Reads them, and shows that they are in force: the rest would pass without.
    for (const address of addresses ?? []) assert.equal(isAllowedAddress(address), false);
    assert.equal(isAllowedAddress(PUBLIC), true);
  };
  /** @param {any} answer @param {boolean} byCaller */
  const allowed = (answer, byCaller) => {
    try {
      const { local, answer: use } = allowedAddresses('many.test', answer, byCaller);
      return { local, address: use.address, all: use.all.map(({ address }) => address) };
    } catch {
      return null;
    }
  };

  let refusals = 0;
  const elevenOf = (/** @type {number} */ kind) => Array.from({ length: 11 }, (_, i) => kinds[kind][1](i + 1));
  try {
    for (const { mine = [], blockedNetworks = [], blockIpv6 = false } of [
      {},
      { blockIpv6: true },
      { blockedNetworks: ['2606:4700::/32'] },
      { blockedNetworks: ['2606:4700::/32', '2a00:1450::/32', '93.184.216.0/24'] },
      { mine: elevenOf(2) },
      { mine: [...elevenOf(2), ...elevenOf(4)] },
    ]) {
      setOwn(mine);
      configure({ blockedNetworks, blockIpv6 });
      for (const { list, open, others, full, kept } of names) {
        for (const byCaller of [true, false]) {
          const what = () => JSON.stringify({ list, mine, blockedNetworks, blockIpv6, byCaller });
          const right = allowed(full, byCaller);
          const got = allowed(kept, byCaller);
          if (open <= 10 && others <= 10) {
            assert.deepEqual(got, right, what());
          } else if (got) {
            assert.ok(right, what());
            assert.equal(got.local, right.local, what());
            assert.ok(
              got.all.every((address) => right.all.includes(address)),
              what(),
            );
          } else if (right) {
            assert.ok(open > 10, what());
            refusals += 1;
          }
        }
      }
    }
  } finally {
    setOwn(null);
  }
  assert.ok(refusals > 0, 'the names whose kept addresses are all refused are among these');
});
