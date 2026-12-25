/**
 * runcap reserve: two-phase spend reservation.
 *
 * Concurrent runs must not oversell the same cap, so spend is reserved in
 * two phases:
 *
 *   1. hold(demand, { ttlMs })  — reserve headroom for a step. The hold is
 *      visible to every other holder immediately (it counts against
 *      remaining), but is NOT yet committed spend. If the demand does not
 *      fit the remaining headroom the hold is *refused* (verdict 'refuse')
 *      rather than silently clamped — trimming is preflight's job, not
 *      reserve's.
 *   2. commit(id)               — turn a hold into real spend on the
 *      budget. commit(id, { actual }) lets the caller settle for less than
 *      the held amount (e.g. a step used fewer tokens than reserved); the
 *      unused part of the hold is released back.
 *   3. release(id)              — drop a hold without spending (step failed,
 *      was killed, or never ran).
 *
 * Holds carry a TTL: an expired hold is swept lazily (on any read) and by
 * an explicit sweep(), so a crashed run's reservations do not leak headroom
 * forever.
 *
 * All amounts are per-dimension records over DIMENSIONS (tokens, timeMs,
 * files, bytes, toolCalls); missing dimensions default to 0.
 */
import { DIMENSIONS } from './budget.js';

const INF = Infinity;

function normalizeDemand(demand = {}, where = 'demand') {
  const out = {};
  for (const dim of DIMENSIONS) {
    const v = demand[dim] ?? 0;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new Error(`reserve: ${where}.${dim} must be a number >= 0, got ${JSON.stringify(v)}`);
    }
    out[dim] = v;
  }
  return out;
}

function fits(demand, available) {
  for (const dim of DIMENSIONS) {
    if (demand[dim] > available[dim]) return false;
  }
  return true;
}

/**
 * Create a reservation manager over a budget.
 *
 * @param {object} opts
 * @param {object} opts.budget   a budget handle from createBudget/loadBudget
 *                               (anything exposing remaining() and spend()).
 * @param {number} [opts.defaultTtlMs] default hold TTL (default 60_000).
 * @param {() => number} [opts.now]    clock injection for tests (default Date.now).
 */
export function createReserver({ budget, defaultTtlMs = 60_000, now = () => Date.now() } = {}) {
  if (!budget || typeof budget.remaining !== 'function' || typeof budget.spend !== 'function') {
    throw new Error('reserve: budget must expose remaining() and spend()');
  }
  if (!(defaultTtlMs > 0)) {
    throw new Error(`reserve: defaultTtlMs must be > 0, got ${defaultTtlMs}`);
  }

  /** id -> { id, demand, expiresAt, committed } */
  const holds = new Map();
  let nextId = 1;

  function sweep() {
    const t = now();
    let swept = 0;
    for (const [id, hold] of holds) {
      if (!hold.committed && hold.expiresAt <= t) {
        holds.delete(id);
        swept += 1;
      }
    }
    return swept;
  }

  /** Headroom after subtracting live (unexpired, uncommitted) holds. */
  function available() {
    sweep();
    const rem = budget.remaining();
    const avail = {};
    for (const dim of DIMENSIONS) {
      if (rem[dim] === INF) {
        avail[dim] = INF;
        continue;
      }
      let held = 0;
      for (const hold of holds.values()) {
        if (hold.committed) continue; // committed holds are spend, not headroom
        held += hold.demand[dim];
      }
      avail[dim] = Math.max(0, rem[dim] - held);
    }
    return avail;
  }

  return {
    /**
     * Phase 1 — reserve headroom for a step.
     *
     * @param {object} demand per-dimension demand for the step.
     * @param {object} [opts]
     * @param {number} [opts.ttlMs] how long the hold survives without commit.
     * @param {string} [opts.label] free-form label for reporting.
     * @returns {{ verdict: 'hold'|'refuse', id: string|null, reason: string, demand: object }}
     *          On 'hold', `id` is the reservation id to commit/release with.
     *          On 'refuse', nothing was reserved and the demand is unchanged.
     */
    hold(demand = {}, { ttlMs = defaultTtlMs, label = null } = {}) {
      sweep();
      const normalized = normalizeDemand(demand);
      const avail = available();

      if (!fits(normalized, avail)) {
        const over = DIMENSIONS.filter((d) => normalized[d] > avail[d])
          .map((d) => `${d}: needs ${normalized[d]}, only ${avail[d]} available`)
          .join('; ');
        return { verdict: 'refuse', id: null, reason: `hold refused (${over})`, demand: normalized };
      }

      const id = `h${nextId++}`;
      holds.set(id, { id, demand: normalized, expiresAt: now() + ttlMs, committed: false, label });
      return { verdict: 'hold', id, reason: `reserved for ${ttlMs}ms`, demand: normalized };
    },

    /**
     * Phase 2a — commit a hold into real spend.
     *
     * @param {string} id reservation id from hold().
     * @param {object} [opts]
     * @param {object} [opts.actual] per-dimension actual usage; must not
     *        exceed the held demand. Anything not specified settles at the
     *        held amount.
     */
    commit(id, { actual = {} } = {}) {
      const hold = holds.get(id);
      if (!hold) throw new Error(`reserve: unknown hold '${id}'`);
      if (hold.committed) throw new Error(`reserve: hold '${id}' already committed`);

      // No actual given: settle at the full held demand.
      const hasActual = Object.keys(actual).length > 0;
      const settled = hasActual ? normalizeDemand(actual, 'actual') : { ...hold.demand };
      for (const dim of DIMENSIONS) {
        if (settled[dim] > hold.demand[dim]) {
          throw new Error(
            `reserve: actual ${dim} (${settled[dim]}) exceeds held demand (${hold.demand[dim]}) — commit must not oversell the hold`,
          );
        }
      }

      budget.spend(settled);
      hold.committed = true; // keep the record so a double commit is detectable
      return { id, spent: { ...settled }, remaining: budget.remaining() };
    },

    /**
     * Phase 2b — release a hold without spending.
     *
     * @param {string} id reservation id from hold().
     */
    release(id) {
      const hold = holds.get(id);
      if (!hold) throw new Error(`reserve: unknown hold '${id}'`);
      if (hold.committed) throw new Error(`reserve: hold '${id}' already committed`);
      holds.delete(id);
      return { id, released: { ...hold.demand }, remaining: budget.remaining() };
    },

    /** Live (unexpired, uncommitted) holds, oldest-expiry first. */
    holds() {
      sweep();
      return [...holds.values()]
        .filter((h) => !h.committed)
        .map((h) => ({
          id: h.id,
          label: h.label,
          demand: { ...h.demand },
          expiresAt: h.expiresAt,
        }));
    },

    /** Headroom after live holds (Infinity per unlimited dimension). */
    available,

    /** Drop every expired hold; returns how many were swept. */
    sweep,

    /** Snapshot for JSON output. */
    toJSON() {
      return { available: available(), holds: this.holds() };
    },
  };
}