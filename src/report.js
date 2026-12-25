/**
 * runcap report: burn rate, projected overrun, ETA and a recommended
 * `--cap-at` value, computed from ledger events.
 *
 * Pure functions over ledger events — no CLI, no TTY, no clock of its own:
 * every timestamp comes from the events themselves, so the output is
 * deterministic and golden-output testable.
 *
 * Model:
 *   - The last run (events between the last `run_start` and the following
 *     `run_end`, or the tail of the log) is the observation window.
 *   - Burn rate per dimension = committed usage / wall-clock ms of the run.
 *   - Projected overrun = (remaining / burn rate) - remaining wall-clock
 *     headroom: how far the run would overshoot the cap at the observed
 *     burn rate. `Infinity` when the binding dimension is unlimited.
 *   - ETA = remaining wall-clock headroom / burn rate (null when the
 *     binding dimension is unlimited or nothing was spent).
 *   - Recommended `--cap-at` = usage + remaining + 20% headroom per
 *     dimension (rounded up), so a resume at that cap finishes the plan
 *     without trimming.
 */

export const DIMENSIONS = ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls'];

/** Headroom factor added to the recommended cap-at (20%). */
export const CAP_AT_HEADROOM = 0.2;

function zeroUsage() {
  return { tokens: 0, timeMs: 0, files: 0, bytes: 0, toolCalls: 0 };
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}

function ceil(x) {
  return Math.ceil(x);
}

/**
 * Sum committed usage across `usage` events.
 */
export function usageTotals(events) {
  const totals = zeroUsage();
  for (const ev of events) {
    if (ev.type !== 'usage') continue;
    for (const dim of DIMENSIONS) totals[dim] += ev.data.usage?.[dim] ?? 0;
  }
  return totals;
}

/**
 * The last run window: events from the last `run_start` up to the following
 * `run_end` (or the end of the log when the run never ended).
 */
export function lastRunWindow(events) {
  let startIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].type === 'run_start') startIdx = i;
  }
  if (startIdx === -1) return null;
  let endIdx = events.length - 1;
  for (let i = startIdx + 1; i < events.length; i += 1) {
    if (events[i].type === 'run_end') {
      endIdx = i;
      break;
    }
  }
  return events.slice(startIdx, endIdx + 1);
}

/**
 * Remaining plan demand per dimension: the summed demand of planned steps
 * that were never checkpointed (step_done). Steps whose demand is recorded
 * by `runcap run`'s `plan` event drive the recommended --cap-at, so the
 * recommendation covers the work actually left, not a flat margin.
 *
 * Returns null when no plan event exists.
 */
export function remainingPlanDemand(events) {
  const planEvents = events.filter((e) => e.type === 'plan');
  if (!planEvents.length) return null;
  const lastPlan = planEvents[planEvents.length - 1].data;
  const steps = Array.isArray(lastPlan?.steps) ? lastPlan.steps : [];
  const done = new Set(
    events.filter((e) => e.type === 'step_done').map((e) => e.data.step),
  );
  // A trimmed/capped step is checkpointed but only partially executed, so a
  // step named by the last run_end's detail still counts as remaining work
  // (mirrors `runcap handoff`'s completed-vs-remaining logic).
  const runEnds = events.filter((e) => e.type === 'run_end');
  const stopStep = runEnds.length ? runEnds[runEnds.length - 1].data?.detail?.step ?? null : null;
  const totals = zeroUsage();
  for (const s of steps) {
    if (done.has(s.id) && s.id !== stopStep) continue;
    for (const dim of DIMENSIONS) totals[dim] += s.demand?.[dim] ?? 0;
  }
  return totals;
}

/**
 * Wall-clock duration of a run window in ms, from event timestamps.
 * Returns null when the window has no usable timestamps.
 */
export function windowDurationMs(events) {
  if (!events || events.length === 0) return null;
  const t0 = Date.parse(events[0].ts);
  const t1 = Date.parse(events[events.length - 1].ts);
  if (Number.isNaN(t0) || Number.isNaN(t1)) return null;
  return Math.max(0, t1 - t0);
}

/**
 * Burn rate per dimension: committed usage per wall-clock ms over the
 * observation window. Dimensions with zero usage burn at 0.
 *
 * @param {object[]} events  ledger events (the run window)
 * @param {number|null} durationMs wall-clock ms; null falls back to the
 *        window's own timestamps
 */
export function burnRate(events, durationMs = null) {
  const window = lastRunWindow(events) ?? events;
  const dur = durationMs ?? windowDurationMs(window);
  // Usage is always the committed totals of the observation window, even
  // when a durationMs override is given (the override only changes the
  // wall-clock denominator, never the numerator).
  const totals = usageTotals(window);
  const out = {};
  for (const dim of DIMENSIONS) {
    out[dim] = dur && dur > 0 ? totals[dim] / dur : 0;
  }
  return { perMs: out, durationMs: dur, usage: totals };
}

/**
 * Projected overrun, ETA and a recommended `--cap-at` value.
 *
 * @param {object[]} events   ledger events
 * @param {object}   caps     per-dimension caps (Infinity = unlimited)
 * @param {object}   usage    committed usage per dimension
 * @param {number|null} [durationMs] wall-clock ms of the observation window
 *        (defaults to the last run window's timestamps)
 * @param {object|null} [remainingDemand] per-dimension demand of the
 *        remaining plan steps (see remainingPlanDemand); when given, the
 *        recommended --cap-at covers usage + remaining demand + 20% headroom
 */
export function projectRun({ events = [], caps = {}, usage = null, durationMs = null, remainingDemand = null } = {}) {
  // The burn rate always uses the observation window's own timestamps: a
  // durationMs override changes the wall-clock frame the overrun/ETA are
  // measured in, never the burn-rate denominator.
  const burn = burnRate(events);
  const dur = durationMs !== null ? durationMs : burn.durationMs;
  const spentTotals = usage ?? burn.usage;

  const perDim = {};
  const recommendedCapAt = {};
  let binding = null; // dimension that binds the projection first
  let bindingRatio = Infinity;

  for (const dim of DIMENSIONS) {
    const cap = caps[dim] ?? Infinity;
    const spent = spentTotals[dim] ?? 0;
    const remaining = cap === Infinity ? Infinity : Math.max(0, cap - spent);
    const rate = burn.perMs[dim];

    let projectedOverrun = null;
    let etaMs = null;
    if (cap !== Infinity && rate > 0) {
      // Time to drain the remaining headroom at the observed burn rate.
      const drainMs = remaining / rate;
      // Overrun = drain time beyond the observed window. The ETA is measured
      // from the end of the window: window + drain.
      projectedOverrun = dur !== null ? round(Math.max(0, drainMs - dur)) : null;
      etaMs = dur !== null ? round(dur + drainMs) : round(drainMs);
      // The binding dimension is the one that binds first: the smallest
      // drain time relative to the observed window (0 = already exhausted).
      // Ties keep the earlier dimension (strict <), so the first dimension
      // that binds wins deterministically.
      const ratio = dur && dur > 0 ? drainMs / dur : 0;
      if (ratio < bindingRatio) {
        bindingRatio = ratio;
        binding = dim;
      }
    }

    perDim[dim] = {
      cap: cap === Infinity ? null : cap,
      spent,
      remaining: remaining === Infinity ? null : remaining,
      burnPerMs: round(rate),
      projectedOverrunMs: projectedOverrun,
      etaMs,
    };

    // Recommended cap-at: usage + remaining plan demand + 20% headroom, so a
    // resume at that cap finishes the plan without trimming. Without a
    // recorded plan, fall back to usage + headroom over the cap.
    const need = remainingDemand ? remainingDemand[dim] ?? 0 : 0;
    const base = remainingDemand ? spent + need : cap;
    recommendedCapAt[dim] =
      cap === Infinity ? null : Math.max(ceil(base * (1 + CAP_AT_HEADROOM)), spent);
  }

  return {
    durationMs: dur,
    burnPerMs: Object.fromEntries(
      DIMENSIONS.map((d) => [d, round(burn.perMs[d])]),
    ),
    usage: spentTotals,
    perDim,
    bindingDimension: binding,
    remainingDemand,
    recommendedCapAt,
  };
}

/**
 * Format a duration in ms as a stable human string (no TTY, no locale):
 *   < 1000ms  -> "123ms"
 *   < 60s     -> "12.3s"
 *   < 60m     -> "3m04s"
 *   else      -> "1h02m"
 */
export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (!Number.isFinite(ms)) return '∞';
  const v = Math.max(0, Math.round(ms));
  if (v < 1000) return `${v}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(v / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h${String(mm).padStart(2, '0')}m`;
}

/**
 * Render the TTY-free `runcap budget` summary: caps / usage / remaining,
 * burn rate, projected overrun, ETA and the recommended --cap-at per
 * dimension. Deterministic: same inputs, same bytes.
 *
 * @param {object} opts
 * @param {string|null} opts.profile   profile name (for the header)
 * @param {object[]} opts.events       ledger events
 * @param {object} opts.caps           per-dimension caps (Infinity = unlimited)
 * @param {object} opts.usage          committed usage per dimension
 * @param {number|null} [opts.durationMs] observation window duration
 * @param {object|null} [opts.remainingDemand] remaining plan demand per
 *        dimension (see remainingPlanDemand)
 */
export function renderBudgetSummary({ profile = null, events = [], caps = {}, usage = {}, durationMs = null, remainingDemand = null } = {}) {
  const proj = projectRun({ events, caps, usage, durationMs, remainingDemand });
  const lines = [];
  lines.push(`budget profile "${profile ?? 'default'}":`);
  for (const dim of DIMENSIONS) {
    const d = proj.perDim[dim];
    const cap = d.cap === null ? 'unlimited' : d.cap;
    const rem = d.remaining === null ? 'unlimited' : d.remaining;
    lines.push(`  ${dim}: spent ${d.spent} / cap ${cap} (remaining ${rem})`);
    if (d.cap !== null) {
      const hasProjection = d.projectedOverrunMs !== null || d.etaMs !== null;
      // Only dimensions that actually burn get a projection line; a capped
      // dimension that is not burning gets a plain "not burning" line with
      // no invented --cap-at recommendation.
      if (hasProjection) {
        lines.push(
          `    burn ${d.burnPerMs}/ms, projected overrun ${formatDuration(d.projectedOverrunMs)}, ` +
            `ETA ${formatDuration(d.etaMs)}, recommended --cap-at ${proj.recommendedCapAt[dim] ?? 'unlimited'}`,
        );
      } else {
        // A capped dimension that is not burning gets a recommendation line
        // only when there is something to recommend: with no recorded plan
        // the cap-based fallback applies; with a plan that leaves no demand
        // on this dimension, the plan already accounts for it and no line
        // is printed (the run's work is done).
        const need = remainingDemand ? remainingDemand[dim] ?? 0 : 0;
        if (!remainingDemand || need > 0) {
          lines.push(
            `    recommended --cap-at ${proj.recommendedCapAt[dim] ?? 'unlimited'} (not burning)`,
          );
        }
      }
    }
  }
  return { text: lines.join('\n'), projection: proj };
}