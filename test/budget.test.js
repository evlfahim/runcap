import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createBudget,
  fromJSON,
  loadBudget,
  priceUsage,
  preflight,
  DIMENSIONS,
} from '../src/budget.js';
import * as api from '../src/api.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'runcap-budget-'));
}

test('DIMENSIONS lists the five spend dimensions', () => {
  assert.deepEqual(DIMENSIONS, ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls']);
});

test('createBudget: remaining() tracks each dimension independently', () => {
  const b = createBudget({
    caps: { tokens: 1000, timeMs: 5000, files: 3, bytes: 10000, toolCalls: 4 },
  });
  assert.deepEqual(b.remaining(), {
    tokens: 1000,
    timeMs: 5000,
    files: 3,
    bytes: 10000,
    toolCalls: 4,
  });

  b.spend({ tokens: 400, toolCalls: 1 });
  const rem = b.remaining();
  assert.equal(rem.tokens, 600);
  assert.equal(rem.toolCalls, 3);
  // untouched dimensions are unaffected
  assert.equal(rem.timeMs, 5000);
  assert.equal(rem.files, 3);
  assert.equal(rem.bytes, 10000);
});

test('createBudget: missing caps mean unlimited (Infinity remaining)', () => {
  const b = createBudget({ caps: { tokens: 100 } });
  assert.equal(b.remaining().tokens, 100);
  assert.equal(b.remaining().timeMs, Infinity);
  assert.equal(b.remaining().files, Infinity);
  b.spend({ timeMs: 1e9, files: 9999, bytes: 1e9, toolCalls: 9999 });
  assert.equal(b.remaining().timeMs, Infinity);
  assert.equal(b.remaining().files, Infinity);
});

test('createBudget: spend beyond a cap throws instead of clamping', () => {
  const b = createBudget({ caps: { tokens: 100 } });
  b.spend({ tokens: 100 });
  assert.throws(() => b.spend({ tokens: 1 }), /tokens overspent \(101 > cap 100\)/);
  assert.throws(() => b.spend({ files: -1 }), /files must be >= 0/);
});

test('createBudget: rejects bad caps and unknown dimensions', () => {
  assert.throws(() => createBudget({ caps: { tokens: -5 } }), /tokens must be >= 0/);
  assert.throws(() => createBudget({ caps: { tokens: 'lots' } }), /tokens must be a number/);
  assert.throws(
    () => createBudget({ caps: { dollars: 5 } }),
    /unknown budget dimension 'dollars'/,
  );
});

test('createBudget: toJSON reports caps, usage and remaining', () => {
  const b = createBudget({ caps: { tokens: 10 }, usage: { tokens: 4 }, profile: 'strict' });
  const j = b.toJSON();
  assert.equal(j.profile, 'strict');
  assert.deepEqual(j.usage.tokens, 4);
  assert.deepEqual(j.remaining.tokens, 6);
});

test('loadBudget: reads profiles from runcap.json and selects the active profile', () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, 'runcap.json'),
      JSON.stringify({
        profile: 'strict',
        profiles: {
          strict: { tokens: 50000, timeMs: 300000, files: 10, bytes: 200000, toolCalls: 25 },
          cheap: { tokens: 5000 },
        },
        pricing: { 'fake-model': { inputPer1k: 0.001, outputPer1k: 0.002 } },
      }),
    );

    const b = loadBudget({ dir });
    assert.equal(b.profile, 'strict');
    assert.equal(b.remaining().tokens, 50000);
    assert.equal(b.remaining().toolCalls, 25);
    assert.deepEqual(b.pricing['fake-model'], { inputPer1k: 0.001, outputPer1k: 0.002 });

    const override = loadBudget({ dir, profile: 'cheap' });
    assert.equal(override.profile, 'cheap');
    assert.equal(override.remaining().tokens, 5000);
    assert.equal(override.remaining().files, Infinity);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadBudget: readable errors for missing file, bad JSON, unknown profile, bad dimension', () => {
  const dir = tempDir();
  try {
    assert.throws(() => loadBudget({ dir }), /no runcap\.json found/);

    writeFileSync(join(dir, 'runcap.json'), '{ not json');
    assert.throws(() => loadBudget({ dir }), /not valid JSON/);

    writeFileSync(join(dir, 'runcap.json'), JSON.stringify({ profiles: { strict: { tokens: 1 } } }));
    // The active profile defaults to 'default', which the file does not
    // define — the error names the offending key.
    assert.throws(() => loadBudget({ dir }), /'profile' names 'default' but profiles defines 'strict'/);
    // A --profile override bypasses the file's active-profile check.
    assert.throws(() => loadBudget({ dir, profile: 'nope' }), /profile 'nope' not found \(available: 'strict'\)/);

    writeFileSync(
      join(dir, 'runcap.json'),
      JSON.stringify({ profile: 'x', profiles: { x: { dollars: 3 } } }),
    );
    assert.throws(() => loadBudget({ dir }), /unknown key 'dollars'/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('priceUsage: known model prices, unknown model falls back to "unknown"', () => {
  const pricing = {
    'fake-model': { inputPer1k: 0.001, outputPer1k: 0.002, currency: 'USD' },
    'half-priced': { inputPer1k: 0.01 }, // missing outputPer1k -> unknown
  };

  const known = priceUsage({ model: 'fake-model', inputTokens: 1500, outputTokens: 500, pricing });
  assert.equal(known.known, true);
  assert.equal(known.cost, 0.001 * 1.5 + 0.002 * 0.5);
  assert.equal(known.currency, 'USD');

  const unknown = priceUsage({ model: 'mystery', inputTokens: 100, outputTokens: 100, pricing });
  assert.equal(unknown.known, false);
  assert.equal(unknown.cost, 'unknown');
  assert.equal(unknown.currency, null);

  const partial = priceUsage({ model: 'half-priced', inputTokens: 1000, outputTokens: 1000, pricing });
  assert.equal(partial.cost, 'unknown');

  const noModel = priceUsage({ inputTokens: 10, pricing });
  assert.equal(noModel.cost, 'unknown');
});

test('preflight: admit when the step fits every dimension', () => {
  const r = preflight(
    { tokens: 100, timeMs: 10, files: 1, bytes: 50, toolCalls: 1 },
    { tokens: 200, timeMs: 100, files: 2, bytes: 100, toolCalls: 3 },
  );
  assert.equal(r.verdict, 'admit');
  assert.match(r.reason, /fits remaining budget/);
  assert.deepEqual(r.step, { tokens: 100, timeMs: 10, files: 1, bytes: 50, toolCalls: 1 });
});

test('preflight: trim clamps each offending dimension to its headroom', () => {
  const step = { tokens: 1000, timeMs: 10, files: 5, bytes: 200, toolCalls: 4 };
  const remaining = { tokens: 250, timeMs: 100, files: 2, bytes: 1000, toolCalls: 1 };
  const r = preflight(step, remaining);
  assert.equal(r.verdict, 'trim');
  assert.equal(r.step.tokens, 250);
  assert.equal(r.step.files, 2);
  assert.equal(r.step.toolCalls, 1);
  // dimensions that fit are untouched
  assert.equal(r.step.timeMs, 10);
  assert.equal(r.step.bytes, 200);
  assert.match(r.reason, /tokens, files, toolCalls/);
});

test('preflight: trim is pure — inputs are never mutated', () => {
  const step = Object.freeze({ tokens: 1000, files: 5 });
  const remaining = Object.freeze({ tokens: 250, files: 2, timeMs: Infinity, bytes: Infinity, toolCalls: Infinity });
  const r = preflight(step, remaining);
  assert.equal(r.verdict, 'trim');
  assert.equal(step.tokens, 1000);
  assert.equal(remaining.tokens, 250);
  assert.notEqual(r.step, step);
});

test('preflight: refuse when a dimension is exhausted (zero headroom)', () => {
  const r = preflight(
    { tokens: 10, toolCalls: 1 },
    { tokens: 0, timeMs: Infinity, files: Infinity, bytes: Infinity, toolCalls: 3 },
  );
  assert.equal(r.verdict, 'refuse');
  assert.match(r.reason, /tokens is exhausted/);
});

test('preflight: refuse when over budget and trim is disabled', () => {
  const r = preflight(
    { tokens: 1000, trim: false },
    { tokens: 250, timeMs: Infinity, files: Infinity, bytes: Infinity, toolCalls: Infinity },
  );
  assert.equal(r.verdict, 'refuse');
  assert.match(r.reason, /trim is disabled/);
});

test('preflight: unlimited dimensions (Infinity remaining) always admit', () => {
  const r = preflight(
    { tokens: 1e9, files: 1e9, toolCalls: 1e9 },
    { tokens: Infinity, timeMs: Infinity, files: Infinity, bytes: Infinity, toolCalls: Infinity },
  );
  assert.equal(r.verdict, 'admit');
});

test('preflight: rejects malformed step demand', () => {
  assert.throws(() => preflight({ tokens: -1 }, {}), /step\.tokens must be a number >= 0/);
  assert.throws(() => preflight({ files: 'many' }, {}), /step\.files must be a number >= 0/);
});

test('budget: toJSON preserves unlimited dimensions via the -1 sentinel', () => {
  const b = createBudget({ caps: { tokens: 900, files: null, toolCalls: null } });
  const snap = JSON.parse(JSON.stringify(b.toJSON()));
  // JSON has no Infinity: unlimited dimensions serialize as the -1 sentinel.
  assert.equal(snap.caps.files, -1);
  assert.equal(snap.caps.toolCalls, -1);
  assert.equal(snap.remaining.files, -1);
  assert.equal(snap.remaining.toolCalls, -1);
  // Finite dimensions survive untouched.
  assert.equal(snap.caps.tokens, 900);
  assert.equal(snap.remaining.tokens, 900);
});

test('budget: fromJSON round-trip keeps unlimited dimensions infinite in preflight', () => {
  const b = createBudget({ caps: { tokens: 900, files: null, toolCalls: null } });
  b.spend({ tokens: 100 });
  const restored = fromJSON(JSON.parse(JSON.stringify(b.toJSON())));

  // Caps and usage survive the round-trip.
  assert.equal(restored.caps.tokens, 900);
  assert.equal(restored.caps.files, Infinity);
  assert.equal(restored.caps.toolCalls, Infinity);
  assert.deepEqual(restored.remaining(), {
    tokens: 800,
    timeMs: Infinity,
    files: Infinity,
    bytes: Infinity,
    toolCalls: Infinity,
  });

  // preflight against the restored budget still admits unlimited dimensions
  // and still trims the finite one.
  const huge = preflight(
    { tokens: 900, files: 1e9, toolCalls: 1e9 },
    restored.remaining(),
  );
  assert.equal(huge.verdict, 'trim');
  assert.equal(huge.step.tokens, 800);

  const admit = preflight(
    { tokens: 800, files: 1e9, toolCalls: 1e9 },
    restored.remaining(),
  );
  assert.equal(admit.verdict, 'admit');

  // A second round-trip is stable (idempotent sentinel mapping).
  const again = fromJSON(JSON.parse(JSON.stringify(restored.toJSON())));
  assert.deepEqual(again.remaining(), restored.remaining());
});

test('api.js re-exports the budget surface', () => {
  assert.equal(typeof api.createBudget, 'function');
  assert.equal(typeof api.loadBudget, 'function');
  assert.equal(typeof api.priceUsage, 'function');
  assert.equal(typeof api.preflight, 'function');
  assert.deepEqual(api.DIMENSIONS, DIMENSIONS);
});