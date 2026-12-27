/**
 * Cancels, times out and refuses .torrent downloads from a server on this machine that stops answering, and
 * prints how each call ended and whether the server saw its connection close. It runs in a process of
 * its own because the certificate has to be trusted from the start.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { resolveTorrentFile } from '../../src/torrent-file.js';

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

const results = {
  cancelledBeforeHeaders: await attempt({ sendsHeaders: false, cancels: true }),
  cancelledInTheBody: await attempt({ sendsHeaders: true, cancels: true }),
  timedOutBeforeHeaders: await attempt({ sendsHeaders: false, cancels: false }),
  timedOutInTheBody: await attempt({ sendsHeaders: true, cancels: false }),
  refused: await attempt({ sendsHeaders: true, cancels: false, status: 404 }),
};
console.log(JSON.stringify(results));
process.exit(0);
