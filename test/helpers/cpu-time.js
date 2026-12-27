/**
 * Processor time this process has used, in ms. A limit on work is set on this and not on the clock,
 * because on a busy machine the clock also counts the time spent waiting for a turn.
 */
export function cpuTime() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
