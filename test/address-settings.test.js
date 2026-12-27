/** `configure`'s two settings on addresses: what is taken, what is refused, and what then changes. */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as rules from '../src/address-rules.js';
import { configure } from '../src/configure.js';
import { createConnectionShare } from '../src/connections.js';
import { TorrentResolveError } from '../src/errors.js';
import { takeHost } from './helpers/take-host.js';

const V4 = '93.184.216.34';
const V6 = '2606:4700::1';

afterEach(() => configure({ maxConnections: 1_000, blockedNetworks: [], blockIpv6: false }));

/** Whether two connections may be open at once. */
async function mayOpenTwo() {
  const share = createConnectionShare();
  const controller = new AbortController();
  const slots = [];
  for (const host of ['192.0.2.1', '192.0.2.2']) {
    takeHost(share, host, controller.signal).then(
      (slot) => slots.push(slot),
      () => {},
    );
  }
  await new Promise((resolve) => setImmediate(resolve));
  const two = slots.length === 2;
  share.end();
  controller.abort();
  for (const slot of slots) slot.release();
  return two;
}

test('the settings hold for strangers and for the caller', () => {
  configure({ blockedNetworks: [`${V4}/32`], blockIpv6: true });
  for (const byCaller of [true, false]) {
    for (const address of [V4, V6, `::ffff:${V4}`]) assert.equal(rules.isAllowedAddress(address, { byCaller }), false);
  }
});

test('for the caller the built-in rules do not hold, but it still has to be an address', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '::1', 'fe80::1%eth0', '::ffff:10.0.0.1']) {
    assert.equal(rules.isAllowedAddress(address, { byCaller: true }), true, address);
    assert.equal(rules.isAllowedAddress(address), false, address);
    assert.equal(rules.isAllowedAddress(address, {}), false, address);
  }
  for (const value of ['localhost', '127.1', '', undefined, null, 5, ['127.0.0.1']]) {
    assert.equal(rules.isAllowedAddress(value, { byCaller: true }), false, String(value));
  }
});

test('a zone is left out when the settings are checked', () => {
  configure({ blockedNetworks: ['fe80::/10'] });
  assert.equal(rules.isAllowedAddress('fe80::1%eth0', { byCaller: true }), false);
  configure({ blockedNetworks: [], blockIpv6: true });
  assert.equal(rules.isAllowedAddress('fe80::1%eth0', { byCaller: true }), false);
});

test('an address that stands for the machine itself is blocked with its loopback address', () => {
  const unspecified = ['0.0.0.0', '::', '::ffff:0.0.0.0'];
  for (const address of unspecified) assert.equal(rules.isAllowedAddress(address, { byCaller: true }), true, address);
  for (const network of ['127.0.0.0/8', '::1']) {
    configure({ blockedNetworks: [network] });
    for (const address of unspecified) {
      assert.equal(rules.isAllowedAddress(address, { byCaller: true }), false, `${address} with ${network}`);
    }
  }
  configure({ blockedNetworks: ['10.0.0.0/8'] });
  for (const address of unspecified) assert.equal(rules.isAllowedAddress(address, { byCaller: true }), true, address);
});

const GOOD = { maxConnections: 1, blockedNetworks: [V4], blockIpv6: true };
const BAD = { maxConnections: 0, blockedNetworks: ['nonsense'], blockIpv6: 'yes' };
const KEYS = /** @type {const} */ (['maxConnections', 'blockedNetworks', 'blockIpv6']);

for (const good of KEYS) {
  for (const bad of KEYS.filter((key) => key !== good)) {
    test(`with a good ${good} and a bad ${bad}, nothing changes`, async () => {
      const before = rules.countRuleChanges();
      assert.throws(
        () => configure(/** @type {any} */ ({ [good]: GOOD[good], [bad]: BAD[bad] })),
        (error) => error instanceof TorrentResolveError && error.message.startsWith(`Invalid ${bad}: `),
      );
      assert.equal(rules.isAllowedAddress(V4), true);
      assert.equal(rules.isAllowedAddress(V6), true);
      assert.equal(await mayOpenTwo(), true);
      assert.equal(rules.countRuleChanges(), before);
    });
  }
}

test('all three can be set at once', async () => {
  configure(GOOD);
  assert.equal(rules.isAllowedAddress(V4), false);
  assert.equal(rules.isAllowedAddress(V6), false);
  assert.equal(await mayOpenTwo(), false);
});

test('each value is read from the object once', () => {
  const reads = { maxConnections: 0, blockedNetworks: 0, blockIpv6: 0 };
  const options = {};
  for (const key of KEYS) {
    Object.defineProperty(options, key, {
      enumerable: true,
      get: () => {
        reads[key] += 1;
        return GOOD[key];
      },
    });
  }
  configure(options);
  assert.deepEqual(reads, { maxConnections: 1, blockedNetworks: 1, blockIpv6: 1 });
});

test('what was refused before is refused in the same words', () => {
  for (const [options, message] of /** @type {Array<[any, string]>} */ ([
    [undefined, 'Invalid options: configure expects an object'],
    [null, 'Invalid options: configure expects an object'],
    [[], 'Invalid options: configure expects an object'],
    [{ blockIPv6: true }, 'Unknown option: blockIPv6'],
    [{ maxConnections: undefined }, 'Invalid maxConnections: expected a whole number from 1, got undefined'],
    [{ blockIpv6: undefined }, 'Invalid blockIpv6: expected true or false, got undefined'],
    [{ blockedNetworks: undefined }, 'Invalid blockedNetworks: expected an array, got undefined'],
  ])) {
    assert.throws(() => configure(options), { name: 'TorrentResolveError', message });
  }
});

test('the changes of the settings are counted', () => {
  const start = rules.countRuleChanges();
  configure({});
  configure({ maxConnections: 5 });
  assert.equal(rules.countRuleChanges(), start);
  configure({ blockIpv6: false });
  assert.equal(rules.countRuleChanges(), start + 1);
  configure({ blockedNetworks: [] });
  assert.equal(rules.countRuleChanges(), start + 2);
  configure({ blockedNetworks: [], blockIpv6: true, maxConnections: 5 });
  assert.equal(rules.countRuleChanges(), start + 3);
  assert.throws(() => configure({ blockIpv6: /** @type {any} */ (1) }));
  assert.equal(rules.countRuleChanges(), start + 3);
});
