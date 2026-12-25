/**
 * runcap engine: the plan → step → verify → checkpoint loop.
 *
 * The engine drives a model through a planned list of steps, pricing every
 * step against the remaining budget *before* it spends anything:
 *
 *   1. plan      — model.plan() returns the ordered step list.
 *   2. preflight — each step's demand is priced against remaining headroom:
 *                  admit | trim | refuse (src/budget.js).
 *   3. hold      — the (possibly trimmed) demand is reserved two-phase
 *                  (src/reserve.js) so concurrent runs cannot oversell.
 *   4. step      — model.step(step, ctx) executes; ctx.runTool(name, args)
 *                  goes through the checkpoint store, so a tool runs exactly
 *                  once per (name, args) even across kills and resumes.
 *   5. commit    — the hold settles into real spend (clamped to the held
 *                  demand; wall-clock time is measured by the engine).
 *   6. verify    — an optional acceptance gate: a step only checkpoints as
 *                  done if verify(step, result) passes, so unverified work
 *                  never accumulates.
 *   7. checkpoint— step_done is appended to the ledger (src/checkpoint.js).
 *
 * The run ends with a structured exit reason (EXIT_REASONS):
 *   - 'done'          every step completed and verified
 *   - 'capped'        the budget ran out mid-run (a hold was refused, or a
 *                     dimension hit zero with steps remaining) — the hard
 *                     stop at a cap boundary
 *   - 'killed'        requestKill() was called; the engine drains to the
 *                     next checkpoint boundary and exits
 *   - 'refused'       preflight refused a step (e.g. over budget with
 *                     trimming disabled)
 *   - 'verify-failed' a step's acceptance gate failed; the step is NOT
 *                     checkpointed
 *
 * Resume: steps already checkpointed in the ledger are skipped, and recorded
 * tool calls are replayed instead of re-executed. Usage committed in earlier
 * runs is re-seeded into the budget automatically when the budget starts at
 * zero usage.
 */
import { preflight, fromJSON, jsonSafeUsage, DIMENSIONS } from './budget.js';

export const EXIT_REASONS = ['done', 'capped', 'killed', 'refused', 'verify-failed'];

function zeroUsage() {
  return { tokens: 0, timeMs: 0, files: 0, bytes: 0, toolCalls: 0 };
}

function isZeroUsage(u) {
  return DIMENSIONS.every((d) => (u[d] ?? 0) === 0);
}

/**
 * Create an engine handle.
 *
 * @param {object} opts
 * @param {object} opts.budget      budget handle (createBudget/loadBudget)
 * @param {object} opts.ledger      ledger handle (createLedger)
 * @param {object} opts.checkpoint  checkpoint handle (createCheckpoint)
 * @param {object} opts.reserver    reserver handle (createReserver)
 * @param {object} [opts.workspace] workspace handle (createWorkspace); when
 *                                  given, the run result carries a diff
 * @param {object} opts.model       { plan() -> Step[] | Promise<Step[]>, step(step, ctx) -> { result, usage } | Promise<...> }
 * @param {object} [opts.verify]    (step, result) -> boolean | { ok, detail } (sync or async)
 * @param {() => number} [opts.now] clock injection for tests (default Date.now)
 */
export function createEngine({
  budget,
  ledger,
  checkpoint,
  reserver,
  workspace = null,
  model,
  verify = null,
  now = () => Date.now(),
} = {}) {
  for (const [name, h] of [
    ['budget', budget],
    ['ledger', ledger],
    ['checkpoint', checkpoint],
    ['reserver', reserver],
  ]) {
    if (!h) throw new Error(`engine: ${name} is required`);
  }
  if (!model || typeof model.plan !== 'function' || typeof model.step !== 'function') {
    throw new Error('engine: model must expose plan() and step(step, ctx)');
  }

  let killRequested = false;
  let forcedKill = false;

  /**
   * Kill state, reconciled with the ledger.
   *
   * `runcap kill` may be issued from another process (the CLI appends a
   * kill_requested event to the shared ledger), so the engine re-reads the
   * ledger at every checkpoint boundary: a kill request that landed while a
   * long step was running is honoured at the next boundary. Kill events are
   * counted since the previous run_end — a kill consumed by an earlier run
   * does not kill the next resume, but a kill issued before a run starts
   * (kill, then run) is honoured at the first boundary.
   *
   * Forced kill (requestKill({ forced: true }) or a kill_forced ledger event)
   * skips the boundary drain: the current step is abandoned mid-flight —
   * its hold is released, its usage is NOT committed, and the step is not
   * checkpointed, so a resumed run re-executes it from scratch.
   */
  function syncKillState(runStartSeq) {
    const { events } = ledger.read();
    // Baseline: the last run_end before this run started (0 when none).
    let baseline = 0;
    for (const ev of events) {
      if (ev.type === 'run_end' && ev.seq < runStartSeq) baseline = ev.seq;
    }
    let forced = false;
    let requested = false;
    for (const ev of events) {
      if (ev.seq <= baseline) continue;
      if (ev.type === 'kill_requested') requested = true;
      else if (ev.type === 'kill_forced') {
        forced = true;
        requested = true;
      }
    }
    forcedKill = forced;
    if (requested) killRequested = true;
  }

  /**
   * Tool hook exposed to the model: runs a tool exactly once per (name, args).
   *
   * @param {string} name
   * @param {object} [args]
   * @param {() => any} [fn] the tool implementation. When omitted, the model's
   *        own `tools[name]` is used — so a model may either register tools on
   *        the handle or pass a closure per call.
   */
  function runTool(name, args = {}, fn = null) {
    const impl =
      typeof fn === 'function'
        ? fn
        : () => {
            if (!model.tools || typeof model.tools[name] !== 'function') {
              throw new Error(`engine: no tool named '${name}' on the model`);
            }
            return model.tools[name](args);
          };
    return checkpoint.runTool(name, args, impl);
  }

  /**
   * Re-seed committed usage from the ledger into a zero-usage budget so a
   * resumed run prices against the same cap. No-op when the budget already
   * carries usage or the ledger has no usage events.
   */
  function seedUsageFromLedger() {
    const { events } = ledger.read();
    const totals = zeroUsage();
    let seen = false;
    for (const ev of events) {
      if (ev.type !== 'usage') continue;
      seen = true;
      for (const dim of DIMENSIONS) totals[dim] += ev.data.usage[dim] ?? 0;
    }
    if (!seen) return false;
    const current = budget.toJSON().usage;
    if (!isZeroUsage(current)) return false;
    // Re-seed through a JSON round-trip: toJSON() encodes unlimited
    // dimensions as the -1 sentinel and fromJSON() restores Infinity, so
    // committed usage lands on a budget that still prices unlimited
    // dimensions as infinite.
    const restored = fromJSON(budget.toJSON());
    restored.spend(totals);
    for (const dim of DIMENSIONS) {
      budget.caps[dim] = restored.caps[dim];
    }
    budget.spend(totals);
    return true;
  }

  /**
   * Run the plan. Returns the run result:
   *   { reason, completed, remaining, budget, diff }
   */
  async function run() {
    seedUsageFromLedger();
    const before = workspace ? workspace.snapshot() : null;
    const runStart = ledger.append('run_start', { at: new Date(now()).toISOString() });
    syncKillState(runStart.seq);

    // The plan may be sync (array) or async (Promise) — providers that talk
    // to a remote model are async, the offline fake is sync.
    const plan = await model.plan();
    if (!Array.isArray(plan)) {
      throw new Error('engine: model.plan() must return an array of steps');
    }
    for (const s of plan) {
      if (!s || typeof s.id !== 'string' || !s.id) {
        throw new Error(`engine: every step needs a string id, got ${JSON.stringify(s)}`);
      }
    }

    const cursor = checkpoint.resume();
    const completed = [];
    let processed = 0; // steps consumed by this run (done, skipped or stopped)
    let reason = 'done';
    let detail = null;

    for (let i = 0; i < plan.length; i += 1) {
      const step = plan[i];

      // Graceful kill: drain to the next checkpoint boundary, then exit. The
      // step the kill lands on is NOT consumed — a resumed run picks it up.
      // The ledger is re-read at every boundary so a kill issued from another
      // process (`runcap kill`) is honoured here.
      if (killRequested) {
        reason = 'killed';
        detail = { atStep: step.id, index: i, forced: forcedKill };
        break;
      }

      processed = i + 1;

      // Resume: skip steps already checkpointed in the ledger.
      if (cursor.isDone(step.id)) {
        completed.push({ id: step.id, index: i, result: null, resumed: true });
        continue;
      }

      // 1. Preflight: price the step against remaining headroom.
      const demand = step.demand ?? {};
      const pf = preflight(demand, budget.remaining());
      if (pf.verdict === 'refuse') {
        reason = 'refused';
        detail = { step: step.id, index: i, preflight: pf.reason };
        break;
      }
      // A trim verdict means the cap boundary was reached mid-run: the step
      // executes with its demand clamped to the remaining headroom, then the
      // run stops with reason 'capped' (option b of the trim policy).
      const trimmed = pf.verdict === 'trim';

      // 2. Hold: reserve the (possibly trimmed) demand two-phase.
      const hold = reserver.hold(pf.step, { label: step.id });
      if (hold.verdict === 'refuse') {
        // The preflight verdict was trim, but the trimmed demand still does
        // not fit the headroom left after live holds — the cap boundary was
        // reached mid-run.
        reason = 'capped';
        detail = { step: step.id, index: i, reserve: hold.reason };
        break;
      }

      // 3. Step: execute the model hook with the tool hook in ctx.
      const t0 = now();
      const out =
        (await model.step(step, {
          index: i,
          runTool,
          remaining: budget.remaining(),
          preflight: pf,
        })) ?? {};
      const elapsed = now() - t0;

      // 3b. Forced kill: the step was abandoned mid-flight. The hold is
      //     released without spending, the step is not checkpointed, and the
      //     run exits as killed — a resumed run re-executes this step.
      syncKillState(runStart.seq);
      if (forcedKill) {
        reserver.release(hold.id);
        reason = 'killed';
        detail = { atStep: step.id, index: i, forced: true };
        break;
      }

      // 4. Commit: settle the hold, clamped to the held demand. Wall-clock
      //    time is measured by the engine and never under-reported.
      const reported = out.usage ?? {};
      const settled = {};
      for (const dim of DIMENSIONS) {
        let v = reported[dim] ?? 0;
        if (dim === 'timeMs') v = Math.max(v, elapsed);
        const held = hold.demand[dim];
        settled[dim] = held === Infinity ? v : Math.min(v, held);
      }
      const commit = reserver.commit(hold.id, { actual: settled });
      ledger.append('usage', { step: step.id, index: i, usage: jsonSafeUsage(settled) });

      // 5. Verify: a step only checkpoints as done if the gate passes.
      if (verify) {
        const v = await verify(step, out.result);
        const ok = typeof v === 'boolean' ? v : v?.ok !== false;
        if (!ok) {
          reason = 'verify-failed';
          detail = {
            step: step.id,
            index: i,
            verify: typeof v === 'object' && v ? (v.detail ?? 'verify failed') : 'verify failed',
          };
          break;
        }
      }

      // 6. Checkpoint.
      checkpoint.recordStepDone(step.id, i, out.result ?? null);
      completed.push({ id: step.id, index: i, result: out.result ?? null, resumed: false });

      // 6b. Trim policy (option b): a trimmed step executed with its demand
      //     clamped to the remaining headroom, so the cap boundary was
      //     reached — stop the run with reason 'capped'. A pending graceful
      //     kill takes precedence: the engine drains to this checkpoint
      //     boundary and exits as killed.
      if (trimmed) {
        if (killRequested) {
          reason = 'killed';
          detail = { atStep: step.id, index: i, forced: forcedKill };
          break;
        }
        reason = 'capped';
        detail = {
          step: step.id,
          index: i,
          trimmed: DIMENSIONS.filter(
            (d) => (demand[d] ?? 0) > 0 && (pf.step[d] ?? 0) < (demand[d] ?? 0),
          ).map((d) => ({ dim: d, cap: budget.caps[d] })),
        };
        break;
      }

      // 7. Hard stop at a cap boundary: a dimension hit zero with steps left.
      const rem = budget.remaining();
      const exhausted = DIMENSIONS.filter((d) => rem[d] === 0);
      if (exhausted.length > 0 && i < plan.length - 1) {
        reason = 'capped';
        detail = {
          afterStep: step.id,
          index: i,
          exhausted: exhausted.map((d) => ({ dim: d, cap: budget.caps[d] })),
        };
        break;
      }
    }

    // A trim verdict that could not be settled (e.g. the step ran but the
    // hold was refused) still ends the run as capped.
    const diff = before ? workspace.diff(before) : null;
    const result = {
      reason,
      detail,
      completed,
      remainingSteps: plan.length - processed,
      budget: budget.toJSON(),
      diff,
    };
    ledger.append('run_end', {
      reason,
      detail,
      completed: completed.map((c) => c.id),
      usage: jsonSafeUsage(budget.toJSON().usage),
    });
    return result;
  }

  return {
    /** Structured exit reasons: done | capped | killed | refused | verify-failed. */
    EXIT_REASONS,

    /**
     * Request a kill; the engine exits at the next checkpoint boundary.
     *
     * @param {object} [opts]
     * @param {boolean} [opts.forced] forced kill: the in-flight step is
     *        abandoned mid-run (hold released, usage not committed, step not
     *        checkpointed) instead of draining to the boundary.
     */
    requestKill({ forced = false } = {}) {
      killRequested = true;
      if (forced) forcedKill = true;
      ledger.append(forced ? 'kill_forced' : 'kill_requested', { forced });
      return { killRequested: true, forced };
    },

    isKillRequested: () => killRequested,

    isForcedKill: () => forcedKill,

    run,
  };
}