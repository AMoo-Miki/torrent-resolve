import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { configure } from '../src/configure.js';
import { countKept, createConnectionShare, hostKey } from '../src/connections.js';
import { cpuTime } from './helpers/cpu-time.js';
import { settle, watch } from './helpers/fake-socket.js';
import { mockClock } from './helpers/mock-clock.js';
import { takeHost } from './helpers/take-host.js';

let shares = [];
let takes = [];
/** @type {string[]} the names of the connections that were ended, in order */
let ended = [];

function newShare() {
  const share = createConnectionShare();
  shares.push(share);
  return share;
}

function take(share, host) {
  const seen = watch(takeHost(share, host, new AbortController().signal));
  takes.push(seen);
  return seen;
}

/** Takes `count` slots for different hosts, letting the pace give them all. */
async function fill(advance, share, count, prefix) {
  const all = Array.from({ length: count }, (_unused, i) => take(share, `${prefix}-${i}`));
  for (let i = 0; i < Math.ceil(count / 20); i++) {
    await settle();
    advance(500);
  }
  await settle();
  return all.map((seen) => seen.value);
}

/** Takes a slot that the share can have at once. */
async function hold(share, host) {
  const seen = take(share, host);
  await settle();
  assert.equal(seen.state, 'resolved', `no slot for ${host}`);
  return seen.value;
}

function limit(slot, ms, name) {
  slot.lateAfter(ms, () => {
    ended.push(name);
    slot.release();
  });
}

const limitAll = (slots, ms, prefix) => {
  for (const [i, slot] of slots.entries()) limit(slot, ms, `${prefix}${i}`);
};

afterEach(async () => {
  for (const share of shares) share.end();
  await settle();
  for (const seen of takes) seen.value?.release?.();
  assert.deepEqual(countKept(), { waitingShares: 0, hosts: 0, late: 0 });
  shares = [];
  takes = [];
  ended = [];
  configure({ maxConnections: 1_000 });
});

test('with 751 open, a lookup at its 150 gets the place of one of its own', async (t) => {
  const advance = mockClock(t);
  const big = [];
  for (let i = 0; i < 5; i++) {
    const share = newShare();
    big.push({ share, slots: await fill(advance, share, 150, `big${i}`) });
  }
  const sixth = await hold(newShare(), 'sixth');
  limit(sixth, -10_000, 'sixth');
  for (const [i, { slots }] of big.entries()) limitAll(slots, -i, `big${i}:`);
  const next = take(big[0].share, 'next');
  await settle();
  assert.equal(next.state, 'resolved');
  assert.deepEqual(ended, ['big0:0']);
});

test('with a limit of 40, a lookup at its 30 gets the place of one of its own', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 40 });
  const a = newShare();
  const slots = await fill(advance, a, 30, 'a');
  limit(await hold(newShare(), 'b'), -10_000, 'b');
  limitAll(slots, 0, 'a');
  const next = take(a, 'next');
  await settle();
  assert.equal(next.state, 'resolved');
  assert.deepEqual(ended, ['a0']);
});

test('the longest late that frees the host is ended, passing over one that does not', async () => {
  const share = newShare();
  limit(await hold(share, 'elsewhere'), -9_000, 'elsewhere');
  const same = [];
  for (let i = 0; i < 4; i++) same.push(await hold(share, 'full'));
  limitAll(same, -1_000, 'full');
  limit(same[2], -2_000, 'full2');
  const next = take(share, 'full');
  await settle();
  assert.equal(next.state, 'resolved');
  assert.deepEqual(ended, ['full2']);
});

test('three late connections on other hosts free nothing for a fifth on a full one', async () => {
  const share = newShare();
  for (let i = 0; i < 4; i++) await hold(share, 'full');
  for (let i = 0; i < 3; i++) limit(await hold(share, `other-${i}`), 0, `other-${i}`);
  const next = take(share, 'full');
  await settle();
  assert.equal(next.state, 'waiting');
  assert.deepEqual(ended, []);
});

test('a host full with another lookup that is not late has nothing ended for it', async () => {
  const holder = newShare();
  for (let i = 0; i < 4; i++) await hold(holder, 'full');
  const share = newShare();
  limit(await hold(share, 'mine'), 0, 'mine');
  const next = take(share, 'full');
  await settle();
  assert.equal(next.state, 'waiting');
  assert.deepEqual(ended, []);
});

test('late connections are ended only when someone waits, and then at once', async () => {
  configure({ maxConnections: 4 });
  const share = newShare();
  for (let i = 0; i < 3; i++) limit(await hold(share, `a${i}`), 0, `a${i}`);
  await settle();
  assert.deepEqual(ended, []);
  let named = null;
  const seen = watch(share.take(() => named, new AbortController().signal));
  takes.push({ value: undefined });
  await settle();
  assert.deepEqual(ended, []);
  named = { hostKey: hostKey('new') };
  share.look();
  assert.deepEqual(ended, ['a0']);
  await settle();
  seen.value.slot.release();
});

test('late connections, peers waiting and room left: none is ended', async () => {
  const share = newShare();
  limit(await hold(share, 'a'), 0, 'a');
  await hold(share, 'b');
  await hold(newShare(), 'c');
  assert.deepEqual(ended, []);
});

test('a peer held back only by the pace has nothing ended for it', async (t) => {
  const advance = mockClock(t);
  const share = newShare();
  const slots = Array.from({ length: 20 }, (_unused, i) => take(share, `a${i}`));
  await settle();
  limitAll(
    slots.map((seen) => seen.value),
    0,
    'a',
  );
  const next = take(share, 'next');
  await settle();
  assert.equal(next.state, 'waiting');
  advance(500);
  await settle();
  assert.equal(next.state, 'resolved');
  assert.deepEqual(ended, []);
});

test("a lookup at 150 gets nothing from another lookup's late connections", async (t) => {
  const advance = mockClock(t);
  const a = newShare();
  await fill(advance, a, 150, 'a');
  limit(await hold(newShare(), 'b'), 0, 'b');
  const next = take(a, 'next');
  await settle();
  assert.equal(next.state, 'waiting');
  assert.deepEqual(ended, []);
});

test('a lookup over its share after the limit was lowered loses one to another, not to itself', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 40 });
  const a = newShare();
  const slots = await fill(advance, a, 30, 'a');
  const own = take(a, 'own');
  configure({ maxConnections: 30 });
  limitAll(slots, 0, 'a');
  await settle();
  assert.deepEqual(ended, []);
  const b = take(newShare(), 'b');
  await settle();
  assert.equal(b.state, 'resolved');
  assert.equal(own.state, 'waiting');
  assert.deepEqual(ended, ['a0']);
});

test('lowering the limit below what is open ends nothing', async () => {
  const share = newShare();
  for (let i = 0; i < 8; i++) limit(await hold(share, `a${i}`), 60_000, `a${i}`);
  configure({ maxConnections: 4 });
  const own = take(share, 'own');
  const other = take(newShare(), 'other');
  for (const seen of takes.slice(0, 8)) limit(seen.value, 0, 'a');
  await settle();
  assert.equal(own.state, 'waiting');
  assert.equal(other.state, 'waiting');
  assert.deepEqual(ended, []);
});

test('the one furthest ahead stays until another passes it', async () => {
  configure({ maxConnections: 4 });
  const share = newShare();
  const [a, b, c] = [await hold(share, 'a'), await hold(share, 'b'), await hold(share, 'c')];
  a.received(100);
  b.received(100);
  limit(a, -3_000, 'a');
  limit(b, -2_000, 'b');
  limit(c, -1_000, 'c');
  take(share, 'd');
  await settle();
  assert.deepEqual(ended, ['b'], 'a got to 100 first');
  c.received(50);
  take(share, 'e');
  await settle();
  assert.deepEqual(ended, ['b', 'c']);

  const e = takes.at(-1).value;
  const next = take(share, 'f');
  await settle();
  assert.equal(next.state, 'waiting', 'only the furthest ahead is late');
  e.received(101);
  assert.deepEqual(ended, ['b', 'c', 'a'], 'passed, it is ended at that moment');
  await settle();
  assert.equal(next.state, 'resolved');
});

test('when the one furthest ahead goes, the next furthest is spared', async () => {
  configure({ maxConnections: 5 });
  const share = newShare();
  const [a, b, c] = [await hold(share, 'a'), await hold(share, 'b'), await hold(share, 'c')];
  a.received(300);
  b.received(100);
  c.received(200);
  a.release();
  limit(c, -2_000, 'c');
  limit(b, -1_000, 'b');
  await hold(share, 'd');
  take(share, 'e');
  await settle();
  assert.deepEqual(ended, ['b']);
});

test('of two equally far when the one furthest ahead goes, the one that got there first is spared', async () => {
  configure({ maxConnections: 4 });
  const share = newShare();
  const [a, b, c] = [await hold(share, 'a'), await hold(share, 'b'), await hold(share, 'c')];
  a.received(300);
  b.received(100);
  c.received(100);
  a.release();
  limit(b, -2_000, 'b');
  limit(c, -1_000, 'c');
  await hold(share, 'd');
  take(share, 'e');
  await settle();
  assert.deepEqual(ended, ['c']);
});

test('the one furthest ahead is ended for another lookup once it is the only one left', async () => {
  const share = newShare();
  const furthest = await hold(share, 'full');
  const second = await hold(share, 'b');
  furthest.received(100);
  limit(furthest, 0, 'furthest');
  const other = newShare();
  for (let i = 0; i < 3; i++) await hold(other, 'full');
  const next = take(other, 'full');
  await settle();
  assert.deepEqual(ended, []);
  second.release();
  await settle();
  assert.deepEqual(ended, ['furthest']);
  assert.equal(next.state, 'resolved');
});

test('while more is open than the limit, a lookup within its share loses none of its own', async () => {
  const share = newShare();
  for (let i = 0; i < 3; i++) limit(await hold(share, `a${i}`), 0, `a${i}`);
  const other = newShare();
  for (let i = 0; i < 6; i++) await hold(other, `b${i}`);
  configure({ maxConnections: 8 });
  const next = take(share, 'c');
  await settle();
  assert.equal(next.state, 'waiting');
  assert.deepEqual(ended, []);
});

test("a lookup with 10 gets another's place as long as that leaves the last quarter free", async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 40 });
  const ten = newShare();
  await fill(advance, ten, 10, 'a');
  const [late] = await fill(advance, newShare(), 20, 'b');
  const more = await hold(newShare(), 'd');
  limit(late, 0, 'b0');
  const next = take(ten, 'c');
  await settle();
  assert.deepEqual(ended, [], 'with 31 open');
  more.release();
  await settle();
  assert.deepEqual(ended, ['b0'], 'with 30 open');
  assert.equal(next.state, 'resolved');
});

test("a lookup that could only end its own looks at the others' once it may", async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 16 });
  const big = newShare();
  const own = await fill(advance, big, 12, 'a');
  limit(own[0], 0, 'own');
  const other = newShare();
  for (let i = 0; i < 4; i++) limit(await hold(other, 'full'), 0, `full${i}`);
  const next = take(big, 'full');
  await settle();
  assert.deepEqual(ended, []);
  for (const slot of own.slice(1, 4)) slot.release();
  await settle();
  assert.deepEqual(ended, ['full0']);
  assert.equal(next.state, 'resolved');
});

test('a late connection is found although 1,001 other hosts were named since the last search', async () => {
  const share = newShare();
  const slots = [];
  for (let i = 0; i < 4; i++) slots.push(await hold(share, 'full'));
  // One to look at, so that there is a search, which finds nothing.
  limit(await hold(newShare(), 'idle'), 0, 'idle');
  const next = take(share, 'full');
  await settle();
  configure({ maxConnections: 2 });
  limit(slots[0], 0, 'full0');
  for (let i = 0; i < 1_001; i++) share.look(`other-${i}`);
  configure({ maxConnections: 1_000 });
  await settle();
  assert.deepEqual(ended, ['full0']);
  assert.equal(next.state, 'resolved');
});

test('with 50 lookups that wait for full hosts only, an event is not a search for each of them', async (t) => {
  const advance = mockClock(t);
  const HOSTS = 100;
  const holders = Array.from({ length: 4 }, () => newShare());
  const held = [];
  for (const share of holders) held.push(await fill(advance, share, HOSTS, 'full'));
  // These are late, and to end one of them helps nobody.
  const idle = await fill(advance, newShare(), 100, 'idle');
  limitAll(idle, 0, 'idle');
  let asked = 0;
  const full = new Set(Array.from({ length: HOSTS }, (_unused, i) => `full-${i}`));
  const choose = (hasRoom) => {
    asked += 1;
    for (const host of full) if (hasRoom(host)) return { hostKey: host };
    return null;
  };
  const waitsFor = (host) => {
    asked += 1;
    return full.has(host);
  };
  for (let i = 0; i < 50; i++) {
    const waiting = newShare().take(choose, new AbortController().signal, waitsFor);
    takes.push(watch(waiting.then(({ slot }) => slot)));
  }
  await settle();
  asked = 0;
  for (const slot of idle.slice(0, 50)) slot.release();
  // Two that are not late pass each other, on hosts that are waited for.
  const [one, two] = held[0];
  for (let bytes = 1; bytes <= 50; bytes++) (bytes % 2 ? one : two).received(bytes);
  await settle();
  assert.equal(asked, 0);
  assert.deepEqual(ended, []);
});

test('with no bytes at all, none is spared', async () => {
  configure({ maxConnections: 3 });
  const share = newShare();
  const slots = [await hold(share, 'a'), await hold(share, 'b')];
  for (const slot of slots) slot.received(0);
  limitAll(slots, 0, 'x');
  take(share, 'c');
  await settle();
  assert.deepEqual(ended, ['x0']);
});

test('a lookup with one connection spares none', async () => {
  configure({ maxConnections: 1 });
  const share = newShare();
  const slot = await hold(share, 'a');
  slot.received(100);
  limit(slot, 0, 'a');
  const next = take(share, 'b');
  await settle();
  assert.equal(next.state, 'resolved');
  assert.deepEqual(ended, ['a']);
});

test('a connection that has caught up is late no longer', async () => {
  configure({ maxConnections: 1 });
  const share = newShare();
  const slot = await hold(share, 'a');
  limit(slot, 0, 'a');
  limit(slot, 60_000, 'a');
  assert.equal(countKept().late, 1);
  const next = take(share, 'b');
  await settle();
  assert.equal(next.state, 'waiting');
  assert.deepEqual(ended, []);
});

test('one that gets further without catching up is still the first to be ended', async () => {
  configure({ maxConnections: 3 });
  const share = newShare();
  const [a, b] = [await hold(share, 'a'), await hold(share, 'b')];
  limit(a, -2_000, 'a');
  limit(b, -1_000, 'b');
  limit(a, -500, 'a');
  take(share, 'c');
  await settle();
  assert.deepEqual(ended, ['a']);
});

test('end is called once, and the release inside it gives the slot to no one else', async () => {
  configure({ maxConnections: 4 });
  const a = newShare();
  const slots = [await hold(a, 'a0'), await hold(a, 'a1'), await hold(a, 'a2')];
  await hold(newShare(), 'full');
  const mine = take(a, 'mine');
  const theirs = take(newShare(), 'theirs');
  await settle();
  let calls = 0;
  slots[0].lateAfter(0, () => {
    calls += 1;
    slots[0].release();
  });
  await settle();
  assert.equal(calls, 1);
  assert.equal(mine.state, 'resolved');
  assert.equal(theirs.state, 'waiting');
  slots[0].lateAfter(0, () => assert.fail('a released slot'));
  slots[0].received(10);
  assert.equal(countKept().late, 0);
});

test('a timer that fires makes the connection late', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  const share = newShare();
  limit(await hold(share, 'a'), 3_000, 'a');
  const next = take(share, 'b');
  advance(2_999);
  await settle();
  assert.deepEqual(ended, []);
  advance(1);
  await settle();
  assert.deepEqual(ended, ['a']);
  assert.equal(next.state, 'resolved');
});

test('with 1,000 late connections and 50 lookups waiting, a place costs under 1 ms', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 2_000 });
  const lookups = [];
  for (let i = 0; i < 50; i++) {
    const share = newShare();
    lookups.push({ share, slots: await fill(advance, share, 20, `l${i}`) });
  }
  configure({ maxConnections: 1_000 });
  const waiting = lookups.flatMap(({ share }, i) =>
    Array.from({ length: 20 }, (_unused, j) => take(share, `w${i}-${j}`)),
  );
  await settle();
  advance(500);
  const slots = lookups.flatMap(({ slots: held }) => held);
  const before = cpuTime();
  limitAll(slots, 0, 'x');
  const spent = cpuTime() - before;
  await settle();
  assert.equal(ended.length, 1_000);
  assert.equal(waiting.filter((seen) => seen.state === 'resolved').length, 1_000);
  assert.ok(spent < 1_000, `${spent} ms`);
});
