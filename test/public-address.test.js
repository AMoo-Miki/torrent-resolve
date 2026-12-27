import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress } from '../src/public-address.js';

/**
 * @param {string[]} addresses
 * @param {boolean} expected
 */
function assertAll(addresses, expected) {
  for (const address of addresses) assert.equal(isPublicAddress(address), expected, address);
}

/**
 * Each refused IPv4 range: its first and last address, then the addresses just outside it that no
 * other refused range holds.
 * @type {{ range: string, ends: [string, string], outside: string[] }[]}
 */
const IPV4_RANGES = [
  { range: '0.0.0.0/8', ends: ['0.0.0.0', '0.255.255.255'], outside: ['1.0.0.0'] },
  { range: '10.0.0.0/8', ends: ['10.0.0.0', '10.255.255.255'], outside: ['9.255.255.255', '11.0.0.0'] },
  { range: '100.64.0.0/10', ends: ['100.64.0.0', '100.127.255.255'], outside: ['100.63.255.255', '100.128.0.0'] },
  { range: '127.0.0.0/8', ends: ['127.0.0.0', '127.255.255.255'], outside: ['126.255.255.255', '128.0.0.0'] },
  { range: '161.26.0.0/16', ends: ['161.26.0.0', '161.26.255.255'], outside: ['161.25.255.255', '161.27.0.0'] },
  { range: '166.8.0.0/14', ends: ['166.8.0.0', '166.11.255.255'], outside: ['166.7.255.255', '166.12.0.0'] },
  { range: '168.63.129.16/32', ends: ['168.63.129.16', '168.63.129.16'], outside: ['168.63.129.15', '168.63.129.17'] },
  { range: '169.254.0.0/16', ends: ['169.254.0.0', '169.254.255.255'], outside: ['169.253.255.255', '169.255.0.0'] },
  { range: '172.16.0.0/12', ends: ['172.16.0.0', '172.31.255.255'], outside: ['172.15.255.255', '172.32.0.0'] },
  { range: '192.0.0.0/24', ends: ['192.0.0.0', '192.0.0.255'], outside: ['191.255.255.255', '192.0.1.0'] },
  { range: '192.0.2.0/24', ends: ['192.0.2.0', '192.0.2.255'], outside: ['192.0.1.255', '192.0.3.0'] },
  { range: '192.88.99.0/24', ends: ['192.88.99.0', '192.88.99.255'], outside: ['192.88.98.255', '192.88.100.0'] },
  { range: '192.168.0.0/16', ends: ['192.168.0.0', '192.168.255.255'], outside: ['192.167.255.255', '192.169.0.0'] },
  { range: '198.18.0.0/15', ends: ['198.18.0.0', '198.19.255.255'], outside: ['198.17.255.255', '198.20.0.0'] },
  { range: '198.51.100.0/24', ends: ['198.51.100.0', '198.51.100.255'], outside: ['198.51.99.255', '198.51.101.0'] },
  { range: '203.0.113.0/24', ends: ['203.0.113.0', '203.0.113.255'], outside: ['203.0.112.255', '203.0.114.0'] },
  { range: '224.0.0.0/4', ends: ['224.0.0.0', '239.255.255.255'], outside: ['223.255.255.255'] },
  { range: '240.0.0.0/4', ends: ['240.0.0.0', '255.255.255.255'], outside: [] },
];

/** @param {string} address - dotted IPv4 */
function hexGroups(address) {
  const hex = address
    .split('.')
    .map((part) => Number(part).toString(16).padStart(2, '0'))
    .join('');
  return `${hex.slice(0, 4)}:${hex.slice(4)}`;
}

/** The ways an IPv6 address can stand for an IPv4 one. */
const FORMS = [
  { name: 'mapped', write: (/** @type {string} */ v4) => `::ffff:${hexGroups(v4)}` },
  { name: 'NAT64', write: (/** @type {string} */ v4) => `64:ff9b::${hexGroups(v4)}` },
  { name: '6to4, lowest', write: (/** @type {string} */ v4) => `2002:${hexGroups(v4)}::` },
  { name: '6to4, highest', write: (/** @type {string} */ v4) => `2002:${hexGroups(v4)}:ffff:ffff:ffff:ffff:ffff` },
];

for (const { range, ends, outside } of IPV4_RANGES) {
  test(`IPv4 ${range} is refused to its ends and no further`, () => {
    assertAll(ends, false);
    assertAll(outside, true);
  });

  for (const { name, write } of FORMS) {
    test(`IPv4 ${range} is judged the same as a ${name} IPv6 address`, () => {
      assertAll(ends.map(write), false);
      assertAll(outside.map(write), true);
    });
  }
}

const ONES = 'ffff:ffff:ffff:ffff:ffff:ffff';

test('IPv6 is public only inside 2000::/3', () => {
  assertAll(['2000::', `3fff:ffff:${ONES}`], true);
  assertAll([`1fff:ffff:${ONES}`, '4000::'], false);
});

test('2001::/23 is refused to its ends and no further', () => {
  assertAll(['2001::', `2001:1ff:${ONES}`], false);
  assertAll([`2000:ffff:${ONES}`, '2001:200::'], true);
});

test('2001:db8::/32 is refused to its ends and no further', () => {
  assertAll(['2001:db8::', `2001:db8:${ONES}`], false);
  assertAll([`2001:db7:${ONES}`, '2001:db9::'], true);
});

test('3fff::/20 is refused to its ends and no further', () => {
  assertAll(['3fff::', `3fff:fff:${ONES}`], false);
  assertAll([`3ffe:ffff:${ONES}`, '3fff:1000::'], true);
});

test('the ends of the ranges that stand for IPv4 addresses are refused', () => {
  assertAll(['::ffff:0.0.0.0', '::ffff:255.255.255.255'], false);
  assertAll(['64:ff9b::', '64:ff9b::255.255.255.255'], false);
  assertAll(['2002::', `2002:ffff:${ONES}`], false);
});

test('next to the ranges that stand for IPv4 addresses, the usual rule holds', () => {
  assertAll(['::fffe:ffff:ffff', '::1:0:0:0'], false);
  assertAll([`64:ff9a:${ONES}`, '64:ff9b::1:0:0'], false);
  assertAll([`2001:ffff:${ONES}`, '2003::'], true);
});

test('the compatible form and the local-use NAT64 prefix are refused', () => {
  assertAll(['::', '::255.255.255.255', '::8.8.8.8', '::808:808'], false);
  assertAll(['64:ff9b:1::', `64:ff9b:1:${'ffff:'.repeat(4)}ffff`, '64:ff9b:1::8.8.8.8'], false);
});

test('ordinary public addresses are public', () => {
  assertAll(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450::1'], true);
});

test('special IPv6 addresses are refused', () => {
  assertAll(['::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'fec0::1', 'ff02::1', '100::1', '::1.2.3.4'], false);
});

// 8.8.8.8 is 0808:0808 and 10.0.0.1 is 0a00:0001. In a 6to4 address only the last 32 bits can be
// written dotted, and they are not the ones judged, so each dotted tail says the opposite.
const WRITINGS = [
  {
    kind: 'mapped',
    public: [
      '::ffff:808:808',
      '::ffff:8.8.8.8',
      '::FFFF:8.8.8.8',
      '0000:0000:0000:0000:0000:ffff:0808:0808',
      '0000:0000:0000:0000:0000:FFFF:8.8.8.8',
    ],
    private: [
      '::ffff:a00:1',
      '::ffff:10.0.0.1',
      '::FFFF:A00:1',
      '0000:0000:0000:0000:0000:ffff:0a00:0001',
      '0000:0000:0000:0000:0000:FFFF:10.0.0.1',
    ],
  },
  {
    kind: 'NAT64',
    public: [
      '64:ff9b::808:808',
      '64:ff9b::8.8.8.8',
      '64:FF9B::8.8.8.8',
      '0064:ff9b:0000:0000:0000:0000:0808:0808',
      '0064:FF9B:0000:0000:0000:0000:8.8.8.8',
    ],
    private: [
      '64:ff9b::a00:1',
      '64:ff9b::10.0.0.1',
      '64:FF9B::A00:1',
      '0064:ff9b:0000:0000:0000:0000:0a00:0001',
      '0064:FF9B:0000:0000:0000:0000:10.0.0.1',
    ],
  },
  {
    kind: '6to4',
    public: [
      '2002:808:808::1',
      '2002:808:808::10.0.0.1',
      '2002:0808:0808:0000:0000:0000:0000:0001',
      '2002:0808:0808:0000:0000:0000:10.0.0.1',
    ],
    private: [
      '2002:a00:1::1',
      '2002:a00:1::8.8.8.8',
      '2002:A00:1::1',
      '2002:0a00:0001:0000:0000:0000:0000:0001',
      '2002:0A00:0001:0000:0000:0000:8.8.8.8',
    ],
  },
];

for (const writing of WRITINGS) {
  test(`a ${writing.kind} address is judged by its IPv4 address however it is written`, () => {
    assertAll(writing.public, true);
    assertAll(writing.private, false);
  });
}

test('other spellings of an address are not addresses', () => {
  assertAll(['127.1', '0x7f.0.0.1', '2130706433', '010.0.0.1', '127.0.0.1 ', '[::1]', 'localhost', ''], false);
});

test('an address with a zone is refused', () => {
  assertAll(['fe80::1%eth0', '2606:4700::1%1'], false);
});

test('what is not a string is refused without being read', () => {
  const throwing = {
    toString() {
      throw new Error('read');
    },
  };
  const posing = { toString: () => '8.8.8.8' };
  const values = [undefined, null, 5, {}, [], ['8.8.8.8'], throwing, posing, new String('8.8.8.8')];
  for (const value of values) assert.equal(isPublicAddress(value), false);
});
