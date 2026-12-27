import { checkMaxConnections, setMaxConnections } from './connections.js';
import { TorrentResolveError } from './errors.js';

/**
 * Sets the limits that hold for the whole program.
 * @param {{ maxConnections?: number }} options - `maxConnections` is the most peer connections open
 *   at once: a whole number from 1, 1,000 unless set
 * @returns {void}
 */
export function configure(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TorrentResolveError('Invalid options: configure expects an object');
  }
  const keys = Reflect.ownKeys(options);
  const unknown = keys.find((key) => key !== 'maxConnections');
  if (unknown !== undefined) {
    throw new TorrentResolveError(`Unknown option: ${String(unknown)}`);
  }
  if (keys.length === 0) return;

  setMaxConnections(checkMaxConnections(options.maxConnections));
}
