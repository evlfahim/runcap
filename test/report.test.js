/**
 * Golden-output tests for the report layer (src/report.js) and the TTY-free
 * `runcap status` / `runcap budget` summaries.
 *
 * The projections are computed from ledger events only (timestamps come from
 * the events themselves), so the rendered text is deterministic: the golden
 * strings below are the stable contract.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  projectRun,
  burnRate,
  usageTotals,
  lastRunWindow,
  windowDurationMs,
  remainingPlanDemand,
  renderBudgetSummary,
  formatDuration,
  CAP_AT_HEADROOM,
} from '../src/report.js';

const here = fileURLToPath(import.meta.url);
const bin = join(here, '..', '..', 'bin', 'runcap.js');

function run(args, cwd) {
  return execFileSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

function runJson(args, cwd) {
  return JSON.parse(run([...args, '--json'], cwd));
}

function withProject(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'runcap-report-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// synthetic event fixtures
// ---------------------------------------------------------------------------

function ev(seq, ts, type, data = {}) {
  return { seq, ts, type, data };
}

/**
 * A run window: run_start at t0, one usage event per step (400 tokens each),
 * run_end at t0 + steps*10ms.
 */
function syntheticRun({ steps = 3, perStep = 400, stepMs = 10, t0 = 0 } = {}) {
  const iso = (ms) => new Date(t0 + ms).toISOString();
  const events = [ev(1, iso(0), 'run_start', {})];
  let seq = 2;
  for (let i = 0; i < steps; i += 1) {
    events.push(ev(seq++, iso((i + 1) * stepMs), 'usage', {
      step: `step-${i}`,
      index: i,
      usage: { tokens: perStep, timeMs: stepMs, files: 0, bytes: 0, toolCalls: 0 },
    }));
    events.push(ev(seq++, iso((i + 1) * stepMs), 'step_done', { step: `step-${i}`, index: i }));
  }
  events.push(ev(seq, iso(steps * stepMs), 'run_end', { reason: 'capped', detail: null }));
  return events;
}

// ---------------------------------------------------------------------------
// pure report functions
// ---------------------------------------------------------------------------

test('usageTotals sums committed usage across usage events', () => {
  const events = syntheticRun({ steps: 3, perStep: 400 });
  const totals = usageTotals(events);
  assert.equal(totals.tokens, 1200);
  assert.equal(totals.timeMs, 30);
  assert.equal(totals.files, 0);
});

test('lastRunWindow isolates the events of the last run', () => {
  const first = syntheticRun({ steps: 2, t0: 0 });
  const second = syntheticRun({ steps: 1, t0: 1000 });
  // Re-sequence the second run so seqs stay monotonic.
  second.forEach((e, i) => { e.seq = first.length + i + 1; });
  const window = lastRunWindow([...first, ...second]);
  // 1 run_start + 1 usage + 1 step_done + 1 run_end = 4 events.
  assert.equal(window.length, 4);
  assert.equal(window[0].type, 'run_start');
  assert.equal(window[window.length - 1].type, 'run_end');
  assert.equal(usageTotals(window).tokens, 400);
});

test('windowDurationMs measures the run window from event timestamps', () => {
  const events = syntheticRun({ steps: 3, stepMs: 10 });
  assert.equal(windowDurationMs(events), 30);
  assert.equal(windowDurationMs([]), null);
  assert.equal(windowDurationMs(null), null);
});

test('burnRate divides committed usage by the window duration', () => {
  const events = syntheticRun({ steps: 3, perStep: 400, stepMs: 10 });
  const burn = burnRate(events);
  assert.equal(burn.durationMs, 30);
  assert.equal(burn.perMs.tokens, 40); // 1200 tokens / 30ms
  assert.equal(burn.perMs.timeMs, 1); // wall clock burns at 1ms/ms
  assert.equal(burn.usage.tokens, 1200);
});

test('projectRun computes overrun, ETA and the binding dimension', () => {
  const events = syntheticRun({ steps: 3, perStep: 400, stepMs: 10 });
  const usage = usageTotals(events);
  const proj = projectRun({
    events,
    caps: { tokens: 1200, timeMs: Infinity },
    usage,
  });
  // Tokens are exactly spent: remaining 0, drain 0ms, no overrun. The ETA
  // is measured from the end of the window: 30ms window + 0ms drain = 30ms.
  assert.equal(proj.perDim.tokens.remaining, 0);
  assert.equal(proj.perDim.tokens.etaMs, 30);
  assert.equal(proj.perDim.tokens.projectedOverrunMs, 0);
  // timeMs is unlimited: no projection.
  assert.equal(proj.perDim.timeMs.etaMs, null);
  assert.equal(proj.perDim.timeMs.projectedOverrunMs, null);
  // The binding dimension is the one that binds first: tokens (ratio 0).
  assert.equal(proj.bindingDimension, 'tokens');
});

test('projectRun projects an overrun when the cap would be exceeded', () => {
  const events = syntheticRun({ steps: 3, perStep: 400, stepMs: 10 });
  const usage = usageTotals(events);
  // Burn is 40 tokens/ms over a 30ms window. Cap 2000 leaves 800 tokens:
  // draining them takes 20ms; with a 10ms observation window the projected
  // overrun is 20 - 10 = 10ms. The ETA is measured from the end of the
  // window: 10ms window + 20ms drain = 30ms from now.
  const proj = projectRun({
    events,
    caps: { tokens: 2000 },
    usage,
    durationMs: 10,
  });
  assert.equal(proj.perDim.tokens.remaining, 800);
  assert.equal(proj.perDim.tokens.etaMs, 30); // 10ms window + 20ms drain
  assert.equal(proj.perDim.tokens.projectedOverrunMs, 10); // 20 - 10
  assert.equal(proj.bindingDimension, 'tokens');
});

test('remainingPlanDemand sums the demand of un-checkpointed steps', () => {
  const events = syntheticRun({ steps: 3, perStep: 400 });
  // step-2 never checkpoints: drop its step_done event.
  const doneIdx = events.findIndex(
    (e) => e.type === 'step_done' && e.data.step === 'step-2',
  );
  events.splice(doneIdx, 1);
  // The plan is recorded *before* the run: step-2 never checkpoints.
  events.unshift(
    ev(0, new Date(-10).toISOString(), 'plan', {
      steps: [
        { id: 'step-0', demand: { tokens: 400 } },
        { id: 'step-1', demand: { tokens: 400 } },
        { id: 'step-2', demand: { tokens: 400, files: 2 } },
      ],
    }),
  );
  const demand = remainingPlanDemand(events);
  // step-0 and step-1 are checkpointed; only step-2 remains.
  assert.equal(demand.tokens, 400);
  assert.equal(demand.files, 2);
  // Without a plan event there is no demand to report.
  assert.equal(remainingPlanDemand(syntheticRun()), null);
});

test('recommendedCapAt never recommends less than what is already spent', () => {
  const events = syntheticRun({ steps: 3, perStep: 400 });
  events.unshift(
    ev(0, new Date(-10).toISOString(), 'plan', {
      steps: [{ id: 'step-0', demand: { tokens: 400 } }],
    }),
  );
  const usage = usageTotals(events);
  const proj = projectRun({
    events,
    caps: { tokens: 1200 },
    usage,
    remainingDemand: remainingPlanDemand(events),
  });
  // spent 1200, remaining demand 0 -> base 1200 -> 1440 >= spent.
  assert.ok(proj.recommendedCapAt.tokens >= usage.tokens);
});

test('formatDuration is stable and locale-free', () => {
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDuration(Infinity), '∞');
  assert.equal(formatDuration(123), '123ms');
  assert.equal(formatDuration(12_300), '12.3s');
  assert.equal(formatDuration(184_000), '3m04s');
  assert.equal(formatDuration(3_720_000), '1h02m');
});

// ---------------------------------------------------------------------------
// golden output: renderBudgetSummary
// ---------------------------------------------------------------------------

test('renderBudgetSummary golden output is byte-stable', () => {
  const events = syntheticRun({ steps: 3, perStep: 400, stepMs: 10 });
  const usage = usageTotals(events);
  const caps = { tokens: 1200, timeMs: Infinity, files: 20, bytes: 500000, toolCalls: 50 };
  const a = renderBudgetSummary({ profile: 'golden', events, caps, usage });
  const b = renderBudgetSummary({ profile: 'golden', events, caps, usage });
  assert.equal(a.text, b.text);
  // Golden contract: the exact rendered summary.
  const golden = [
    'budget profile "golden":',
    '  tokens: spent 1200 / cap 1200 (remaining 0)',
    '    burn 40/ms, projected overrun 0ms, ETA 30ms, recommended --cap-at 1440',
    '  timeMs: spent 30 / cap unlimited (remaining unlimited)',
    '  files: spent 0 / cap 20 (remaining 20)',
    '    recommended --cap-at 24 (not burning)',
    '  bytes: spent 0 / cap 500000 (remaining 500000)',
    '    recommended --cap-at 600000 (not burning)',
    '  toolCalls: spent 0 / cap 50 (remaining 50)',
    '    recommended --cap-at 60 (not burning)',
  ].join('\n');
  assert.equal(a.text, golden);
});

// ---------------------------------------------------------------------------
// CLI golden output: runcap status / runcap budget
// ---------------------------------------------------------------------------

test('runcap budget golden output through the CLI is byte-stable', () =>
  withProject((dir) => {
    run(['init'], dir);
    // Tight cap: 900 tokens, 3 steps x 400 -> the run ends capped.
    const cfg = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    cfg.profiles.default.tokens = 900;
    writeFileSync(join(dir, 'runcap.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    run(['run', '--steps', '3', '--tokens', '400'], dir);
    const first = run(['budget'], dir);
    const second = run(['budget'], dir);
    assert.equal(first, second, 'budget output must be byte-stable across runs');
    // Golden shape: header + one line per dimension + one projection line
    // per capped dimension (only tokens burns here).
    const lines = first.trimEnd().split('\n');
    assert.match(lines[0], /^budget profile "default":$/);
    assert.match(lines[1], /^ {2}tokens: spent 900 \/ cap 900 \(remaining 0\)$/);
    assert.match(lines[2], /^ {4}burn \d+(\.\d+)?\/ms, projected overrun .+, ETA .+, recommended --cap-at \d+$/);
    const projectionLines = lines.filter((l) => /^ {4}burn /.test(l));
    assert.equal(projectionLines.length, 1, 'only the burning dimension gets a projection line');
    assert.equal(lines.length, 1 + 5 + 1, 'header + 5 dimensions + 1 capped projection line');
    // The JSON payload carries the structured projection.
    const j = runJson(['budget'], dir);
    assert.ok(j.projection);
    assert.equal(j.projection.perDim.tokens.remaining, 0);
    assert.ok(j.projection.recommendedCapAt.tokens >= 900);
    assert.equal(j.projection.usage.tokens, 900);
  }));

test('runcap status golden output through the CLI is byte-stable', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '2', '--tokens', '100'], dir);
    const first = run(['status'], dir);
    const second = run(['status'], dir);
    assert.equal(first, second, 'status output must be byte-stable across runs');
    const lines = first.trimEnd().split('\n');
    assert.match(lines[0], /^status: 1 run\(s\), last exit: done, 2 checkpointed step\(s\), kill requested: false$/);
    assert.match(lines[1], /^burn: tokens \d+(\.\d+)?\/ms, timeMs .\/ms, files .\/ms, bytes .\/ms, toolCalls .\/ms$/);
    assert.match(lines[2], /^projection: binding dimension \w+ — overrun .+, ETA .+$/);
    assert.match(lines[3], /^recommended --cap-at: tokens \d+, timeMs \d+, files \d+, bytes \d+, toolCalls \d+$/);
    // The JSON payload carries the projection with the same fields.
    const j = runJson(['status'], dir);
    assert.ok(j.projection);
    assert.ok('burnPerMs' in j.projection);
    assert.ok('perDim' in j.projection);
    assert.ok('recommendedCapAt' in j.projection);
    assert.ok('bindingDimension' in j.projection);
    assert.equal(j.projection.usage.tokens, 200);
  }));

test('status without a run still reports state (no projection lines)', () =>
  withProject((dir) => {
    run(['init'], dir);
    const out = run(['status'], dir);
    assert.match(
      out.trimEnd(),
      /^status: 0 run\(s\), last exit: none, 0 checkpointed step\(s\), kill requested: false$/,
    );
    assert.equal(out.trimEnd().split('\n').length, 1, 'no projection lines before any run');
    const j = runJson(['status'], dir);
    assert.equal(j.projection.durationMs, null);
    assert.equal(j.projection.bindingDimension, null);
  }));