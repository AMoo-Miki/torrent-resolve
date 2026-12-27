import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PeerQueue } from '../src/peer-queue.js';
import { cpuTime } from './helpers/cpu-time.js';

const anyRoom = () => true;

/** The peer called `name`, which is its host. */
const at = (host, port = 1) => ({ host, port });

function addAll(queue, source, hosts) {
  for (const host of hosts) queue.add(at(host), source);
}

const names = (prefix, count) => Array.from({ length: count }, (_unused, i) => `${prefix}${i}`);

/** Every peer the queue gives, until it gives none. */
function drain(queue, hasRoom = anyRoom) {
  const given = [];
  for (let peer = queue.next(hasRoom); peer; peer = queue.next(hasRoom)) given.push(peer);
  return given;
}

const hostsOf = (peers) => peers.map((peer) => peer.host);

/** Puts each host through one failed try, so that it waits in line as a retry. */
function addRetries(queue, source, hosts) {
  addAll(queue, source, hosts);
  const tried = drain(queue);
  for (const peer of tried) queue.failed(peer);
  for (const peer of tried) queue.retry(peer);
}

test('an empty queue gives nothing', () => {
  const queue = new PeerQueue();
  assert.equal(queue.isEmpty, true);
  assert.equal(queue.next(anyRoom), null);
});

test('a peer is given with its address and the name its host is counted under', () => {
  const queue = new PeerQueue();
  queue.add({ host: '2001:DB8:0:1::5', port: 7 }, 'a');
  assert.equal(queue.isEmpty, false);
  const peer = queue.next(anyRoom);
  assert.equal(peer.host, '2001:DB8:0:1::5');
  assert.equal(peer.port, 7);
  assert.equal(peer.hostKey, '8193:3512:0:1::/64');
  assert.equal(queue.isEmpty, true);
});

test('sources take turns, and within a source its hosts do', () => {
  const queue = new PeerQueue();
  for (const port of [1, 2, 3]) queue.add(at('many', port), 'a');
  addAll(queue, 'a', ['a1', 'a2']);
  addAll(queue, 'b', ['b1', 'b2']);
  assert.deepEqual(
    drain(queue).map((peer) => `${peer.host}:${peer.port}`),
    ['many:1', 'b1:1', 'a1:1', 'b2:1', 'a2:1', 'many:2', 'many:3'],
  );
});

test('peers without a source count as from one source, apart from every named one', () => {
  const queue = new PeerQueue();
  addAll(queue, undefined, ['n0', 'n1']);
  addAll(queue, 'undefined', ['u0', 'u1']);
  assert.deepEqual(hostsOf(drain(queue)), ['n0', 'u0', 'n1', 'u1']);
});

test('a host without room is passed over and keeps its place', () => {
  const queue = new PeerQueue();
  addAll(queue, 'a', ['full', 'a1', 'a2']);
  addAll(queue, 'b', ['b1']);
  const notFull = (key) => key !== 'full';
  assert.equal(queue.next(notFull).host, 'a1');
  assert.equal(queue.next(anyRoom).host, 'b1');
  assert.equal(queue.next(anyRoom).host, 'full');
});

test('when no host has room, nothing is given and everything stays', () => {
  const queue = new PeerQueue();
  addAll(queue, 'a', ['a0', 'a1']);
  assert.equal(
    queue.next(() => false),
    null,
  );
  assert.deepEqual(hostsOf(drain(queue)), ['a0', 'a1']);
});

test('one address from three sources is given once, and leaves all their lines', () => {
  const queue = new PeerQueue();
  for (const source of ['a', 'b', 'c']) queue.add(at('same'), source);
  assert.deepEqual(hostsOf(drain(queue)), ['same']);
  assert.equal(queue.isEmpty, true);
});

test('an address named again in the same line keeps its place', () => {
  const queue = new PeerQueue();
  addAll(queue, 'a', ['a0', 'a1', 'a0']);
  assert.deepEqual(hostsOf(drain(queue)), ['a0', 'a1']);
});

test('the same host on another port is another address', () => {
  const queue = new PeerQueue();
  queue.add(at('h', 1), 'a');
  queue.add(at('h', 2), 'a');
  assert.equal(drain(queue).length, 2);
});

test('an address that is tried, waits for its retry, or was useless is ignored', () => {
  const queue = new PeerQueue();
  const again = () => {
    for (const source of ['a', 'b']) queue.add(at('x'), source);
    return queue.isEmpty;
  };
  queue.add(at('x'), 'a');
  const peer = queue.next(anyRoom);
  assert.equal(again(), true, 'while it is tried');
  assert.equal(queue.failed(peer), 1);
  assert.equal(again(), true, 'while it waits');
  queue.retry(peer);
  assert.deepEqual(hostsOf(drain(queue)), ['x'], 'once, as a retry');
  assert.equal(queue.failed(peer), 2, 'failures in a row are counted');
  queue.retry(peer);
  const last = queue.next(anyRoom);
  queue.useless(last);
  assert.equal(again(), true, 'after it was useless');
  queue.retry(last);
  assert.equal(queue.isEmpty, true, 'a useless peer is never put back');
});

test('an address named while its retry is in line does not join the new ones', () => {
  const queue = new PeerQueue();
  addRetries(queue, 'a', ['x']);
  queue.add(at('x'), 'b');
  assert.equal(drain(queue).length, 1);
});

test('a retry that is reported twice waits once', () => {
  const queue = new PeerQueue();
  addRetries(queue, 'a', ['x']);
  const peer = queue.next(anyRoom);
  queue.failed(peer);
  queue.retry(peer);
  queue.retry(peer);
  assert.equal(drain(queue).length, 1);
});

test('every fourth peer given is a retry', () => {
  const queue = new PeerQueue();
  addRetries(queue, 'a', names('r', 3));
  addAll(queue, 'a', names('n', 9));
  // Three new ones were given to set this up, so the first retry is owed at once.
  const order = ['r0', 'n0', 'n1', 'n2', 'r1', 'n3', 'n4', 'n5', 'r2', 'n6', 'n7', 'n8'];
  assert.deepEqual(hostsOf(drain(queue)), order);
});

test('with only new peers, or only retries, there is no gap', () => {
  const fresh = new PeerQueue();
  addAll(fresh, 'a', names('n', 10));
  assert.equal(drain(fresh).length, 10);
  const due = new PeerQueue();
  addRetries(due, 'a', names('r', 10));
  assert.deepEqual(hostsOf(drain(due)), names('r', 10));
});

test('a retry whose host has no room gives its turn to a new peer, and the other way round', () => {
  const queue = new PeerQueue();
  addRetries(queue, 'a', ['retry']);
  addAll(queue, 'a', names('n', 5));
  const noRetry = (key) => key !== 'retry';
  assert.deepEqual(
    Array.from({ length: 4 }, () => queue.next(noRetry).host),
    names('n', 4),
  );
  assert.equal(queue.next((key) => key === 'retry').host, 'retry');
});

/** Fails and puts back whatever the queue gives, and returns the hosts of it. */
function failAll(queue) {
  const tried = drain(queue);
  for (const peer of tried) queue.failed(peer);
  for (const peer of tried) queue.retry(peer);
  return hostsOf(tried);
}

test('a retry waits in the line of everyone who named the peer, before or since, and is given once', () => {
  for (const when of ['new', 'tried', 'resting', 'due']) {
    const queue = new PeerQueue();
    const nameByB = (now) => now === when && queue.add(at('good'), 'b');
    queue.add(at('good'), 'a');
    nameByB('new');
    const good = queue.next(anyRoom);
    nameByB('tried');
    queue.failed(good);
    nameByB('resting');
    queue.retry(good);
    nameByB('due');
    // Enough retries of a's own to push the good one out of a's line.
    addAll(queue, 'a', names('false', 200));
    const others = Array.from({ length: 200 }, () => queue.next((key) => key !== 'good'));
    for (const peer of others) queue.failed(peer);
    for (const peer of others) queue.retry(peer);
    const given = hostsOf(drain(queue));
    assert.equal(given.filter((host) => host === 'good').length, 1, when);
    assert.equal(given.length, 201, when);
  }
});

test('a retry is given once although it waits in several lines, and again after the next failure', () => {
  const queue = new PeerQueue();
  for (const source of ['a', 'b', 'c']) queue.add(at('x'), source);
  for (let i = 0; i < 3; i++) assert.deepEqual(failAll(queue), ['x']);
});

test('add says whether the peer waits in one more line', () => {
  const queue = new PeerQueue();
  assert.equal(queue.add(at('x'), 'a'), true);
  assert.equal(queue.add(at('x'), 'a'), false);
  assert.equal(queue.add(at('x'), 'b'), true);
  const x = queue.next(anyRoom);
  assert.equal(queue.add(at('x'), 'c'), false, 'while it is tried');
  queue.failed(x);
  assert.equal(queue.add(at('x'), 'd'), false, 'while it rests');
  queue.retry(x);
  assert.equal(queue.add(at('x'), 'd'), false, 'in that line already');
  assert.equal(queue.add(at('x'), 'e'), true);
  queue.useless(queue.next(anyRoom));
  assert.equal(queue.add(at('x'), 'f'), false, 'after it was useless');
});

test('the latest 5,000 useless peers are remembered', () => {
  const queue = new PeerQueue();
  for (let i = 0; i < 5_003; i++) {
    queue.add(at(`u${i}`), 'a');
    queue.useless(queue.next(anyRoom));
  }
  assert.equal(queue.add(at('u3'), 'a'), false);
  assert.equal(queue.add(at('u5002'), 'a'), false);
  for (const host of ['u0', 'u1', 'u2']) assert.equal(queue.add(at(host), 'a'), true, `${host} is new again`);
});

test('one source holds 200, and then loses the one it has had the longest', () => {
  const queue = new PeerQueue();
  addAll(queue, 'a', names('p', 201));
  assert.deepEqual(hostsOf(drain(queue)), names('p', 201).slice(1));
});

test('a dropped address is new when named again', () => {
  const queue = new PeerQueue();
  addAll(queue, 'a', names('p', 201));
  queue.add(at('p0'), 'a');
  const given = hostsOf(drain(queue));
  assert.equal(given.length, 200);
  assert.equal(given[0], 'p2', 'p1 made room for it');
  assert.equal(given.at(-1), 'p0');
});

test('an address dropped from one line still waits in another', () => {
  const queue = new PeerQueue();
  queue.add(at('shared'), 'b');
  queue.add(at('shared'), 'a');
  addAll(queue, 'a', names('p', 200));
  queue.add(at('shared'), 'c');
  const given = hostsOf(drain(queue));
  assert.equal(given.length, 201);
  assert.equal(given.filter((host) => host === 'shared').length, 1, 'it is not taken for a new one');
});

test('peers that many sources name count once: 100 sources with the same 200 lose none', () => {
  const queue = new PeerQueue();
  const swarm = names('p', 200);
  for (let source = 0; source < 100; source++) addAll(queue, `s${source}`, swarm);
  for (let i = 0; i < 3; i++) assert.deepEqual(new Set(failAll(queue)), new Set(swarm));
  assert.equal(drain(queue).length, 200);
});

const node = (n) => `10.0.${n >> 8}.${n & 255}`;

test('a source has 200 places for new peers and retries together, and a dropped one is new when named again', () => {
  const queue = new PeerQueue();
  addRetries(queue, 'a', names('r', 200));
  addAll(queue, 'a', names('n', 50));
  const given = new Set(hostsOf(drain(queue)));
  assert.equal(given.size, 200);
  assert.ok(!given.has('r49') && given.has('r50') && given.has('n0'));
  queue.add(at('r0'), 'a');
  assert.deepEqual(hostsOf(drain(queue)), ['r0']);
});

test('a peer that is dropped while it is tried or rests is not tried twice, and is not a retry afterwards', () => {
  const queue = new PeerQueue();
  queue.add(at('x'), 'a');
  const x = queue.next(anyRoom);
  addAll(queue, 'a', names('p', 200));
  assert.equal(queue.add(at('x'), 'b'), false, 'while it is tried');
  assert.equal(drain(queue).length, 200);
  queue.failed(x);
  queue.retry(x);
  assert.deepEqual(hostsOf(drain(queue)), ['x'], 'b named it');

  addAll(queue, 'b', names('q', 200));
  drain(queue);
  queue.failed(x);
  queue.retry(x);
  assert.equal(queue.isEmpty, true, 'nobody names it any more');
  assert.equal(queue.add(at('x'), 'c'), true);
  assert.equal(queue.next(anyRoom).failures, 0, 'it is new');
});

test('any number of nodes that name a peer first and then false ones do not keep it from the nodes after them', () => {
  const queue = new PeerQueue();
  for (let round = 0; round < 3; round++) {
    for (let hostile = 0; hostile < 20; hostile++) {
      queue.add(at('good'), node(hostile));
      addAll(queue, node(hostile), names(`false-${round}-${hostile}-`, 200));
      queue.add(at('good'), node(hostile));
    }
    queue.add(at('good'), node(1_000));
  }
  const early = Array.from({ length: 21 }, () => queue.next(anyRoom).host);
  assert.ok(early.includes('good'));
});

test('DHT nodes share 5,000 places, and the one with the most loses what it named first', () => {
  const queue = new PeerQueue();
  addAll(queue, node(0), names('long-', 200));
  for (let n = 1; n <= 100; n++) addAll(queue, node(n), names(`n${n}-`, 48));
  addAll(queue, node(101), ['late-0', 'late-1']);
  const given = new Set(hostsOf(drain(queue)));
  assert.equal(given.size, 5_000);
  assert.ok(!given.has('long-0') && !given.has('long-1'));
  assert.ok(given.has('long-2') && given.has('late-0') && given.has('late-1') && given.has('n1-0'));
});

test('DHT nodes that name one peer each make room for each other', () => {
  const queue = new PeerQueue();
  for (let n = 0; n < 5_003; n++) queue.add(at(`p${n}`), node(n));
  const given = new Set(hostsOf(drain(queue)));
  assert.equal(given.size, 5_000);
  assert.ok(given.has('p5002'));
});

test('the longest line of a node is found again after nodes have lost what was useless', () => {
  const queue = new PeerQueue();
  addAll(queue, node(0), names('long-', 200));
  for (const peer of drain(queue)) queue.useless(peer);
  for (let n = 1; n <= 100; n++) addAll(queue, node(n), names(`n${n}-`, 50));
  queue.add(at('late'), node(101));
  const given = new Set(hostsOf(drain(queue)));
  assert.equal(given.size, 5_000);
  assert.ok(given.has('late'));
});

test('nothing that DHT nodes name takes a place from a tracker', () => {
  const queue = new PeerQueue();
  for (let tracker = 0; tracker < 30; tracker++) addAll(queue, `udp://t${tracker}`, names(`t${tracker}-`, 200));
  for (let n = 0; n < 6_000; n++) queue.add(at(`p${n}`), node(n));
  const given = hostsOf(drain(queue));
  assert.equal(given.filter((host) => host.startsWith('t')).length, 6_000);
  assert.equal(given.length, 11_000);
});

test('sources whose peers have all been useless cost nothing afterwards', () => {
  const queue = new PeerQueue();
  for (let n = 0; n < 100_000; n++) {
    queue.add(at(`p${n}`), `udp://t${n}`);
    queue.useless(queue.next(anyRoom));
  }
  const before = cpuTime();
  for (let i = 0; i < 1_000; i++) assert.equal(queue.next(anyRoom), null);
  assert.ok(cpuTime() - before < 500);
});

test('a host whose peers wait in many lines is given again once it has room, however they left', () => {
  const queue = new PeerQueue();
  for (const source of ['a', 'b', node(1)]) addAll(queue, source, ['x', 'y']);
  const onlyX = (key) => key === 'x';
  const x = queue.next(onlyX);
  assert.equal(queue.next(onlyX), null);
  queue.failed(x);
  queue.retry(x);
  assert.equal(queue.next(onlyX), x);
  queue.useless(x);
  assert.equal(queue.next(onlyX), null);
  assert.equal(queue.next(anyRoom).host, 'y');
  assert.equal(queue.isEmpty, true);
});

test('5,000 waiting and 250 hosts without room: next takes under 1 ms on average', () => {
  const queue = new PeerQueue();
  for (let source = 0; source < 25; source++) {
    for (let i = 0; i < 200; i++) queue.add(at(`host-${(source * 200 + i) % 250}`, source * 200 + i + 1), `s${source}`);
  }
  const full = new Set(names('host-', 250));
  const hasRoom = (key) => !full.has(key);
  const before = cpuTime();
  for (let i = 0; i < 1_000; i++) assert.equal(queue.next(hasRoom), null);
  const each = (cpuTime() - before) / 1_000;
  assert.ok(each < 1, `${each} ms`);
  assert.equal(drain(queue).length, 5_000);
});
