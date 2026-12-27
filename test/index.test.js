import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, resolveMagnet, configure } from '../src/index.js';
import { TorrentResolveError } from '../src/errors.js';
import { buildTorrentFixture } from './helpers/fixtures.js';

function fakeFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

const VALID_HASH = 'a'.repeat(40);

test('rejects non-string input synchronously', async () => {
  await assert.rejects(() => resolve(42), TorrentResolveError);
  await assert.rejects(() => resolve(null), TorrentResolveError);
  await assert.rejects(() => resolve(undefined), TorrentResolveError);
});

test('rejects an unrecognized input format', async () => {
  await assert.rejects(() => resolve('ftp://example.com/a.torrent'), TorrentResolveError);
  await assert.rejects(() => resolve('not-a-recognized-input'), TorrentResolveError);
});

test('dispatches an https:// URL to resolveTorrentFile', async () => {
  const { buffer, infoHash } = buildTorrentFixture({ name: 'dispatched.iso' });
  const restore = fakeFetch(async () => new Response(buffer, { status: 200 }));
  try {
    const result = await resolve('https://example.com/a.torrent');
    assert.equal(result.name, 'dispatched.iso');
    assert.equal(result.infoHash, infoHash);
  } finally {
    restore();
  }
});

test('dispatches a magnet: URI to resolveMagnet, without touching the network', async () => {
  // A magnet with no xt= at all fails the magnet reader's own validation, surfaced by
  // resolveMagnet as "Invalid magnet URI" — before any DHT/tracker call — enough to prove
  // resolve() reached resolveMagnet.
  await assert.rejects(() => resolve('magnet:?dn=no-xt-param'), TorrentResolveError);
});

test('dispatches a stream-magnet: URI to resolveMagnet too', async () => {
  await assert.rejects(() => resolve('stream-magnet:?dn=no-xt-param'), TorrentResolveError);
});

test('dispatches a bare 40-hex infohash to resolveInfoHash, without touching the network', async () => {
  // resolveInfoHash requires a non-empty opts.trackers array and validates that synchronously,
  // before any DHT/tracker call — enough to prove resolve() reached resolveInfoHash.
  await assert.rejects(() => resolve(VALID_HASH), TorrentResolveError);
  await assert.rejects(() => resolve(VALID_HASH.toUpperCase()), TorrentResolveError);
});

test('configure is exported, and rejects what it does not know', () => {
  assert.throws(() => configure({ maxConnection: 5 }), TorrentResolveError);
  configure({});
});

// A link is as long as its author likes, and error messages end up in logs.
const MEGABYTE = 'a'.repeat(1024 * 1024);

for (const [name, call] of /** @type {Array<[string, () => Promise<unknown>]>} */ ([
  ['a bad magnet through resolve', () => resolve(`magnet:?dn=${MEGABYTE}`)],
  ['a bad magnet through resolveMagnet', () => resolveMagnet(`magnet:?dn=${MEGABYTE}`)],
  ['an unknown input through resolve', () => resolve(MEGABYTE)],
])) {
  test(`${name} of 1 MB gives a short message`, async () => {
    await assert.rejects(call, (error) => {
      assert.ok(error instanceof TorrentResolveError);
      assert.ok(error.message.length < 400, `${error.message.length} characters`);
      assert.match(error.message, /"…$/);
      return true;
    });
  });
}

test('a short bad input is quoted whole, in the same words as ever', async () => {
  const magnet = 'magnet:?dn=a"b';
  const magnetMessage = { message: 'Invalid magnet URI: "magnet:?dn=a\\"b"' };
  await assert.rejects(() => resolve(magnet), magnetMessage);
  await assert.rejects(() => resolveMagnet(magnet), magnetMessage);
  await assert.rejects(() => resolve('not-a-link'), {
    message:
      'Unrecognized input: expected an https:// URL, a magnet: URI, or a 40-character hex infohash, got "not-a-link"',
  });
});

test('200 characters are quoted whole, and 201 are cut', async () => {
  const quoted = async (input) => (await resolve(input).catch((error) => error.message)).split('got ')[1];
  assert.equal(await quoted('a'.repeat(200)), `"${'a'.repeat(200)}"`);
  assert.equal(await quoted('a'.repeat(201)), `"${'a'.repeat(200)}"…`);
});
