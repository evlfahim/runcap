#!/usr/bin/env node
/**
 * runcap CLI entry point.
 *
 * Subcommands:
 *   init     scaffold runcap.json in the project directory
 *   run      run a capped run (offline fake provider by default)
 *   resume   continue a killed/capped run from its checkpoint cursor
 *   kill     request a graceful kill (drains at the next checkpoint boundary)
 *   handoff  write HANDOFF.md (diff stat, budget spent vs capped, open work)
 *   diff     render the diff of everything the run touched
 *   status   run state: exit reason, completed steps, usage totals
 *   budget   caps / usage / remaining per dimension
 *   replay   list recorded tool calls (idempotency-keyed, replayed on resume)
 *
 * Global flags:
 *   --json          machine-readable output on every command
 *   --dir, -C <d>   project directory (default: cwd)
 *   --profile <p>   budget profile from runcap.json
 *   --steps <n>     fake provider: number of steps (default 3)
 *   --tokens <n>    fake provider: tokens demanded per step (default 400)
 *   --write-files   fake provider: write one file per step through a tool
 *   --force         init: overwrite an existing runcap.json
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLedger,
  loadBudget,
  createReserver,
  createCheckpoint,
  createWorkspace,
  renderDiff,
  createEngine,
  createFakeProvider,
  projectRun,
  usageTotals,
  lastRunWindow,
  windowDurationMs,
  remainingPlanDemand,
  renderBudgetSummary,
  formatDuration,
  DIMENSIONS,
  presetConfig,
  validateConfig,
  loadConfig,
  blastRadius,
  PRESET_NAMES,
} from '../src/api.js';

const here = fileURLToPath(import.meta.url);
const DATA_DIR = '.runcap';
const CONFIG_NAME = 'runcap.json';
const HANDOFF_NAME = 'HANDOFF.md';

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const USAGE = `runcap v${readVersion()} — local-first agent run cap

Usage: runcap <command> [options]

Commands:
  init                 scaffold runcap.json in the project directory
  run                  run a capped run (offline fake provider)
  resume               resume a killed/capped run from its checkpoint
  kill                 request a graceful kill (drains at the next checkpoint boundary)
                     kill --force  abandon the in-flight step instead
  handoff              write HANDOFF.md with diff, budget and open work
  diff                 render the diff of everything the run touched
  status               run state: exit reason, completed steps, usage
  budget               caps / usage / remaining per budget dimension
  replay               list recorded tool calls (idempotency-keyed)

Global flags:
  --json               machine-readable output
  --dir, -C <dir>      project directory (default: cwd)
  --profile <name>     budget profile from runcap.json
  --preset <name>      init: preset to scaffold (cheap | strict | unlimited)
  --steps <n>          fake provider: number of steps (default 3)
  --tokens <n>         fake provider: tokens per step (default 400)
  --write-files        fake provider: write one file per step
  --force              init: overwrite an existing runcap.json
                     kill: forced kill (abandon the in-flight step)

Other:
  --version, -v        print the runcap version and exit
  --help, -h           print this help and exit
`;

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--write-files') flags.writeFiles = true;
    else if (a === '--dir' || a === '-C') flags.dir = argv[++i];
    else if (a === '--profile') flags.profile = argv[++i];
    else if (a === '--preset') flags.preset = argv[++i];
    else if (a === '--steps') flags.steps = Number(argv[++i]);
    else if (a === '--tokens') flags.tokens = Number(argv[++i]);
    else positional.push(a);
  }
  return { command: positional[0] ?? null, rest: positional.slice(1), flags };
}

function requireNumber(flags, name) {
  const v = flags[name];
  if (v === undefined) return undefined;
  if (!Number.isFinite(v) || v < 0) {
    throw new Error(`--${name} must be a non-negative number, got ${JSON.stringify(v)}`);
  }
  return v;
}

// ---------------------------------------------------------------------------
// shared context helpers
// ---------------------------------------------------------------------------

function ctxFor(flags) {
  const dir = resolve(flags.dir ?? '.');
  return {
    dir,
    configPath: join(dir, CONFIG_NAME),
    dataDir: join(dir, DATA_DIR),
    json: Boolean(flags.json),
  };
}

function openLedger(ctx) {
  return createLedger({ dir: ctx.dataDir });
}

function loadBudgetOr(ctx, flags) {
  return loadBudget({ dir: ctx.dir, profile: flags.profile });
}

/**
 * Load the budget and seed committed usage from the ledger, so `budget`,
 * `status` and `handoff` report the same spend the engine priced against.
 * Mirrors the engine's seedUsageFromLedger: a fresh budget starts at zero
 * usage, and the ledger's usage events are the committed totals.
 */
function loadBudgetSeeded(ctx, flags) {
  const budget = loadBudgetOr(ctx, flags);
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

function emit(ctx, payload, text) {
  if (ctx.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

function fail(message) {
  process.stderr.write(`runcap: ${message}\n`);
  return 1;
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  profile: 'default',
  profiles: {
    default: { tokens: 100000, timeMs: 600000, files: 20, bytes: 500000, toolCalls: 50 },
  },
  pricing: {},
};

function cmdInit(ctx, flags) {
  if (existsSync(ctx.configPath) && !flags.force) {
    throw new Error(`${CONFIG_NAME} already exists in ${ctx.dir} (use --force to overwrite)`);
  }
  let config;
  if (flags.preset !== undefined) {
    config = presetConfig({ preset: flags.preset });
  } else {
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
  // Validate before writing: a preset (or a hand-edited default) that does
  // not satisfy the schema fails with a readable message instead of landing
  // a broken file on disk.
  validateConfig(config, CONFIG_NAME);
  writeFileSync(ctx.configPath, `${JSON.stringify(config, null, 2)}\n`);
  emit(
    ctx,
    { ok: true, path: ctx.configPath, preset: flags.preset ?? null, config },
    `wrote ${ctx.configPath} (profile "${config.profile}"` +
      (flags.preset !== undefined ? `, preset "${flags.preset}"` : '') +
      ')',
  );
  return 0;
}

// ---------------------------------------------------------------------------
// run / resume
// ---------------------------------------------------------------------------

function buildRun(ctx, flags) {
  const budget = loadBudgetOr(ctx, flags);
  const ledger = openLedger(ctx);
  const checkpoint = createCheckpoint({ ledger });
  const reserver = createReserver({ budget });
  // Blast radius comes from the active runcap.json profile (allow/deny globs,
  // maxFiles, maxBytesPerFile); unlimited keys become Infinity.
  const br = blastRadius(budget.blastRadius);
  const workspace = createWorkspace({ root: ctx.dir, ...br });
  const model = createFakeProvider({
    steps: flags.steps ?? 3,
    perStep: { tokens: flags.tokens ?? 400 },
    writeFiles: Boolean(flags.writeFiles),
    root: ctx.dir,
  });
  const engine = createEngine({ budget, ledger, checkpoint, reserver, workspace, model });
  return { budget, ledger, checkpoint, reserver, workspace, engine, model };
}

async function cmdRun(ctx, flags) {
  const { ledger, workspace, engine, model } = buildRun(ctx, flags);
  // Record the pre-run workspace snapshot so `runcap diff` and `handoff` can
  // render the diff of everything the run touched.
  ledger.append('workspace_before', workspace.snapshot());
  // Record the plan so `runcap handoff` can report completed vs remaining
  // work without re-running the model. The plan is recorded once per ledger:
  // a resume replays the same recorded plan instead of appending a second
  // one, so the handoff's completed-vs-remaining view stays stable.
  const existing = ledger.read().events.find((e) => e.type === 'plan');
  const plan = await model.plan();
  if (!existing) {
    ledger.append('plan', { steps: plan.map((s) => ({ id: s.id, demand: s.demand ?? {} })) });
  }
  // A pending kill flag (set by `runcap kill` before the run) is honoured by
  // the engine itself: it re-reads the ledger at every checkpoint boundary.
  const result = await engine.run();
  emit(
    ctx,
    { ok: true, ...result },
    `run finished: ${result.reason} (${result.completed.length} step(s) completed)`,
  );
  return 0;
}

async function cmdResume(ctx, flags) {
  // Resume is the same engine loop: checkpointed steps are skipped and
  // recorded tool calls are replayed instead of re-executed.
  return cmdRun(ctx, flags);
}

// ---------------------------------------------------------------------------
// kill
// ---------------------------------------------------------------------------

function cmdKill(ctx, flags) {
  const ledger = openLedger(ctx);
  const forced = Boolean(flags.force);
  ledger.append(forced ? 'kill_forced' : 'kill_requested', { forced });
  emit(
    ctx,
    { ok: true, killRequested: true, forced },
    forced
      ? 'forced kill — the in-flight step is abandoned at the next hold boundary'
      : 'kill requested — the engine drains to the next checkpoint boundary',
  );
  return 0;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

function cmdStatus(ctx, flags) {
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

  // Burn-rate projection over the last run window: burn rate per dimension,
  // projected overrun, ETA and the recommended --cap-at for a resume.
  // The budget is seeded from the ledger's committed usage so the `budget`
  // block in the payload agrees with the projection.
  let budget = null;
  try {
    budget = loadBudgetSeeded(ctx, flags);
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
  emit(ctx, payload, lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------------------
// budget
// ---------------------------------------------------------------------------

function cmdBudget(ctx, flags) {
  const budget = loadBudgetSeeded(ctx, flags);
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
  emit(ctx, { ok: true, budget: budget.toJSON(), projection }, text);
  return 0;
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

function lastWorkspaceBefore(ledger) {
  const { events } = ledger.read();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'workspace_before') return events[i].data;
  }
  return null;
}

function cmdDiff(ctx, flags) {
  const ledger = openLedger(ctx);
  const before = lastWorkspaceBefore(ledger);
  if (!before) {
    throw new Error('no workspace_before snapshot in the ledger — run `runcap run` first');
  }
  const budget = loadBudgetOr(ctx, flags);
  const workspace = createWorkspace({ root: ctx.dir, ...blastRadius(budget.blastRadius) });
  const d = workspace.diff(before);
  emit(ctx, { ok: true, diff: d, text: renderDiff(d) }, renderDiff(d));
  return 0;
}

// ---------------------------------------------------------------------------
// replay
// ---------------------------------------------------------------------------

function cmdReplay(ctx) {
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
  emit(
    ctx,
    { ok: true, toolCalls },
    `replay: ${toolCalls.length} recorded tool call(s)` +
      (toolCalls.length ? ` (${toolCalls.map((t) => t.name).join(', ')})` : ''),
  );
  return 0;
}

// ---------------------------------------------------------------------------
// handoff
// ---------------------------------------------------------------------------

function cmdHandoff(ctx, flags) {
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
    const profileName = flags.profile ?? cfg.profile ?? 'default';
    blast = blastRadius(cfg.profiles[profileName]);
  } catch {
    blast = null;
  }

  let budget = null;
  try {
    budget = loadBudgetOr(ctx, flags).toJSON();
  } catch {
    budget = null;
  }

  const before = lastWorkspaceBefore(ledger);
  let workspace = null;
  try {
    const budget = loadBudgetOr(ctx, flags);
    workspace = createWorkspace({
      root: ctx.dir,
      ignore: [HANDOFF_NAME],
      ...blastRadius(budget.blastRadius),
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
  emit(
    ctx,
    {
      ok: true,
      path,
      bytes: Buffer.byteLength(content),
      exitReason: lastRunEnd?.data?.reason ?? null,
      completed,
      remaining: remainingSteps,
      blastRadius: blast,
      diffStat: diff ? diff.totals : null,
    },
    `wrote ${path} (${Buffer.byteLength(content)} bytes)`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

const COMMANDS = {
  init: cmdInit,
  run: cmdRun,
  resume: cmdResume,
  kill: cmdKill,
  handoff: cmdHandoff,
  diff: cmdDiff,
  status: cmdStatus,
  budget: cmdBudget,
  replay: cmdReplay,
};

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }
  const flag = argv[0];
  if (flag === '--version' || flag === '-v') {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (flag === '--help' || flag === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  const { command, flags } = parseArgs(argv);
  if (!command) {
    process.stdout.write(USAGE);
    return 0;
  }
  const handler = COMMANDS[command];
  if (!handler) {
    process.stderr.write(`runcap: unknown command "${command}" (try --help)\n`);
    return 2;
  }

  try {
    requireNumber(flags, 'steps');
    requireNumber(flags, 'tokens');
    const ctx = ctxFor(flags);
    return await handler(ctx, flags);
  } catch (err) {
    return fail(err.message);
  }
}

// Run as CLI only when invoked directly (not when imported by tests).
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}