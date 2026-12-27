/**
 * A DNS server on 127.0.0.1 that answers as the test says, and a way to have strangers' names asked of
 * it. No test asks a real DNS server for anything.
 */
import dgram from 'node:dgram';
import net from 'node:net';

const CODES = { SERVFAIL: 2, ENOTFOUND: 3, ENODATA: 0 };
const TYPES = { 1: 'A', 28: 'AAAA' };

/** @param {string} address @returns {Buffer} its 4 or 16 bytes */
function addressBytes(address) {
  if (net.isIPv4(address)) return Buffer.from(address.split('.').map(Number));
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split('::').map((part) => (part ? part.split(':') : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return Buffer.from(groups.map((group) => group.padStart(4, '0')).join(''), 'hex');
}

/** @param {Buffer} query @returns {{name: string, type: 'A'|'AAAA', end: number}} */
function readQuestion(query) {
  const labels = [];
  let at = 12;
  for (; query[at] > 0; at += query[at] + 1) {
    labels.push(query.subarray(at + 1, at + 1 + query[at]).toString('latin1'));
  }
  return { name: labels.join('.'), type: TYPES[query.readUInt16BE(at + 1)], end: at + 5 };
}

/** @param {Buffer} query @param {number} end @param {string[]|keyof typeof CODES} answer */
export function dnsReply(query, end, answer) {
  const addresses = Array.isArray(answer) ? answer : [];
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180 | (Array.isArray(answer) ? 0 : CODES[answer]), 2);
  header.writeUInt16BE(addresses.length, 6);
  header.writeUInt32BE(0, 8);
  const records = addresses.map((address) => {
    const bytes = addressBytes(address);
    const record = Buffer.alloc(12);
    record.writeUInt16BE(0xc00c, 0);
    record.writeUInt16BE(bytes.length === 4 ? 1 : 28, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt16BE(bytes.length, 10);
    return Buffer.concat([record, bytes]);
  });
  return Buffer.concat([header, query.subarray(12, end), ...records]);
}

/**
 * @param {(name: string, type: 'A'|'AAAA') => any} answer addresses, a code, `'hang'` for none, or a
 *   function that makes the reply's bytes from the query and where its question ends
 * @returns {Promise<{port: number, asked: string[], close: () => void, unref: () => void}>} `asked`
 *   holds "A name"
 */
export async function startDnsStub(answer) {
  const socket = dgram.createSocket('udp4');
  const asked = [];
  socket.on('message', async (query, from) => {
    const { name, type, end } = readQuestion(query);
    asked.push(`${type} ${name}`);
    const given = await answer(name, type);
    if (given === 'hang') return;
    const reply = typeof given === 'function' ? given(query, end) : dnsReply(query, end, given);
    socket.send(reply, from.port, from.address, () => {});
  });
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { port: socket.address().port, asked, close: () => socket.close(), unref: () => socket.unref() };
}
