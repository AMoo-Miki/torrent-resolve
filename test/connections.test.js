import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { configure } from '../src/configure.js';
import { createConnectionShare, hostKey, leaveHalfMade, countKept } from '../src/connections.js';
import { TorrentResolveError } from '../src/errors.js';
import { FakeSocket, settle, watch } from './helpers/fake-socket.js';
import { mockClock } from './helpers/mock-clock.js';
import { takeHost } from './helpers/take-host.js';

/** @type {Array<ReturnType<typeof createConnectionShare>>} */
let shares = [];
/** @type {Array<ReturnType<typeof watch>>} */
let takes = [];
/** @type {FakeSocket[]} */
let halfMade = [];

/** Leaves a new half-made socket, holding `slot`. */
function leave(slot) {
  const socket = new FakeSocket();
  halfMade.push(socket);
  leaveHalfMade(socket, slot);
  return socket;
}

function newShare() {
  const share = createConnectionShare();
  shares.push(share);
  return share;
}

function take(share, host, signal = new AbortController().signal) {
  const seen = watch(takeHost(share, host, signal));
  takes.push(seen);
  return seen;
}

/** Takes `count` slots, each for a different host. */
function takeMany(share, count, prefix = 'peer') {
  return Array.from({ length: count }, (_unused, i) => take(share, `${prefix}-${i}`));
}

/** Asks for `count` slots through shares of 10, which neither the pace nor the reserve holds back. */
function takeThroughSmallShares(count, prefix = 'small') {
  return Array.from({ length: count / 10 }, (_unused, i) => takeMany(newShare(), 10, `${prefix}-${i}`)).flat();
}

const resolved = (list) => list.filter((seen) => seen.state === 'resolved').length;

// The limit, the slots and the left sockets belong to the whole process.
afterEach(async () => {
  for (const share of shares) share.end();
  for (const socket of halfMade) socket.emit('close');
  await settle();
  for (const seen of takes) seen.value?.release?.();
  shares = [];
  takes = [];
  halfMade = [];
  configure({ maxConnections: 1_000 });
});

test('the limit is 1,000 until configured', async () => {
  const all = takeThroughSmallShares(1_100);
  await settle();
  assert.equal(resolved(all), 1_000);
});

test('configure rejects everything but a whole number from 1, and changes nothing when it does', async () => {
  configure({ maxConnections: 2 });
  const bad = [
    undefined,
    null,
    5,
    'maxConnections',
    true,
    () => {},
    [],
    [5],
    { maxConnection: 5 },
    { maxConnections: 5, other: 1 },
    { [Symbol('maxConnections')]: 5 },
    { maxConnections: undefined },
    { maxConnections: null },
    { maxConnections: 0 },
    { maxConnections: -1 },
    { maxConnections: 1.5 },
    { maxConnections: Number.NaN },
    { maxConnections: Number.POSITIVE_INFINITY },
    { maxConnections: Number.MAX_SAFE_INTEGER + 1 },
    { maxConnections: '5' },
    { maxConnections: 5n },
    { maxConnections: Object.create(null) },
  ];
  for (const [index, options] of bad.entries()) {
    assert.throws(() => configure(options), TorrentResolveError, `bad value #${index}`);
  }
  assert.throws(() => configure(), TorrentResolveError);

  const all = takeMany(newShare(), 1, 'a').concat(takeMany(newShare(), 5, 'b'));
  await settle();
  assert.equal(resolved(all), 2);
});

test('configure accepts the two ends of the range, and an empty object changes nothing', async () => {
  configure({ maxConnections: Number.MAX_SAFE_INTEGER });
  configure({});
  const many = takeThroughSmallShares(500);
  await settle();
  assert.equal(resolved(many), 500);
  configure({ maxConnections: 1 });
});

test('raising the limit lets waiting requests in at once', async () => {
  configure({ maxConnections: 4 });
  const all = takeMany(newShare(), 10);
  await settle();
  assert.equal(resolved(all), 3);
  configure({ maxConnections: 8 });
  await settle();
  assert.equal(resolved(all), 6);
});

test('lowering the limit below what is open gives out nothing until enough are released', async () => {
  configure({ maxConnections: 8 });
  const share = newShare();
  const open = takeMany(share, 6);
  await settle();
  configure({ maxConnections: 4 });
  const next = take(newShare(), 'late');
  await settle();
  assert.equal(resolved(open), 6, 'lowering closes nothing');
  for (const seen of open.slice(0, 2)) seen.value.release();
  await settle();
  assert.equal(next.state, 'waiting', '4 are still open and the limit is 4');
  open[2].value.release();
  await settle();
  assert.equal(next.state, 'resolved');
});

test('the limit holds over three shares, left sockets included', async () => {
  configure({ maxConnections: 8 });
  const first = takeMany(newShare(), 4, 'a');
  await settle();
  for (const seen of first.slice(0, 2)) leave(seen.value);
  const rest = [...takeMany(newShare(), 4, 'b'), ...takeMany(newShare(), 4, 'c')];
  await settle();
  assert.equal(resolved(first) + resolved(rest), 8);
});

test('one share stops at three quarters of the limit, rounded down', async () => {
  configure({ maxConnections: 10 });
  const all = takeMany(newShare(), 20);
  await settle();
  assert.equal(resolved(all), 7);
});

test('with a limit of 1 a share still gets 1', async () => {
  configure({ maxConnections: 1 });
  const all = takeMany(newShare(), 3);
  await settle();
  assert.equal(resolved(all), 1);
});

test('a second release does nothing', async () => {
  configure({ maxConnections: 1 });
  const share = newShare();
  const all = takeMany(share, 3);
  await settle();
  const slot = all[0].value;
  slot.release();
  slot.release();
  await settle();
  assert.equal(resolved(all), 2);
});

test('free slots go to waiting shares in turn, and first come first served within one', async () => {
  configure({ maxConnections: 4 });
  const holder = takeMany(newShare(), 3, 'hold');
  const filler = take(newShare(), 'fill');
  await settle();
  const order = [];
  const [a, b] = [newShare(), newShare()];
  for (const [share, name] of [
    [a, 'a1'],
    [a, 'a2'],
    [a, 'a3'],
    [b, 'b1'],
    [b, 'b2'],
  ]) {
    take(share, name);
    takes.at(-1).name = name;
  }
  const waiting = takes.slice(-5);
  for (const slot of [...holder, filler]) {
    slot.value.release();
    await settle();
    for (const seen of waiting) {
      if (seen.state === 'resolved' && !order.includes(seen.name)) order.push(seen.name);
    }
  }
  assert.deepEqual(order, ['a1', 'b1', 'a2', 'b2']);
});

for (const [label, hosts, other] of [
  ['one address', Array(5).fill('192.0.2.1'), '192.0.2.2'],
  [
    'one IPv6 /64, however written',
    [
      '2001:db8:0:1::1',
      '2001:DB8:0:1:0:0:0:2',
      '2001:0db8:0000:0001:ffff:ffff:ffff:ffff',
      '2001:db8:0:1::4%eth0',
      '2001:db8:0:1:5::',
    ],
    '2001:db8:0:2::1',
  ],
  [
    'an IPv4 address and its ::ffff: forms',
    ['1.2.3.4', '::ffff:1.2.3.4', '::FFFF:0102:0304', '0:0:0:0:0:ffff:1.2.3.4', '::ffff:1.2.3.4'],
    '::ffff:1.2.3.5',
  ],
  [
    'a host name in any case',
    ['Peer.Example', 'peer.example', 'PEER.EXAMPLE', 'peer.EXAMPLE', 'peer.example'],
    'peer.example.org',
  ],
]) {
  test(`a fifth connection to ${label} waits, and other hosts pass it`, async () => {
    const share = newShare();
    const same = hosts.map((host) => take(share, host));
    const passer = take(share, other);
    await settle();
    assert.equal(resolved(same), 4);
    assert.equal(same[4].state, 'waiting');
    assert.equal(passer.state, 'resolved');
    same[0].value.release();
    await settle();
    assert.equal(same[4].state, 'resolved');
  });
}

test('the four per host are counted over the whole program', async () => {
  const [a, b] = [newShare(), newShare()];
  const all = [...Array(3).fill(a), ...Array(3).fill(b)].map((share) => take(share, '192.0.2.9'));
  await settle();
  assert.equal(resolved(all), 4);
});

test('take aborted while waiting leaves the queue empty and the count right', async () => {
  configure({ maxConnections: 1 });
  const holder = take(newShare(), 'hold');
  await settle();
  const share = newShare();
  const controller = new AbortController();
  const gone = [take(share, 'x', controller.signal), take(share, 'y', controller.signal)];
  controller.abort();
  const next = take(newShare(), 'next');
  await settle();
  assert.deepEqual(
    gone.map((seen) => seen.state),
    ['rejected', 'rejected'],
  );
  assert.equal(next.state, 'waiting');
  holder.value.release();
  await settle();
  assert.equal(next.state, 'resolved', 'the slot did not go to an aborted request');
});

test('take with a signal already aborted, or after end, rejects and takes nothing', async () => {
  configure({ maxConnections: 1 });
  const share = newShare();
  const aborted = take(share, 'x', AbortSignal.abort());
  share.end();
  share.end();
  const ended = take(share, 'y');
  const next = take(newShare(), 'z');
  await settle();
  assert.equal(aborted.state, 'rejected');
  assert.equal(ended.state, 'rejected');
  assert.equal(next.state, 'resolved');
});

test('end rejects what is waiting, and slots already given stay taken until released', async () => {
  configure({ maxConnections: 4 });
  const share = newShare();
  const all = takeMany(share, 5);
  await settle();
  share.end();
  const other = takeMany(newShare(), 3, 'other');
  await settle();
  assert.deepEqual(
    all.map((seen) => seen.state),
    ['resolved', 'resolved', 'resolved', 'rejected', 'rejected'],
  );
  assert.equal(resolved(other), 1);
  all[0].value.release();
  await settle();
  assert.equal(resolved(other), 2);
});

test('no abort listener is left on the signal once nothing waits on it', async () => {
  configure({ maxConnections: 1 });
  const controller = new AbortController();
  let listeners = 0;
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    listeners += 1;
    add(...args);
  };
  signal.removeEventListener = (...args) => {
    listeners -= 1;
    remove(...args);
  };
  const share = newShare();
  const all = [take(share, 'a', signal), take(share, 'b', signal), take(share, 'c', signal)];
  await settle();
  assert.equal(listeners, 1, 'one listener however many wait');
  all[0].value.release();
  await settle();
  share.end();
  assert.equal(listeners, 0);
});

for (const [how, act] of [
  ['connects', (socket) => socket.emit('connect')],
  [
    'fails',
    (socket) => {
      socket.emit('error', new Error('ECONNREFUSED'));
      socket.emit('close');
    },
  ],
  ['closes', (socket) => socket.emit('close')],
]) {
  test(`a left socket that ${how} releases its slot once and leaves the set`, async () => {
    configure({ maxConnections: 1 });
    const share = newShare();
    const all = takeMany(share, 3);
    await settle();
    const socket = new FakeSocket();
    socket.setTimeout(8_000);
    leaveHalfMade(socket, all[0].value);
    assert.equal(socket.referenced, false);
    assert.equal(socket.timeoutMs, 0, 'its own timeout is off');
    assert.equal(socket.destroyCount, 0);
    await settle();
    assert.equal(resolved(all), 1, 'a left socket still holds its slot');

    act(socket);
    await settle();
    assert.equal(resolved(all), 2);
    assert.equal(socket.destroyCount, how === 'connects' ? 1 : 0);
    socket.emit('close');
    await settle();
    assert.equal(resolved(all), 2, 'released once');

    assert.doesNotThrow(() => socket.emit('error', new Error('late')));
    assert.doesNotThrow(() => socket.emit('error', new Error('later still')));
  });
}

test('a socket can be left with no slot to release', () => {
  const socket = new FakeSocket();
  leaveHalfMade(socket);
  assert.doesNotThrow(() => socket.emit('error', new Error('ECONNREFUSED')));
});

/** Gives every share's pace time to hand out all it is going to. */
async function runOutThePace(advance) {
  for (let i = 0; i < 60; i++) {
    await settle();
    advance(500);
  }
  await settle();
}

test('with a limit of 200, two ended lookups leave a third able to connect at once', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 200 });
  for (const prefix of ['first', 'second']) {
    const share = newShare();
    const all = takeMany(share, 200, prefix);
    await runOutThePace(advance);
    // It ends with every connection it was given still half-made.
    share.end();
    await settle();
    for (const seen of all) if (seen.state === 'resolved') leave(seen.value);
  }
  const third = take(newShare(), 'third');
  await settle();
  assert.equal(third.state, 'resolved');
});

test('the last quarter of the limit goes only to shares holding fewer than 10', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 80 });
  const big = takeMany(newShare(), 80, 'big');
  await runOutThePace(advance);
  assert.equal(resolved(big), 60, 'three quarters, and nothing of the last one');
  const second = takeMany(newShare(), 80, 'second');
  await runOutThePace(advance);
  assert.equal(resolved(second), 10, 'up to 10 from the last quarter');
  const third = takeMany(newShare(), 80, 'third');
  await runOutThePace(advance);
  assert.equal(resolved(third), 10);
});

for (const limit of [1, 2, 3, 4]) {
  test(`with a limit of ${limit} a lookup can still connect`, async () => {
    configure({ maxConnections: limit });
    const first = takeMany(newShare(), 5);
    await settle();
    assert.equal(resolved(first), Math.max(1, Math.floor((limit * 3) / 4)));
    const second = take(newShare(), 'second');
    await settle();
    assert.equal(second.state, limit === 1 ? 'waiting' : 'resolved');
  });
}

test('a share is given 20 slots, then 20 more every 500 ms, and never more at once', async (t) => {
  const advance = mockClock(t);
  const all = takeMany(newShare(), 100);
  await settle();
  assert.equal(resolved(all), 20);
  advance(499);
  await settle();
  assert.equal(resolved(all), 20);
  advance(1);
  await settle();
  assert.equal(resolved(all), 40);
  advance(500);
  await settle();
  assert.equal(resolved(all), 60);
});

test('places unused do not add up, and a place is spent when the slot is given', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 1 });
  const holder = take(newShare(), 'hold');
  const share = newShare();
  configure({ maxConnections: 1 });
  const all = takeMany(share, 100);
  advance(5_000); // nothing is given, so nothing is spent
  await settle();
  assert.equal(resolved(all), 0);
  configure({ maxConnections: 100 });
  await settle();
  assert.equal(resolved(all), 20);
  assert.equal(holder.state, 'resolved');
});

test('the 500 ms count from the first place spent, not the last', async (t) => {
  const advance = mockClock(t);
  const share = newShare();
  const all = takeMany(share, 1);
  await settle();
  advance(400);
  all.push(...takeMany(share, 40));
  await settle();
  assert.equal(resolved(all), 20);
  advance(99);
  await settle();
  assert.equal(resolved(all), 20);
  advance(1);
  await settle();
  assert.equal(resolved(all), 40);
});

test('a wall clock set back or forward neither stalls the pace nor hurries it', async (t) => {
  const advance = mockClock(t);
  let wallClock = 7_200_000;
  t.mock.method(Date, 'now', () => wallClock);
  const all = takeMany(newShare(), 60);
  await settle();
  wallClock -= 3_600_000;
  advance(500);
  await settle();
  assert.equal(resolved(all), 40);
  wallClock += 7_200_000;
  await settle();
  assert.equal(resolved(all), 40);
});

test('a share has a timer only while the pace holds something back', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  const share = newShare();
  takeMany(share, 20);
  await settle();
  assert.equal(timers(), before, 'nothing waits');

  configure({ maxConnections: 20 });
  const controller = new AbortController();
  const held = take(share, 'held-by-the-limit', controller.signal);
  await settle();
  assert.equal(held.state, 'waiting');
  assert.equal(timers(), before + 1, 'the pace holds it too');
  controller.abort();
  assert.equal(timers(), before);

  take(share, 'again');
  assert.equal(timers(), before + 1);
  share.end();
  assert.equal(timers(), before);
});

/** The timers and the monotonic clock, moved separately, as they are when a timer is late or early. */
function mockClockAndTimers(t) {
  const clock = { now: 0 };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => clock.now);
  return clock;
}

test('a request aborted when the pace is due but its timer is late does not strand the others', async (t) => {
  const clock = mockClockAndTimers(t);
  const share = newShare();
  takeMany(share, 20);
  const controller = new AbortController();
  const gone = take(share, 'gone', controller.signal);
  const kept = take(share, 'kept');
  clock.now = 600; // due, but the timer has not fired yet
  controller.abort();
  await settle();
  assert.equal(gone.state, 'rejected');
  t.mock.timers.tick(500);
  await settle();
  assert.equal(kept.state, 'resolved');
});

test('a timer that fires early is set again for what is left', async (t) => {
  const clock = mockClockAndTimers(t);
  const all = takeMany(newShare(), 21);
  clock.now = 499;
  t.mock.timers.tick(500);
  await settle();
  assert.equal(resolved(all), 20);
  clock.now = 500;
  t.mock.timers.tick(1);
  await settle();
  assert.equal(resolved(all), 21);
});

for (const [limit, most] of [
  [undefined, 150],
  [1_000, 150],
  [200, 150],
  [40, 30],
  [1, 1],
]) {
  test(`one share stops at ${most} with ${limit === undefined ? 'the default limit' : `a limit of ${limit}`}`, async (t) => {
    const advance = mockClock(t);
    if (limit !== undefined) configure({ maxConnections: limit });
    const all = takeMany(newShare(), 1_000);
    await runOutThePace(advance);
    assert.equal(resolved(all), most);
  });
}

test('shares holding 10 or more stop where the last quarter begins, and one holding 9 gets one more', async (t) => {
  const advance = mockClock(t);
  configure({ maxConnections: 200 });
  const first = takeMany(newShare(), 100, 'first');
  await runOutThePace(advance);
  const second = takeMany(newShare(), 80, 'second');
  await runOutThePace(advance);
  assert.equal(resolved(first), 100);
  assert.equal(resolved(second), 50, 'the two together stop at 150 of 200');

  const share = newShare();
  const nine = takeMany(share, 9, 'third');
  await runOutThePace(advance);
  assert.equal(resolved(nine), 9);
  const tenth = take(share, 'tenth');
  const eleventh = take(share, 'eleventh');
  await runOutThePace(advance);
  assert.equal(tenth.state, 'resolved');
  assert.equal(eleventh.state, 'waiting');
});

test('after many lookups have ended and their slots are released, nothing is kept for them', async () => {
  configure({ maxConnections: 8 });
  for (let lookupNumber = 0; lookupNumber < 100; lookupNumber++) {
    const share = newShare();
    const all = takeMany(share, 10, `lookup-${lookupNumber}`);
    const controller = new AbortController();
    take(share, `aborted-${lookupNumber}`, controller.signal);
    await settle();
    if (lookupNumber % 2) controller.abort();
    share.end();
    await settle();
    for (const [i, seen] of all.entries()) {
      if (seen.state !== 'resolved') continue;
      // Some of its connections are released, and some are left half-made and settle later.
      if (i % 2) seen.value.release();
      else leave(seen.value);
    }
    if (lookupNumber % 3 === 0) {
      for (const socket of halfMade.splice(0)) socket.emit('close');
    }
  }
  for (const socket of halfMade.splice(0)) socket.emit('close');
  await settle();
  assert.deepEqual(countKept(), { waitingShares: 0, hosts: 0, late: 0 });
});

test('choose is asked only when a slot can be given, and its choice comes with the slot', async () => {
  configure({ maxConnections: 1 });
  const holder = take(newShare(), 'hold');
  await settle();
  let asked = 0;
  const chosen = { hostKey: 'mine', more: 1 };
  const seen = watch(
    newShare().take(() => {
      asked += 1;
      return chosen;
    }, new AbortController().signal),
  );
  takes.push(seen);
  await settle();
  assert.equal(asked, 0);
  holder.value.release();
  await settle();
  assert.equal(asked, 1);
  assert.equal(seen.value.chosen, chosen);
  seen.value.slot.release();
});

test('a request with nothing to choose waits until look, and others pass it', async () => {
  const share = newShare();
  let ready = null;
  const seen = watch(share.take(() => ready, new AbortController().signal));
  const other = take(newShare(), 'other');
  await settle();
  assert.equal(seen.state, 'waiting');
  assert.equal(other.state, 'resolved');
  ready = { hostKey: 'late' };
  await settle();
  assert.equal(seen.state, 'waiting');
  share.look();
  await settle();
  assert.equal(seen.state, 'resolved');
  seen.value.slot.release();
});

test('choose is told which hosts have room', async () => {
  const share = newShare();
  const full = Array.from({ length: 4 }, () => take(share, '192.0.2.1'));
  await settle();
  const answers = [];
  const seen = watch(
    newShare().take((hasRoom) => {
      answers.push([hasRoom(hostKey('192.0.2.1')), hasRoom(hostKey('192.0.2.2'))]);
      return null;
    }, new AbortController().signal),
  );
  await settle();
  assert.deepEqual(answers, [[false, true]]);
  assert.equal(resolved(full), 4);
  assert.equal(seen.state, 'waiting');
});

test('look after end asks nothing', async () => {
  const share = newShare();
  let asked = 0;
  const seen = watch(
    share.take(() => {
      asked += 1;
      return null;
    }, new AbortController().signal),
  );
  share.end();
  share.look();
  await settle();
  assert.equal(seen.state, 'rejected');
  assert.equal(asked, 1);
  assert.deepEqual(countKept(), { waitingShares: 0, hosts: 0, late: 0 });
});
