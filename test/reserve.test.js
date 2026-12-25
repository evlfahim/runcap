import test from 'node:test';
import assert from 'node:assert/strict';

import { createBudget } from '../src/budget.js';
import { createReserver } from '../src/reserve.js';
import { createReserver as apiReserver } from '../src/api.js';

function fakeBudget(caps) {
  return createBudget({ caps });
}

test('hold reserves headroom and commit turns it into spend', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 400 });
  assert.equal(h.verdict, 'hold');
  assert.ok(h.id);

  // The hold is visible immediately: remaining headroom excludes it.
  assert.deepEqual(res.available(), {
    tokens: 600,
    timeMs: Infinity,
    files: Infinity,
    bytes: Infinity,
    toolCalls: Infinity,
  });
  // But it is not yet spent.
  assert.deepEqual(budget.remaining().tokens, 1000);

  const c = res.commit(h.id);
  assert.deepEqual(c.spent, { tokens: 400, timeMs: 0, files: 0, bytes: 0, toolCalls: 0 });
  assert.equal(budget.remaining().tokens, 600);
  assert.equal(res.holds().length, 0);
});

test('a second concurrent hold that would overspend is refused, not clamped', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const first = res.hold({ tokens: 700 });
  assert.equal(first.verdict, 'hold');

  const second = res.hold({ tokens: 500 });
  assert.equal(second.verdict, 'refuse');
  assert.equal(second.id, null);
  assert.match(second.reason, /tokens: needs 500, only 300 available/);

  // Refusal changed nothing: the first hold is untouched and unclamped.
  assert.deepEqual(first.demand.tokens, 700);
  assert.equal(res.holds().length, 1);
  assert.deepEqual(res.available().tokens, 300);

  // Committing the first hold still spends the full 700.
  res.commit(first.id);
  assert.equal(budget.remaining().tokens, 300);
});

test('refusal happens per dimension across all five dimensions', () => {
  const budget = fakeBudget({ tokens: 100, toolCalls: 2 });
  const res = createReserver({ budget });

  const ok = res.hold({ tokens: 100, toolCalls: 2 });
  assert.equal(ok.verdict, 'hold');

  const over = res.hold({ toolCalls: 1 });
  assert.equal(over.verdict, 'refuse');
  assert.match(over.reason, /toolCalls: needs 1, only 0 available/);
  // tokens is unlimited, so only toolCalls caused the refusal.
  assert.match(over.reason, /^hold refused \(toolCalls/);
});

test('release returns headroom without spending', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 800 });
  assert.equal(res.available().tokens, 200);

  const r = res.release(h.id);
  assert.deepEqual(r.released.tokens, 800);
  assert.equal(res.available().tokens, 1000);
  assert.equal(budget.remaining().tokens, 1000); // nothing spent
  assert.equal(res.holds().length, 0);
});

test('commit with a smaller actual settles at actual and releases the rest', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 800 });
  const c = res.commit(h.id, { actual: { tokens: 300 } });
  assert.equal(c.spent.tokens, 300);
  assert.equal(budget.remaining().tokens, 700);
  assert.equal(res.available().tokens, 700);
});

test('commit with an actual larger than the hold throws', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 400 });
  assert.throws(() => res.commit(h.id, { actual: { tokens: 500 } }), /exceeds held demand \(400\)/);
});

test('TTL expiry sweeps an abandoned hold and restores headroom', () => {
  const budget = fakeBudget({ tokens: 1000 });
  let t = 1_000;
  const res = createReserver({ budget, defaultTtlMs: 500, now: () => t });

  const h = res.hold({ tokens: 900 });
  assert.equal(res.available().tokens, 100);

  // Still alive just before expiry.
  t = 1_499;
  assert.equal(res.holds().length, 1);

  // Expired: any read sweeps it lazily.
  t = 1_500;
  assert.equal(res.holds().length, 0);
  assert.equal(res.available().tokens, 1000);

  // Committing an expired hold now fails.
  assert.throws(() => res.commit(h.id), /unknown hold/);
});

test('explicit sweep() drops only expired holds', () => {
  const budget = fakeBudget({ tokens: 1000 });
  let t = 0;
  const res = createReserver({ budget, now: () => t });

  const short = res.hold({ tokens: 100 }, { ttlMs: 100 });
  t = 150;
  const long = res.hold({ tokens: 100 }, { ttlMs: 10_000 });

  const swept = res.sweep();
  assert.equal(swept, 1);
  assert.deepEqual(res.holds().map((h) => h.id), [long.id]);
  assert.equal(res.available().tokens, 800);
});

test('unknown / double operations throw readable errors', () => {
  const budget = fakeBudget({ tokens: 100 });
  const res = createReserver({ budget });

  assert.throws(() => res.commit('nope'), /unknown hold 'nope'/);
  assert.throws(() => res.release('nope'), /unknown hold 'nope'/);

  const h = res.hold({ tokens: 10 });
  res.commit(h.id);
  assert.throws(() => res.commit(h.id), /already committed/);
});

test('unlimited dimensions never refuse', () => {
  const budget = fakeBudget({}); // everything unlimited
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 1e9, toolCalls: 1e6 });
  assert.equal(h.verdict, 'hold');
  assert.equal(res.available().tokens, Infinity);
});

test('invalid demand and bad construction throw', () => {
  const budget = fakeBudget({ tokens: 100 });

  assert.throws(() => createReserver({}), /budget must expose/);
  assert.throws(() => createReserver({ budget, defaultTtlMs: 0 }), /defaultTtlMs must be > 0/);

  const res = createReserver({ budget });
  assert.throws(() => res.hold({ tokens: -5 }), /tokens must be a number >= 0/);
  assert.throws(() => res.hold({ tokens: 'lots' }), /tokens must be a number >= 0/);
});

test('toJSON reports available headroom and live holds', () => {
  const budget = fakeBudget({ tokens: 1000 });
  const res = createReserver({ budget });

  const h = res.hold({ tokens: 250 }, { label: 'step-1' });
  const snap = res.toJSON();
  assert.equal(snap.available.tokens, 750);
  assert.equal(snap.holds.length, 1);
  assert.equal(snap.holds[0].id, h.id);
  assert.equal(snap.holds[0].label, 'step-1');
  assert.deepEqual(snap.holds[0].demand.tokens, 250);
});

test('api.js re-exports createReserver', () => {
  assert.equal(typeof apiReserver, 'function');
  const budget = fakeBudget({ tokens: 10 });
  const res = apiReserver({ budget });
  assert.equal(res.hold({ tokens: 5 }).verdict, 'hold');
});