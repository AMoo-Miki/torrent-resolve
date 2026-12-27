/** Peers that are sockets the test controls, so that a mock clock can decide what each sends and when. */
import net from 'node:net';
import { FakeSocket, settle } from './fake-socket.js';

class PeerSocket extends FakeSocket {
  /** @type {Buffer[]} what the client has sent */
  written = [];

  write(data) {
    this.written.push(data);
  }
}

/**
 * Every dialed socket connects at once. `greet` is called with each as it does.
 * @param {import('node:test').TestContext} t
 * @param {(peer: { host: string, socket: PeerSocket, at: number }) => void} [greet]
 */
export function fakeSwarm(t, greet = () => {}) {
  /** @type {Array<{ host: string, socket: PeerSocket, at: number }>} */
  const dialed = [];
  t.mock.method(net, 'connect', ({ host }) => {
    const peer = { host, socket: new PeerSocket(), at: performance.now() };
    dialed.push(peer);
    queueMicrotask(() => {
      if (peer.socket.destroyed) return;
      peer.socket.connecting = false;
      peer.socket.emit('connect');
      greet(peer);
    });
    return peer.socket;
  });
  return dialed;
}

/**
 * Lets `ms` pass in steps, calling `each` before every step.
 * @param {(ms: number) => void} advance - from mockClock
 */
export async function pass(advance, ms, each = () => {}, step = 500) {
  for (let passed = 0; passed < ms; passed += step) {
    await settle();
    each();
    await settle();
    advance(step);
  }
  await settle();
}
