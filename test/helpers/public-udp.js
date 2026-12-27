/**
 * Lets addresses of the public internet, and of private networks, be used without any of them being
 * reached: what a UDP socket sends to an IPv4 address outside 127.0.0.0/8 goes to the same port on
 * 127.0.0.1, and what comes back from there is said to come from that address. What it sends to an
 * IPv6 address other than ::1 goes to ::1. So the rules on
 * addresses stay in force, and a stub would still hear what should not have been sent.
 */
import dgram from 'node:dgram';
import net from 'node:net';

export const PUBLIC = '93.184.216.34';
export const PUBLIC_2 = '93.184.216.35';
export const PUBLIC_3 = '93.184.216.36';

/** @returns {{ sent: string[], sockets: number }} what was sent where as "address:port", from now on */
export function standForPublicUdp() {
  const seen = { sent: /** @type {string[]} */ ([]), sockets: 0 };
  const create = dgram.createSocket;
  dgram.createSocket = /** @type {any} */ (
    (/** @type {any[]} */ ...args) => {
      const socket = /** @type {any} */ (create.apply(dgram, /** @type {any} */ (args)));
      seen.sockets += 1;
      /** @type {Map<number, string>} the address that each port of 127.0.0.1 stands for */
      const aliases = new Map();
      const send = socket.send;
      const standIn = (/** @type {any[]} */ ...sent) => {
        // Either (buffer, port, address, callback) or (buffer, offset, length, port, address, callback).
        const at = typeof sent[2] === 'number' ? 4 : 2;
        const address = sent[at];
        const port = Number(sent[at - 1]);
        if (net.isIPv4(address) && !address.startsWith('127.')) {
          aliases.set(port, address);
          seen.sent.push(`${address}:${port}`);
          sent[at] = '127.0.0.1';
        } else if (typeof address === 'string') {
          seen.sent.push(`${address}:${port}`);
          if (net.isIPv6(address)) sent[at] = '::1';
        }
        // Before it is bound, Node keeps `this.send` to send with later, which must not come back here.
        socket.send = send;
        try {
          return send.apply(socket, sent);
        } finally {
          socket.send = standIn;
        }
      };
      socket.send = standIn;
      const emit = socket.emit;
      socket.emit = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => {
        const alias = name === 'message' && rest[1].address === '127.0.0.1' ? aliases.get(rest[1].port) : undefined;
        if (alias) rest[1] = { ...rest[1], address: alias };
        return emit.call(socket, name, ...rest);
      };
      return socket;
    }
  );
  return seen;
}
