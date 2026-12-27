import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import bencode from 'bencode';
import { decodeSmall, findKeys, isDictionary, isList, items, readBytes, readInteger, scan } from '../src/bencode.js';
import { cpuTime } from './helpers/cpu-time.js';
import { asBencodeKey, plain, randomTrees, SEED } from './helpers/bencode-trees.js';

/** One byte for each character, so that a test can spell out any byte. @param {string} text */
const bytes = (text) => Buffer.from(text, 'latin1');

/** @param {string} text @param {number} [at] */
const rejects = (text, at) =>
  assert.throws(
    () => scan(bytes(text), at),
    /^Error: Malformed bencode at position \d+: /,
    `scan accepted ${JSON.stringify(text.slice(0, 60))}`,
  );

const NO_LIMITS = { maxDepth: 256, maxItems: Number.POSITIVE_INFINITY };

const VALID_FORMS = [
  '0:',
  '3:abc',
  '003:abc',
  '00:',
  '4:e:le',
  'i0e',
  'i42e',
  'i-42e',
  'le',
  'de',
  'li1e1:ae',
  'llelee',
  'd1:ai1ee',
  'd1:bi1e1:ai2e1:ai3ee',
  'd0:dee',
  'd1:ald1:bleeee',
];

test('scan returns the position after each valid form, also from the middle of other bytes', () => {
  for (const form of VALID_FORMS) {
    assert.equal(scan(bytes(form)), form.length, form);
    assert.equal(scan(bytes(`xyz${form}`), 3), form.length + 3, form);
    assert.equal(scan(bytes(`xyz${form}trailing`), 3), form.length + 3, form);
    assert.equal(scan(new Uint8Array(bytes(`${form}e`))), form.length, form);
  }
});

test('scan rejects every malformed form', () => {
  for (const text of [
    '',
    '-1:a',
    '+1:a',
    '-0:',
    '1.0:a',
    '1.:a',
    ':a',
    '1',
    '1a',
    '2:a',
    `${'9'.repeat(400)}:a`,
    `1${'0'.repeat(400)}:`,
    'l',
    'li1e',
    'll',
    'd',
    'd1:a',
    'd1:ai1e',
    'i',
    'i5',
    'i-',
    'i1.',
    'i1.5',
    '3:ab',
    'di1ei2ee',
    'dlei1ee',
    'ddei1ee',
    'd-1:ai1ee',
    'd1:ae',
    'd1:ai1e1:be',
    'e',
    'x',
    ' 1:a',
    '.1:a',
    'lxe',
    'd1:axe',
  ]) {
    rejects(text);
  }
  rejects('i1e', 3);
  rejects('i1e', 99);
});

test('scan names the position of what is wrong', () => {
  for (const [text, position] of /** @type {Array<[string, number]>} */ ([
    ['', 0],
    ['li1exe', 4],
    ['li1e9:abe', 4],
    ['di1ei2ee', 1],
    ['d1:ae', 4],
    ['li5xee', 1],
    ['li1e', 4],
  ])) {
    assert.throws(() => scan(bytes(text)), new RegExp(`at position ${position}:`), text);
  }
});

test('a string cannot reach past the view it was given into the memory behind it', () => {
  const whole = bytes('l5:abcdee');
  const cut = whole.subarray(0, 6);
  assert.throws(() => scan(cut), /at position 1:/);
  assert.throws(() => readBytes(cut, 1), /at position 1:/);
});

test('every prefix of a valid value is rejected', () => {
  const value = 'd8:announce20:http://t.example/ann4:infod5:filesld6:lengthi12e4:pathl1:a2:bceee4:name4:spamee';
  assert.ok(value.length > 90 && value.length < 110, `${value.length}`);
  assert.equal(scan(bytes(value)), value.length);
  for (let length = 0; length < value.length; length += 1) rejects(value.slice(0, length));
});

test('allows 256 levels of nesting and no more, and survives a million without a stack overflow', () => {
  const nested = (/** @type {number} */ depth) => 'l'.repeat(depth) + 'e'.repeat(depth);
  const dictionaries = (/** @type {number} */ depth) => `${'d0:'.repeat(depth - 1)}de${'e'.repeat(depth - 1)}`;
  for (const make of [nested, dictionaries]) {
    assert.equal(scan(bytes(make(256))), make(256).length);
    assert.throws(() => scan(bytes(make(257))), /256/);
  }
  assert.throws(() => scan(bytes('l'.repeat(1_000_000))), /at position 256:/);
  // Depth is counted from where the scan starts, not from the top of the input.
  assert.equal(scan(bytes(nested(257)), 1), 513);
});

test('scans 4 MB of the worst inputs with little work', () => {
  const SIZE = 4 * 1024 * 1024;
  for (const [label, text, valid] of /** @type {Array<[string, string, boolean]>} */ ([
    ['empty lists', `l${'le'.repeat(SIZE / 2)}e`, true],
    ['empty strings', `l${'0:'.repeat(SIZE / 2)}e`, true],
    ['an integer without an end', `i${'1'.repeat(SIZE)}`, false],
    ['a fraction without an end', `i1.${'1'.repeat(SIZE)}`, false],
    ['one long string', `${SIZE}:${'x'.repeat(SIZE)}`, true],
    ['a length without an end', '1'.repeat(SIZE), false],
  ])) {
    const input = bytes(text);
    const started = cpuTime();
    if (valid) assert.equal(scan(input), input.length, label);
    else assert.throws(() => scan(input), Error, label);
    const cpuMs = cpuTime() - started;
    assert.ok(cpuMs < 3_000, `${label} took ${cpuMs} ms`);
  }
});

test('reads integers as bencode does, without ever giving -0', () => {
  for (const [text, expected] of /** @type {Array<[string, number]>} */ ([
    ['i5e', 5],
    ['i-5e', -5],
    ['i+5e', 5],
    ['i05e', 5],
    ['ie', 0],
    ['i-e', 0],
    ['i+e', 0],
    ['i-0e', 0],
    ['i1.9e', 1],
    ['i-1.9e', -1],
    ['i1.xyze', 1],
    ['i.e', 0],
    ['i-.5e', 0],
    [`i${2n ** 53n + 1n}e`, 2 ** 53],
    ['i123456789012345678901234567890e', 1.2345678901234566e29],
    [`i${'7'.repeat(400)}e`, Number.POSITIVE_INFINITY],
    [`i-${'7'.repeat(400)}e`, Number.NEGATIVE_INFINITY],
  ])) {
    const input = bytes(text);
    assert.equal(scan(input), input.length, text);
    // `+ 0` turns the -0 that bencode can give into 0.
    const theirs = bencode.decode(input) + 0;
    assert.ok(Object.is(readInteger(input, 0), theirs), `${text}: ${readInteger(input, 0)} instead of ${theirs}`);
    assert.equal(theirs, expected, text);
  }
});

test('rejects damaged integers', () => {
  for (const text of ['i--5e', 'i5-e', 'i5xe', 'i+-5e', 'i-+5e', 'i 5e', 'i5 e', 'ixe']) {
    rejects(text);
    assert.throws(() => readInteger(bytes(text), 0), Error, text);
  }
});

test('findKeys maps each name that is present to the position of its value', () => {
  const input = bytes('d1:zi1e1:ali2ee1:ai3e1:m2:hie');
  const found = findKeys(input, 0, ['a', 'm', 'z', 'missing']);
  assert.ok(found);
  assert.equal(Object.getPrototypeOf(found), null);
  assert.deepEqual(Object.keys(found).sort(), ['a', 'm', 'z']);
  assert.equal(readInteger(input, /** @type {number} */ (found.z)), 1);
  assert.equal(readInteger(input, /** @type {number} */ (found.a)), 3, 'the last repeat wins');
  assert.equal(String(readBytes(input, /** @type {number} */ (found.m))), 'hi');
});

test('findKeys looks only at the keys of the dictionary it was given', () => {
  const input = bytes('xxd1:ad1:bi1ee1:c1:be');
  assert.deepEqual({ ...findKeys(input, 2, ['a', 'b', 'c']) }, { a: 6, c: 17 });
});

test('findKeys tells keys apart byte by byte, also when they are not valid UTF-8', () => {
  // The first two keys both turn into the replacement character when read as UTF-8.
  const input = bytes('d1:\xffi1e1:\xfei2e1:\x80i3e3:\xef\xbf\xbdi4ee');
  const found = findKeys(input, 0, ['\xff', '\xfe', '\x80']);
  assert.ok(found);
  assert.equal(readInteger(input, /** @type {number} */ (found['\xff'])), 1);
  assert.equal(readInteger(input, /** @type {number} */ (found['\xfe'])), 2);
  assert.equal(readInteger(input, /** @type {number} */ (found['\x80'])), 3);
  assert.deepEqual(Object.keys(findKeys(input, 0, ['�']) ?? {}), []);
});

test('findKeys treats the names of object members as ordinary keys', () => {
  const names = ['__proto__', 'toString', 'length'];
  assert.deepEqual(Object.keys(findKeys(bytes('de'), 0, names) ?? {}), []);
  const found = findKeys(bytes('d9:__proto__i1e8:toStringi2e6:lengthi3ee'), 0, names);
  assert.ok(found);
  assert.deepEqual(Object.keys(found).sort(), [...names].sort());
});

test('items yields the position of each item of a list', () => {
  const input = bytes('xli1e2:ablleeli2eee');
  assert.deepEqual([...items(input, 1)], [2, 5, 9, 13]);
  assert.deepEqual([...items(bytes('le'), 0)], []);
});

test('the readers give null, or nothing, for a value of another type', () => {
  const string = bytes('1:a');
  const integer = bytes('i1e');
  const list = bytes('le');
  const dictionary = bytes('de');
  for (const input of [string, integer, list]) assert.equal(findKeys(input, 0, ['a']), null);
  for (const input of [string, integer, dictionary]) assert.deepEqual([...items(input, 0)], []);
  for (const input of [integer, list, dictionary]) assert.equal(readBytes(input, 0), null);
  for (const input of [string, list, dictionary]) assert.equal(readInteger(input, 0), null);
  assert.deepEqual(
    [string, integer, list, dictionary].map((input) => [isList(input, 0), isDictionary(input, 0)]),
    [
      [false, false],
      [false, false],
      [true, false],
      [false, true],
    ],
  );
});

test('readBytes gives a view of the input, not a copy', () => {
  // Both kinds, because `slice` copies on one and not on the other.
  for (const input of [bytes('l3:abce'), new Uint8Array(bytes('l3:abce'))]) {
    const view = readBytes(input, 1);
    assert.ok(view);
    assert.equal(Buffer.from(view).toString(), 'abc');
    input[3] = 'X'.charCodeAt(0);
    assert.equal(Buffer.from(view).toString(), 'Xbc');
  }
});

test('no reader loops or leaves the input when the bytes were never scanned', () => {
  // A key without any length is not read as an empty one.
  assert.throws(() => findKeys(bytes('d:i1ee'), 0, ['']), /at position 1:/);
  // Every string of up to five of these characters, which covers each way of being cut short.
  const ALPHABET = ['l', 'd', 'i', 'e', '1', '9', ':', '-', 'x'];
  let inputs = [''];
  for (let length = 0; length < 5; length += 1) {
    inputs = inputs.flatMap((head) => ALPHABET.map((next) => head + next));
    for (const text of inputs) {
      const input = bytes(`${text}\0\0\0\0\0\0\0\0\0\0`).subarray(0, text.length);
      for (let at = 0; at <= text.length; at += 1) {
        for (const read of [
          () => readBytes(input, at),
          () => readInteger(input, at),
          () => findKeys(input, at, ['1']),
          () => {
            for (const position of items(input, at)) assert.ok(position < input.length, text);
          },
        ]) {
          let result;
          try {
            result = read();
          } catch (error) {
            assert.match(String(error), /^Error: Malformed bencode at position/, text);
          }
          if (result instanceof Uint8Array)
            assert.ok(result.byteOffset + result.length <= input.byteOffset + input.length, text);
        }
      }
    }
  }
});

test('decodeSmall builds strings, integers, lists and dictionaries, and says where the value ended', () => {
  const input = bytes('d1:ali-7e2:hie1:bdeetrailer');
  const { value, end } = decodeSmall(input, NO_LIMITS);
  assert.equal(end, input.length - 'trailer'.length);
  assert.deepEqual(plain(value), { a: [-7, Buffer.from('hi')], b: {} });
  const dictionary = /** @type {Record<string, any>} */ (value);
  assert.equal(Object.getPrototypeOf(dictionary), null);
  assert.equal(Object.getPrototypeOf(dictionary.b), null);
});

test('decodeSmall gives views that share memory with the input', () => {
  for (const input of [bytes('l3:abce'), new Uint8Array(bytes('l3:abce'))]) {
    const [view] = /** @type {Uint8Array[]} */ (decodeSmall(input, NO_LIMITS).value);
    assert.equal(view.buffer, input.buffer);
    input[3] = 'X'.charCodeAt(0);
    assert.equal(Buffer.from(view).toString(), 'Xbc');
  }
});

test('decodeSmall keeps every key apart, the last repeat winning', () => {
  const input = bytes('d9:__proto__d1:xi1ee8:toStringi2e6:lengthi3e1:\xffi4e1:\xfei5e1:ai6e1:ai7ee');
  const value = /** @type {Record<string, any>} */ (decodeSmall(input, NO_LIMITS).value);
  assert.equal(Object.getPrototypeOf(value), null);
  assert.deepEqual(Object.keys(value).sort(), ['__proto__', 'a', 'length', 'toString', '\xfe', '\xff']);
  assert.equal(Object.getOwnPropertyDescriptor(value, '__proto__')?.value.x, 1);
  assert.equal(value.toString, 2);
  assert.equal(value.length, 3);
  assert.equal(value['\xff'], 4);
  assert.equal(value['\xfe'], 5);
  assert.equal(value.a, 7);
  assert.equal(/** @type {any} */ ({}).x, undefined);
});

test('decodeSmall takes exactly maxDepth levels and no more', () => {
  const within = (/** @type {string} */ text, /** @type {number} */ maxDepth) =>
    decodeSmall(bytes(text), { maxDepth, maxItems: 100 });
  for (const [text, depth] of /** @type {Array<[string, number]>} */ ([
    ['i1e', 0],
    ['1:a', 0],
    ['le', 1],
    ['li1ee', 1],
    ['lledee', 2],
    ['d1:ad1:bleee', 3],
  ])) {
    assert.equal(within(text, depth).end, text.length, text);
    if (depth > 0) assert.throws(() => within(text, depth - 1), /deeper than/, text);
  }
});

test('decodeSmall takes exactly maxItems values and no more', () => {
  const within = (/** @type {string} */ text, /** @type {number} */ maxItems) =>
    decodeSmall(bytes(text), { maxDepth: 10, maxItems });
  for (const [text, count] of /** @type {Array<[string, number]>} */ ([
    ['i1e', 1],
    ['le', 1],
    ['li1ei2ee', 3],
    ['llleee', 3],
    // Keys are not counted, and a repeated key still has had its value built.
    ['d1:ai1e1:ai2e1:blee', 4],
  ])) {
    assert.equal(within(text, count).end, text.length, text);
    assert.throws(() => within(text, count - 1), /more than/, text);
  }
});

test('decodeSmall refuses when a limit is left out, instead of having none', () => {
  const without = (/** @type {any} */ limits) => () => decodeSmall(bytes('le'), limits);
  assert.throws(without({ maxDepth: 1 }), /more than/);
  assert.throws(without({ maxItems: 1 }), /deeper than/);
});

test('decodeSmall stops at the limit instead of building everything first', () => {
  // The position is that of the first value past the limit, so nothing after it was built.
  const input = bytes(`l${'le'.repeat(2_000_000)}e`);
  const started = cpuTime();
  assert.throws(() => decodeSmall(input, { maxDepth: 10, maxItems: 3 }), /at position 5\b/);
  assert.ok(cpuTime() - started < 3_000);
});

test('decodeSmall rejects malformed bytes', () => {
  for (const text of ['', 'l', '3:a', 'd1:ae', 'i5x', `${'l'.repeat(257)}${'e'.repeat(257)}`]) {
    assert.throws(() => decodeSmall(bytes(text), NO_LIMITS), /^Error: Malformed bencode/, text);
  }
});

test('decodeSmall gives the same tree as bencode for 2,000 random trees', () => {
  let count = 0;
  for (const tree of randomTrees(2000)) {
    const input = bencode.encode(tree);
    const message = `seed ${SEED}, case ${count}: ${Buffer.from(input).toString('hex')}`;
    const { value, end } = decodeSmall(input, NO_LIMITS);
    assert.equal(end, input.length, message);
    assert.deepStrictEqual(plain(value, asBencodeKey), plain(bencode.decode(input)), message);
    count += 1;
  }
  assert.equal(count, 2000);
});

test('with bytes changed, scan accepts only what bencode reads the same way, and rejects only for listed reasons', async () => {
  // bencode can run away on damaged input, so it only ever sees it in a process that can be lost.
  const script = fileURLToPath(new URL('./helpers/bencode-differential.js', import.meta.url));
  const child = spawn(process.execPath, ['--max-old-space-size=256', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const timer = setTimeout(() => child.kill(), 60_000);
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => clearTimeout(timer));

  assert.equal(code, 0, `seed ${SEED}\n${errors}`);
  const tally = JSON.parse(output);
  // Each kind of outcome must actually have happened, or the comparison proves little.
  assert.equal(tally.cases, 2000);
  assert.ok(tally.bothAccept > 100, output);
  assert.ok(tally.bothReject > 100, output);
  assert.ok(tally.onlyBencode > 20, output);
});
