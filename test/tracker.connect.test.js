/** How an HTTP announce connects, what it sends and reads, and what it leaves behind. */
import assert from 'node:assert/strict';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { getEventListeners, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import { TorrentResolveError } from '../src/errors.js';
import { readBody } from '../src/tracker/http-request.js';
import { announceHttp } from '../src/tracker/http-tracker.js';
import { TrackerNames } from '../src/tracker/names.js';
import { mockClock } from './helpers/mock-clock.js';
import { standForPublicHttp } from './helpers/public-http.js';
import { runSource } from './helpers/run-child.js';
import { makeCertificate } from './helpers/test-certificate.js';
import { PUBLIC } from './helpers/public-udp.js';

const ANNOUNCE = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881 };
const REPLY = Buffer.from('d8:intervali900ee');
// `local`, as of a tracker on this machine that did not send the request elsewhere.
const OK = { peers: [], interval: 900, local: true };
const reply = (/** @type {any} */ _req, /** @type {http.ServerResponse} */ res) => res.end(REPLY);

/**
 * @param {import('node:test').TestContext} t
 * @param {http.RequestListener} handler
 * @param {{host?: string, port?: number, server?: http.Server}} [options]
 */
async function serve(t, handler, { host = '127.0.0.1', port = 0, server = http.createServer() } = {}) {
  /** @type {Set<net.Socket>} */
  const open = new Set();
  const seen = { connections: 0, /** @type {http.IncomingMessage[]} */ requests: [] };
  server.on('connection', (socket) => {
    seen.connections += 1;
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  server.on('request', (req, res) => {
    seen.requests.push(req);
    handler(req, res);
  });
  server.listen(port, host);
  await once(server, 'listening');
  t.after(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  const address = /** @type {net.AddressInfo} */ (server.address());
  return { ...seen, seen, open, port: address.port, url: `http://127.0.0.1:${address.port}/announce` };
}

/** Waits until `done` says so, for 5 seconds at most. The clock of the test may be a mocked one. */
async function until(/** @type {() => boolean} */ done, what = 'it') {
  const end = process.hrtime.bigint() + 5_000_000_000n;
  while (!done()) {
    assert.ok(process.hrtime.bigint() < end, `waited too long for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** @param {string[]} addresses */
const found = (addresses) => addresses.map((address) => ({ address, family: net.isIP(address) }));

/**
 * Answers names both for the tracker's own lookups and for the system's, each from its own table. A
 * name that a table does not have cannot be found.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string[]>} checked
 * @param {Record<string, string[]>} [system]
 */
function answerNames(t, checked, system = checked) {
  /** @type {string[]} */
  const askedSystem = [];
  const missing = (/** @type {string} */ name) => Object.assign(new Error(`no ${name}`), { code: 'ENOTFOUND' });
  t.mock.method(dns, 'lookup', (/** @type {string} */ name, /** @type {any} */ options, /** @type {any} */ done) => {
    // An address is asked for too, by a server that starts to listen.
    if (!net.isIP(name)) askedSystem.push(name);
    const all = net.isIP(name) ? found([name]) : system[name] && found(system[name]);
    process.nextTick(() => {
      if (!all) done(missing(name));
      else if (options.all) done(null, all);
      else done(null, all[0].address, all[0].family);
    });
  });
  const names = new TrackerNames(async (name) => {
    if (!checked[name]) throw missing(name);
    return found(checked[name]);
  });
  return { names, askedSystem };
}

/** @param {string} url @param {Record<string, any>} [extra] */
const announce = (url, extra) => announceHttp(url, { ...ANNOUNCE, byCaller: true, ...extra });

/** @param {Promise<any>} promise @param {RegExp} [cause] */
async function rejectsAsTracker(promise, cause) {
  /** @type {any} */
  let failed;
  await assert.rejects(promise, (error) => {
    failed = error;
    return true;
  });
  assert.ok(failed instanceof TorrentResolveError, `${failed?.stack}`);
  if (cause) assert.match(`${failed.cause?.message} ${failed.cause?.code}`, cause);
  return failed;
}

test('only the address that was looked up is connected to, also after a redirect to a new name', async (t) => {
  const checked = await serve(t, (req, res) => {
    if (req.headers.host?.startsWith('moved.test')) return reply(req, res);
    res.writeHead(302, { location: `http://moved.test:${checked.port}/a` }).end();
  });
  const other = await serve(t, reply, { host: '127.0.0.2', port: checked.port });
  // Where a redirect leads is a stranger's word, so the new name has to stand for a public address.
  const web = standForPublicHttp(t);
  const { names, askedSystem } = answerNames(
    t,
    { 'tracker.test': ['127.0.0.1'], 'moved.test': [PUBLIC] },
    { 'tracker.test': ['127.0.0.2'], 'moved.test': ['127.0.0.2'] },
  );
  assert.deepEqual(await announce(`http://tracker.test:${checked.port}/announce`, { names }), { ...OK, local: false });
  assert.deepEqual(web.connected, [['127.0.0.1'], [PUBLIC]]);
  assert.equal(checked.seen.requests.length, 2);
  assert.equal(other.seen.connections, 0);
  assert.deepEqual(askedSystem, []);
});

for (const autoSelectFamily of [true, false]) {
  test(`the addresses are given in the form that is asked for: all is ${autoSelectFamily}`, async (t) => {
    const server = await serve(t, reply);
    const { names, askedSystem } = answerNames(t, { 'tracker.test': ['127.0.0.1'] }, {});
    const before = http.globalAgent.options.autoSelectFamily;
    if (!autoSelectFamily) http.globalAgent.options.autoSelectFamily = false;
    t.after(() => {
      http.globalAgent.options.autoSelectFamily = before;
    });
    assert.deepEqual(await announce(`http://TRACKER.test:${server.port}/a`, { names }), OK);
    assert.deepEqual(askedSystem, []);
  });
}

test('of two addresses, the second is used when the first refuses', async (t) => {
  const server = await serve(t, reply);
  const { names } = answerNames(t, { 'tracker.test': ['127.0.0.2', '127.0.0.1'] });
  assert.deepEqual(await announce(`http://tracker.test:${server.port}/a`, { names }), OK);
});

test('a name that cannot be found rejects with that error, and the system is not asked again', async (t) => {
  const { names, askedSystem } = answerNames(t, {});
  const error = await rejectsAsTracker(announce('http://gone.test/a', { names }));
  assert.match(error.message, /^Failed to reach HTTP tracker http:\/\/gone\.test\/a$/);
  assert.match(error.cause.message, /Failed to look up gone\.test/);
  assert.equal(error.cause.cause.message, 'no gone.test');
  assert.deepEqual(askedSystem, []);
});

test("another name than the tracker's, as a proxy's would be, is left to the system", async (t) => {
  const server = await serve(t, reply);
  const { names, askedSystem } = answerNames(t, { 'tracker.test': ['127.0.0.2'] }, { 'proxy.test': ['127.0.0.1'] });
  const agents = /** @type {any} */ (http.Agent.prototype);
  const connect = agents.createConnection;
  t.mock.method(agents, 'createConnection', function (/** @type {any} */ options, /** @type {any} */ done) {
    return connect.call(this, { ...options, host: 'proxy.test' }, done);
  });
  assert.deepEqual(await announce(`http://tracker.test:${server.port}/a`, { names }), OK);
  assert.deepEqual(askedSystem, ['proxy.test']);
});

const [MAJOR, MINOR] = process.versions.node.split('.').map(Number);
const HAS_ENV_PROXY = MAJOR > 24 || (MAJOR === 24 && MINOR >= 5) || (MAJOR === 22 && MINOR >= 21);

test('through a proxy named by a host name, a name that cannot be found here still works', {
  skip: !HAS_ENV_PROXY && 'this Node has no NODE_USE_ENV_PROXY for node:http',
}, async (t) => {
  const certificate = makeCertificate('unfindable.test');
  const secure = await serve(t, reply, { server: /** @type {any} */ (https.createServer(certificate)) });
  /** @type {string[]} */
  const tunnels = [];
  let silentForMs = Number.POSITIVE_INFINITY;
  const server = http.createServer().on('connect', (req, socket) => {
    tunnels.push(/** @type {string} */ (req.url));
    socket.on('error', () => {});
    if (req.url?.startsWith('silent.test')) {
      const since = performance.now();
      socket.on('end', () => {
        silentForMs = performance.now() - since;
        socket.end();
      });
    } else if (req.url?.startsWith('refused.test')) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    else {
      const onward = net.connect(secure.port, '127.0.0.1', async () => {
        await sleep(600);
        socket.write('HTTP/1.1 200 OK\r\n\r\n');
        socket.pipe(onward).pipe(socket);
      });
      onward.on('error', () => socket.destroy());
      socket.on('close', () => onward.destroy());
    }
  });
  const proxy = await serve(t, reply, { server });
  const before = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  });
  const address = `http://localhost:${proxy.port}`;
  for (const name of Object.keys(process.env)) {
    if (/^(https?|no)_proxy$/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: address, HTTPS_PROXY: address });
  process.env.TEST_CA = certificate.cert;
  const script = `
    import https from 'node:https';
    import { announceHttp } from ${JSON.stringify(new URL('../src/tracker/http-tracker.js', import.meta.url).href)};
    import { TrackerNames } from ${JSON.stringify(new URL('../src/tracker/names.js', import.meta.url).href)};
    https.globalAgent.options.ca = process.env.TEST_CA;
    // Less than the proxy takes to make a tunnel.
    https.globalAgent.options.timeout = 200;
    const names = new TrackerNames(async () => { throw new Error('ENOTFOUND'); });
    const opts = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881, byCaller: true, names };
    const announce = async (url, signal) => {
      try {
        console.log(JSON.stringify(await announceHttp(url, { ...opts, signal })));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message, cause: error.cause?.message }));
      }
    };
    await announce('http://unfindable.test/announce');
    await announce('https://unfindable.test/announce');
    await announce('https://refused.test/announce');
    await new Promise((resolve) => setTimeout(resolve, 200));
    console.log(JSON.stringify(process.getActiveResourcesInfo().filter((kind) => kind === 'TCPSocketWrap').length));
    const limit = new AbortController();
    setTimeout(() => limit.abort(new Error('enough')), 300);
    await announce('https://silent.test/announce', limit.signal);
  `;
  const { results, failure } = await runSource(script);
  assert.equal(failure, null);
  const unseen = { ...OK, local: false };
  assert.deepEqual(results.slice(0, 2), [unseen, unseen]);
  assert.match(proxy.seen.requests[0].url ?? '', /^http:\/\/unfindable\.test\/announce\?info_hash=/);
  assert.match(results[2].error, /Failed to reach HTTP tracker https:\/\/refused\.test/);
  assert.equal(results[3], 0, 'sockets to the proxy left open');
  assert.equal(results[4].cause, 'enough');
  assert.deepEqual(tunnels, ['unfindable.test:443', 'refused.test:443', 'silent.test:443']);
  assert.ok(silentForMs < 3_000, `the tunnel stayed open for ${silentForMs} ms`);
});

/** @param {import('node:test').TestContext} t @param {string} encoding @param {Buffer} body */
async function serveEncoded(t, encoding, body) {
  return serve(t, (_req, res) => {
    res.writeHead(200, { 'content-encoding': encoding }).end(body);
  });
}

const GZIP = zlib.gzipSync(REPLY);
const ZLIB = zlib.deflateSync(REPLY);
const RAW = zlib.deflateRawSync(REPLY);
const JUNK = Buffer.from('junk');
const nested = (/** @type {number} */ times) =>
  Array.from({ length: times }).reduce((/** @type {Buffer} */ body) => zlib.gzipSync(body), REPLY);

for (const [name, encoding, body] of /** @type {Array<[string, string, Buffer]>} */ ([
  ['gzip', 'gzip', GZIP],
  ['x-gzip, in capitals', 'X-GZIP', GZIP],
  ['deflate with a zlib header', 'deflate', ZLIB],
  ['deflate without one', 'deflate', RAW],
  ['gzip and then deflate', 'gzip, deflate', zlib.deflateSync(GZIP)],
  ['deflate and then gzip', 'deflate ,gzip', zlib.gzipSync(RAW)],
  ['5 encodings', 'gzip,gzip,gzip,gzip,gzip', nested(5)],
  ['identity', 'identity', REPLY],
  ['identity and an empty entry beside gzip', 'identity, gzip,', GZIP],
  ['bytes after a zlib stream', 'deflate', Buffer.concat([ZLIB, JUNK])],
  ['bytes after a raw stream', 'deflate', Buffer.concat([RAW, JUNK])],
])) {
  test(`a reply packed with ${name} is read`, async (t) => {
    const server = await serveEncoded(t, encoding, body);
    assert.deepEqual(await announce(server.url), OK);
  });
}

for (const [name, encoding, body, cause] of /** @type {Array<[string, string, Buffer, RegExp]>} */ ([
  ['br', 'br', zlib.brotliCompressSync(REPLY), /unsupported content encoding/],
  ['an unknown encoding', 'foo', REPLY, /unsupported content encoding/],
  ['an unknown one among known ones', 'gzip, foo', GZIP, /unsupported content encoding/],
  ['6 encodings', 'gzip,gzip,gzip,gzip,gzip,gzip', nested(6), /more than 5 content encodings/],
  ['gzip and is not', 'gzip', REPLY, /Z_DATA_ERROR/],
  ['deflate and is not', 'deflate', REPLY, /Z_DATA_ERROR/],
  ['gzip and is cut short', 'gzip', GZIP.subarray(0, -4), /Z_BUF_ERROR/],
  ['a zlib stream that is cut short', 'deflate', ZLIB.subarray(0, -4), /Z_BUF_ERROR/],
  ['a raw stream that is cut short', 'deflate', RAW.subarray(0, -4), /Z_BUF_ERROR/],
  ['gzip with other bytes behind it', 'gzip', Buffer.concat([GZIP, JUNK]), /Z_DATA_ERROR/],
])) {
  test(`a reply that says ${name} is an error of the tracker`, async (t) => {
    const server = await serveEncoded(t, encoding, body);
    const error = await rejectsAsTracker(announce(server.url), cause);
    assert.match(error.message, /^Failed to read the response from HTTP tracker /);
  });
}

const CAP = 2 * 1024 * 1024;

for (const [name, encoding, body] of /** @type {Array<[string, string, Buffer]>} */ ([
  ['as it is', 'identity', Buffer.alloc(CAP + 1)],
  ['once unpacked', 'gzip', zlib.gzipSync(Buffer.alloc(CAP + 1))],
  ['between two layers', 'gzip, gzip', zlib.gzipSync(Buffer.concat([zlib.gzipSync(''), Buffer.alloc(CAP + 100_000)]))],
])) {
  test(`a reply of more than 2 MB ${name} is refused`, async (t) => {
    const server = await serveEncoded(t, encoding, body);
    await assert.rejects(announce(server.url), /exceeded 2097152 byte cap/);
  });
}

test('a reply of exactly 2 MB is read', async (t) => {
  const body = Buffer.concat([REPLY, Buffer.alloc(CAP - REPLY.length)]);
  const server = await serveEncoded(t, 'gzip', zlib.gzipSync(body));
  assert.deepEqual(await announce(server.url), OK);
});

for (const [encoding, pack] of /** @type {const} */ ([
  ['gzip', zlib.gzipSync],
  ['deflate', zlib.deflateSync],
])) {
  test(`a ${encoding} reply that never ends is refused once it has unpacked to more than 2 MB`, async (t) => {
    const packed = pack(Buffer.alloc(2 * CAP));
    const server = await serve(t, (_req, res) => {
      res.writeHead(200, { 'content-encoding': encoding }).write(packed.subarray(0, -8));
    });
    await assert.rejects(announce(server.url), /exceeded 2097152 byte cap/);
    await until(() => server.open.size === 0, 'the socket to close');
  });
}

test('an empty reply that says deflate is an error of the tracker', async (t) => {
  const server = await serveEncoded(t, 'deflate', Buffer.alloc(0));
  await rejectsAsTracker(announce(server.url), /Z_BUF_ERROR/);
});

/** @returns {Promise<Buffer>} 1 GB of zeros, gzipped twice */
async function packBomb() {
  const inner = zlib.createGzip();
  const outer = zlib.createGzip();
  /** @type {Buffer[]} */
  const packed = [];
  outer.on('data', (chunk) => packed.push(chunk));
  inner.pipe(outer);
  const block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 1024; i += 1) if (!inner.write(block)) await once(inner, 'drain');
  inner.end();
  await once(outer, 'end');
  return Buffer.concat(packed);
}

test('a few KB that unpack to 1 GB are refused soon, and memory stays low', async (t) => {
  const bomb = await packBomb();
  assert.ok(bomb.length < 10_000, `${bomb.length} bytes`);
  const server = await serveEncoded(t, 'gzip, gzip', bomb);
  const script = `
    import { announceHttp } from ${JSON.stringify(new URL('../src/tracker/http-tracker.js', import.meta.url).href)};
    const opts = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881, byCaller: true };
    const error = await announceHttp(process.argv[1], opts).catch((error) => error.message);
    console.log(JSON.stringify({ error, ms: performance.now(), maxRssKb: process.resourceUsage().maxRSS }));
  `;
  const { results, failure } = await runSource(script, [server.url]);
  assert.equal(failure, null);
  assert.match(results[0].error, /exceeded 2097152 byte cap/);
  assert.ok(results[0].ms < 10_000, `${results[0].ms} ms`);
  assert.ok(results[0].maxRssKb < 200_000, `${results[0].maxRssKb} KB`);
});

for (const [name, send] of /** @type {Array<[string, (res: http.ServerResponse) => void]>} */ ([
  ['by its content-length', (res) => res.writeHead(200, { 'content-length': 100 }).write(REPLY)],
  ['between chunks', (res) => res.writeHead(200).write(REPLY)],
  ['while packed', (res) => res.writeHead(200, { 'content-encoding': 'gzip' }).write(GZIP.subarray(0, 10))],
])) {
  test(`a reply cut short ${name} is an error of the tracker`, async (t) => {
    const server = await serve(t, (req, res) => {
      send(res);
      setTimeout(() => req.socket.destroy(), 20);
    });
    await rejectsAsTracker(announce(server.url));
  });
}

test('an answer that changes protocols is an error of the tracker', async (t) => {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => socket.write('HTTP/1.1 101 Switching\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  await rejectsAsTracker(announce(`http://127.0.0.1:${port}/a`), /without a reply/);
});

// Copied from the "bad port" table of https://fetch.spec.whatwg.org/#port-blocking
const BAD_PORTS = `0 1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 113
  115 117 119 123 135 137 139 143 161 179 389 427 465 512 513 514 515 526 530 531 532 540 548 554 556 563 587 601
  636 989 990 993 995 1719 1720 1723 2049 3659 4045 4190 5060 5061 6000 6566 6665 6666 6667 6668 6669 6679 6697
  10080`
  .split(/\s+/)
  .map(Number);

test('the bad ports are refused without a connection', async (t) => {
  const connects = t.mock.method(net.Socket.prototype, 'connect');
  assert.equal(BAD_PORTS.length, 83);
  for (const port of BAD_PORTS) {
    for (const scheme of ['http', 'https']) {
      await rejectsAsTracker(announce(`${scheme}://127.0.0.1:${port}/a`), /bad port/);
    }
  }
  assert.equal(connects.mock.callCount(), 0);
});

test('a URL with a user name or password is refused, and so is one with a bad port, also in a redirect', async (t) => {
  let location = '';
  const server = await serve(t, (_req, res) => res.writeHead(302, { location }).end());
  for (const authority of ['user@', ':secret@', 'user:secret@']) {
    const url = `http://${authority}127.0.0.1:${server.port}/a`;
    await rejectsAsTracker(announce(url), /user name or password|credentials/);
  }
  assert.equal(server.seen.connections, 0);
  for (const [to, cause] of /** @type {Array<[string, RegExp]>} */ ([
    [`http://user@127.0.0.1:${server.port}/b`, /user name or password|credentials/],
    ['http://127.0.0.1:25/b', /bad port/],
  ])) {
    location = to;
    await rejectsAsTracker(announce(server.url), cause);
  }
});

test('21 redirects, and a redirect to a file, are errors of the tracker', async (t) => {
  let location = '/again';
  const server = await serve(t, (_req, res) => res.writeHead(302, { location }).end());
  await rejectsAsTracker(announce(server.url), /more than 20 redirects|redirect count exceeded/);
  assert.equal(server.seen.requests.length, 21);
  location = 'file:///etc/passwd';
  await rejectsAsTracker(announce(server.url), /unsupported protocol|HTTP\(S\)/);
});

test('a redirect whose body never ends is followed, and its socket closed', async (t) => {
  const server = await serve(t, (req, res) => {
    if (req.url?.startsWith('/done')) return reply(req, res);
    res.writeHead(302, { location: '/done' }).write('on and on');
  });
  assert.deepEqual(await announce(server.url), OK);
  await until(() => server.open.size === 0, 'the sockets to close');
});

/**
 * Puts the limit on an announce's time on the mocked clock, which `AbortSignal.timeout` is not on.
 * @param {import('node:test').TestContext} t
 */
function mockTimeLimit(t) {
  const advance = mockClock(t);
  t.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException('out of time', 'TimeoutError')), ms);
    return limit.signal;
  });
  return advance;
}

/** Starts an announce on a mocked clock and tells how it ended. */
function watchAnnounce(/** @type {string} */ url, /** @type {Record<string, any>} */ extra = {}) {
  /** @type {{error?: any, ended: boolean}} */
  const outcome = { ended: false };
  announce(url, extra).then(
    () => Object.assign(outcome, { ended: true }),
    (error) => Object.assign(outcome, { ended: true, error }),
  );
  return outcome;
}

for (const [name, handler] of /** @type {Array<[string, http.RequestListener]>} */ ([
  ['says nothing', () => {}],
  ['sends headers and stops', (_req, res) => res.writeHead(200).flushHeaders()],
  ['sends a byte a second', (_req, res) => res.writeHead(200).write('d')],
])) {
  test(`a server that ${name} is given up on after 15 seconds`, async (t) => {
    /** @type {http.ServerResponse|undefined} */
    let answering;
    const server = await serve(t, (req, res) => {
      answering = res;
      handler(req, res);
    });
    const advance = mockTimeLimit(t);
    const outcome = watchAnnounce(server.url);
    await until(() => answering !== undefined, 'the request');
    for (let second = 0; second < 14; second += 1) {
      advance(1_000);
      if (name.includes('byte')) answering?.write('e');
      await sleep(1);
    }
    advance(999);
    await sleep(5);
    assert.equal(outcome.ended, false);
    advance(1);
    await until(() => outcome.ended, 'the end');
    assert.ok(outcome.error instanceof TorrentResolveError, `${outcome.error}`);
    assert.equal(outcome.error.cause.name, 'TimeoutError');
    await until(() => server.open.size === 0, 'the socket to close');
  });
}

test('the 15 seconds are for all redirects together', async (t) => {
  /** @type {http.ServerResponse[]} */
  const waiting = [];
  const server = await serve(t, (_req, res) => waiting.push(res));
  const advance = mockTimeLimit(t);
  const outcome = watchAnnounce(server.url);
  for (let i = 0; i < 3; i += 1) {
    await until(() => waiting.length === i + 1, 'a request');
    advance(6_000);
    if (i < 2) waiting[i].writeHead(302, { location: '/on' }).end();
  }
  await until(() => outcome.ended, 'the end');
  assert.equal(outcome.error.cause.name, 'TimeoutError');
});

test('an announce aborted before it starts, or while the name is looked up, connects to nothing', async (t) => {
  const server = await serve(t, reply);
  const names = new TrackerNames(() => new Promise(() => {}));
  const url = `http://tracker.test:${server.port}/a`;
  await assert.rejects(announce(url, { names, signal: AbortSignal.abort() }), /aborted/);
  await assert.rejects(announce(server.url, { signal: AbortSignal.abort() }), /aborted/);
  const controller = new AbortController();
  const rejected = assert.rejects(announce(url, { names, signal: controller.signal }), /aborted/);
  controller.abort();
  await rejected;
  assert.equal(server.seen.connections, 0);
});

test('an announce aborted while connecting closes its socket', async (t) => {
  const server = await serve(t, reply);
  const controller = new AbortController();
  const agents = /** @type {any} */ (http.Agent.prototype);
  const connect = agents.createConnection;
  /** @type {net.Socket|undefined} */
  let socket;
  t.mock.method(agents, 'createConnection', function (/** @type {any[]} */ ...args) {
    socket = connect.apply(this, args);
    queueMicrotask(() => controller.abort(new Error('enough')));
    return socket;
  });
  await rejectsAsTracker(announce(server.url, { signal: controller.signal }), /enough/);
  await until(() => socket?.destroyed === true && server.open.size === 0, 'the socket to close');
});

for (const encoding of ['identity', 'gzip', 'deflate']) {
  test(`an announce aborted during a ${encoding} body closes its socket`, async (t) => {
    const controller = new AbortController();
    const server = await serve(t, (_req, res) => {
      const packed = encoding === 'deflate' ? ZLIB : GZIP;
      res.writeHead(200, { 'content-encoding': encoding }).write(packed.subarray(0, 12));
      setTimeout(() => controller.abort(new Error('enough')), 30);
    });
    await rejectsAsTracker(announce(server.url, { signal: controller.signal }), /enough/);
    await until(() => server.open.size === 0, 'the socket to close');
  });
}

test('after success, an error status, a redirect and a failure nothing is left', async (t) => {
  const server = await serve(t, (req, res) => {
    const kind = req.url?.split(/[/?]/)[1];
    if (kind === 'status') res.writeHead(503).write('busy');
    else if (kind === 'redirect') res.writeHead(302, { location: '/ok' }).write('moved');
    else if (kind === 'broken') res.writeHead(200, { 'content-encoding': 'br' }).write('x');
    else reply(req, res);
  });
  const shared = t.mock.method(/** @type {any} */ (http.globalAgent), 'addRequest');
  const { signal } = new AbortController();
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const timersBefore = timers();
  for (const kind of ['ok', 'status', 'redirect', 'broken']) {
    await announce(`http://127.0.0.1:${server.port}/${kind}`, { signal }).catch(() => {});
    assert.equal(getEventListeners(signal, 'abort').length, 0, kind);
  }
  assert.equal(server.seen.requests.length, 5);
  assert.equal(shared.mock.callCount(), 0, 'the shared agent is not used');
  await until(() => server.open.size === 0, 'the sockets to close');
  assert.ok(timers() <= timersBefore, `${timers()} timers, ${timersBefore} before`);
});

test('a connection that the server would keep open is closed after the reply', async (t) => {
  let ended = false;
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('end', () => {
      ended = true;
    });
    socket.once('data', () => socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${REPLY.length}\r\n\r\n${REPLY}`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  assert.deepEqual(await announce(`http://127.0.0.1:${port}/a`), OK);
  await until(() => ended, 'the socket to close');
});

/** A `lookup` of the program's own, which gives another address than the one looked up for the tracker. */
const elsewhere = (/** @type {string} */ _name, /** @type {any} */ options, /** @type {any} */ done) =>
  process.nextTick(() => (options.all ? done(null, found(['127.0.0.2'])) : done(null, '127.0.0.2', 4)));

/** A request of the program's own, through the shared agent. */
function programRequest(/** @type {string} */ url) {
  return new Promise((resolve, reject) => {
    http.get(url, { lookup: elsewhere }, (res) => res.resume().on('end', resolve)).on('error', reject);
  });
}

test("the program's requests to the same host and port neither hold us up nor lend us a connection", async (t) => {
  const checked = await serve(t, reply);
  /** @type {http.ServerResponse|undefined} */
  let held;
  const theirs = await serve(
    t,
    (req, res) => {
      if (req.url === '/held') held = res;
      else res.end('done');
    },
    { host: '127.0.0.2', port: checked.port },
  );
  const { names } = answerNames(t, { 'tracker.test': ['127.0.0.1'] }, {});
  const agent = http.globalAgent;
  const { maxSockets } = agent;
  t.after(() => {
    agent.maxSockets = maxSockets;
    delete agent.options.maxSockets;
  });
  const base = `http://tracker.test:${checked.port}`;
  // One connection is taken, and one is left open beside it.
  const first = programRequest(`${base}/held`);
  await programRequest(`${base}/left`);
  await until(() => held !== undefined, "the program's request");
  await sleep(10);
  agent.maxSockets = 1;
  agent.options.maxSockets = 1;
  const free = () => Object.entries(agent.freeSockets).filter(([key]) => key.includes(`:${checked.port}:`));
  assert.equal(free().length, 1);

  assert.deepEqual(await announce(`${base}/announce`, { names }), OK);
  assert.equal(checked.seen.requests.length, 1);
  assert.equal(theirs.seen.requests.length, 2);
  assert.equal(free()[0]?.[1]?.[0]?.destroyed, false);
  assert.equal(theirs.open.size, 2);
  held?.end('done');
  await first;
});

test("a lookup of the shared agent's own does not replace ours", async (t) => {
  const checked = await serve(t, reply);
  const other = await serve(t, reply, { host: '127.0.0.2', port: checked.port });
  const { names } = answerNames(t, { 'tracker.test': ['127.0.0.1'] }, {});
  t.after(() => {
    delete http.globalAgent.options.lookup;
  });
  http.globalAgent.options.lookup = elsewhere;
  assert.deepEqual(await announce(`http://tracker.test:${checked.port}/a`, { names }), OK);
  assert.equal(other.seen.connections, 0);
});

for (const [given, sent] of /** @type {Array<[string|undefined, string]>} */ ([
  ['qBittorrent/5.2.3', 'qBittorrent/5.2.3'],
  [' x \r\n', 'x'],
  ['', 'node'],
  [' \t', 'node'],
  [undefined, 'node'],
])) {
  test(`with the user agent ${JSON.stringify(given)}, these headers are sent and no others`, async (t) => {
    const server = await serve(t, reply);
    await announce(server.url, { userAgent: given });
    assert.deepEqual(server.seen.requests[0].headers, {
      accept: '*/*',
      'accept-encoding': 'gzip, deflate',
      'user-agent': sent,
      connection: 'close',
      host: `127.0.0.1:${server.port}`,
    });
  });
}

test('a user agent that no header can hold is an error of the tracker', async () => {
  await rejectsAsTracker(announce('http://127.0.0.1:2/a', { userAgent: 'a\r\nb' }), /ERR_INVALID_CHAR|header/i);
});

test('a tracker at an IPv6 address, or with a name for one, is reached', async (t) => {
  let server;
  try {
    server = await serve(t, reply, { host: '::1' });
  } catch (error) {
    return t.skip(`no IPv6 here: ${error}`);
  }
  assert.deepEqual(await announce(`http://[::1]:${server.port}/a`), OK);
  assert.equal(server.seen.requests[0].headers.host, `[::1]:${server.port}`);
  const { names } = answerNames(t, { 'six.test': ['::1'] }, {});
  assert.deepEqual(await announce(`http://six.test:${server.port}/a`, { names }), OK);
});

test('a reply in very many pieces is refused soon, and memory stays low', async (t) => {
  const pieces = Buffer.from('1\r\nx\r\n'.repeat(CAP + 1));
  const server = await serve(t, (_req, res) => {
    res.socket?.write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n');
    res.socket?.write(pieces);
  });
  const script = `
    import { announceHttp } from ${JSON.stringify(new URL('../src/tracker/http-tracker.js', import.meta.url).href)};
    const opts = { infoHash: Buffer.alloc(20, 1), peerId: Buffer.alloc(20, 2), port: 6881, byCaller: true };
    const error = await announceHttp(process.argv[1], opts).catch((error) => \`\${error.message} \${error.cause?.message}\`);
    console.log(JSON.stringify({ error, maxRssKb: process.resourceUsage().maxRSS }));
  `;
  const { results, failure } = await runSource(script, [server.url]);
  assert.equal(failure, null);
  // Node 26.15 and newer join the small pieces that arrive together, so there the size is what counts.
  assert.match(results[0].error, /too many pieces|exceeded 2097152 byte cap/);
  assert.ok(results[0].maxRssKb < 200_000, `${results[0].maxRssKb} KB`);
});

test('a body is read in up to 20,000 pieces, however Node hands them over', async () => {
  const read = (/** @type {number} */ count) => {
    const response = Object.assign(Readable.from(Array(count).fill(Buffer.from('x'))), { headers: {} });
    return readBody(/** @type {any} */ (response), { limit: CAP, signal: AbortSignal.timeout(30_000) });
  };
  assert.equal((await read(20_000)).length, 20_000);
  await assert.rejects(read(20_001), /too many pieces/);
});

test('a reply in 10,000 pieces is read', async (t) => {
  const text = REPLY.toString('latin1');
  const pieces = [...text, ...Array(10_000 - text.length).fill('\0')].map((byte) => `1\r\n${byte}\r\n`).join('');
  const server = await serve(t, (_req, res) => {
    res.socket?.write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n');
    res.socket?.end(Buffer.from(`${pieces}0\r\n\r\n`, 'latin1'));
  });
  assert.deepEqual(await announce(server.url), OK);
});

for (const family of [6, 'IPv6', 4]) {
  test(`a family the program set for all its requests is kept to: ${family}`, async (t) => {
    /** @type {any} */
    const { options } = http.globalAgent;
    options.family = family;
    t.after(() => {
      delete options.family;
    });
    const wanted = family === 4 ? '127.0.0.1' : '::1';
    const server = http.createServer(reply);
    try {
      await new Promise((resolve, reject) => {
        server.on('error', reject).listen(0, wanted, () => resolve(undefined));
      });
    } catch {
      t.skip('no IPv6 here');
      return;
    }
    t.after(() => server.close());
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const all = [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ];
    const names = new TrackerNames(/** @type {any} */ (async () => all));
    assert.deepEqual(await announce(`http://both.test:${port}/a`, { names }), OK);
  });
}

test('with https, the certificate is checked against the name in the URL, not the address', async (t) => {
  const before = https.globalAgent.options.ca;
  t.after(() => {
    https.globalAgent.options.ca = before;
  });
  const { names } = answerNames(t, { 'tracker.test': ['127.0.0.1'], 'other.test': ['127.0.0.1'] });
  const certificate = makeCertificate('tracker.test');
  const server = https.createServer(certificate);
  /** @type {Array<string|false|null>} */
  const serverNames = [];
  server.on('secureConnection', (socket) => serverNames.push(socket.servername));
  const { port, seen } = await serve(t, reply, { server: /** @type {any} */ (server) });
  https.globalAgent.options.ca = certificate.cert;
  assert.deepEqual(await announce(`https://tracker.test:${port}/a`, { names }), OK);
  assert.deepEqual(serverNames, ['tracker.test']);
  assert.equal(seen.requests[0].headers['accept-encoding'], 'gzip, deflate');
  // A connection that the program's own request left open is not used here either.
  const lookup = (/** @type {string} */ _name, /** @type {any} */ options, /** @type {any} */ done) =>
    process.nextTick(() => (options.all ? done(null, found(['127.0.0.1'])) : done(null, '127.0.0.1', 4)));
  await new Promise((resolve, reject) => {
    https
      .get(`https://tracker.test:${port}/theirs`, { lookup }, (res) => res.resume().on('end', resolve))
      .on('error', reject);
  });
  await sleep(10);
  const connectionsBefore = seen.connections;
  assert.deepEqual(await announce(`https://tracker.test:${port}/a`, { names }), OK);
  assert.equal(seen.connections, connectionsBefore + 1);
  await rejectsAsTracker(announce(`https://other.test:${port}/a`, { names }), /ERR_TLS_CERT_ALTNAME_INVALID/);
  await rejectsAsTracker(announce(`https://127.0.0.1:${port}/a`), /ERR_TLS_CERT_ALTNAME_INVALID/);
});

test('a system lookup is never needed for a name that is known', async (t) => {
  const server = await serve(t, reply);
  const promised = t.mock.method(dnsPromises, 'lookup', async () => found(['127.0.0.1']));
  const callback = t.mock.method(dns, 'lookup');
  await announce(`http://once.test:${server.port}/a`);
  await announce(`http://once.test:${server.port}/a`);
  assert.equal(promised.mock.callCount(), 1);
  assert.equal(callback.mock.callCount(), 0);
});
