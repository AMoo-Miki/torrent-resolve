/** Looking up tracker names. Every lookup is one the test answers itself. */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { TorrentResolveError } from '../src/errors.js';
import { lookUpTrackerHost, TrackerNames } from '../src/tracker/names.js';
import { mockClock } from './helpers/mock-clock.js';
import { runSource } from './helpers/run-child.js';

const V4 = { address: '10.0.0.1', family: 4 };
const V6 = { address: '2001:db8::1', family: 6 };

/** What `lookUp` gives for one of `all` the addresses of a name. */
const answerOf = (/** @type {object} */ one, /** @type {object[]} */ all = [one]) => ({
  ...one,
  all,
  lostPublic: false,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A `lookup` that answers only when the test says so. */
function fakeLookup() {
  /** @type {Array<{host: string, options: any, answer: (found?: object[]) => void, fail: (error?: Error) => void}>} */
  const calls = [];
  const lookup = (/** @type {string} */ host, /** @type {any} */ options) =>
    new Promise((resolve, reject) => {
      calls.push({
        host,
        options,
        answer: (found = [V4]) => resolve(found),
        fail: (error = new Error(`no such name: ${host}`)) => reject(error),
      });
    });
  return { calls, names: new TrackerNames(lookup), hosts: () => calls.map((call) => call.host) };
}

/** @param {Promise<any>} promise */
function watch(promise) {
  /** @type {{state: string, value?: any, error?: any}} */
  const outcome = { state: 'waiting' };
  promise.then(
    (value) => Object.assign(outcome, { state: 'resolved', value }),
    (error) => Object.assign(outcome, { state: 'rejected', error }),
  );
  return outcome;
}

/** @param {ReturnType<typeof fakeLookup>} fake @param {object} owner @param {string[]} hosts @param {boolean} [first] */
const ask = (fake, owner, hosts, first) => hosts.map((host) => watch(fake.names.lookUp(host, { owner, first })));

test('ten who ask for one name share a lookup, and the answer is used for 5 minutes', async (t) => {
  const advance = mockClock(t);
  const fake = fakeLookup();
  const owner = {};
  const ten = ask(fake, owner, Array(5).fill('Tracker.Example')).concat(
    ask(fake, {}, Array(5).fill('tracker.example')),
  );
  assert.deepEqual(fake.hosts(), ['tracker.example']);
  assert.deepEqual(fake.calls[0].options, { all: true });
  fake.calls[0].answer();
  await flush();
  for (const outcome of ten) assert.deepEqual(outcome.value, answerOf(V4));

  advance(4 * 60_000 + 59_000);
  assert.deepEqual(await fake.names.lookUp('TRACKER.example', { owner }), answerOf(V4));
  assert.equal(fake.calls.length, 1);
  advance(2_000);
  ask(fake, owner, ['tracker.example']);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].answer();
});

test('a quick failure is not remembered, and all who waited are told its cause', async (t) => {
  mockClock(t);
  const fake = fakeLookup();
  const both = [...ask(fake, {}, ['gone.example']), ...ask(fake, {}, ['gone.example'])];
  const cause = new Error('ENOTFOUND');
  fake.calls[0].fail(cause);
  await flush();
  for (const outcome of both) {
    assert.ok(outcome.error instanceof TorrentResolveError);
    assert.match(outcome.error.message, /gone\.example/);
    assert.equal(outcome.error.cause, cause);
  }
  ask(fake, {}, ['gone.example']);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].fail();
});

test('a failure that took more than 5 seconds is remembered for 1 minute', async (t) => {
  const advance = mockClock(t);
  const fake = fakeLookup();
  const [early] = ask(fake, {}, ['slow.example']);
  advance(3_000);
  const [late] = ask(fake, {}, ['slow.example']);
  advance(3_000);
  const cause = new Error('ETIMEOUT');
  fake.calls[0].fail(cause);
  await flush();
  assert.match(early.error.message, /slow\.example took more than 5 seconds/);
  assert.equal(late.error.cause, cause);

  advance(59_000);
  await assert.rejects(fake.names.lookUp('slow.example'), (error) => error === late.error);
  assert.equal(fake.calls.length, 1);
  advance(1_001);
  ask(fake, {}, ['slow.example']);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].answer();
});

test('a failure after exactly 5 seconds is not remembered', async (t) => {
  const advance = mockClock(t);
  const fake = fakeLookup();
  ask(fake, {}, ['edge.example']);
  advance(5_000);
  fake.calls[0].fail();
  await flush();
  ask(fake, {}, ['edge.example']);
  assert.equal(fake.calls.length, 2);
  fake.calls[1].answer();
});

test('an IPv4 address is taken before an IPv6 one, and no address at all is a failure', async () => {
  for (const [found, expected] of [
    [[V4, V6], answerOf(V4, [V4, V6])],
    [[V6, V4], answerOf(V4, [V6, V4])],
    [[V6], answerOf(V6)],
  ]) {
    const fake = fakeLookup();
    const answer = fake.names.lookUp('dual.example');
    fake.calls[0].answer(found);
    assert.deepEqual(await answer, expected);
  }
  const fake = fakeLookup();
  const answer = fake.names.lookUp('empty.example');
  fake.calls[0].answer([]);
  await assert.rejects(answer, /Failed to look up empty\.example/);
});

const v6 = (/** @type {number} */ count) =>
  Array.from({ length: count }, (_unused, i) => ({ address: `2001:db8::${i + 1}`, family: 6 }));

for (const [name, given, kept] of /** @type {Array<[string, object[], object[]]>} */ ([
  ['of more than 10 addresses the first 10 are kept, in the order given', v6(12), v6(10)],
  ['an IPv4 address after the tenth takes the place of the tenth', [...v6(12), V4], [...v6(9), V4]],
  ['an IPv4 address that is the tenth stays where it is', [...v6(9), V4, ...v6(2)], [...v6(9), V4]],
])) {
  test(`${name}, and remembered with the answer`, async () => {
    const fake = fakeLookup();
    const answer = fake.names.lookUp('many.example');
    fake.calls[0].answer(given);
    const expected = answerOf(given.includes(V4) ? V4 : v6(1)[0], kept);
    assert.deepEqual(await answer, expected);
    assert.deepEqual(await fake.names.lookUp('many.example'), expected);
    assert.equal(fake.calls.length, 1);
  });
}

test('a lookup that throws at once is a failure like any other, and gives its place back', async () => {
  let calls = 0;
  const names = new TrackerNames(() => {
    calls += 1;
    throw new TypeError('bad name');
  });
  for (let i = 0; i < 5; i += 1) await assert.rejects(names.lookUp(`t${i}.example`), /Failed to look up/);
  assert.equal(calls, 5);
});

test('an IP address is returned at once, with and without brackets', async () => {
  const fake = fakeLookup();
  assert.deepEqual(await fake.names.lookUp('127.0.0.1'), answerOf({ address: '127.0.0.1', family: 4 }));
  assert.deepEqual(await fake.names.lookUp('::1'), answerOf({ address: '::1', family: 6 }));
  assert.deepEqual(await fake.names.lookUp('[2001:DB8::1]'), answerOf({ address: '2001:DB8::1', family: 6 }));
  assert.equal(fake.calls.length, 0);
});

test('one ordinary name of an owner is looked up at a time, and a first name goes ahead', async () => {
  const fake = fakeLookup();
  const owner = {};
  ask(fake, owner, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(fake.hosts(), ['a']);
  ask(fake, owner, ['f'], true);
  assert.deepEqual(fake.hosts(), ['a', 'f'], 'a place is free for it');
  // This one waits already, and moves ahead. The owner has its two.
  ask(fake, owner, ['e'], true);
  // Asking again without `first` does not move it back.
  ask(fake, owner, ['e']);
  assert.equal(fake.calls.length, 2);
  for (let i = 0; i < 6; i += 1) {
    fake.calls[i].answer();
    await flush();
  }
  assert.deepEqual(fake.hosts(), ['a', 'f', 'e', 'b', 'c', 'd']);
  assert.equal(fake.names.idle, true);
});

test('ordinary names of all owners leave a place for a first one', async () => {
  const fake = fakeLookup();
  for (const owner of ['x', 'y', 'z']) ask(fake, { owner }, [`${owner}1`, `${owner}2`]);
  assert.deepEqual(fake.hosts(), ['x1', 'y1']);
  ask(fake, {}, ['f1', 'f2', 'f3'], true);
  assert.deepEqual(fake.hosts(), ['x1', 'y1', 'f1']);
  fake.calls[2].answer();
  await flush();
  assert.deepEqual(fake.hosts(), ['x1', 'y1', 'f1', 'f2']);
});

test('two ordinary lookups run at once, and owners take turns', async () => {
  const fake = fakeLookup();
  for (const owner of ['x', 'y', 'z']) {
    ask(
      fake,
      { owner },
      [1, 2, 3].map((n) => `${owner}${n}`),
    );
  }
  for (let i = 0; i < 9; i += 1) {
    assert.ok(fake.calls.length - i <= 2, 'no more than 2 run');
    fake.calls[i].answer();
    await flush();
  }
  assert.deepEqual(fake.hosts(), ['x1', 'y1', 'x2', 'y2', 'z1', 'x3', 'y3', 'z2', 'z3']);
});

test('three first lookups run at once, two of them for one owner', () => {
  const fake = fakeLookup();
  ask(fake, {}, ['x1', 'x2', 'x3'], true);
  ask(fake, {}, ['y1', 'y2'], true);
  assert.deepEqual(fake.hosts(), ['x1', 'x2', 'y1']);
});

test("an owner's first name goes before another's ordinary ones", async () => {
  const fake = fakeLookup();
  ask(fake, {}, ['x1', 'x2'], true);
  ask(fake, {}, ['y1']);
  ask(fake, {}, ['z1']);
  ask(fake, {}, ['w1'], true);
  assert.deepEqual(fake.hosts(), ['x1', 'x2', 'y1']);
  fake.calls[0].answer();
  await flush();
  assert.equal(fake.hosts()[3], 'w1');
});

test("one owner's 50 names that never answer leave a lookup for another owner", async () => {
  const fake = fakeLookup();
  ask(
    fake,
    {},
    Array.from({ length: 50 }, (_unused, i) => `dead${i}`),
  );
  const other = ask(fake, {}, ['o1', 'o2', 'o3', 'o4']);
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(fake.hosts().slice(1), ['o1', 'o2', 'o3', 'o4'].slice(0, i + 1));
    fake.calls[1 + i].answer();
    await flush();
    assert.equal(other[i].state, 'resolved');
  }
});

test('a name that two owners wait for is looked up once, and leaves both lines', async () => {
  const fake = fakeLookup();
  const [x, y] = [{}, {}];
  ask(fake, x, ['x1', 'x2'], true);
  ask(fake, y, ['y1']);
  const shared = [...ask(fake, x, ['both']), ...ask(fake, y, ['both'])];
  assert.equal(fake.calls.length, 3);
  fake.calls[2].answer();
  await flush();
  assert.deepEqual(fake.hosts(), ['x1', 'x2', 'y1', 'both']);
  for (const call of fake.calls) call.answer();
  await flush();
  assert.equal(fake.calls.length, 4);
  for (const outcome of shared) assert.deepEqual(outcome.value, answerOf(V4));
  assert.equal(fake.names.idle, true);
});

test('a caller waits 5 seconds for a lookup that runs, and as long as it takes for its turn', async (t) => {
  const advance = mockClock(t);
  const fake = fakeLookup();
  const owner = {};
  const stuck = ask(fake, owner, ['s1', 's2'], true);
  const later = ask(fake, owner, ['l1', 'l2']);
  advance(3_000);
  const [joined] = ask(fake, owner, ['s1']);
  advance(1_999);
  await flush();
  assert.equal(stuck[0].state, 'waiting');
  advance(1);
  await flush();
  for (const [i, host] of ['s1', 's2'].entries()) {
    assert.ok(stuck[i].error instanceof TorrentResolveError);
    assert.match(stuck[i].error.message, new RegExp(host));
  }
  assert.equal(joined.state, 'waiting', 'one who joins a running lookup has 5 seconds of its own');
  advance(3_000);
  await flush();
  assert.equal(joined.state, 'rejected');

  advance(60_000);
  await flush();
  assert.equal(fake.calls.length, 2, 'the stuck lookups keep their places');
  for (const outcome of later) assert.equal(outcome.state, 'waiting', 'the time in line does not count');
  fake.calls[0].answer();
  await flush();
  assert.deepEqual(fake.hosts(), ['s1', 's2', 'l1']);
  advance(4_999);
  await flush();
  assert.equal(later[0].state, 'waiting', 'the 5 seconds began with the lookup');
  advance(1);
  await flush();
  assert.match(later[0].error.message, /l1 took more than 5 seconds/);
  assert.equal(later[1].state, 'waiting');

  fake.calls[2].answer();
  fake.calls[1].answer();
  await flush();
  fake.calls[3].answer();
  await flush();
  assert.equal(later[1].state, 'resolved');
  assert.deepEqual(await fake.names.lookUp('s2'), answerOf(V4));
  assert.equal(fake.calls.length, 4);
  assert.equal(fake.names.idle, true);
});

test('who asks again for a name that everyone has given up on joins the lookup that still runs', async (t) => {
  const advance = mockClock(t);
  const fake = fakeLookup();
  const owner = {};
  for (let i = 0; i < 3; i += 1) {
    const [outcome] = ask(fake, owner, ['stuck']);
    advance(4_999);
    await flush();
    assert.equal(outcome.state, 'waiting');
    advance(1);
    await flush();
    assert.equal(outcome.state, 'rejected');
  }
  assert.deepEqual(fake.hosts(), ['stuck']);
  fake.calls[0].answer();
  await flush();
  assert.equal(fake.names.idle, true);
});

test('an aborted signal rejects at once, and a name nobody waits for is not looked up', async () => {
  const fake = fakeLookup();
  const owner = {};
  await assert.rejects(fake.names.lookUp('before.example', { owner, signal: AbortSignal.abort() }), /aborted/);
  await assert.rejects(fake.names.lookUp('127.0.0.1', { signal: AbortSignal.abort() }), /aborted/);
  assert.equal(fake.calls.length, 0);

  ask(fake, owner, ['r1', 'r2'], true);
  const running = new AbortController();
  const waiting = new AbortController();
  const joined = watch(fake.names.lookUp('r1', { owner, signal: running.signal }));
  const alone = watch(fake.names.lookUp('alone', { owner, signal: waiting.signal }));
  const kept = new AbortController();
  const given = watch(fake.names.lookUp('wanted', { owner, signal: kept.signal }));
  const [stays] = ask(fake, owner, ['wanted']);
  running.abort();
  waiting.abort();
  kept.abort();
  await flush();
  for (const outcome of [joined, alone, given]) assert.match(outcome.error.message, /aborted/);
  for (let i = 0; i < 3; i += 1) {
    fake.calls[i].answer();
    await flush();
  }
  assert.deepEqual(fake.hosts(), ['r1', 'r2', 'wanted']);
  assert.equal(stays.state, 'resolved');
  assert.equal(fake.names.idle, true);
});

test('an owner that gives up a shared name leaves it in the other owner line', async () => {
  const fake = fakeLookup();
  const [x, y] = [{}, {}];
  ask(fake, x, ['x1', 'x2'], true);
  ask(fake, y, ['y1']);
  const controller = new AbortController();
  fake.names.lookUp('both', { owner: x, signal: controller.signal }).catch(() => {});
  const [other] = ask(fake, y, ['both']);
  controller.abort();
  fake.calls[0].answer();
  await flush();
  assert.equal(fake.calls.length, 3, 'x has room, but no longer asks for it');
  fake.calls[2].answer();
  await flush();
  assert.equal(fake.hosts()[3], 'both');
  for (const call of fake.calls) call.answer();
  await flush();
  assert.equal(other.state, 'resolved');
});

test('a signal keeps no listener after the wait', async () => {
  const fake = fakeLookup();
  const { signal } = new AbortController();
  const answer = fake.names.lookUp('kept.example', { signal });
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  fake.calls[0].answer();
  await answer;
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('at most 1,000 names are kept, and a new one takes the place of the oldest', async (t) => {
  const advance = mockClock(t);
  let calls = 0;
  const names = new TrackerNames(async (host) => {
    calls += 1;
    // One failure that is slow enough to be kept, so that both kinds are counted.
    if (host !== 'n1') return [V4];
    advance(6_000);
    throw new Error('slow');
  });
  for (let i = 0; i <= 1000; i += 1) await names.lookUp(`n${i}`).catch(() => {});
  assert.equal(calls, 1001);
  for (let i = 1; i <= 1000; i += 1) await names.lookUp(`n${i}`).catch(() => {});
  assert.equal(calls, 1001);
  await names.lookUp('n0');
  assert.equal(calls, 1002);
});

test('a name on this machine is looked up for real', async () => {
  const { address, family } = await lookUpTrackerHost('localhost');
  assert.deepEqual({ address, family }, { address: '127.0.0.1', family: 4 });
});

test('a caller that waits does not by itself keep the process alive', async () => {
  const url = new URL('../src/tracker/names.js', import.meta.url).href;
  const script = `
    import { TrackerNames } from ${JSON.stringify(url)};
    const names = new TrackerNames(() => new Promise(() => {}));
    names.lookUp('never.example').catch(() => {});
    process.on('exit', () => console.log(JSON.stringify({ ms: performance.now() })));
  `;
  const { results, failure } = await runSource(script, []);
  assert.equal(failure, null);
  assert.ok(results[0].ms < 4_000, `${results[0].ms} ms`);
});
