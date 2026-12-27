import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configure } from '../src/configure.js';
import { createConnectionShare } from '../src/connections.js';
import { settle } from './helpers/fake-socket.js';
import { mockClock } from './helpers/mock-clock.js';

const HOSTS = 4;
const SEQUENCES = 3_000;

/** @param {number} seed @returns {(below: number) => number} the same numbers for the same seed */
function random(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** Lookups that wait for peers on a few hosts, driven by random events. */
class Program {
  granted = 0;
  /** @type {import('../src/connections.js').Slot[]} */
  open = [];

  constructor(pick, advance) {
    this.pick = pick;
    this.advance = advance;
    this.controller = new AbortController();
    this.lookups = Array.from({ length: 4 }, () => ({ share: createConnectionShare(), waiting: [] }));
    this.limit();
  }

  limit() {
    configure({ maxConnections: 2 + this.pick(15) });
  }

  host() {
    return `host-${this.pick(HOSTS)}`;
  }

  // Each of the two requests that a lookup can have waiting has peers of its own.
  ask(lookup) {
    if (lookup.waiting.length === 2) return;
    const peers = Array.from({ length: this.pick(3) }, () => this.host());
    lookup.waiting.push(peers);
    const choose = (hasRoom) => {
      const at = peers.findIndex(hasRoom);
      return at === -1 ? null : { hostKey: peers.splice(at, 1)[0] };
    };
    const waitsFor = (host) => peers.includes(host);
    lookup.share.take(choose, this.controller.signal, waitsFor).then(
      ({ slot }) => {
        this.granted += 1;
        this.open.push(slot);
        lookup.waiting.splice(lookup.waiting.indexOf(peers), 1);
      },
      () => {},
    );
  }

  release(slot) {
    this.open.splice(this.open.indexOf(slot), 1);
    slot.release();
  }

  step() {
    const { pick } = this;
    const lookup = this.lookups[pick(this.lookups.length)];
    const slot = this.open[pick(this.open.length)];
    const event = pick(40);
    if (event < 14) this.ask(lookup);
    else if (event < 20 && lookup.waiting.length > 0) {
      const host = this.host();
      lookup.waiting[pick(lookup.waiting.length)].push(host);
      lookup.share.look(host);
    } else if (event < 23 && slot) this.release(slot);
    else if (event < 30 && slot) slot.lateAfter(pick(4) * 100 - 200, () => this.release(slot));
    else if (event < 36 && slot) slot.received(1 + pick(6));
    else if (event < 39) this.advance(pick(3) * 250);
    else if (event === 39) this.limit();
  }

  async end() {
    this.controller.abort();
    for (const { share } of this.lookups) share.end();
    await settle();
    for (const slot of [...this.open]) slot.release();
  }
}

test('no peer is left waiting that a search from the start would connect to', async (t) => {
  const advance = mockClock(t);
  t.after(() => configure({ maxConnections: 1_000 }));
  let granted = 0;
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const pick = random(seed);
    const program = new Program(pick, advance);
    for (let left = 10 + pick(80); left > 0; left--) {
      program.step();
      await settle();
    }
    const before = program.granted;
    // Without a host, it searches everything again.
    for (const { share } of program.lookups) share.look();
    await settle();
    assert.equal(program.granted, before, `after the events of seed ${seed}`);
    granted += before;
    await program.end();
  }
  assert.ok(granted > SEQUENCES, `${granted} connections in all`);
});
