/**
 * Listening to a caller's AbortSignal. Only `aborted`, `reason` and the two listener methods are
 * used, so that a signal of another realm or a polyfill works too.
 */

/**
 * @param {AbortSignal} signal - one that is aborted
 * @returns {unknown} what a call that it cancels rejects with
 */
function abortReason({ reason }) {
  // A native signal always has a reason, but not everything that stands in for one does.
  return reason === undefined ? new DOMException('This operation was aborted', 'AbortError') : reason;
}

/** @param {AbortSignal|null} signal */
export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal);
}

/**
 * Calls `listener` with the reason once the signal is aborted, which may be at once.
 * @param {AbortSignal|null} signal
 * @param {(reason: unknown) => void} listener
 * @returns {() => void} stops listening, which has to be done when what listens has ended: a caller
 *   may use one signal for years
 */
export function whenAborted(signal, listener) {
  if (!signal) return () => {};
  let listening = true;
  const stop = () => {
    listening = false;
    signal.removeEventListener('abort', abort);
  };
  const abort = () => {
    if (!listening) return;
    stop();
    listener(abortReason(signal));
  };
  signal.addEventListener('abort', abort, { once: true });
  // One that is aborted already sends no event.
  if (signal.aborted) abort();
  return stop;
}

/**
 * Settles as `work` does, unless the signal is aborted first: then it rejects with the reason, at
 * once, and `work` goes on with nobody waiting for it. Its failure is still handled.
 * @template T
 * @param {Promise<T>} work
 * @param {AbortSignal|null} signal
 * @returns {Promise<T>}
 */
export function untilAborted(work, signal) {
  return new Promise((resolve, reject) => {
    const stop = whenAborted(signal, reject);
    work.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error) => {
        stop();
        reject(error);
      },
    );
  });
}
