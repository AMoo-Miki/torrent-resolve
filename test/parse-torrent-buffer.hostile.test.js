import { win32 } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTorrentBuffer } from '../src/parse-torrent-buffer.js';
import { TorrentResolveError } from '../src/errors.js';
import { resolveTorrentFile } from '../src/torrent-file.js';
import { seededRandom } from './helpers/bencode-trees.js';
import { runChild } from './helpers/run-child.js';
import { encode, pairs, raw, sha1 } from './helpers/torrent-bytes.js';

const BASE = { name: 'n', length: 5, 'piece length': 16384, pieces: 'x' };

/** @param {Record<string, any>} [info] @param {Record<string, any>} [envelope] */
const parse = (info = {}, envelope = {}) => {
  const full = { ...BASE, ...info };
  if (info.files !== undefined && info.files !== 0 && !('length' in info)) Reflect.deleteProperty(full, 'length');
  return parseTorrentBuffer(encode({ info: full, ...envelope }));
};

/** Every error is a plain Error that names the field. @param {() => unknown} run @param {string} field */
const rejects = (run, field) =>
  assert.throws(run, (error) => {
    assert.equal(/** @type {Error} */ (error).constructor, Error, String(error));
    assert.ok(/** @type {Error} */ (error).message.includes(field), `${error} does not name ${field}`);
    return true;
  });

for (const [label, info] of [
  ['unsorted keys', 'd4:name1:n6:lengthi5e12:piece lengthi1e6:pieces1:xe'],
  ['a repeated key', 'd6:lengthi4e6:lengthi5e4:name1:n12:piece lengthi1e6:pieces1:xe'],
]) {
  test(`the infohash of an info with ${label} is the sha1 of its bytes`, () => {
    const result = parseTorrentBuffer(Buffer.from(`d4:info${info}e`));
    assert.equal(result.infoHash, sha1(Buffer.from(info)));
    assert.equal(result.length, 5);
  });
}

test('when info is there twice, the last one counts for everything', () => {
  const first = encode({ ...BASE, name: 'first', length: 1 });
  const last = encode({ ...BASE, name: 'last', length: 2 });
  const result = parseTorrentBuffer(
    encode(
      pairs([
        ['info', raw(first)],
        ['info', raw(last)],
      ]),
    ),
  );
  assert.equal(result.name, 'last');
  assert.equal(result.length, 2);
  assert.equal(result.infoHash, sha1(last));
});

const BAD_LENGTHS = ['i-5e', 'i1.9e', 'i+5e', 'ie', 'i-e', 'i9007199254740992e', `i${'9'.repeat(400)}e`];

for (const text of BAD_LENGTHS) {
  test(`rejects the length ${text.slice(0, 24)}, of the torrent and of a file`, () => {
    rejects(() => parse({ length: raw(text) }), 'info.length');
    rejects(() => parse({ files: [{ length: raw(text), path: ['a'] }] }), 'info.files[].length');
  });
}

test('rejects lengths that are fine alone but not together', () => {
  const file = { length: raw('i9007199254740991e'), path: ['a'] };
  rejects(() => parse({ files: [file, { length: 1, path: ['b'] }] }), 'info.files[].length');
});

test('accepts 0, -0 as 0, leading zeros, and 2^53 - 1', () => {
  for (const [text, length] of /** @type {Array<[string, number]>} */ ([
    ['i0e', 0],
    ['i-0e', 0],
    ['i007e', 7],
    ['i9007199254740991e', Number.MAX_SAFE_INTEGER],
  ])) {
    const result = parse({ length: raw(text) });
    assert.ok(Object.is(result.length, length), `${text} gave ${result.length}`);
    assert.ok(Object.is(result.files[0].length, length), text);
  }
});

/** @param {any} date */
const created = (date) => parse({}, { 'creation date': date }).created?.getTime() ?? null;

test('a date that is missing, 0, not an integer, or too big for Date is null', () => {
  const none = [undefined, 0, raw('i-0e'), raw('ie'), 8_640_000_000_001, raw(`i${'9'.repeat(400)}e`)];
  for (const date of [...none, '', '\x05', '1600000000', [1_600_000_000], [], {}, { toString: 1, valueOf: 1 }]) {
    assert.equal(created(date), null, JSON.stringify(date));
  }
});

test('a date that Date can hold is read, also when it is loosely written', () => {
  assert.equal(created(8_640_000_000_000), 8.64e15);
  assert.equal(created(-1), -1000);
  assert.equal(created(raw('i+5e')), 5000);
  assert.equal(created(raw('i5.9e')), 5000);
});

test('rejects every damaged form of bencode with a clean error', () => {
  const info = `d${'6:lengthi5e4:name1:n12:piece lengthi1e6:pieces1:x'}e`;
  const damaged = [
    '',
    'x',
    'l',
    'd',
    'i5',
    'i5xe',
    'i--5e',
    'i 5e',
    '3:a',
    'd1:ae',
    'di1ei2ee',
    `d4:info${info}`,
    `d4:info${info}1:ai5xee`,
    `d4:info${info}1:a9:xe`,
    `d4:info${info}1:a+1:xe`,
    `d4:info${info}1:a1.0:xe`,
    `d4:info${info}1:a${'l'.repeat(300)}${'e'.repeat(300)}e`,
    `${'l'.repeat(100_000)}`,
  ];
  for (const text of damaged) rejects(() => parseTorrentBuffer(Buffer.from(text)), 'Malformed bencode');
});

test('rejects a negative string length without looping', async () => {
  for (const name of ['negativeLengthList', 'negativeLengthDictionary', 'negativeLengthInInfo']) {
    const outcome = await runChild('parse-hostile.js', [name], { timeoutMs: 60_000 });
    assert.equal(outcome.error, 'Error', name);
    assert.match(outcome.message, /Malformed bencode/, name);
  }
});

// Each accepted case builds the largest paths that are allowed, which takes more memory than the
// 256 MB that hostile input gets.
for (const [name, files] of /** @type {Array<[string, number]>} */ ([
  ['name', 1],
  ['paths', 16],
  ['emptyParts', 1],
])) {
  test(`16 MB of names and paths is accepted, and one byte more is not: ${name}`, async () => {
    const limits = { memoryMb: 2048, timeoutMs: 120_000 };
    assert.equal((await runChild('parse-hostile.js', [`${name}AtLimit`], limits)).files, files);
    const over = await runChild('parse-hostile.js', [`${name}OverLimit`], limits);
    assert.equal(over.error, 'Error');
    assert.match(over.message, /16 MB: info\.name/);
  });
}

for (const name of ['longNameManyFiles', 'millionParts']) {
  test(`gives a clean error in 256 MB of memory: ${name}`, async () => {
    const outcome = await runChild('parse-hostile.js', [name]);
    assert.equal(outcome.error, 'Error');
    assert.match(outcome.message, /16 MB/);
  });
}

test('a path with a million parts that is within the limit is joined, in 256 MB of memory', async () => {
  const { files, pathLength } = await runChild('parse-hostile.js', ['millionShortParts']);
  assert.deepEqual({ files, pathLength }, { files: 1, pathLength: 'n'.length + 2 * 1_000_000 });
});

test('accepts 100,000 files with both forms of the path within a few seconds', async () => {
  const { files, last, cpuMs } = await runChild('parse-hostile.js', ['bothPathForms']);
  assert.ok(cpuMs < 10_000, `${cpuMs} ms`);
  assert.equal(files, 100_000);
  assert.deepEqual(last, { path: 'n/f99999', name: 'f99999', length: 1, offset: 99_999 });
});

for (const name of ['millionsOfEmptyParts', 'longInvalidNameManyFiles']) {
  test(`resolveTorrentFile gives a clean TorrentResolveError in 256 MB of memory: ${name}`, async () => {
    const outcome = await runChild('parse-hostile.js', [name]);
    assert.equal(outcome.error, 'TorrentResolveError');
    assert.match(outcome.message, /16 MB/);
  });
}

test('an info that is missing or not a dictionary is rejected', () => {
  for (const info of [undefined, 0, 5, '', 'abc', [], [BASE]]) {
    rejects(() => parseTorrentBuffer(encode({ info })), 'info');
  }
  for (const top of [0, 5, '', 'info', [], ['info']]) rejects(() => parseTorrentBuffer(encode(top)), 'info');
});

// What each field does when it holds an integer, 0, a string, a list or a dictionary. A text is the
// name of the field the error must name; null means the torrent is accepted.
const KINDS = [7, 0, 'ab', ['ab'], { ab: 1 }];
const file = { length: 1, path: ['a'] };
/** @type {Array<[string, (value: any) => unknown, Array<string|null>]>} */
const FIELDS = [
  ['name', (v) => parse({ name: v }), ['info.name', 'info.name', null, 'info.name', 'info.name']],
  ['name.utf-8', (v) => parse({ 'name.utf-8': v }), ['info.name', 'info.name', null, 'info.name', 'info.name']],
  ['piece length', (v) => parse({ 'piece length': v }), [null, 'piece length', null, null, null]],
  ['pieces', (v) => parse({ pieces: v }), ['info.pieces', 'info.pieces', null, 'info.pieces', 'info.pieces']],
  ['length', (v) => parse({ length: v }), [null, null, 'info.length', 'info.length', 'info.length']],
  ['files', (v) => parse({ files: v, length: 5 }), ['info.files', null, 'info.files', 'info.files[]', 'info.files']],
  ['a file', (v) => parse({ files: [v] }), Array(5).fill('info.files[]')],
  [
    'a file length',
    (v) => parse({ files: [{ ...file, length: v }] }),
    [null, null, 'info.files[].length', 'info.files[].length', 'info.files[].length'],
  ],
  [
    'a file path',
    (v) => parse({ files: [{ length: 1, path: v }] }),
    ['info.files[].path', 'info.files[].path', null, null, 'info.files[].path'],
  ],
  [
    'a file path.utf-8',
    (v) => parse({ files: [{ ...file, 'path.utf-8': v }] }),
    ['info.files[].path', 'info.files[].path', null, null, 'info.files[].path'],
  ],
  [
    'a path part',
    (v) => parse({ files: [{ length: 1, path: [v] }] }),
    ['info.files[].path', 'info.files[].path', null, 'info.files[].path', 'info.files[].path'],
  ],
  ['the single file path', (v) => parse({ path: v }), ['info.path', 'info.path', null, null, 'info.path']],
  ['private', (v) => parse({ private: v }), [null, null, null, null, null]],
  ['announce', (v) => parse({}, { announce: v }), ['announce', null, null, 'announce', 'announce']],
  ['announce-list', (v) => parse({}, { 'announce-list': v }), [null, null, null, 'announce-list', null]],
  [
    'a tier',
    (v) => parse({}, { 'announce-list': [v] }),
    ['announce-list', 'announce-list', 'announce-list', null, 'announce-list'],
  ],
  [
    'a tracker',
    (v) => parse({}, { 'announce-list': [[v]] }),
    ['announce-list', 'announce-list', null, 'announce-list', 'announce-list'],
  ],
  ['created by', (v) => parse({}, { 'created by': v }), ['created by', null, null, 'created by', 'created by']],
  ['url-list', (v) => parse({}, { 'url-list': v }), ['url-list', null, null, null, 'url-list']],
  ['a web seed', (v) => parse({}, { 'url-list': [v] }), ['url-list', 'url-list', null, 'url-list', 'url-list']],
];

for (const [label, run, expected] of FIELDS) {
  test(`${label} as an integer, 0, a string, a list and a dictionary`, () => {
    for (const [i, value] of KINDS.entries()) {
      const field = expected[i];
      if (field === null) assert.doesNotThrow(() => run(value), `${label} = ${JSON.stringify(value)}`);
      else rejects(() => run(value), field);
    }
  });
}

// Numbers written as no encoder writes them. 0 means the same as absent; any other is an integer.
const ODD_ZEROES = ['ie', 'i-e', 'i-0e', 'i0.5e', 'i00e'];
const ODD_NUMBERS = ['i+5e', 'i5.9e', 'i-5e', `i${'9'.repeat(400)}e`];

test('odd numbers in fields that are not returned change nothing, or are refused by name', () => {
  const plain = parse();
  // The infohash is of the bytes, so a key added to info changes it, and nothing else.
  const inInfo = (/** @type {any} */ value) => {
    const { infoHash: _, ...rest } = parse({ unused: value });
    return rest;
  };
  const { infoHash: _, ...plainInfo } = plain;
  for (const text of [...ODD_ZEROES, ...ODD_NUMBERS]) {
    assert.deepEqual(parse({}, { comment: raw(text) }), plain, text);
    assert.deepEqual(inInfo(raw(text)), plainInfo, text);
  }
  for (const field of ['created by', 'url-list']) {
    for (const text of ODD_ZEROES) assert.deepEqual(parse({}, { [field]: raw(text) }), plain, `${field} ${text}`);
    for (const text of ODD_NUMBERS) rejects(() => parse({}, { [field]: raw(text) }), field);
  }
});

test('what the accepted odd forms give', () => {
  assert.equal(parse({ private: '' }).private, true);
  assert.equal(parse({ private: raw('i-0e') }).private, false);
  assert.equal(parse({ path: 'a' }).files[0].path, 'n/a');
  assert.equal(parse({ path: [] }).files[0].path, 'n');
  assert.equal(parse({ files: [{ length: 1, path: '' }] }).files[0].path, 'n');
  assert.equal(parse({ files: [{ length: 1, path: ['a', ''] }] }).files[0].path, 'n/a');
  assert.equal(parse({ files: [{ length: 1, path: ['a', ''] }] }).files[0].name, '');
  assert.deepEqual(parse({}, { announce: 'x', 'announce-list': [[]] }).announce, []);
  assert.deepEqual(parse({}, { announce: 'x', 'announce-list': [''] }).announce, []);
  assert.deepEqual(parse({}, { announce: 'x', 'announce-list': 'y' }).announce, ['x']);
  assert.deepEqual(parse({}, { announce: '' }).announce, ['']);
  rejects(() => parse({ files: [] }), 'info.files');
  rejects(() => parse({ 'piece length': raw('i0.5e') }), 'piece length');
});

test('keys named __proto__, toString and length change nothing, at every level', () => {
  const extra = /** @type {Array<[string, any]>} */ ([
    ['__proto__', { name: 'evil', files: 5, private: 1, announce: 'evil' }],
    ['toString', 1],
    ['length', 99],
  ]);
  const build = (/** @type {Array<[string, any]>} */ added) => {
    const path = ['a'];
    const entry = pairs([...added.filter(([key]) => key !== 'length'), ['length', 1], ['path', path]]);
    const info = pairs([...added, ['name', 'n'], ['piece length', 1], ['pieces', 'x'], ['files', [entry]]]);
    return parseTorrentBuffer(encode(pairs([...added, ['info', info]])));
  };
  const { infoHash: _with, ...changed } = build(extra);
  const { infoHash: _without, ...unchanged } = build([]);
  assert.deepEqual(changed, unchanged);
});

test('ignores bytes after the end of the torrent', () => {
  const input = encode({ info: BASE });
  const result = parseTorrentBuffer(Buffer.concat([input, Buffer.from('i5xe-3:garbage')]));
  assert.deepEqual(result, parseTorrentBuffer(input));
});

test('100,000 different trackers all come back, in order', () => {
  const trackers = Array.from({ length: 100_000 }, (_unused, i) => `udp://t${i}`);
  assert.deepEqual(parse({}, { 'announce-list': [trackers] }).announce, trackers);
});

// The torrent's name, the parts of the path, and the path that must come out.
for (const [name, parts, expected] of /** @type {Array<[string, string[], string]>} */ ([
  ['n', ['a', '..', 'b'], 'n/b'],
  ['n', ['.', 'a', '.'], 'n/a'],
  ['n', ['', 'a', '', 'b', ''], 'n/a/b'],
  ['n', ['a/b', 'c\\d'], 'n/a/b/c/d'],
  ['n', ['a//b/./c\\..\\d'], 'n/a/b/d'],
  ['n', ['a/'], 'n/a'],
  ['n', ['..', '..', '..', 'x'], 'x'],
  ['x/y\\z', ['..', 'w'], 'x/y/w'],
  ['/n\\', ['a'], 'n/a'],
  ['n', ['/', '\\\\', 'a'], 'n/a'],
  ['n', ['..'], ''],
  ['.', [], ''],
  ['n', ['...', '.. ', ' .'], 'n/.../.. / .'],
  ['n', ['..', '..', 'etc', 'CON:'], 'etc/CON:'],
  ['n', ['.', 'C:', 'NUL:x'], 'n/C:/NUL:x'],
  ['', ['\\\\server\\share', '\\\\?\\c'], 'server/share/?/c'],
  ['C:', ['Windows', 'x'], './C:/Windows/x'],
  ['n', ['..', 'c:\\x'], './c:/x'],
  ['C:x', [], './C:x'],
  ['/./Z:', ['a'], './Z:/a'],
  ['C:', ['..', 'a'], 'a'],
  ['CC:', ['1:', 'C:'], 'CC:/1:/C:'],
  ['1:', ['a'], '1:/a'],
  ['é:', ['a'], 'é:/a'],
])) {
  test(`joins ${JSON.stringify([name, ...parts])} into ${JSON.stringify(expected)}`, () => {
    const [file] = parse({ name, files: [{ length: 1, path: parts }] }).files;
    assert.equal(file.path, expected);
    assert.equal(file.name, parts.at(-1) ?? name);
  });
}

test('no path holds a .., ., empty piece or backslash, or leaves its folder on Windows, over 20,000 random paths', () => {
  const random = seededRandom(0xdecaf);
  const tokens = ['..', '.', '/', '\\', 'C:', 'CON:', 'NUL:x', '\\\\server', '\\\\?\\', 'a', 'é b'];
  const part = () => Array.from({ length: random(4) }, () => tokens[random(tokens.length)]).join('');
  const files = Array.from({ length: 20_000 }, () => ({ length: 1, path: Array.from({ length: random(6) }, part) }));

  for (const [i, { path }] of parse({ name: 'n', files }).files.entries()) {
    const pieces = path.replace(/^\.\/(?=[a-z]:)/i, '');
    const bad =
      pieces !== '' && pieces.split('/').some((piece) => ['', '.', '..'].includes(piece) || piece.includes('\\'));
    assert.ok(!bad, `${JSON.stringify(files[i].path)} gave ${JSON.stringify(path)}`);
    for (const whole of [win32.resolve('D:\\dl', path), win32.join('D:\\dl', path)]) {
      assert.ok(/^D:\\dl(\\|$)/.test(whole), `${JSON.stringify(path)} leads to ${whole}`);
    }
  }
});

for (const name of ['manyDotDot', 'onlySeparators']) {
  test(`builds the path with little work, in 256 MB of memory: ${name}`, async () => {
    const outcome = await runChild('parse-hostile.js', [name], { timeoutMs: 60_000 });
    assert.equal(outcome.files, 1, JSON.stringify(outcome));
    assert.ok(outcome.cpuMs < 4_000, `${outcome.cpuMs} ms`);
  });
}

test('the error for a .torrent that cannot be parsed has the error of the parser as its cause', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(encode({ info: { ...BASE, length: 'five' } })));
  await assert.rejects(resolveTorrentFile('https://example.com/a.torrent'), (error) => {
    assert.ok(error instanceof TorrentResolveError);
    assert.match(/** @type {Error} */ (error.cause).message, /info\.length/);
    return true;
  });
});
