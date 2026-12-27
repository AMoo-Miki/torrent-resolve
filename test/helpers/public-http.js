/**
 * The same for HTTP: a connection that an agent would make to an address outside this machine's
 * loopback goes to the same port on 127.0.0.1. The addresses that were asked for are recorded, so that
 * the rules on them can be tested while they stay in force.
 */
import http from 'node:http';
import net from 'node:net';

const standingIn = (/** @type {string} */ address) =>
  address.startsWith('127.') || address === '::1' ? address : '127.0.0.1';

/**
 * @param {import('node:test').TestContext} [t] to stand in only until that test ends
 * @returns {{ connected: string[][] }} for each connection from now on, the addresses it was to be made to
 */
export function standForPublicHttp(t) {
  const seen = { connected: /** @type {string[][]} */ ([]) };
  const agents = /** @type {any} */ (http.Agent.prototype);
  const createConnection = (/** @type {any} */ options) => {
    const { host, port } = options;
    if (net.isIP(host)) {
      seen.connected.push([host]);
      return net.connect({ host: standingIn(host), port });
    }
    return net.connect({
      host,
      port,
      lookup: (name, asked, callback) => {
        options.lookup(name, { ...asked, all: true }, (/** @type {any} */ error, /** @type {any} */ found) => {
          if (error) return callback(error, '');
          seen.connected.push(found.map((/** @type {any} */ entry) => entry.address));
          const all = found.map((/** @type {any} */ entry) => {
            const address = standingIn(entry.address);
            return { address, family: net.isIP(address) };
          });
          if (asked.all) callback(null, all);
          else callback(null, all[0].address, all[0].family);
        });
      },
    });
  };
  if (t) t.mock.method(agents, 'createConnection', createConnection);
  else agents.createConnection = createConnection;
  return seen;
}
