import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { TorrentResolveError } from '../src/errors.js';

const OWN_V4 = '93.184.216.34';
const OWN_V6 = '2606:4700::abcd';
// The mapped, NAT64 and 6to4 forms of OWN_V4, then of the address after it.
const OWN_V4_FORMS = ['::ffff:93.184.216.34', '::ffff:5db8:d822', '64:ff9b::93.184.216.34', '2002:5db8:d822:1::5'];
const NEXT_V4_FORMS = ['::ffff:93.184.216.35', '64:ff9b::93.184.216.35', '2002:5db8:d823::'];
const ONES = 'ffff:ffff:ffff:ffff:ffff:ffff';

let loaded = 0;

/**
 * A copy of the module of its own for each test: no rules set and no addresses read, and nothing a
 * test sets is left for the next one. The machine's real addresses are never looked at.
 * @param {import('node:test').TestContext} t
 * @param {...string} own - the addresses the machine has
 */
async function setUp(t, ...own) {
  const machine = { own, fails: false, now: 5 };
  const reads = t.mock.method(os, 'networkInterfaces', () => {
    if (machine.fails) throw new Error('cannot read the interfaces');
    return {
      eth0: machine.own.map((address) => ({
        address,
        family: address.includes(':') ? 'IPv6' : 'IPv4',
        netmask: address.includes(':') ? 'ffff:ffff:ffff:ffff::' : '255.255.255.0',
        cidr: `${address}/${address.includes(':') ? 64 : 24}`,
        internal: false,
      })),
    };
  });
  t.mock.method(performance, 'now', () => machine.now);
  loaded += 1;
  const rules = await import(`../src/address-rules.js?copy=${loaded}`);
  return { ...rules, machine, readCount: () => reads.mock.callCount() };
}

/**
 * @param {(address: unknown) => boolean} isAllowedAddress
 * @param {unknown[]} addresses
 * @param {boolean} expected
 */
function assertAll(isAllowedAddress, addresses, expected) {
  for (const address of addresses) assert.equal(isAllowedAddress(address), expected, String(address));
}

test('with nothing set, ordinary public addresses are allowed', async (t) => {
  const { isAllowedAddress } = await setUp(t);
  assertAll(isAllowedAddress, ['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'], true);
});

test('what is not public is refused, without reading the machine’s addresses', async (t) => {
  const { isAllowedAddress, readCount } = await setUp(t);
  const refused = [
    ...['10.0.0.1', '127.0.0.1', '192.168.1.1', '169.254.169.254', '168.63.129.16', '224.0.0.1'],
    ...['::', '::1', 'fe80::1', 'fc00::1', 'ff02::1', '2001:db8::1'],
    ...['::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::1'],
    ...['fe80::1%eth0', '2606:4700::1%1', 'localhost', '127.1', '8.8.8.8 ', '[2606:4700::1]', ''],
    ...[undefined, null, 5, {}, ['8.8.8.8'], new String('8.8.8.8'), { toString: () => '8.8.8.8' }],
  ];
  for (const address of refused) assert.equal(isAllowedAddress(address), false);
  assert.equal(readCount(), 0);
});

test('the machine’s own addresses are refused, however they are written', async (t) => {
  const { isAllowedAddress } = await setUp(t, OWN_V4, OWN_V6);
  assertAll(isAllowedAddress, [OWN_V4, ...OWN_V4_FORMS], false);
  const spellings = ['2606:4700::ABCD', '2606:4700:0::abcd', '2606:4700:0000:0000:0000:0000:0000:abcd'];
  assertAll(isAllowedAddress, [OWN_V6, ...spellings], false);
});

test('an own address is refused when the system writes it differently', async (t) => {
  const { isAllowedAddress } = await setUp(t, '2606:4700:0:0:0:0:0:ABCD');
  assertAll(isAllowedAddress, [OWN_V6], false);
});

test('the addresses of every interface count, internal or not', async (t) => {
  const { isAllowedAddress } = await setUp(t);
  t.mock.method(os, 'networkInterfaces', () => ({
    lo: [{ address: '8.8.8.8', family: 'IPv4', internal: true }],
    absent: undefined,
    eth0: [{ address: OWN_V4, family: 'IPv4', internal: false }],
    wlan0: [{ address: OWN_V6, family: 'IPv6', internal: false }],
  }));
  assertAll(isAllowedAddress, ['8.8.8.8', OWN_V4, OWN_V6], false);
});

test('an interface address of an unknown kind does not hide the others', async (t) => {
  const { isAllowedAddress } = await setUp(t);
  t.mock.method(os, 'networkInterfaces', () => ({
    odd: [{ address: '<unknown sa family>', family: 'unknown', internal: false }],
    eth0: [
      { address: OWN_V4, family: 'IPv4', internal: false },
      { address: OWN_V6, family: 'IPv6', internal: false },
    ],
  }));
  assertAll(isAllowedAddress, [OWN_V4, OWN_V6], false);
  assertAll(isAllowedAddress, ['8.8.8.8'], true);
});

test('the neighbors of own addresses are allowed, whatever network they are listed in', async (t) => {
  const { isAllowedAddress } = await setUp(t, OWN_V4, OWN_V6);
  assertAll(isAllowedAddress, ['93.184.216.35', ...NEXT_V4_FORMS, '2606:4700::abce', '2606:4700::abcc'], true);
});

test('own addresses are read again only once the last reading is 30 seconds old', async (t) => {
  const { isAllowedAddress, setAddressRules, machine, readCount } = await setUp(t, OWN_V6);
  setAddressRules({ blockedNetworks: ['1.1.1.1'], blockIpv6: false });
  assert.equal(readCount(), 0);
  const later = '2606:4700::1234';
  assertAll(isAllowedAddress, [later], true);

  machine.own = [later];
  machine.now += 29_999;
  assertAll(isAllowedAddress, [later], true);
  assertAll(isAllowedAddress, [OWN_V6], false);
  assert.equal(readCount(), 1);

  machine.now += 1;
  assertAll(isAllowedAddress, [later], false);
  assertAll(isAllowedAddress, [OWN_V6], true);
  assert.equal(readCount(), 2);

  // The age counts from the last reading, not from the first.
  machine.now += 29_999;
  assertAll(isAllowedAddress, [later], false);
  assert.equal(readCount(), 2);
});

test('a thousand questions within 30 seconds take one reading', async (t) => {
  const { isAllowedAddress, machine, readCount } = await setUp(t, OWN_V4);
  for (let i = 0; i < 1_000; i += 1) {
    machine.now += 29;
    assert.equal(isAllowedAddress('8.8.8.8'), true);
  }
  assert.equal(readCount(), 1);
});

test('when the first reading fails, the other rules hold and it is tried again in 30 seconds', async (t) => {
  const { isAllowedAddress, setAddressRules, machine, readCount } = await setUp(t, OWN_V4);
  setAddressRules({ blockedNetworks: ['1.1.1.1'], blockIpv6: true });
  machine.fails = true;
  assertAll(isAllowedAddress, [OWN_V4, '8.8.8.8'], true);
  assertAll(isAllowedAddress, ['1.1.1.1', OWN_V6, '10.0.0.1'], false);

  machine.fails = false;
  machine.now += 29_999;
  assertAll(isAllowedAddress, [OWN_V4], true);
  assert.equal(readCount(), 1);

  machine.now += 1;
  assertAll(isAllowedAddress, [OWN_V4], false);
  assert.equal(readCount(), 2);
});

test('when a later reading fails, the last good one is kept', async (t) => {
  const { isAllowedAddress, machine, readCount } = await setUp(t, OWN_V4);
  assertAll(isAllowedAddress, [OWN_V4], false);

  machine.fails = true;
  machine.now += 30_000;
  assertAll(isAllowedAddress, [OWN_V4], false);
  assertAll(isAllowedAddress, ['8.8.8.8'], true);
  assert.equal(readCount(), 2);

  machine.fails = false;
  machine.own = [];
  machine.now += 29_999;
  assertAll(isAllowedAddress, [OWN_V4], false);
  assert.equal(readCount(), 2);

  machine.now += 1;
  assertAll(isAllowedAddress, [OWN_V4], true);
  assert.equal(readCount(), 3);
});

test('a blocked network is refused to its ends and no further', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: ['93.184.216.0/24', '2606:4700::/32'] });
  assertAll(isAllowedAddress, ['93.184.216.0', '93.184.216.255', '2606:4700::', `2606:4700:${ONES}`], false);
  assertAll(isAllowedAddress, ['93.184.215.255', '93.184.217.0', `2606:46ff:${ONES}`, '2606:4701::'], true);
});

test('a blocked single address, with or without its full prefix', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  for (const blockedNetworks of [
    ['8.8.8.8', '2606:4700::1'],
    ['8.8.8.8/32', '2606:4700::1/128'],
  ]) {
    setAddressRules({ blockedNetworks });
    assertAll(isAllowedAddress, ['8.8.8.8', '2606:4700::1'], false);
    assertAll(isAllowedAddress, ['8.8.8.7', '8.8.8.9', '2606:4700::', '2606:4700::2'], true);
  }
});

test('bits after the prefix are ignored', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: ['93.184.216.34/8', '2606:4700:1234::1/32'] });
  assertAll(isAllowedAddress, ['93.0.0.0', '93.255.255.255', '2606:4700::', `2606:4700:${ONES}`], false);
  assertAll(isAllowedAddress, ['92.255.255.255', '94.0.0.0', '2606:4701::'], true);
});

test('0.0.0.0/0 blocks IPv4 and the IPv6 addresses that stand for it, and no other', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: ['0.0.0.0/0'] });
  assertAll(isAllowedAddress, ['1.0.0.0', '223.255.255.255', '8.8.8.8'], false);
  assertAll(isAllowedAddress, ['::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'], false);
  assertAll(isAllowedAddress, ['2606:4700::1', '2000::', '2003::'], true);
});

test('::/0 blocks IPv6 and no IPv4 address, mapped or not', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  // The second holds every mapped address, and little else.
  for (const network of ['::/0', '::/80']) {
    setAddressRules({ blockedNetworks: [network] });
    assertAll(isAllowedAddress, ['8.8.8.8', '::ffff:8.8.8.8', '::ffff:808:808'], true);
  }
  setAddressRules({ blockedNetworks: ['::/0'] });
  assertAll(isAllowedAddress, ['2606:4700::1', '64:ff9b::808:808', '2002:808:808::1'], false);
});

test('a blocked IPv6 network holds for the NAT64 and 6to4 addresses in it', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: ['64:ff9b::/96', '2002::/16'] });
  assertAll(isAllowedAddress, ['64:ff9b::808:808', '2002:808:808::1'], false);
  assertAll(isAllowedAddress, ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700::1'], true);
});

test('a blocked IPv4 network is refused in its IPv6 forms', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: [`${OWN_V4}/32`] });
  assertAll(isAllowedAddress, [OWN_V4, ...OWN_V4_FORMS], false);
  assertAll(isAllowedAddress, ['93.184.216.35', ...NEXT_V4_FORMS], true);
});

test('blockIpv6 refuses IPv6 and leaves IPv4, mapped or not', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  const ipv6 = ['2606:4700::1', '64:ff9b::808:808', '2002:808:808::1'];
  const ipv4 = ['8.8.8.8', '::ffff:8.8.8.8', '::FFFF:808:808', '0:0:0:0:0:ffff:8.8.8.8'];
  setAddressRules({ blockIpv6: true });
  assertAll(isAllowedAddress, ipv6, false);
  assertAll(isAllowedAddress, ipv4, true);
  setAddressRules({ blockIpv6: false });
  assertAll(isAllowedAddress, [...ipv6, ...ipv4], true);
});

test('a key that is missing leaves its setting as it was', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  setAddressRules({ blockedNetworks: ['8.8.8.8'] });
  setAddressRules({ blockIpv6: true });
  setAddressRules({});
  assertAll(isAllowedAddress, ['8.8.8.8', '2606:4700::1'], false);
  setAddressRules({ blockedNetworks: ['1.1.1.1'] });
  assertAll(isAllowedAddress, ['1.1.1.1', '2606:4700::1'], false);
  assertAll(isAllowedAddress, ['8.8.8.8'], true);
});

test('a new list replaces the old one, and later changes to the caller’s array change nothing', async (t) => {
  const { isAllowedAddress, setAddressRules } = await setUp(t);
  const blockedNetworks = ['8.8.8.8'];
  setAddressRules({ blockedNetworks });
  blockedNetworks[0] = '1.1.1.1';
  blockedNetworks.push('9.9.9.9');
  assertAll(isAllowedAddress, ['8.8.8.8'], false);
  assertAll(isAllowedAddress, ['1.1.1.1', '9.9.9.9'], true);
  setAddressRules({ blockedNetworks: [] });
  assertAll(isAllowedAddress, ['8.8.8.8'], true);
});

/**
 * Makes a call that must fail, and checks that it changed neither setting.
 * @param {Awaited<ReturnType<typeof setUp>>} rules
 * @param {object} options
 * @param {string[]} words - what the message must hold
 */
function assertRefused({ isAllowedAddress, setAddressRules }, options, words) {
  setAddressRules({ blockedNetworks: ['1.1.1.1'], blockIpv6: false });
  assert.throws(
    () => setAddressRules(options),
    (error) => {
      assert.ok(error instanceof TorrentResolveError, String(error));
      for (const word of words) assert.ok(error.message.includes(word), `${error.message} lacks ${word}`);
      return true;
    },
  );
  assertAll(isAllowedAddress, ['1.1.1.1'], false);
  assertAll(isAllowedAddress, ['8.8.8.8', '2606:4700::1'], true);
}

test('a list that is not an array is refused', async (t) => {
  const rules = await setUp(t);
  for (const blockedNetworks of [undefined, null, 5, '8.8.8.8', {}, new Set(['8.8.8.8'])]) {
    assertRefused(rules, { blockIpv6: true, blockedNetworks }, ['blockedNetworks', 'array']);
  }
});

test('an entry that is not a string is refused without being read', async (t) => {
  const rules = await setUp(t);
  const throwing = {
    toString() {
      throw new Error('read');
    },
  };
  const holed = ['8.8.8.8'];
  holed[2] = '9.9.9.9';
  const lists = [5, undefined, null, {}, new String('8.8.8.8'), throwing].map((entry) => ['8.8.8.8', entry]);
  for (const blockedNetworks of [...lists, holed]) {
    assertRefused(rules, { blockIpv6: true, blockedNetworks }, ['blockedNetworks', 'string']);
  }
});

const BAD_ENTRIES = [
  ...['', 'example.com', '8.8.8', '010.0.0.1', ' 8.8.8.8', '8.8.8.8 ', '[2606:4700::1]', '/24'],
  ...['8.8.8.0/33', '8.8.8.0/-1', '8.8.8.0/08', '8.8.8.0/00', '8.8.8.0/ 8', '8.8.8.0/8 ', '8.8.8.0/+8'],
  ...['8.8.8.0/', '8.8.8.0/8/8', '8.8.8.0/8.0', '8.8.8.0/0x8', '8.8.8.0/1e1', '8.8.8.0/8\n'],
  ...['8.8.8.0/255.255.255.0', '2606:4700::/129', 'fe80::1%eth0', 'fe80::%1/64'],
];

test('an entry that is no address or network is refused, and named', async (t) => {
  const rules = await setUp(t);
  for (const entry of BAD_ENTRIES) {
    assertRefused(rules, { blockIpv6: true, blockedNetworks: ['8.8.8.8', entry] }, ['blockedNetworks', entry]);
  }
});

test('a mapped network is refused, with a word on how to write it', async (t) => {
  const rules = await setUp(t);
  const mapped = ['::ffff:10.0.0.0/104', '::ffff:10.0.0.1', '::FFFF:a00:0/96', '0:0:0:0:0:ffff:808:808/128'];
  mapped.push('::ffff:93.0.0.0/8', '::ffff:0:0/80', '::ffff:10.0.0.0/0');
  for (const entry of mapped) {
    assertRefused(rules, { blockIpv6: true, blockedNetworks: ['8.8.8.8', entry] }, ['blockedNetworks', entry, 'IPv4']);
  }
});

test('a long bad entry is cut to 100 characters', async (t) => {
  const { setAddressRules } = await setUp(t);
  const entry = `${'a'.repeat(100)}${'b'.repeat(100_000)}`;
  assert.throws(
    () => setAddressRules({ blockedNetworks: [entry] }),
    (error) =>
      error instanceof TorrentResolveError && error.message.includes('a'.repeat(100)) && !error.message.includes('ab'),
  );
});

test('a blockIpv6 that is not a boolean is refused', async (t) => {
  const rules = await setUp(t);
  for (const blockIpv6 of [undefined, null, 0, 1, 'true', {}]) {
    assertRefused(rules, { blockedNetworks: ['8.8.8.8'], blockIpv6 }, ['blockIpv6']);
  }
});
