import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLedger } from '../src/ledger.js';
import { createCheckpoint, idempotencyKey } from '../src/checkpoint.js';
import { createLedger as apiLedger } from '../src/api.js';
import { createCheckpoint as apiCheckpoint } from '../src/api.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'runcap-ckpt-'));
}

test('idempotencyKey is stable and canonical', () => {
  const a = idempotencyKey('write', { path: 'x.txt', content: 'hi' });
  const b = idempotencyKey('write', { content: 'hi', path: 'x.txt' });
  assert.equal(a, b, 'key order must not matter');
  assert.match(a, /^[0-9a-f]{64}$/);
  const c = idempotencyKey('write', { path: 'x.txt', content: 'bye' });
  assert.notEqual(a, c, 'different args must hash differently');
  const d = idempotencyKey('read', { path: 'x.txt', content: 'hi' });
  assert.notEqual(a, d, 'different names must hash differently');
});

test('recordStepDone + cursor track the step cursor', () => {
  const dir = tempDir();
  try {
    const ledger = createLedger({ dir });
    const ck = createCheckpoint({ ledger });

    let c = ck.cursor();
    assert.equal(c.lastIndex, -1);
    assert.equal(c.nextIndex, 0);
    assert.deepEqual(c.completedSteps, []);

    ck.recordStepDone('plan', 0, { ok: true });
    ck.recordStepDone('build', 1, null);

    c = ck.cursor();
    assert.equal(c.lastIndex, 1);
    assert.equal(c.nextIndex, 2);
    assert.deepEqual(
      c.completedSteps.map((s) => s.step),
      ['plan', 'build']
    );
    assert.equal(c.isDone('plan'), true);
    assert.equal(c.isDone('verify'), false);

    assert.throws(() => ck.recordStepDone('plan', 2), /already checkpointed/);
    assert.throws(() => ck.recordStepDone('', 3), /step id is required/);
    assert.throws(() => ck.recordStepDone('x', -1), /non-negative integer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runTool executes once and records the result', () => {
  const dir = tempDir();
  try {
    const ledger = createLedger({ dir });
    const ck = createCheckpoint({ ledger });

    let calls = 0;
    const out = ck.runTool('write', { path: 'a.txt' }, () => {
      calls += 1;
      return 'written';
    });
    assert.equal(out.replayed, false);
    assert.equal(out.result, 'written');
    assert.equal(calls, 1);

    const rec = ck.lookupTool('write', { path: 'a.txt' });
    assert.ok(rec);
    assert.equal(rec.result, 'written');
    assert.equal(rec.name, 'write');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kill mid-run, resume, tool ran exactly once', () => {
  const dir = tempDir();
  try {
    // --- Run 1: execute step 0, run a side-effecting tool, then "die"
    // before checkpointing step 1.
    const ledger1 = createLedger({ dir });
    const ck1 = createCheckpoint({ ledger: ledger1 });

    let toolRuns = 0;
    ck1.recordStepDone('plan', 0, { plan: 'three steps' });
    ck1.runTool('write', { path: 'b.txt', content: 'x' }, () => {
      toolRuns += 1;
      return 'ok';
    });
    // kill: no step_done for 'build' — the process just stops here.

    // --- Run 2: reopen the same directory (fresh handles, like a restart).
    const ledger2 = createLedger({ dir });
    const ck2 = createCheckpoint({ ledger: ledger2 });

    const r = ck2.resume();
    assert.equal(r.lastIndex, 0);
    assert.equal(r.nextIndex, 1);
    assert.deepEqual(
      r.completedSteps.map((s) => s.step),
      ['plan'],
      'only the checkpointed step survives the kill'
    );
    assert.equal(r.toolCalls, 1);

    // The engine would now resume at step 1 and re-issue the same tool call.
    const out = ck2.runTool('write', { path: 'b.txt', content: 'x' }, () => {
      toolRuns += 1;
      return 'ok';
    });
    assert.equal(out.replayed, true, 'recorded call must be replayed');
    assert.equal(out.result, 'ok');
    assert.equal(toolRuns, 1, 'the tool must have run exactly once');

    // A *different* args pair still executes.
    const out2 = ck2.runTool('write', { path: 'c.txt', content: 'y' }, () => {
      toolRuns += 1;
      return 'ok2';
    });
    assert.equal(out2.replayed, false);
    assert.equal(toolRuns, 2);

    // Finish the run.
    ck2.recordStepDone('build', 1, { built: true });
    assert.equal(ck2.cursor().isDone('build'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resume survives ledger compaction', () => {
  const dir = tempDir();
  try {
    const ledger = createLedger({ dir });
    const ck = createCheckpoint({ ledger });
    ck.recordStepDone('plan', 0, null);
    ck.runTool('t', { a: 1 }, () => 'r');
    ledger.compact();

    const ledger2 = createLedger({ dir });
    const ck2 = createCheckpoint({ ledger: ledger2 });
    const r = ck2.resume();
    assert.equal(r.lastIndex, 0);
    assert.equal(r.toolCalls, 1);
    const out = ck2.runTool('t', { a: 1 }, () => 're-executed');
    assert.equal(out.replayed, true);
    assert.equal(out.result, 'r');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoint state is durable across reopen without resume()', () => {
  const dir = tempDir();
  try {
    const ledger = createLedger({ dir });
    const ck = createCheckpoint({ ledger });
    ck.recordStepDone('plan', 0, null);
    ck.runTool('t', { a: 1 }, () => 'r');

    const ledger2 = createLedger({ dir });
    const ck2 = createCheckpoint({ ledger: ledger2 });
    // Lazy rebuild on first use — no explicit resume() needed.
    assert.equal(ck2.cursor().lastIndex, 0);
    const out = ck2.runTool('t', { a: 1 }, () => 're-executed');
    assert.equal(out.replayed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api.js re-exports createCheckpoint', () => {
  assert.equal(typeof apiLedger, 'function');
  assert.equal(typeof apiCheckpoint, 'function');
});