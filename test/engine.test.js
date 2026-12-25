/**
 * Engine tests: the plan → step → verify → checkpoint loop, the structured
 * exit reasons, and the required scenario — a deterministic fake model that
 * must stop with reason 'capped'.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createLedger,
  createBudget,
  createReserver,
  createCheckpoint,
  createWorkspace,
  createEngine,
  EXIT_REASONS,
} from '../src/api.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'runcap-engine-'));
}

/**
 * Build a wired engine over a fresh temp dir.
 *
 * @param {object} opts
 * @param {object} opts.caps    budget caps
 * @param {object} opts.model   model handle
 * @param {object} [opts.verify] verify gate
 * @param {object} [opts.usage] starting budget usage
 */
function wire({ caps, model, verify = null, usage = {}, workspaceRoot = null }) {
  const dir = makeTempDir();
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  const budget = createBudget({ caps, usage });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });
  const workspace = workspaceRoot ? createWorkspace({ root: workspaceRoot }) : null;
  const engine = createEngine({ budget, ledger, checkpoint, reserver, workspace, model, verify });
  return { dir, ledger, budget, reserver, checkpoint, workspace, engine };
}

/**
 * Deterministic fake model: N steps, each demanding `perStep` tokens and
 * reporting it as usage. Optionally writes a file per step (for workspace
 * diffs) and exposes a tool.
 */
function fakeModel({ steps, perStep = { tokens: 400 }, writeFiles = false, root = null }) {
  let toolRuns = 0;
  const model = {
    tools: {
      ping: () => {
        toolRuns += 1;
        return 'pong';
      },
    },
    plan() {
      return Array.from({ length: steps }, (_, i) => ({
        id: `step-${i}`,
        demand: { ...perStep },
      }));
    },
    step(step, ctx) {
      if (writeFiles && root) {
        ctx.runTool('write', { path: `${step.id}.txt` }, () => {
          writeFileSync(join(root, `${step.id}.txt`), `${step.id}\n`);
        });
      }
      return { result: { ok: true, step: step.id }, usage: { ...perStep } };
    },
  };
  return { model, toolRuns: () => toolRuns };
}

test('EXIT_REASONS is the structured enum', () => {
  assert.deepEqual(EXIT_REASONS, ['done', 'capped', 'killed', 'refused', 'verify-failed']);
});

test('engine: all steps complete → reason done, every step checkpointed', async () => {
  const { engine, checkpoint } = wire({
    caps: { tokens: 1200 },
    model: fakeModel({ steps: 3 }).model,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'done');
  assert.equal(result.completed.length, 3);
  assert.deepEqual(result.completed.map((c) => c.id), ['step-0', 'step-1', 'step-2']);
  assert.equal(result.remainingSteps, 0);
  assert.equal(result.budget.usage.tokens, 1200);
  const cur = checkpoint.cursor();
  assert.equal(cur.lastIndex, 2);
  assert.ok(cur.isDone('step-0') && cur.isDone('step-2'));
});

test('engine: deterministic fake model stops with reason capped mid-run', async () => {
  // 3 steps × 400 tokens against a 900-token cap: step-0 and step-1 fit
  // (800 spent), step-2 needs 400 with only 100 left → preflight trims it
  // to 100, the trimmed step executes and checkpoints, then the run stops
  // with reason 'capped' (trim policy option b).
  const { engine, budget } = wire({
    caps: { tokens: 900 },
    model: fakeModel({ steps: 3, perStep: { tokens: 400 } }).model,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'capped');
  assert.equal(result.completed.length, 3);
  assert.equal(result.completed[2].id, 'step-2');
  assert.equal(result.remainingSteps, 0);
  assert.equal(result.detail.step, 'step-2');
  assert.equal(result.detail.trimmed[0].dim, 'tokens');
  assert.equal(result.detail.trimmed[0].cap, 900);
  assert.equal(result.budget.usage.tokens, 900);
  assert.equal(result.budget.remaining.tokens, 0);
});

test('engine: full plan→step→verify→checkpoint loop stops with reason capped', async () => {
  // The required scenario: a deterministic fake model produces 3 steps each
  // costing 400 tokens against a 900-token cap. step-0 and step-1 pass the
  // verify gate and checkpoint; step-2 is trimmed to the remaining 100
  // tokens, executes, checkpoints, and the run stops with reason 'capped'.
  const { engine, checkpoint } = wire({
    caps: { tokens: 900 },
    model: fakeModel({ steps: 3, perStep: { tokens: 400 } }).model,
    verify: (step, result) => result.ok === true && result.step === step.id,
  });
  const result = await engine.run();

  // Exit reason and trim detail.
  assert.equal(result.reason, 'capped');
  assert.equal(result.detail.step, 'step-2');
  assert.deepEqual(result.detail.trimmed, [{ dim: 'tokens', cap: 900 }]);

  // The first two steps checkpointed successfully (verified, not resumed).
  assert.equal(result.completed.length, 3);
  assert.equal(result.completed[0].id, 'step-0');
  assert.equal(result.completed[0].resumed, false);
  assert.equal(result.completed[1].id, 'step-1');
  assert.equal(result.completed[1].resumed, false);

  // The third step was trimmed: it ran with its demand clamped to the
  // remaining 100 tokens, so total spend lands exactly on the cap.
  assert.equal(result.completed[2].id, 'step-2');
  assert.equal(result.budget.usage.tokens, 900);
  assert.equal(result.budget.remaining.tokens, 0);

  // The checkpoint cursor records all three steps as done — the trimmed
  // step-2 checkpointed after passing verify, so a resume picks up cleanly.
  const cur = checkpoint.cursor();
  assert.ok(cur.isDone('step-0'));
  assert.ok(cur.isDone('step-1'));
  assert.ok(cur.isDone('step-2'));
  assert.equal(cur.lastIndex, 2);
});

test('engine: hard stop at a cap boundary — a dimension hits zero with steps left', async () => {
  // 3 steps × 450 tokens against a 900-token cap: step-0 and step-1 spend
  // the whole cap, so the run must stop right after step-1 with reason
  // capped (a dimension hit zero with steps remaining).
  const { engine } = wire({
    caps: { tokens: 900 },
    model: fakeModel({ steps: 3, perStep: { tokens: 450 } }).model,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'capped');
  assert.equal(result.completed.length, 2);
  assert.equal(result.remainingSteps, 1);
  assert.deepEqual(result.detail.exhausted, [{ dim: 'tokens', cap: 900 }]);
});

test('engine: preflight refuse → reason refused (trim disabled)', async () => {
  // Step demands 5000 tokens with trim:false against a 1000 cap.
  const model = fakeModel({ steps: 1 }).model;
  model.plan = () => [{ id: 'big', demand: { tokens: 5000, trim: false } }];
  const { engine } = wire({ caps: { tokens: 1000 }, model });
  const result = await engine.run();
  assert.equal(result.reason, 'refused');
  assert.equal(result.completed.length, 0);
  assert.match(result.detail.preflight, /trim is disabled/);
});

test('engine: trim verdict runs the step with the clamped demand', async () => {
  // Step demands 5000 tokens against a 1000 cap → preflight trims to 1000.
  // The trimmed step executes and checkpoints, then the run stops with
  // reason 'capped' (trim policy option b).
  const model = fakeModel({ steps: 1 }).model;
  model.plan = () => [{ id: 'big', demand: { tokens: 5000 } }];
  // The model over-reports usage (5000); the commit clamps it to the held
  // (trimmed) demand of 1000.
  model.step = (step) => ({ result: { ok: true, step: step.id }, usage: { tokens: 5000 } });
  const w = wire({ caps: { tokens: 1000 }, model });
  const result = await w.engine.run();
  assert.equal(result.reason, 'capped');
  assert.equal(result.completed.length, 1);
  assert.equal(result.completed[0].id, 'big');
  assert.equal(result.budget.usage.tokens, 1000); // clamped to the cap, not 5000
});

test('engine: verify gate fails → reason verify-failed, step not checkpointed', async () => {
  const { engine, checkpoint } = wire({
    caps: { tokens: 1000 },
    model: fakeModel({ steps: 2 }).model,
    verify: (step, result) => step.id !== 'step-1',
  });
  const result = await engine.run();
  assert.equal(result.reason, 'verify-failed');
  assert.equal(result.completed.length, 1);
  assert.equal(result.detail.step, 'step-1');
  const cur = checkpoint.cursor();
  assert.ok(cur.isDone('step-0'));
  assert.ok(!cur.isDone('step-1')); // unverified work never accumulates
});

test('engine: verify gate with { ok, detail } object', async () => {
  const { engine } = wire({
    caps: { tokens: 1000 },
    model: fakeModel({ steps: 1 }).model,
    verify: () => ({ ok: false, detail: 'acceptance command exited 1' }),
  });
  const result = await engine.run();
  assert.equal(result.reason, 'verify-failed');
  assert.equal(result.detail.verify, 'acceptance command exited 1');
});

test('engine: graceful kill drains to the next checkpoint boundary', async () => {
  const model = fakeModel({ steps: 3 }).model;
  let engineRef = null; // the engine that actually runs; set right after wiring
  const wrapped = {
    plan: model.plan,
    step(step, ctx) {
      const out = model.step(step, ctx);
      if (step.id === 'step-0') engineRef.requestKill();
      return out;
    },
  };
  const w = wire({ caps: { tokens: 1000 }, model: wrapped });
  engineRef = w.engine;
  const result = await w.engine.run();
  assert.equal(result.reason, 'killed');
  assert.equal(result.completed.length, 1); // step-0 checkpointed before the kill
  assert.equal(result.detail.atStep, 'step-1');
  assert.equal(result.detail.forced, false);
  assert.equal(result.remainingSteps, 2);
  assert.ok(w.engine.isKillRequested());
});

test('engine: kill from another process is honoured at the next boundary', async () => {
  // The CLI's `runcap kill` runs in a different process and only appends a
  // kill_requested event to the shared ledger. The engine re-reads the ledger
  // at every checkpoint boundary, so the kill lands while a long step is
  // running and is honoured at the next boundary.
  const model = fakeModel({ steps: 3 }).model;
  const w = wire({ caps: { tokens: 1000 }, model });
  const wrapped = {
    plan: model.plan,
    step(step, ctx) {
      const out = model.step(step, ctx);
      if (step.id === 'step-0') {
        // Simulate the other process: append the kill event directly.
        w.ledger.append('kill_requested', { forced: false });
      }
      return out;
    },
  };
  // Re-wire the engine over the wrapped model (the ledger is shared).
  const engine = createEngine({
    budget: w.budget,
    ledger: w.ledger,
    checkpoint: w.checkpoint,
    reserver: w.reserver,
    model: wrapped,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'killed');
  assert.equal(result.completed.length, 1); // step-0 checkpointed, then drained
  assert.equal(result.detail.atStep, 'step-1');
  assert.equal(result.detail.forced, false);
  assert.ok(engine.isKillRequested());
});

test('engine: forced kill abandons the in-flight step mid-run', async () => {
  // A forced kill skips the boundary drain: the long-running step is
  // abandoned — its hold is released, its usage is NOT committed, and the
  // step is not checkpointed.
  const model = fakeModel({ steps: 3 }).model;
  let engineRef = null;
  const wrapped = {
    plan: model.plan,
    step(step, ctx) {
      const out = model.step(step, ctx);
      if (step.id === 'step-1') engineRef.requestKill({ forced: true });
      return out;
    },
  };
  const w = wire({ caps: { tokens: 1000 }, model: wrapped });
  engineRef = w.engine;
  const result = await w.engine.run();
  assert.equal(result.reason, 'killed');
  assert.equal(result.detail.forced, true);
  assert.equal(result.detail.atStep, 'step-1');
  // step-0 checkpointed; step-1 abandoned mid-flight (not checkpointed).
  assert.equal(result.completed.length, 1);
  assert.equal(result.completed[0].id, 'step-0');
  // Only step-0's usage was committed — the abandoned step spent nothing.
  assert.equal(result.budget.usage.tokens, 400);
  assert.ok(w.engine.isForcedKill());
});

test('engine: forced kill from the ledger abandons the in-flight step', async () => {
  const model = fakeModel({ steps: 3 }).model;
  const w = wire({ caps: { tokens: 1000 }, model });
  const wrapped = {
    plan: model.plan,
    step(step, ctx) {
      const out = model.step(step, ctx);
      if (step.id === 'step-1') {
        // Another process forced the kill while this step was running.
        w.ledger.append('kill_forced', { forced: true });
      }
      return out;
    },
  };
  // Re-wire the engine over the wrapped model (the ledger is shared).
  const engine = createEngine({
    budget: w.budget,
    ledger: w.ledger,
    checkpoint: w.checkpoint,
    reserver: w.reserver,
    model: wrapped,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'killed');
  assert.equal(result.detail.forced, true);
  assert.equal(result.completed.length, 1);
  assert.equal(result.budget.usage.tokens, 400);
  assert.ok(engine.isForcedKill());
});

test('engine: a kill consumed by an earlier run does not kill the resume', async () => {
  // Run 1: killed at step-1. Run 2 (resume): the kill event predates the
  // previous run_end, so the resumed run completes the plan.
  const model = fakeModel({ steps: 3 }).model;
  const dir = makeTempDir();
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  const budget = createBudget({ caps: { tokens: 1000 } });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });

  let engineRef = null;
  const wrapped = {
    plan: model.plan,
    step(step, ctx) {
      const out = model.step(step, ctx);
      if (step.id === 'step-0' && engineRef) engineRef.requestKill();
      return out;
    },
  };
  const engine = createEngine({ budget, ledger, checkpoint, reserver, model: wrapped });
  engineRef = engine;
  const first = await engine.run();
  assert.equal(first.reason, 'killed');
  assert.equal(first.completed.length, 1);

  // Resume with a fresh engine over the same ledger: the kill was consumed.
  // The cap is raised so the resumed run can complete the plan (run 1 spent
  // 400 of the 1000-token cap; 3 steps × 400 need 1200 total).
  const budget2 = createBudget({ caps: { tokens: 1200 } });
  const reserver2 = createReserver({ budget: budget2 });
  const checkpoint2 = createCheckpoint({ ledger });
  const engine2 = createEngine({ budget: budget2, ledger, checkpoint: checkpoint2, reserver: reserver2, model });
  const second = await engine2.run();
  assert.equal(second.reason, 'done');
  assert.equal(second.completed.length, 3);
});

test('engine: a kill issued before the run is honoured at the first boundary', async () => {
  // `runcap kill` then `runcap run` in separate processes: the pending kill
  // flag stops the run at the first checkpoint boundary.
  const dir = makeTempDir();
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  ledger.append('kill_requested', { forced: false });
  const budget = createBudget({ caps: { tokens: 1000 } });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });
  const engine = createEngine({
    budget,
    ledger,
    checkpoint,
    reserver,
    model: fakeModel({ steps: 3 }).model,
  });
  const result = await engine.run();
  assert.equal(result.reason, 'killed');
  assert.equal(result.completed.length, 0); // stopped before any step ran
  assert.equal(result.detail.atStep, 'step-0');
});

test('engine: resume skips checkpointed steps and replays tool calls', async () => {
  const dir = makeTempDir();
  const root = makeTempDir();
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  const budget = createBudget({ caps: { tokens: 1100 } });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });

  const fake = fakeModel({ steps: 3, perStep: { tokens: 400 }, writeFiles: true, root });
  const engine = createEngine({ budget, ledger, checkpoint, reserver, model: fake.model });
  const first = await engine.run();
  assert.equal(first.reason, 'capped');
  assert.equal(first.completed.length, 3); // step-2 ran trimmed, then capped
  const filesAfterFirst = fake.toolRuns();

  // Resume with a fresh handle over the same ledger: usage is re-seeded from
  // the ledger, every step is already checkpointed, so nothing re-executes.
  const budget2 = createBudget({ caps: { tokens: 1100 } });
  const reserver2 = createReserver({ budget: budget2 });
  const checkpoint2 = createCheckpoint({ ledger });
  const engine2 = createEngine({ budget: budget2, ledger, checkpoint: checkpoint2, reserver: reserver2, model: fake.model });
  const second = await engine2.run();
  assert.equal(second.reason, 'done');
  assert.equal(second.completed.length, 3);
  assert.ok(second.completed.every((c) => c.resumed));
  // The write tool ran exactly once per (name, args) across both runs.
  assert.equal(fake.toolRuns(), filesAfterFirst);
  assert.equal(second.budget.usage.tokens, 1100);
});

test('engine: workspace diff is attached to the run result', async () => {
  const dir = makeTempDir();
  const root = makeTempDir();
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  const budget = createBudget({ caps: { tokens: 1000 } });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });
  const workspace = createWorkspace({ root });
  const fake = fakeModel({ steps: 1, writeFiles: true, root });
  const engine = createEngine({ budget, ledger, checkpoint, reserver, workspace, model: fake.model });
  const result = await engine.run();
  assert.equal(result.reason, 'done');
  assert.ok(result.diff);
  assert.deepEqual(result.diff.totals.added, 1);
  assert.equal(result.diff.added[0].path, 'step-0.txt');
});

test('engine: ledger records run_start, usage, run_end events', async () => {
  const { engine, ledger } = wire({
    caps: { tokens: 800 },
    model: fakeModel({ steps: 2 }).model,
  });
  await engine.run();
  const { events } = ledger.read();
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'run_start');
  assert.equal(types[types.length - 1], 'run_end');
  assert.ok(types.includes('usage'));
  assert.ok(types.includes('step_done'));
  const end = events[events.length - 1];
  assert.equal(end.data.reason, 'done');
  assert.deepEqual(end.data.completed, ['step-0', 'step-1']);
});

test('engine: validates its inputs', () => {
  assert.throws(() => createEngine({}), /budget is required/);
  assert.throws(
    () => createEngine({ budget: {}, ledger: {}, checkpoint: {}, reserver: {} }),
    /model must expose plan\(\) and step/,
  );
});