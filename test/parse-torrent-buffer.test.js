import assert from 'node:assert/strict';
import { test } from 'node:test';
import bencode from 'bencode';
import { parseTorrentBuffer } from '../src/parse-torrent-buffer.js';

const PIECES = Buffer.alloc(20, 1);

/** @param {Record<string, any>} [info] @param {Record<string, any>} [envelope] */
const parse = (info = {}, envelope = {}) => {
  const full = { name: 'n', length: 5, 'piece length': 16384, pieces: PIECES, ...info };
  if (info.files) delete full.length;
  return parseTorrentBuffer(Buffer.from(bencode.encode({ info: full, ...envelope })));
};

test('computes the infohash from the info dict alone', () => {
  // Written out as bytes, so the expected hash does not depend on the encoder under test:
  // sha1 of the text between "d4:info" and the final "e".
  const info = 'd6:lengthi5e4:name1:n12:piece lengthi1e6:pieces1:xe';
  assert.equal(parseTorrentBuffer(Buffer.from(`d4:info${info}e`)).infoHash, '00b283291ad96163cc2c4e550602b78c23c56722');
});

test('prefers the UTF-8 name and path variants over the legacy ones', () => {
  const result = parse({
    name: 'legacy',
    'name.utf-8': 'é✓',
    files: [{ length: 1, path: ['legacy.txt'], 'path.utf-8': ['ü', 'new.txt'] }],
  });
  assert.equal(result.name, 'é✓');
  assert.equal(result.files[0].path, 'é✓/ü/new.txt');
  assert.equal(result.files[0].name, 'new.txt');
});

test('the UTF-8 name and path are enough on their own', () => {
  const result = parse({ name: null, 'name.utf-8': 'é', files: [{ length: 1, 'path.utf-8': ['ü'] }] });
  assert.equal(result.name, 'é');
  assert.equal(result.files[0].path, 'é/ü');
});

test('accepts web seeds as one string or as a list', () => {
  assert.equal(parse({}, { 'url-list': 'https://seed.example/' }).name, 'n');
  assert.equal(parse({}, { 'url-list': ['https://seed.example/'] }).name, 'n');
});

test('sums lengths and tracks offsets across files', () => {
  const result = parse({
    files: [
      { length: 3, path: ['a'] },
      { length: 0, path: ['empty'] },
      { length: 4, path: ['dir', 'b'] },
    ],
  });
  assert.equal(result.length, 7);
  assert.deepEqual(result.files, [
    { path: 'n/a', name: 'a', length: 3, offset: 0 },
    { path: 'n/empty', name: 'empty', length: 0, offset: 3 },
    { path: 'n/dir/b', name: 'b', length: 4, offset: 3 },
  ]);
});

test('a hostile path cannot climb out of the torrent root', () => {
  const [file] = parse({ name: '..', files: [{ length: 1, path: ['..', '..', 'etc', 'passwd'] }] }).files;
  assert.equal(file.path, 'etc/passwd');
});

test('announce-list wins over announce, is flattened and deduped, and announce is the fallback', () => {
  assert.deepEqual(parse({}, { announce: 'x', 'announce-list': [['a', 'b'], ['a']] }).announce, ['a', 'b']);
  assert.deepEqual(parse({}, { announce: 'x', 'announce-list': [] }).announce, ['x']);
  assert.deepEqual(parse().announce, []);
});

test('reads created and private, with defaults when absent', () => {
  const set = parse({ private: 1 }, { 'creation date': 1_600_000_000 });
  assert.equal(set.private, true);
  assert.equal(set.created?.toISOString(), '2020-09-13T12:26:40.000Z');
  const unset = parse({ private: 0 });
  assert.equal(unset.private, false);
  assert.equal(unset.created, null);
});

for (const [label, info, envelope] of /** @type {Array<[string, any, any?]>} */ ([
  ['no name', { name: null }],
  ['a name that is not a string', { name: 5 }],
  ['no pieces', { pieces: null }],
  ['pieces that are a list', { pieces: [PIECES] }],
  ['pieces that are an empty list', { pieces: [] }],
  ['pieces that are a dict', { pieces: { length: 5 } }],
  ['pieces that are an integer', { pieces: 5 }],
  ['no piece length', { 'piece length': null }],
  ['a length that is not a number', { length: 'five' }],
  ['an empty file list', { files: [] }],
  ['files that are not a list', { files: 'abc' }],
  ['a file without a length', { files: [{ path: ['a'] }] }],
  ['a file whose length is not a number', { files: [{ length: '1', path: ['a'] }] }],
  ['a file without a path', { files: [{ length: 1 }] }],
  ['an announce-list of integers', {}, { 'announce-list': [5] }],
  ['a url-list that is an integer', {}, { 'url-list': 5 }],
  ['a created-by that is an integer', {}, { 'created by': 5 }],
])) {
  test(`rejects a torrent with ${label}`, () => {
    assert.throws(() => parse(info, envelope));
  });
}

test('rejects bytes that are not a torrent at all', () => {
  // The last one is 20 bytes long, the size of a raw sha1. It must not be mistaken for an infohash.
  for (const body of ['', 'de', 'i5e', '<html>Not Found</html>', 'b'.repeat(20)]) {
    assert.throws(() => parseTorrentBuffer(Buffer.from(body)), `accepted ${JSON.stringify(body)}`);
  }
});
