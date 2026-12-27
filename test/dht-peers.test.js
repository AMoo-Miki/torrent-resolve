import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { listenForDhtPeers } from '../src/dht-peers.js';

const A = 'aa'.repeat(20);
const B = 'bb'.repeat(20);
const PEER = { host: '10.0.0.1', port: 1 };
const found = (dht, infoHash) => dht.emit('peer', PEER, Buffer.from(infoHash, 'hex'));

/** Listens and records under `name`. */
const listen = (dht, infoHash, heard, name) => listenForDhtPeers(dht, infoHash, (peer) => heard.push([name, peer]));
const names = (heard) => heard.splice(0).map(([name]) => name);

test('each listener gets the peers of its own infohash, through one listener on the DHT', () => {
  const dht = new EventEmitter();
  const heard = [];
  listen(dht, A, heard, 'first');
  listen(dht, A, heard, 'second');
  listen(dht, B, heard, 'other');
  assert.equal(dht.listenerCount('peer'), 1);

  found(dht, A);
  assert.deepEqual(heard[0], ['first', PEER]);
  assert.deepEqual(names(heard), ['first', 'second']);
  found(dht, B);
  assert.deepEqual(names(heard), ['other']);
  found(dht, 'cc'.repeat(20));
  assert.deepEqual(names(heard), []);
});

test('the listener on the DHT goes with the last one and comes back with the next', () => {
  const dht = new EventEmitter();
  const heard = [];
  const endFirst = listen(dht, A, heard, 'first');
  const endOther = listen(dht, B, heard, 'other');
  endFirst();
  endFirst();
  assert.equal(dht.listenerCount('peer'), 1);
  endOther();
  assert.equal(dht.listenerCount('peer'), 0);

  listen(dht, A, heard, 'next');
  endFirst();
  assert.equal(dht.listenerCount('peer'), 1);
  found(dht, A);
  assert.deepEqual(names(heard), ['next']);
});

test('ending twice leaves another that listens with the same function', () => {
  const dht = new EventEmitter();
  let count = 0;
  const listener = () => {
    count += 1;
  };
  const end = listenForDhtPeers(dht, A, listener);
  listenForDhtPeers(dht, A, listener);
  end();
  end();
  found(dht, A);
  assert.equal(count, 1);
});

test('ending or beginning while a peer is handed out does not affect the others', () => {
  const dht = new EventEmitter();
  const heard = [];
  let endSelf = () => {};
  let endLater = () => {};
  endSelf = listenForDhtPeers(dht, A, () => {
    heard.push(['self']);
    endSelf();
    endLater();
    listen(dht, A, heard, 'new');
  });
  listen(dht, A, heard, 'kept');
  endLater = listen(dht, A, heard, 'ended');

  found(dht, A);
  assert.deepEqual(names(heard), ['self', 'kept']);
  found(dht, A);
  assert.deepEqual(names(heard), ['kept', 'new']);
});

test('each DHT has its own', () => {
  const [one, two] = [new EventEmitter(), new EventEmitter()];
  const heard = [];
  listen(one, A, heard, 'one');
  const endTwo = listen(two, A, heard, 'two');
  found(one, A);
  assert.deepEqual(names(heard), ['one']);
  endTwo();
  assert.equal(one.listenerCount('peer'), 1);
  assert.equal(two.listenerCount('peer'), 0);
});
