/**
 * Cancels, times out and refuses .torrent downloads from a server on this machine that stops answering, and
 * prints how each call ended and whether the server saw its connection close. Then has it redirect some,
 * and prints what was asked for. It runs in a process of its own because the certificate has to be
 * trusted from the start.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { resolveTorrentFile } from '../../src/torrent-file.js';
import { buildTorrentFixture } from './fixtures.js';

const [folder] = process.argv.slice(2);
const server = createServer({
  cert: readFileSync(join(folder, 'cert.pem')),
  key: readFileSync(join(folder, 'key.pem')),
});
let onRequest;
server.on('request', (request, response) => onRequest(request, response));
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `https://localhost:${server.address().port}/a.torrent`;

const within = (ms, promise, otherwise) => {
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(done, ms, otherwise);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

async function attempt({ sendsHeaders, cancels, status = 200 }) {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  let closed;
  const sawClose = new Promise((done) => {
    closed = done;
  });
  onRequest = (request, response) => {
    request.socket.once('close', () => closed(true));
    if (sendsHeaders) {
      response.writeHead(status);
      response.write('d');
    }
    if (cancels) setTimeout(() => controller.abort(reason), 200);
  };
  const call = resolveTorrentFile(url, { signal: controller.signal, fetchTimeoutMs: cancels ? 20_000 : 1_000 });
  const error = await within(
    5_000,
    call.then(
      () => 'resolved',
      (thrown) => {
        if (thrown === reason) return 'the reason itself';
        return thrown.cause ? `${thrown.name} ${thrown.cause.name}` : thrown.name;
      },
    ),
    'still waiting',
  );
  return { error, closed: await within(3_000, sawClose, false) };
}

const { buffer } = buildTorrentFixture({ name: 'moved.iso' });
const asked = [];
const plain = http.createServer((request, response) => {
  asked.push(`http ${request.url}`);
  response.end(buffer);
});
await new Promise((done) => plain.listen(0, '127.0.0.1', done));

async function redirected(location) {
  asked.length = 0;
  onRequest = (request, response) => {
    asked.push(request.url);
    if (request.url === '/b.torrent') response.end(buffer);
    else response.writeHead(302, { location }).end('moved');
  };
  const ended = await resolveTorrentFile(url).then(
    ({ name }) => name,
    (error) => error.cause?.message,
  );
  return { ended, asked: [...asked] };
}

const results = {
  cancelledBeforeHeaders: await attempt({ sendsHeaders: false, cancels: true }),
  cancelledInTheBody: await attempt({ sendsHeaders: true, cancels: true }),
  timedOutBeforeHeaders: await attempt({ sendsHeaders: false, cancels: false }),
  timedOutInTheBody: await attempt({ sendsHeaders: true, cancels: false }),
  refused: await attempt({ sendsHeaders: true, cancels: false, status: 404 }),
  redirectedToHttps: await redirected('/b.torrent'),
  redirectedToHttp: await redirected(`http://127.0.0.1:${plain.address().port}/b.torrent`),
};
console.log(JSON.stringify(results));
process.exit(0);
