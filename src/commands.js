/**
 * runcap command layer — the DOM-free half of every subcommand.
 *
 * Each command is a pure function of an options object:
 *
 *     const { payload, text } = statusCommand({ dir: '/repo' });
 *
 *   - `payload` is JSON-safe (Infinity encoded as the -1 sentinel by
 *     budget.toJSON()) and is what `runcap <cmd> --json` prints, what a CI
 *     job consumes, and what a VS Code webview renders.
 *   - `text` is the human-readable rendering, TTY-free (no ANSI, no cursor
 *     control, no readline) so it can be dropped into a webview or a log.
 *
 * Nothing here touches `process.stdout`, `process.stderr`, `process.argv`,
 * `readline` or any DOM global: `bin/runcap.js` owns the terminal, the
 * extension owns the webview, and this module owns the work. That is the
 * plugin seam — see docs/plugin-api.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLedger } from './ledger.js';
import {
  loadBudget,
  DIMENSIONS,
} from './budget.js';
import { loadConfig, presetConfig, validateConfig, blastRadius } from './config.js';
import { createReserver } from './reserve.js';
import { createCheckpoint } from './checkpoint.js';
import { createWorkspace, renderDiff } from './workspace.js';
import { createEngine } from './engine.js';
import { createFakeProvider } from './provider.js';
import {
  projectRun,
  usageTotals,
  lastRunWindow,
  windowDurationMs,
  remainingPlanDemand,
  renderBudgetSummary,
  formatDuration,
} from './report.js';

export const DATA_DIR = '.runcap';
export const CONFIG_NAME = 'runcap.json';
export const HANDOFF_NAME = 'HANDOFF.md';

/** The default runcap.json written by `init` when no preset is chosen. */
export const DEFAULT_CONFIG = {
  profile: 'default',
  profiles: {
    default: { tokens: 100000, timeMs: 600000, files: 20, bytes: 500000, toolCalls: 50 },
  },
  pricing: {},
};

const here = fileURLToPath(import.meta.url);

/** The package version, read from package.json (fallback: 0.0.0). */
export function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ---------------------------------------------------------------------------
// shared context helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a command context from a project directory.
 *
 * @param {string} [dir] project directory (default: cwd)
 */
export function ctxFor(dir = '.') {
  const root = resolve(dir);
  return {
    dir: root,
    configPath: join(root, CONFIG_NAME),
    dataDir: join(root, DATA_DIR),
  };
}

export function openLedger(ctx) {
  return createLedger({ dir: ctx.dataDir });
}

export function loadBudgetOr(ctx, opts = {}) {
  return loadBudget({ dir: ctx.dir, profile: opts.profile });
}

/**
 * Load the budget and seed committed usage from the ledger, so `budget`,
 * `status` and `handoff` report the same spend the engine priced against.
 * Mirrors the engine's seedUsageFromLedger: a fresh budget starts at zero
 * usage, and the ledger's usage events are the committed totals.
 */
export function loadBudgetSeeded(ctx, opts = {}) {
  const budget = loadBudgetOr(ctx, opts);
  const ledger = openLedger(ctx);
  const { events } = ledger.read();
  const totals = {};
  for (const dim of DIMENSIONS) totals[dim] = 0;
  for (const ev of events) {
    if (ev.type !== 'usage') continue;
    for (const dim of DIMENSIONS) totals[dim] += ev.data.usage?.[dim] ?? 0;
  }
  if (DIMENSIONS.some((d) => totals[d] > 0)) {
    budget.spend(totals);
  }
  return budget;
}

function lastWorkspaceBefore(ledger) {
  const { events } = ledger.read();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'workspace_before') return events[i].data;
  }
  return null;
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

/**
 * Scaffold runcap.json.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]     project directory (default: cwd)
 * @param {string} [opts.preset]  cheap | strict | unlimited (default config)
 * @param {boolean} [opts.force]  overwrite an existing runcap.json
 * @returns {{ payload: object, text: string }}
 */
export function initCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  if (existsSync(ctx.configPath) && !opts.force) {
    throw new Error(`${CONFIG_NAME} already exists in ${ctx.dir} (use --force to overwrite)`);
  }
  let config;
  if (opts.preset !== undefined) {
    config = presetConfig({ preset: opts.preset });
  } else {
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
  // Validate before writing: a preset (or a hand-edited default) that does
  // not satisfy the schema fails with a readable message instead of landing
  // a broken file on disk.
  validateConfig(config, CONFIG_NAME);
  writeFileSync(ctx.configPath, `${JSON.stringify(config, null, 2)}\n`);
  return {
    payload: { ok: true, path: ctx.configPath, preset: opts.preset ?? null, config },
    text:
      `wrote ${ctx.configPath} (profile "${config.profile}"` +
      (opts.preset !== undefined ? `, preset "${opts.preset}"` : '') +
      ')',
  };
}

// ---------------------------------------------------------------------------
// run / resume
// ---------------------------------------------------------------------------

function buildRun(ctx, opts) {
  const budget = loadBudgetOr(ctx, opts);
  const ledger = openLedger(ctx);
  const checkpoint = createCheckpoint({ ledger });
  const reserver = createReserver({ budget });
  // Blast radius comes from the active runcap.json profile (allow/deny globs,
  // maxFiles, maxBytesPerFile); unlimited keys become Infinity.
  const br = blastRadius(budget.blastRadius);
  const workspace = createWorkspace({ root: ctx.dir, ...br });
  const model =
    opts.model ??
    createFakeProvider({
      steps: opts.steps ?? 3,
      perStep: { tokens: opts.tokens ?? 400 },
      writeFiles: Boolean(opts.writeFiles),
      root: ctx.dir,
    });
  const engine = createEngine({ budget, ledger, checkpoint, reserver, workspace, model });
  return { budget, ledger, checkpoint, reserver, workspace, engine, model };
}

/**
 * Run (or resume) a capped run. Resume is the same loop: checkpointed steps
 * are skipped and recorded tool calls are replayed instead of re-executed.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]        project directory (default: cwd)
 * @param {string} [opts.profile]    budget profile from runcap.json
 * @param {number} [opts.steps]      fake provider: number of steps (default 3)
 * @param {number} [opts.tokens]     fake provider: tokens per step (default 400)
 * @param {boolean} [opts.writeFiles] fake provider: write one file per step
 * @param {object} [opts.model]      provider handle ({ plan, step })
 * @param {Function} [opts.verify]   per-step acceptance gate
 * @returns {{ payload: object, text: string }}
 */
export async function runCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const { ledger, workspace, engine, model } = buildRun(ctx, opts);
  // Record the pre-run workspace snapshot so `runcap diff` and `handoff` can
  // render the diff of everything the run touched.
  ledger.append('workspace_before', workspace.snapshot());
  // Record the plan so `runcap handoff` can report completed vs remaining
  // work without re-running the model. The plan is recorded once per ledger:
  // a resume replays the same recorded plan instead of appending a second
  // one, so the handoff's completed-vs-remaining view stays stable.
  const existing = ledger.read().events.find((e) => e.type === 'plan');
  const plan = await model.plan();
  const steps = Array.isArray(plan) ? plan : [];
  if (!existing) {
    ledger.append('plan', { steps: steps.map((s) => ({ id: s.id, demand: s.demand ?? {} })) });
  }
  // A pending kill flag (set by `runcap kill` before the run) is honoured by
  // the engine itself: it re-reads the ledger at every checkpoint boundary.
  const result = await engine.run();
  return {
    payload: { ok: true, ...result },
    text: `run finished: ${result.reason} (${result.completed.length} step(s) completed)`,
  };
}

// ---------------------------------------------------------------------------
// kill
// ---------------------------------------------------------------------------

/**
 * Request a kill. The engine drains to the next checkpoint boundary (or, with
 * `forced`, abandons the in-flight step) and exits with reason `killed`.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]    project directory (default: cwd)
 * @param {boolean} [opts.force] forced kill: abandon the in-flight step
 * @returns {{ payload: object, text: string }}
 */
export function killCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const ledger = openLedger(ctx);
  const forced = Boolean(opts.force);
  ledger.append(forced ? 'kill_forced' : 'kill_requested', { forced });
  return {
    payload: { ok: true, killRequested: true, forced },
    text: forced
      ? 'forced kill — the in-flight step is abandoned at the next hold boundary'
      : 'kill requested — the engine drains to the next checkpoint boundary',
  };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/**
 * Run state: exit reason, completed steps, usage totals, and the burn-rate
 * projection (burn rate, projected overrun, ETA, binding dimension and the
 * recommended `--cap-at` for a resume).
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]     project directory (default: cwd)
 * @param {string} [opts.profile] budget profile from runcap.json
 * @returns {{ payload: object, text: string }}
 */
export function statusCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const ledger = openLedger(ctx);
  const { events, lastSeq } = ledger.read();
  const runEnds = events.filter((e) => e.type === 'run_end');
  const lastRunEnd = runEnds.length ? runEnds[runEnds.length - 1] : null;
  const completedSteps = events
    .filter((e) => e.type === 'step_done')
    .map((e) => ({ step: e.data.step, index: e.data.index, seq: e.seq }));
  const killRequested = events.some((e) => e.type === 'kill_requested');
  const killForced = events.some((e) => e.type === 'kill_forced');
  // A forced kill is also a kill request.
  const anyKill = killRequested || killForced;

  // Burn-rate projection over the last run window. The budget is seeded from
  // the ledger's committed usage so the `budget` block in the payload agrees
  // with the projection.
  let budget = null;
  try {
    budget = loadBudgetSeeded(ctx, opts);
  } catch {
    budget = null; // no runcap.json yet — status still works
  }
  const usage = usageTotals(events);
  const window = lastRunWindow(events);
  const durationMs = windowDurationMs(window);
  const caps = budget ? budget.caps : Object.fromEntries(DIMENSIONS.map((d) => [d, Infinity]));
  const remainingDemand = remainingPlanDemand(events);
  const projection = projectRun({ events, caps, usage, durationMs, remainingDemand });

  const payload = {
    ok: true,
    lastSeq,
    runs: runEnds.length,
    lastExitReason: lastRunEnd ? lastRunEnd.data.reason : null,
    lastRunDetail: lastRunEnd ? lastRunEnd.data.detail : null,
    completedSteps,
    killRequested: anyKill,
    killForced,
    usage,
    budget: budget ? budget.toJSON() : null,
    projection,
  };

  const lines = [
    `status: ${payload.runs} run(s), last exit: ${payload.lastExitReason ?? 'none'}, ` +
      `${completedSteps.length} checkpointed step(s), kill requested: ${anyKill}` +
      (killForced ? ' (forced)' : ''),
  ];
  if (projection.durationMs !== null && projection.durationMs > 0) {
    lines.push(
      `burn: ${DIMENSIONS.map((d) => `${d} ${projection.burnPerMs[d]}/ms`).join(', ')}`,
    );
    if (projection.bindingDimension) {
      const d = projection.perDim[projection.bindingDimension];
      lines.push(
        `projection: binding dimension ${projection.bindingDimension} — ` +
          `overrun ${formatDuration(d.projectedOverrunMs)}, ETA ${formatDuration(d.etaMs)}`,
      );
    }
    lines.push(
      `recommended --cap-at: ${DIMENSIONS.map((d) => `${d} ${projection.recommendedCapAt[d] ?? 'unlimited'}`).join(', ')}`,
    );
  }
  return { payload, text: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// budget
// ---------------------------------------------------------------------------

/**
 * Caps / usage / remaining per budget dimension, plus the projection lines
 * (burn rate, overrun, ETA, recommended `--cap-at`).
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]     project directory (default: cwd)
 * @param {string} [opts.profile] budget profile from runcap.json
 * @returns {{ payload: object, text: string }}
 */
export function budgetCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const budget = loadBudgetSeeded(ctx, opts);
  const ledger = openLedger(ctx);
  const { events } = ledger.read();
  const usage = usageTotals(events);
  const window = lastRunWindow(events);
  const durationMs = windowDurationMs(window);
  const remainingDemand = remainingPlanDemand(events);
  const { text, projection } = renderBudgetSummary({
    profile: budget.profile,
    events,
    caps: budget.caps,
    usage,
    durationMs,
    remainingDemand,
  });
  return { payload: { ok: true, budget: budget.toJSON(), projection }, text };
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

/**
 * The diff of everything the run touched, rendered against the most recent
 * `workspace_before` snapshot.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]     project directory (default: cwd)
 * @param {string} [opts.profile] budget profile from runcap.json
 * @returns {{ payload: object, text: string }}
 */
export function diffCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const ledger = openLedger(ctx);
  const before = lastWorkspaceBefore(ledger);
  if (!before) {
    throw new Error('no workspace_before snapshot in the ledger — run `runcap run` first');
  }
  const budget = loadBudgetOr(ctx, opts);
  const workspace = createWorkspace({ root: ctx.dir, ...blastRadius(budget.blastRadius) });
  const d = workspace.diff(before);
  return { payload: { ok: true, diff: d, text: renderDiff(d) }, text: renderDiff(d) };
}

// ---------------------------------------------------------------------------
// replay
// ---------------------------------------------------------------------------

/**
 * List recorded tool calls (idempotency-keyed; replayed instead of
 * re-executed on resume).
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] project directory (default: cwd)
 * @returns {{ payload: object, text: string }}
 */
export function replayCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const ledger = openLedger(ctx);
  const { events } = ledger.read();
  const toolCalls = events
    .filter((e) => e.type === 'tool_call')
    .map((e) => ({
      seq: e.seq,
      key: e.data.key,
      name: e.data.name,
      args: e.data.args,
      result: e.data.result,
    }));
  return {
    payload: { ok: true, toolCalls },
    text:
      `replay: ${toolCalls.length} recorded tool call(s)` +
      (toolCalls.length ? ` (${toolCalls.map((t) => t.name).join(', ')})` : ''),
  };
}

// ---------------------------------------------------------------------------
// handoff
// ---------------------------------------------------------------------------

/**
 * Write HANDOFF.md: diff stat, per-file summary, budget spent vs capped,
 * completed vs remaining work, and open questions. Idempotent — re-running
 * it rewrites the same file from the ledger.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]     project directory (default: cwd)
 * @param {string} [opts.profile] budget profile from runcap.json
 * @returns {{ payload: object, text: string }}
 */
export function handoffCommand(opts = {}) {
  const ctx = ctxFor(opts.dir);
  const ledger = openLedger(ctx);
  const { events } = ledger.read();
  const runEnds = events.filter((e) => e.type === 'run_end');
  const lastRunEnd = runEnds.length ? runEnds[runEnds.length - 1] : null;
  const completed = events
    .filter((e) => e.type === 'step_done')
    .map((e) => e.data.step);
  const usage = usageTotals(events);

  // The plan (recorded by `runcap run`) drives completed vs remaining work.
  const planEvents = events.filter((e) => e.type === 'plan');
  const lastPlan = planEvents.length ? planEvents[planEvents.length - 1].data : null;
  const plannedSteps = lastPlan ? lastPlan.steps.map((s) => s.id) : [];
  const doneSet = new Set(completed);
  // Remaining = planned steps not checkpointed, plus the step the last run
  // stopped on when its detail names one (a trimmed/capped step is
  // checkpointed but only partially executed, so it still needs a re-run).
  const stopStep = lastRunEnd?.data?.detail?.step ?? null;
  const remainingSteps = plannedSteps.filter(
    (id) => !doneSet.has(id) || id === stopStep,
  );

  // The active profile's blast radius, so the handoff can report the caps
  // the run was held to (null when no runcap.json exists).
  let blast = null;
  try {
    const cfg = loadConfig({ dir: ctx.dir });
    const profileName = opts.profile ?? cfg.profile ?? 'default';
    blast = blastRadius(cfg.profiles[profileName]);
  } catch {
    blast = null;
  }

  let budget = null;
  try {
    budget = loadBudgetOr(ctx, opts).toJSON();
  } catch {
    budget = null;
  }

  const before = lastWorkspaceBefore(ledger);
  let workspace = null;
  try {
    const b = loadBudgetOr(ctx, opts);
    workspace = createWorkspace({
      root: ctx.dir,
      ignore: [HANDOFF_NAME],
      ...blastRadius(b.blastRadius),
    });
  } catch {
    workspace = createWorkspace({ root: ctx.dir, ignore: [HANDOFF_NAME] });
  }
  // The handoff reports the diff of everything the *whole* run touched: the
  // first run's workspace_before snapshot, not the most recent one (a resume
  // re-snapshots at its start, which would hide the files the first run
  // wrote). Fall back to the last snapshot when no first-run snapshot exists.
  const firstBefore = (() => {
    for (const ev of events) {
      if (ev.type === 'workspace_before') return ev.data;
    }
    return before;
  })();
  const diff = firstBefore ? workspace.diff(firstBefore) : null;

  const lines = [];
  lines.push('# HANDOFF');
  lines.push('');
  lines.push(`Generated by runcap v${readVersion()}.`);
  lines.push('');
  lines.push('## Exit');
  lines.push('');
  lines.push(`- exit reason: ${lastRunEnd ? lastRunEnd.data.reason : 'none (no run recorded)'}`);
  if (lastRunEnd?.data?.detail) {
    lines.push(`- detail: ${JSON.stringify(lastRunEnd.data.detail)}`);
  }
  lines.push('');
  lines.push('## Work');
  lines.push('');
  lines.push('### Completed');
  lines.push('');
  if (completed.length) {
    for (const id of completed) lines.push(`- [x] ${id}`);
  } else {
    lines.push('- (none)');
  }
  lines.push('');
  lines.push('### Remaining');
  lines.push('');
  if (plannedSteps.length) {
    if (remainingSteps.length) {
      for (const id of remainingSteps) lines.push(`- [ ] ${id}`);
    } else {
      lines.push('- (none — every planned step completed)');
    }
  } else {
    lines.push('- (no plan recorded — run `runcap run` first)');
  }
  lines.push('');
  lines.push('## Budget (spent vs capped)');
  lines.push('');
  if (budget) {
    lines.push('| dimension | spent | cap | remaining |');
    lines.push('|---|---|---|---|');
    for (const dim of DIMENSIONS) {
      const cap = budget.caps[dim] === -1 ? 'unlimited' : budget.caps[dim];
      const rem = budget.remaining[dim] === -1 ? 'unlimited' : budget.remaining[dim];
      lines.push(`| ${dim} | ${usage[dim]} | ${cap} | ${rem} |`);
    }
  } else {
    lines.push(`(no ${CONFIG_NAME} found — usage only)`);
    for (const dim of DIMENSIONS) lines.push(`- ${dim}: ${usage[dim]}`);
  }
  if (blast) {
    const fmt = (v) => (v === Infinity ? 'unlimited' : v);
    lines.push('');
    lines.push(`Blast radius: allow ${blast.allow.length ? blast.allow.join(', ') : '(none)'}, ` +
      `deny ${blast.deny.length ? blast.deny.join(', ') : '(none)'}, ` +
      `maxFiles ${fmt(blast.maxFiles)}, maxBytesPerFile ${fmt(blast.maxBytesPerFile)}.`);
  }
  lines.push('');
  lines.push('## Diff stat');
  lines.push('');
  if (diff) {
    const t = diff.totals;
    lines.push(
      `${t.files} file${t.files === 1 ? '' : 's'} changed` +
      ` (${t.added} added, ${t.modified} modified, ${t.deleted} deleted),` +
      ` +${t.bytesAdded} / -${t.bytesDeleted} bytes (net ${t.netBytes >= 0 ? '+' : ''}${t.netBytes})`,
    );
  } else {
    lines.push('(no workspace snapshot recorded)');
  }
  lines.push('');
  lines.push('## Per-file summary');
  lines.push('');
  if (diff && diff.touched.length) {
    lines.push('| file | status | bytes |');
    lines.push('|---|---|---|');
    for (const f of diff.added) lines.push(`| ${f.path} | added | +${f.bytes} |`);
    for (const f of diff.modified) {
      const sign = f.deltaBytes >= 0 ? '+' : '';
      lines.push(`| ${f.path} | modified | ${sign}${f.deltaBytes} (${f.beforeBytes} -> ${f.afterBytes}) |`);
    }
    for (const f of diff.deleted) lines.push(`| ${f.path} | deleted | -${f.bytes} |`);
  } else {
    lines.push('(nothing touched)');
  }
  lines.push('');
  lines.push('## Open questions');
  lines.push('');
  const questions = [];
  if (lastRunEnd && lastRunEnd.data.reason === 'capped') {
    questions.push('the run ended capped — raise the cap or trim the plan before resuming');
  }
  if (lastRunEnd && lastRunEnd.data.reason === 'killed') {
    questions.push('the run was killed mid-plan — resume to finish the remaining steps');
  }
  if (lastRunEnd && lastRunEnd.data.reason === 'refused') {
    questions.push('a step was refused at preflight — check the budget profile in runcap.json');
  }
  if (lastRunEnd && lastRunEnd.data.reason === 'verify-failed') {
    questions.push('a step failed its verify gate — fix the acceptance criteria and resume');
  }
  if (remainingSteps.length) {
    questions.push(`${remainingSteps.length} planned step(s) did not run: ${remainingSteps.join(', ')}`);
  }
  if (questions.length) {
    for (const q of questions) lines.push(`- ${q}`);
  } else {
    lines.push('- (none recorded)');
  }
  lines.push('');

  const content = lines.join('\n');
  const path = join(ctx.dir, HANDOFF_NAME);
  writeFileSync(path, content);
  return {
    payload: {
      ok: true,
      path,
      bytes: Buffer.byteLength(content),
      exitReason: lastRunEnd?.data?.reason ?? null,
      completed,
      remaining: remainingSteps,
      blastRadius: blast,
      diffStat: diff ? diff.totals : null,
    },
    text: `wrote ${path} (${Buffer.byteLength(content)} bytes)`,
  };
}

// ---------------------------------------------------------------------------
// command table
// ---------------------------------------------------------------------------

/**
 * Every command, keyed by its CLI name. `resume` is `run` — the engine
 * replays checkpoints, so resume and run are the same loop.
 *
 * `run`/`resume` are async (a model may talk to a remote provider); every
 * other command is synchronous.
 */
export const COMMANDS = {
  init: initCommand,
  run: runCommand,
  resume: runCommand,
  kill: killCommand,
  handoff: handoffCommand,
  diff: diffCommand,
  status: statusCommand,
  budget: budgetCommand,
  replay: replayCommand,
};

/** Commands that return a promise (the run loop). */
export const ASYNC_COMMANDS = Object.freeze(['run', 'resume']);

/** The frozen list of command names (the extension's command palette). */
export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));