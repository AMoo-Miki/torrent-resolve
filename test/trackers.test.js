import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as lists from '../src/trackers.js';
import { runSource } from './helpers/run-child.js';

const { buildTrackerList } = lists;

test('merges magnet announce list with extra trackers', () => {
  const result = buildTrackerList({
    magnetAnnounce: ['https://tracker-a.example/announce'],
    extraTrackers: ['https://tracker-b.example/announce'],
  });
  assert.deepEqual(result, ['https://tracker-a.example/announce', 'https://tracker-b.example/announce']);
});

test('dedupes case-insensitively across both lists, keeping first-seen order', () => {
  const result = buildTrackerList({
    magnetAnnounce: ['https://tracker-a.example/announce'],
    extraTrackers: ['HTTPS://TRACKER-A.EXAMPLE/announce', 'https://tracker-b.example/announce'],
  });
  // In the caller's spelling, in the place where the magnet has it.
  assert.deepEqual(result, ['HTTPS://TRACKER-A.EXAMPLE/announce', 'https://tracker-b.example/announce']);
});

test('denylist removes exact matches case-insensitively', () => {
  const result = buildTrackerList({
    magnetAnnounce: ['https://tracker-a.example/announce', 'https://tracker-b.example/announce'],
    denylist: ['HTTPS://tracker-a.example/announce'],
  });
  assert.deepEqual(result, ['https://tracker-b.example/announce']);
});

test('denylist does not do substring/hostname matching', () => {
  const result = buildTrackerList({
    magnetAnnounce: ['https://tracker-a.example/announce', 'https://tracker-a.example/scrape'],
    denylist: ['https://tracker-a.example/announce'],
  });
  assert.deepEqual(result, ['https://tracker-a.example/scrape']);
});

test('drops entries with unsupported/invalid URL schemes', () => {
  const result = buildTrackerList({
    magnetAnnounce: ['https://tracker-a.example/announce', 'ftp://not-a-tracker.example', 'not a url'],
  });
  assert.deepEqual(result, ['https://tracker-a.example/announce']);
});

test('accepts udp/http/https/ws/wss tracker schemes', () => {
  const trackers = [
    'udp://tracker.example:80',
    'http://tracker.example/announce',
    'https://tracker.example/announce',
    'ws://tracker.example',
    'wss://tracker.example',
  ];
  const result = buildTrackerList({ extraTrackers: trackers });
  assert.deepEqual(result, trackers);
});

test('returns an empty list when nothing is supplied', () => {
  assert.deepEqual(buildTrackerList(), []);
  assert.deepEqual(buildTrackerList({}), []);
});

/** @param {number} count @param {string} [host] */
const numbered = (count, host = 'magnet') => Array.from({ length: count }, (_unused, i) => `udp://${host}-${i}:1`);
/** @param {number} count @param {(i: number) => string} url */
const each = (count, url) => Array.from({ length: count }, (_unused, i) => url(i));

test("keeps the first 100 of the magnet's trackers", () => {
  for (const count of [99, 100, 101, 10_000]) {
    const result = buildTrackerList({ magnetAnnounce: numbered(count) });
    assert.deepEqual(result, numbered(Math.min(count, 100)), String(count));
  }
});

test('denied, unusable and repeated trackers do not count towards the 100', () => {
  const skipped = [
    ...numbered(10, 'denied'),
    ...each(10, (i) => `ftp://unusable-${i}`),
    ...each(10, (i) => `not a url ${i}`),
    ...each(10, (i) => `UDP://MAGNET-${i}:1`),
  ];
  const usable = numbered(101);
  const magnetAnnounce = [...usable.slice(0, 20), ...skipped, ...usable.slice(20)];
  const result = buildTrackerList({ magnetAnnounce, denylist: numbered(10, 'denied') });
  assert.deepEqual(result, numbered(100));
});

test("the caller's trackers are never dropped, and keep their places", () => {
  const magnetAnnounce = numbered(200);
  // Number 150 of the magnet's, written differently, one of its first ten, and two of the caller's own.
  const extraTrackers = ['udp://caller-a:1', ' UDP://MAGNET-149:1 ', 'udp://magnet-3:1', 'udp://caller-b:1'];
  const result = buildTrackerList({ magnetAnnounce, extraTrackers });
  // The one the caller also has among the first ten does not count, so 101 of the magnet's are read.
  assert.deepEqual(result, [...numbered(101), ' UDP://MAGNET-149:1 ', 'udp://caller-a:1', 'udp://caller-b:1']);
});

test("the caller's own trackers are not limited, but the denylist and unusable URLs still apply", () => {
  const extraTrackers = [...numbered(150, 'caller'), 'ftp://x', 'udp://denied:1'];
  const result = buildTrackerList({ magnetAnnounce: numbered(100), extraTrackers, denylist: ['udp://denied:1'] });
  assert.deepEqual(result, [...numbered(100), ...numbered(150, 'caller')]);
});

/** How many URLs are parsed while `run` goes on. @param {import('node:test').TestContext} t @param {() => void} run */
function countParsed(t, run) {
  let count = 0;
  const Original = URL;
  t.mock.property(
    globalThis,
    'URL',
    class extends Original {
      /** @param {string} url */
      constructor(url) {
        count += 1;
        super(url);
      }
    },
  );
  run();
  t.mock.restoreAll();
  return count;
}

test("parses no more of the magnet's trackers once it has 100, and at most 1,000 in all", (t) => {
  const enough = countParsed(t, () => buildTrackerList({ magnetAnnounce: numbered(10_000) }));
  assert.equal(enough, 100);

  const unusable = each(1_000, (i) => `unusable ${i}`);
  const magnetAnnounce = [...unusable, 'udp://too-late:1', 'udp://caller:1'];
  const extraTrackers = ['udp://caller:1'];
  const most = countParsed(t, () => {
    assert.deepEqual(buildTrackerList({ magnetAnnounce, extraTrackers }), extraTrackers);
  });
  assert.equal(most, 1_001);
  assert.deepEqual(buildTrackerList({ magnetAnnounce: magnetAnnounce.slice(1) }), ['udp://too-late:1']);
});

test("a magnet's tracker whose host is too long to exist is skipped without being parsed", (t) => {
  const longest = `${'a.'.repeat(126)}a`;
  assert.equal(longest.length, 253);
  const kept = [
    `http://${longest}:65535/announce`,
    `udp://${longest}:1`,
    `http://user:${'p'.repeat(500)}@a.example/${'x'.repeat(5_000)}`,
    `http://a@${'p'.repeat(500)}@a.example/`,
    `http://b.example?${'x'.repeat(5_000)}`,
    `http://c.example#${'x'.repeat(5_000)}`,
  ];
  assert.deepEqual(buildTrackerList({ magnetAnnounce: kept }), kept);

  const host = '\u4e2d'.repeat(260);
  const skipped = [
    `http://${host}`,
    `HTTPS:${host}/a`,
    `http:\\\\/${host}\\a`,
    ` \0ht\ttp:/\n/${host}?a`,
    `ws://a@b@${host}#a`,
    `http://${'%E4%B8%AD'.repeat(100)}/`,
  ];
  const parsed = countParsed(t, () => assert.deepEqual(buildTrackerList({ magnetAnnounce: skipped }), []));
  assert.equal(parsed, 0);
  // They do not use up the 1,000 either, and the caller may pass in what it likes.
  const many = each(1_000, (i) => `http://${host}${i}`);
  const own = `http://${'a'.repeat(300)}/`;
  assert.deepEqual(buildTrackerList({ magnetAnnounce: [...many, 'udp://b:1'], extraTrackers: [own] }), [
    'udp://b:1',
    own,
  ]);
});

test("the first of the caller's own spellings is used", () => {
  assert.deepEqual(buildTrackerList({ extraTrackers: ['http://t/Abc', 'http://t/ABC'] }), ['http://t/Abc']);
});

test("a magnet cannot remove the caller's tracker or change how it is written", () => {
  const own = 'http://tracker.example/PassKey/announce';
  for (const space of ['', ' ', '\u00a0', '\ufeff', '\u3000']) {
    for (const copy of [own, own.toLowerCase(), own.toUpperCase()]) {
      const magnetAnnounce = [`${space}${copy}`, `${copy}${space}`, 'udp://b:1'];
      const result = buildTrackerList({ magnetAnnounce, extraTrackers: [own] });
      assert.deepEqual(result, [own, 'udp://b:1'], JSON.stringify(space + copy));
    }
  }
});

test('an unusable copy does not hide a usable one, whoever wrote it', () => {
  const copies = ['\u00a0udp://a:1', 'udp://a:1'];
  assert.deepEqual(buildTrackerList({ magnetAnnounce: copies }), ['udp://a:1']);
  assert.deepEqual(buildTrackerList({ extraTrackers: copies }), ['udp://a:1']);
});

test("magnetOnlyTrackers gives those the caller did not pass in, compared as the list's are", () => {
  const extraTrackers = [' UDP://MAGNET-1:1 ', 'udp://caller:1'];
  const list = buildTrackerList({ magnetAnnounce: numbered(3), extraTrackers });
  assert.deepEqual(lists.magnetOnlyTrackers(list, extraTrackers), ['udp://magnet-0:1', 'udp://magnet-2:1']);
  assert.deepEqual(lists.magnetOnlyTrackers(list, []), list);
  assert.deepEqual(lists.magnetOnlyTrackers([], extraTrackers), []);
});

test('a magnet with costly or very many trackers is parsed and listed without a long freeze', async () => {
  const source = `
    import { cpuTime } from ${JSON.stringify(new URL('./helpers/cpu-time.js', import.meta.url).href)};
    import { readMagnetOrHash } from ${JSON.stringify(new URL('../src/parse-magnet.js', import.meta.url).href)};
    import { buildTrackerList } from ${JSON.stringify(new URL('../src/trackers.js', import.meta.url).href)};
    const cases = [
      ['udp://t-N:1', 200_000],
      ['unusable-N', 200_000],
      ['http://é%2520-N', 200_000],
      ['http://' + '中'.repeat(4_000) + 'N', 1_000],
      ['http://' + '中'.repeat(1_000) + '%2520N', 10_000],
    ];
    for (const [tracker, count] of cases) {
      const params = Array.from({ length: count }, (_unused, i) => 'tr=' + tracker.replace('N', i));
      const magnet = 'magnet:?xt=urn:btih:${'a'.repeat(40)}&' + params.join('&');
      const started = cpuTime();
      const { length } = buildTrackerList({ magnetAnnounce: readMagnetOrHash(magnet).announce });
      console.log(JSON.stringify({ length, cpuMs: cpuTime() - started }));
    }
  `;
  const { results, failure } = await runSource(source);
  assert.equal(failure, null);
  assert.deepEqual(
    results.map((result) => result.length),
    [100, 0, 0, 0, 0],
  );
  // Each takes about half a second on an idle machine.
  for (const { cpuMs } of results) assert.ok(cpuMs < 3_000, `took ${cpuMs} ms`);
});
