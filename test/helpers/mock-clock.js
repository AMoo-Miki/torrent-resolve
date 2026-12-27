/**
 * Mocks the timers together with the monotonic clock, which node:test leaves real.
 * @param {import('node:test').TestContext} t
 * @returns {(ms: number) => void} moves both on by `ms`
 */
export function mockClock(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  return (ms) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
}
