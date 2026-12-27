import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTorrentFile } from '../src/torrent-file.js';
import { TorrentResolveError } from '../src/errors.js';
import { buildTorrentFixture } from './helpers/fixtures.js';

function fakeFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

function bodyResponse(buffer, { status = 200, headers = {} } = {}) {
  return new Response(buffer, { status, headers });
}

test('rejects non-https URLs before ever calling fetch', async () => {
  const restore = fakeFetch(() => {
    throw new Error('fetch should not have been called');
  });
  try {
    await assert.rejects(() => resolveTorrentFile('http://example.com/a.torrent'), TorrentResolveError);
  } finally {
    restore();
  }
});

test('downloads and parses a valid .torrent file, returning name/infoHash/created/length/files/trackers/private', async () => {
  const created = new Date('2020-01-01T00:00:00Z');
  const { buffer, infoHash } = buildTorrentFixture({
    name: 'my-movie.mkv',
    length: 2048,
    created,
    announce: ['https://tracker-a.example/announce', 'https://tracker-b.example/announce'],
  });
  const restore = fakeFetch(async (url, init) => {
    assert.equal(String(url), 'https://example.com/a.torrent');
    assert.equal(init.headers['User-Agent'], 'qBittorrent/5.2.3');
    return bodyResponse(buffer);
  });
  try {
    const result = await resolveTorrentFile('https://example.com/a.torrent');
    assert.equal(result.name, 'my-movie.mkv');
    assert.equal(result.infoHash, infoHash);
    assert.equal(result.created.getTime(), created.getTime());
    assert.equal(result.length, 2048);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].name, 'my-movie.mkv');
    assert.equal(result.files[0].length, 2048);
    assert.deepEqual(result.trackers, ['https://tracker-a.example/announce', 'https://tracker-b.example/announce']);
    assert.equal(result.private, false);
  } finally {
    restore();
  }
});

test('surfaces the BEP 27 private flag when set', async () => {
  const { buffer } = buildTorrentFixture({ name: 'private-torrent.txt', private: true });
  const restore = fakeFetch(async () => bodyResponse(buffer));
  try {
    const result = await resolveTorrentFile('https://example.com/a.torrent');
    assert.equal(result.private, true);
  } finally {
    restore();
  }
});

test('returns created: null when the .torrent has no creation date field', async () => {
  const { buffer } = buildTorrentFixture({ name: 'no-date.txt' });
  const restore = fakeFetch(async () => bodyResponse(buffer));
  try {
    const result = await resolveTorrentFile('https://example.com/a.torrent');
    assert.equal(result.created, null);
  } finally {
    restore();
  }
});

test('rejects non-2xx responses', async () => {
  const restore = fakeFetch(async () => bodyResponse(Buffer.from('nope'), { status: 404 }));
  try {
    await assert.rejects(() => resolveTorrentFile('https://example.com/missing.torrent'), TorrentResolveError);
  } finally {
    restore();
  }
});

test('rejects when declared content-length exceeds the byte cap', async () => {
  const restore = fakeFetch(async () =>
    bodyResponse(Buffer.alloc(10), { headers: { 'content-length': String(100 * 1024 * 1024) } }),
  );
  try {
    await assert.rejects(() => resolveTorrentFile('https://example.com/huge.torrent'), TorrentResolveError);
  } finally {
    restore();
  }
});

test('rejects when the actual streamed body exceeds the byte cap (no honest content-length)', async () => {
  const restore = fakeFetch(async () => {
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    return new Response(stream, { status: 200 });
  });
  try {
    await assert.rejects(
      () => resolveTorrentFile('https://example.com/evil.torrent', { maxBytes: 2 * 1024 * 1024 }),
      TorrentResolveError,
    );
  } finally {
    restore();
  }
});

/**
 * Answers each URL as the table says, and tells which were asked for.
 * @param {import('node:test').TestContext} t
 * @param {(url: string) => Response} answer
 */
function serve(t, answer) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers['User-Agent'], 'qBittorrent/5.2.3');
    asked.push(String(url));
    return answer(String(url));
  });
  return asked;
}

const redirect = (location, status = 302) => new Response('moved', { status, headers: location ? { location } : {} });

for (const [what, location] of [
  ['http:', 'http://example.com/b.torrent'],
  ['http: in capitals', 'HTTP://example.com/b.torrent'],
  ['data:', 'data:,x'],
  ['file:', 'file:///b.torrent'],
]) {
  test(`a redirect to ${what} is refused, and nothing is asked for there`, async (t) => {
    const asked = serve(t, () => redirect(location));
    await assert.rejects(resolveTorrentFile('https://example.com/a.torrent'), (error) => {
      assert.ok(error instanceof TorrentResolveError);
      assert.match(`${error.message}: ${error.cause?.message}`, /redirected to (http|data|file):/);
      return true;
    });
    assert.deepEqual(asked, ['https://example.com/a.torrent']);
  });
}

test('a redirect to http: is refused at a later step too', async (t) => {
  const next = { 'https://a.example/': 'https://b.example/', 'https://b.example/': 'http://a.example/' };
  const asked = serve(t, (url) => redirect(next[url]));
  await assert.rejects(resolveTorrentFile('https://a.example/'), TorrentResolveError);
  assert.deepEqual(asked, ['https://a.example/', 'https://b.example/']);
});

test('redirects to https: are followed: another host, a relative path, and bytes that are UTF-8', async (t) => {
  const { buffer } = buildTorrentFixture({ name: 'moved.iso' });
  const next = {
    'https://a.example/x/a.torrent': redirect('https://b.example/x/b.torrent', 301),
    'https://b.example/x/b.torrent': redirect('../c.torrent', 303),
    // Headers arrive with one character for each byte.
    'https://b.example/c.torrent': redirect(Buffer.from('/é.torrent').toString('latin1'), 307),
    'https://b.example/%C3%A9.torrent': redirect('?d=1', 308),
  };
  const asked = serve(t, (url) => next[url] ?? new Response(buffer));
  assert.equal((await resolveTorrentFile('https://a.example/x/a.torrent')).name, 'moved.iso');
  assert.deepEqual(asked, [...Object.keys(next), 'https://b.example/%C3%A9.torrent?d=1']);
});

test('20 redirects are followed, and 21 are not', async (t) => {
  const { buffer } = buildTorrentFixture({ name: 'far.iso' });
  const asked = serve(t, (url) => {
    const left = Number(new URL(url).searchParams.get('left'));
    return left === 0 ? new Response(buffer) : redirect(`?left=${left - 1}`);
  });
  assert.equal((await resolveTorrentFile('https://a.example/?left=20')).name, 'far.iso');
  asked.length = 0;
  await assert.rejects(resolveTorrentFile('https://a.example/?left=21'), TorrentResolveError);
  assert.equal(asked.length, 21);
});

test('a redirect that names no address, or one that cannot be read, is an error', async (t) => {
  serve(t, () => redirect(null));
  await assert.rejects(resolveTorrentFile('https://a.example/'), { message: /HTTP 302/ });
  serve(t, () => redirect('https://['));
  await assert.rejects(resolveTorrentFile('https://a.example/'), TorrentResolveError);
});

test('the reply of a redirect is not left open', async (t) => {
  const { buffer } = buildTorrentFixture({ name: 'n' });
  let cancelled = 0;
  const endless = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(10)),
    cancel: () => {
      cancelled += 1;
    },
  });
  serve(t, (url) =>
    url.endsWith('/b') ? new Response(buffer) : new Response(endless, { status: 302, headers: { location: '/b' } }),
  );
  await resolveTorrentFile('https://a.example/a');
  assert.equal(cancelled, 1);
});
