import { EventEmitter } from 'node:events';

/** A socket that stays half-made until the test says otherwise. Nothing on 127.0.0.1 does that. */
export class FakeSocket extends EventEmitter {
  connecting = true;
  destroyed = false;
  referenced = true;
  destroyCount = 0;
  /** What setTimeout() was last given: 0 means the socket has no timeout of its own. */
  timeoutMs = 0;

  setTimeout(ms) {
    this.timeoutMs = ms;
  }

  unref() {
    this.referenced = false;
  }

  destroy() {
    this.destroyCount += 1;
    this.destroyed = true;
    this.connecting = false;
  }
}

/** Lets every already-queued promise callback run. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Watches a promise, so a test can ask whether it is still waiting. */
export function watch(promise) {
  const seen = { state: 'waiting', value: undefined };
  promise.then(
    (value) => Object.assign(seen, { state: 'resolved', value }),
    (error) => Object.assign(seen, { state: 'rejected', value: error }),
  );
  return seen;
}
