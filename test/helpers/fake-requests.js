/** Answers the HTTP requests of `node:http` and `node:https` in the test itself, without a network. */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/**
 * @param {(url: string, options: any) => Response|Promise<Response>} answer
 * @returns a stand-in for `http.request`
 */
export function fakeRequest(answer) {
  return (/** @type {URL} */ url, /** @type {any} */ options) => {
    const request = Object.assign(new EventEmitter(), {
      destroy() {},
      end() {
        Promise.resolve(answer(url.href, options)).then(
          (response) => {
            const body = response.body ? Readable.fromWeb(/** @type {any} */ (response.body)) : Readable.from([]);
            const headers = Object.fromEntries(response.headers);
            request.emit('response', Object.assign(body, { statusCode: response.status, headers }));
          },
          (error) => request.emit('error', error),
        );
      },
    });
    return request;
  };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Parameters<typeof fakeRequest>[0]} answer
 * @returns the mock, which counts the requests of both kinds
 */
export function mockRequests(t, answer) {
  const request = t.mock.fn(fakeRequest(answer));
  t.mock.method(http, 'request', request);
  t.mock.method(https, 'request', request);
  return { mock: request.mock };
}
