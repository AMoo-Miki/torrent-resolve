/** The DHT's socket with a stand-in for the real one, so that every packet is under the test's hand. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import bencode from 'bencode';
import { createDhtSocket } from '../src/dht-socket.js';
import { mockClock } from './helpers/mock-clock.js';

const NODE = { address: '10.0.0.1', port: 6881 };
const ID = 'n'.repeat(20);

/** One byte for each character. */
const bytes = (text) => Buffer.from(text, 'latin1');
const str = (text) => `${text.length}:${text}`;
const int = (number) => `i${number}e`;
const list = (...items) => `l${items.join('')}e`;
/** A dictionary of values that are already encoded. One that is undefined is left out. */
const dict = (entries) =>
  `d${Object.keys(entries)
    .filter((key) => entries[key] !== undefined)
    .sort()
    .map((key) => str(key) + entries[key])
    .join('')}e`;

const query = (t) => Buffer.from(bencode.encode({ t, y: 'q', q: 'ping', a: { id: ID } }));
const response = (t, r = {}, rest = {}) => dict({ t: str(t), y: str('r'), r: dict({ id: str(ID), ...r }), ...rest });
const error = (t, e) => dict({ t: str(t), y: str('e'), e });
/** What is handed on for a response. */
const handedOn = (t, r = '') => `d1:rd2:id20:${ID}${r}e1:t2:${t}1:y1:re`;

/** A socket under test, with what it sent and what it handed on. */
function open(t) {
  const real = Object.assign(new EventEmitter(), {
    sent: [],
    fails: null,
    calls: [],
    send(buf, offset, length, port, address, callback) {
      if (this.fails) throw this.fails;
      this.sent.push({ packet: buf.subarray(offset, offset + length), port, address, callback });
    },
    bind(...args) {
      this.calls.push(['bind', ...args]);
    },
    address: () => ({ address: '127.0.0.1', port: 7 }),
    close(...args) {
      this.calls.push(['close', ...args]);
    },
  });
  t.mock.method(dgram, 'createSocket', () => real);
  const socket = createDhtSocket();
  const handed = [];
  socket.on('message', (packet) => handed.push(packet.toString('latin1')));
  let next = 0;
  return {
    real,
    socket,
    handed,
    /** Sends a query and returns its transaction id. */
    ask(to = NODE, id = `T${String.fromCharCode(next++ % 256)}`) {
      const packet = query(bytes(id));
      socket.send(packet, 0, packet.length, to.port, to.address);
      return id;
    },
    /** @returns {string|undefined} what was handed on for this packet */
    receive(packet, from = NODE) {
      const before = handed.length;
      real.emit('message', Buffer.isBuffer(packet) ? packet : bytes(packet), from);
      return handed[before];
    },
  };
}

/** @returns {number} how often a packet from `from` was looked at in any way */
function looksAtPacket(real, from) {
  let looks = 0;
  const watched = new Proxy(Buffer.alloc(0), {
    get: (target, key) => {
      looks += 1;
      return Reflect.get(target, key);
    },
  });
  real.emit('message', watched, from);
  return looks;
}

test('bind, address, close and the events of the real socket are handed on', (t) => {
  const { real, socket } = open(t);
  const events = [];
  for (const name of ['listening', 'error', 'close']) socket.on(name, (value) => events.push([name, value]));
  const callback = () => {};

  socket.bind(0, callback);
  socket.close(callback);
  assert.deepEqual(real.calls, [
    ['bind', 0, callback],
    ['close', callback],
  ]);
  assert.equal(socket.address().port, 7);

  const failure = new Error('late');
  real.emit('listening');
  real.emit('error', failure);
  real.emit('close');
  assert.deepEqual(events, [
    ['listening', undefined],
    ['error', failure],
    ['close', undefined],
  ]);
});

test('a query is sent with ro before t, and only the part that was to be sent', (t) => {
  const { real, socket } = open(t);
  const packet = query(bytes('T1'));
  const around = Buffer.concat([bytes('xx'), packet, bytes('yy')]);
  const callback = () => {};
  socket.send(around, 2, packet.length, 6881, NODE.address, callback);

  const [{ packet: sent, port, address, callback: handedOver }] = real.sent;
  assert.equal(handedOver, callback);
  assert.equal(sent.toString('latin1'), packet.toString('latin1').replace('1:t2:T1', '2:roi1e1:t2:T1'));
  assert.deepEqual([port, address], [6881, NODE.address]);
});

test('what is not a query of ours is sent as it is', (t) => {
  const { real, socket, receive } = open(t);
  for (const text of [
    response('T1'),
    'hello',
    'd1:t',
    dict({ t: str('T1') }),
    dict({ y: str('q') }),
    dict({ t: str('T11'), y: str('q') }),
    dict({ t: int(5), y: str('q') }),
  ]) {
    socket.send(bytes(text), 0, text.length, NODE.port, NODE.address);
    assert.equal(real.sent.at(-1).packet.toString('latin1'), text);
  }
  assert.equal(receive(response('T1')), undefined, 'none of them opened a query');
});

test('a send that throws gives the error to the callback, later', async (t) => {
  const { real, socket, receive } = open(t);
  real.fails = new RangeError('no such port');
  const packet = query(bytes('T1'));
  let given;
  const called = new Promise((resolve) => {
    socket.send(packet, 0, packet.length, NODE.port, NODE.address, (err) => {
      given = err;
      resolve();
    });
  });
  assert.equal(given, undefined, 'not before send has returned');
  await called;
  assert.equal(given, real.fails);
  // Without a callback there is nobody to tell, and nothing may be thrown.
  socket.send(packet, 0, packet.length, NODE.port, NODE.address);
  assert.equal(receive(response('T1')), undefined, 'a query that was not sent is not open');
});

test('only the first answer with the right transaction id, address and port counts', (t) => {
  const { ask, receive } = open(t);
  ask(NODE, 'T1');
  assert.equal(receive(response('T2')), undefined, 'wrong transaction id');
  assert.equal(receive(response('T')), undefined, 'short transaction id');
  assert.equal(receive(response('T1'), { ...NODE, port: 6882 }), undefined, 'other port');
  assert.equal(receive(response('T1'), { ...NODE, address: '10.0.0.2' }), undefined, 'other address');
  assert.equal(receive(dict({ t: str('T1'), y: str('q'), q: str('ping') })), undefined, 'a query');
  assert.equal(receive(response('T1')), handedOn('T1'));
  assert.equal(receive(response('T1')), undefined, 'a second one');
});

test('a port may be given as text, in any form that the real socket takes', (t) => {
  const { ask, receive } = open(t);
  for (const port of ['6881', '06881', '0x1ae1']) {
    const id = ask({ address: NODE.address, port });
    assert.equal(receive(response(id)), handedOn(id), port);
  }
});

test('a query sent twice with the same id is one query, and leaves nothing open once it is answered', (t) => {
  const { ask, receive, real } = open(t);
  ask(NODE, 'T1');
  ask(NODE, 'T1');
  assert.equal(receive(response('T1')), handedOn('T1'));
  assert.equal(looksAtPacket(real, NODE), 0);
});

test('an answer that is no good still ends its query', (t) => {
  const { ask, receive } = open(t);
  ask(NODE, 'T1');
  ask(NODE, 'T2');
  assert.equal(receive(response('T1', { id: int(5) })), undefined);
  assert.equal(receive(response('T1')), undefined);
  assert.equal(receive(response('T2')), handedOn('T2'));
});

test('a query is open for 5 seconds', (t) => {
  const advance = mockClock(t);
  const { ask, receive } = open(t);
  ask(NODE, 'T1');
  advance(1_000);
  ask(NODE, 'T2');
  ask(NODE, 'T3');
  advance(3_999);
  assert.equal(receive(response('T1')), handedOn('T1'));
  advance(1_000);
  assert.equal(receive(response('T2')), handedOn('T2'));
  advance(1);
  assert.equal(receive(response('T3')), undefined);
});

test('at most 5,000 queries are open, and a new one takes the place of the oldest', (t) => {
  const { ask, receive } = open(t);
  const to = (n) => ({ address: NODE.address, port: 1_000 + n });
  for (let n = 0; n <= 5_000; n += 1) ask(to(n), 'T1');

  assert.equal(receive(response('T1'), to(0)), undefined);
  for (let n = 1; n <= 5_000; n += 1) assert.equal(receive(response('T1'), to(n)), handedOn('T1'), `query ${n}`);
});

test("100,000 packets from strangers are dropped fast, and their bytes aren't looked at", (t) => {
  const { ask, receive, handed, real } = open(t);
  for (let n = 0; n < 5_000; n += 1) ask({ address: NODE.address, port: 1_000 + n }, 'T1');
  assert.equal(looksAtPacket(real, { address: '10.9.9.9', port: 1 }), 0);
  assert.ok(looksAtPacket(real, { address: NODE.address, port: 1_000 }) > 0, 'one from a node we asked is');

  const packet = bytes(dict({ t: str('T1'), y: str('r'), v: str('x'.repeat(1_377)) }));
  assert.equal(packet.length, 1_400);
  const from = performance.now();
  for (let n = 0; n < 100_000; n += 1) receive(packet, { address: '10.9.9.9', port: 1 + (n % 60_000) });
  const took = performance.now() - from;
  // It takes well under half a second on an idle machine. The rest is room for a busy one.
  assert.ok(took < 5_000, `${took} ms`);
  t.diagnostic(`${took} ms`);
  assert.equal(handed.length, 0);
});

const VARIANTS = {
  missing: undefined,
  'an integer': int(5),
  'a negative integer': int(-5),
  'a string': str('abc'),
  'a list': list(int(1)),
  'a dictionary': dict({ __proto__x: int(1), ['__proto__']: dict({ id: str(ID) }), toString: int(1), length: int(1) }),
};
// What each variant of `e` leaves of an error.
const ERRORS = { 'a list': 'li1e0:e' };

for (const [name, value] of Object.entries(VARIANTS)) {
  test(`each field of an answer when it is ${name}`, (t) => {
    const { ask, receive } = open(t);
    const answer = (build) => receive(build(ask(NODE, 'T1')));

    for (const field of ['t', 'y', 'r']) {
      const got = answer(() => dict({ t: str('T1'), y: str('r'), r: dict({ id: str(ID) }), [field]: value }));
      assert.equal(got, undefined, field);
    }
    assert.equal(
      answer((id) => response(id, { id: value })),
      undefined,
      'r.id',
    );
    for (const field of ['nodes', 'values', 'token', 'ip', 'v']) {
      assert.equal(
        answer((id) => response(id, { [field]: value })),
        handedOn('T1'),
        `r.${field}`,
      );
    }
    for (const field of ['ip', 'v', 'e', '__proto__', 'toString', 'length']) {
      assert.equal(
        answer((id) => response(id, {}, { [field]: value })),
        handedOn('T1'),
        field,
      );
    }
    const e = ERRORS[name] ?? 'li0e0:e';
    assert.equal(
      answer((id) => error(id, value)),
      `d1:e${e}1:t2:T11:y1:ee`,
      'e',
    );
  });
}

test('a packet that is not a dictionary, or not bencode, is dropped', (t) => {
  const { ask, receive } = open(t);
  ask(NODE, 'T1');
  for (const text of ['', 'i5e', '2:T1', 'le', list(str('T1'), str('r')), 'l-3:', 'd-3:', 'd1:t', 'hello']) {
    assert.equal(receive(text), undefined, JSON.stringify(text));
  }
  assert.equal(receive(response('T1')), handedOn('T1'));
});

test('an answer may be 16 deep and hold 2,000 values, and no more', (t) => {
  const { ask, receive } = open(t);
  const nested = (depth) => (depth === 0 ? '' : list(nested(depth - 1)));
  // The message itself is the first level.
  ask(NODE, 'T1');
  assert.equal(receive(response('T1', {}, { v: nested(16) })), undefined);
  assert.equal(receive(response('T1', {}, { v: nested(15) })), handedOn('T1'));
  // The message, t, y, r, id and the list are six values.
  const items = (count) => list(...Array(count).fill(int(1)));
  ask(NODE, 'T2');
  assert.equal(receive(response('T2', {}, { v: items(1_995) })), undefined);
  assert.equal(receive(response('T2', {}, { v: items(1_994) })), handedOn('T2'));
});

test('of nodes only the whole entries of 26 bytes are handed on', (t) => {
  const { ask, receive } = open(t);
  for (const [length, kept] of [
    [0, 0],
    [25, 0],
    [26, 26],
    [27, 26],
    [52, 52],
  ]) {
    const nodes = 'abcdefghijklmnopqrstuvwxyz'.repeat(3).slice(0, length);
    const expected = kept ? `5:nodes${str(nodes.slice(0, kept))}` : '';
    assert.equal(receive(response(ask(NODE, 'T1'), { nodes: str(nodes) })), handedOn('T1', expected), `${length}`);
  }
});

test('of values only the strings of 6 bytes are handed on', (t) => {
  const { ask, receive } = open(t);
  const values = ['', 'abcde', 'abcdef', 'abcdefg', 'x'.repeat(18), 'ghijkl'].map(str);
  values.push(int(6), list(str('abcdef')), dict({ a: str('abcdef') }));

  assert.equal(
    receive(response(ask(NODE, 'T1'), { values: list(...values) })),
    handedOn('T1', `6:valuesl${str('abcdef')}${str('ghijkl')}e`),
  );
  assert.equal(receive(response(ask(NODE, 'T2'), { values: list(str('abcde')) })), handedOn('T2'));
});

test('of more than 200 values a run from a random start is handed on', (t) => {
  t.mock.method(Math, 'random', () => 0.99);
  const { ask, receive } = open(t);
  const value = (n) => str(String(n).padStart(6, '0'));
  for (const count of [200, 201, 1_900]) {
    const values = Array.from({ length: count }, (_, n) => value(n));
    const start = count > 200 ? Math.floor(0.99 * count) : 0;
    const run = Array.from({ length: 200 }, (_, n) => values[(start + n) % count]);
    assert.equal(
      receive(response(ask(NODE, 'T1'), { values: list(...values) })),
      handedOn('T1', `6:valuesl${run.join('')}e`),
      `${count}`,
    );
  }
});

test('what is handed on is written anew from the parts that are used', (t) => {
  const { ask, receive } = open(t);
  const nodes = str('n'.repeat(26));
  const answer = dict({
    y: str('r'),
    t: str('T1'),
    r: dict({ values: list(str('abcdef')), token: str('secret'), nodes, id: str(ID), extra: int(1) }),
    ip: str('abcdef'),
    v: str('LT12'),
  });
  ask(NODE, 'T1');
  assert.equal(receive(`${answer}trailing`), `d1:rd2:id20:${ID}5:nodes${nodes}6:valuesl6:abcdefee1:t2:T11:y1:re`);
});

test('an error is handed on as its first integer and its first string, cut to 256 bytes', (t) => {
  const { ask, receive } = open(t);
  for (const [e, expected] of [
    [list(int(201), str('Server error')), 'li201e12:Server errore'],
    [list(str('first'), int(-2), str('second'), int(3)), 'li-2e5:firste'],
    [list(list(int(1)), str('x'.repeat(300))), `li0e256:${'x'.repeat(256)}e`],
    [list(int('9'.repeat(400))), 'li0e0:e'],
    [list(), 'li0e0:e'],
  ]) {
    const got = receive(error(ask(NODE, 'T1'), e));
    assert.equal(got, `d1:e${expected}1:t2:T11:y1:ee`);
    assert.doesNotThrow(() => bencode.decode(bytes(got)));
  }
});

test('a failure in handling an answer is reported as an error without a code', (t) => {
  const { ask, receive, socket } = open(t);
  const errors = [];
  socket.on('error', (err) => errors.push(err));
  const failure = Object.assign(new Error('inside'), { code: 'EACCES' });
  socket.prependListener('message', () => {
    throw failure;
  });
  ask(NODE, 'T1');
  assert.doesNotThrow(() => receive(response('T1')));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, undefined);
  assert.equal(errors[0].cause, failure);
});
