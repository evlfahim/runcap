/**
 * runcap budget: five independent spend dimensions, per-task profiles,
 * `unknown` pricing fallback, and a pure preflight admission gate.
 *
 * Dimensions (all optional in a profile; missing/null/Infinity = unlimited):
 *   - tokens    (estimated model tokens for a step)
 *   - timeMs    (wall-clock milliseconds)
 *   - files     (files touched)
 *   - bytes     (bytes written)
 *   - toolCalls (tool invocations)
 *
 * runcap.json shape:
 *   {
 *     "profile": "strict",                       // active profile name
 *     "profiles": {
 *       "strict": { "tokens": 50000, "timeMs": 300000,
 *                   "files": 10, "bytes": 200000, "toolCalls": 25 }
 *     },
 *     "pricing": {                               // optional, per model
 *       "gpt-4o": { "inputPer1k": 0.005, "outputPer1k": 0.015, "currency": "USD" }
 *     }
 *   }
 *
 * preflight(step, remaining) is pure: it never mutates its arguments and
 * returns { verdict: 'admit' | 'trim' | 'refuse', reason, step }.
 */
import { join } from 'node:path';
import { loadConfig, blastRadius as blastRadiusOf, PROFILE_KEYS } from './config.js';

export const DIMENSIONS = ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls'];

const INF = Infinity;

function normalizeCap(value, dim, where) {
  if (value === undefined || value === null) return INF;
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new Error(`budget: ${where}.${dim} must be a number or null, got ${JSON.stringify(value)}`);
  }
  if (value < 0) {
    throw new Error(`budget: ${where}.${dim} must be >= 0, got ${value}`);
  }
  return value === 0 ? 0 : value;
}

function normalizeCaps(raw, where) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`budget: ${where} must be an object, got ${JSON.stringify(raw)}`);
  }
  const caps = {};
  for (const dim of DIMENSIONS) {
    caps[dim] = normalizeCap(raw[dim], dim, where);
  }
  for (const key of Object.keys(raw)) {
    // Blast-radius keys (allow/deny/maxFiles/maxBytesPerFile) are validated
    // by src/config.js, not by the cap normalizer.
    if (PROFILE_KEYS.includes(key)) continue;
    if (!DIMENSIONS.includes(key)) {
      throw new Error(`budget: unknown budget dimension '${key}' in ${where} (expected one of ${DIMENSIONS.join(', ')})`);
    }
  }
  return caps;
}

function zeroUsage() {
  return { tokens: 0, timeMs: 0, files: 0, bytes: 0, toolCalls: 0 };
}

/**
 * Create a budget handle from explicit caps.
 *
 * @param {object} opts
 * @param {object} opts.caps   per-dimension caps (missing = unlimited)
 * @param {object} [opts.usage] starting usage (defaults to zeros)
 * @param {object} [opts.pricing] model -> { inputPer1k, outputPer1k, currency }
 * @param {string} [opts.profile] profile name (for reporting)
 * @param {object} [opts.blastRadius] { allow, deny, maxFiles, maxBytesPerFile }
 *        blast-radius settings from the runcap.json profile (Infinity = unlimited)
 */
export function createBudget({
  caps = {},
  usage = {},
  pricing = {},
  profile = null,
  blastRadius: br = {},
} = {}) {
  const normalized = normalizeCaps(caps, 'caps');
  const spent = { ...zeroUsage(), ...usage };
  for (const dim of DIMENSIONS) {
    if (!(spent[dim] >= 0)) {
      throw new Error(`budget: usage.${dim} must be >= 0, got ${spent[dim]}`);
    }
  }

  return {
    profile,
    caps: { ...normalized },
    pricing: { ...pricing },
    blastRadius: {
      allow: [...(br.allow ?? [])],
      deny: [...(br.deny ?? [])],
      maxFiles: br.maxFiles ?? Infinity,
      maxBytesPerFile: br.maxBytesPerFile ?? Infinity,
    },

    /** Remaining headroom per dimension (Infinity when unlimited). */
    remaining() {
      const out = {};
      for (const dim of DIMENSIONS) {
        out[dim] = normalized[dim] === INF ? INF : Math.max(0, normalized[dim] - spent[dim]);
      }
      return out;
    },

    /**
     * Record spend. Throws when a dimension would exceed its cap — the engine
     * is expected to preflight first, so an overflow here is a bug, not a
     * silent clamp.
     */
    spend(delta = {}) {
      for (const dim of DIMENSIONS) {
        const amount = delta[dim] ?? 0;
        if (amount < 0) throw new Error(`budget: spend ${dim} must be >= 0, got ${amount}`);
        const next = spent[dim] + amount;
        if (normalized[dim] !== INF && next > normalized[dim]) {
          throw new Error(
            `budget: ${dim} overspent (${next} > cap ${normalized[dim]}) — preflight should have caught this`,
          );
        }
        spent[dim] = next;
      }
      return this.remaining();
    },

    /**
     * Snapshot for JSON output / ledger events.
     *
     * `remaining` preserves Infinity via the -1 sentinel: JSON has no
     * Infinity, so an unlimited dimension serializes as -1 (a cap can never
     * be negative, so -1 is unambiguous). `fromJSON` maps it back, so a
     * budget round-tripped through JSON keeps treating unlimited dimensions
     * as infinite in preflight.
     */
    toJSON() {
      return {
        profile,
        caps: jsonSafeRemaining(normalized),
        usage: { ...spent },
        remaining: jsonSafeRemaining(this.remaining()),
      };
    },
  };
}

/**
 * Rebuild a budget from a `toJSON()` snapshot (e.g. after a JSON round-trip
 * through the ledger or `--json` output). The -1 sentinel in `caps` and
 * `remaining` restores Infinity, so unlimited dimensions stay unlimited.
 *
 * @param {object} snap a budget snapshot from toJSON()
 */
export function fromJSON(snap = {}) {
  const caps = {};
  for (const dim of DIMENSIONS) {
    const v = snap.caps?.[dim];
    caps[dim] = v === -1 ? INF : v;
  }
  const usage = {};
  for (const dim of DIMENSIONS) usage[dim] = snap.usage?.[dim] ?? 0;
  return createBudget({ caps, usage, pricing: snap.pricing ?? {}, profile: snap.profile ?? null });
}

/**
 * JSON-safe copy of a remaining-headroom record: Infinity becomes -1 (the
 * sentinel used by budget.toJSON().remaining), so the record survives
 * JSON.stringify for ledger events and --json output.
 */
export function jsonSafeRemaining(r = {}) {
  const out = {};
  for (const dim of DIMENSIONS) {
    const v = r[dim] ?? 0;
    out[dim] = v === INF ? -1 : v;
  }
  return out;
}

/**
 * JSON-safe copy of a usage record: Infinity becomes null (usage is never
 * infinite, but a null keeps the record JSON-safe if one slips in).
 */
export function jsonSafeUsage(u = {}) {
  const out = {};
  for (const dim of DIMENSIONS) {
    const v = u[dim] ?? 0;
    out[dim] = v === INF ? null : v;
  }
  return out;
}

/**
 * Load a budget from runcap.json in `dir` (default: cwd). The file is parsed
 * and validated by src/config.js, so a malformed config fails with a readable
 * message naming the offending key.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir]      directory containing runcap.json
 * @param {string} [opts.profile]  override the profile selected in the file
 */
export function loadBudget({ dir = '.', profile } = {}) {
  const config = loadConfig({ dir, profile });
  const configPath = join(dir, 'runcap.json');

  const profileName = profile ?? config.profile ?? 'default';
  if (!Object.prototype.hasOwnProperty.call(config.profiles, profileName)) {
    throw new Error(
      `budget: profile '${profileName}' not found in ${configPath} (available: ${Object.keys(config.profiles).join(', ') || 'none'})`,
    );
  }

  const caps = normalizeCaps(config.profiles[profileName], `profiles.${profileName}`);
  const pricing = config.pricing ?? {};

  return createBudget({
    caps,
    pricing,
    profile: profileName,
    blastRadius: blastRadiusOf(config.profiles[profileName]),
  });
}

/**
 * Price a usage record against the pricing table.
 *
 * Returns { cost, currency, known }. When the model has no price entry (or
 * the entry lacks rates), cost is the string 'unknown' — runcap reports
 * unknown rather than inventing a number.
 */
export function priceUsage({ model, inputTokens = 0, outputTokens = 0, pricing = {} } = {}) {
  const p = model ? pricing[model] : undefined;
  if (
    !p ||
    typeof p.inputPer1k !== 'number' ||
    typeof p.outputPer1k !== 'number'
  ) {
    return { cost: 'unknown', currency: null, known: false };
  }
  const cost =
    (inputTokens / 1000) * p.inputPer1k + (outputTokens / 1000) * p.outputPer1k;
  return {
    cost: Math.round(cost * 1e6) / 1e6,
    currency: p.currency ?? 'USD',
    known: true,
  };
}

/**
 * Pure admission gate: price a step against the remaining budget before it
 * spends anything.
 *
 * @param {object} step       demand per dimension, e.g. { tokens, timeMs, files, bytes, toolCalls }.
 *                            `step.trim === false` opts the step out of trimming.
 * @param {object} remaining  remaining headroom per dimension (Infinity = unlimited).
 * @returns {{ verdict: 'admit'|'trim'|'refuse', reason: string, step: object }}
 *          `step` is the effective (possibly trimmed) demand.
 */
export function preflight(step = {}, remaining = {}) {
  const demand = {};
  for (const dim of DIMENSIONS) {
    const v = step[dim] ?? 0;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new Error(`preflight: step.${dim} must be a number >= 0, got ${JSON.stringify(v)}`);
    }
    demand[dim] = v;
  }

  const over = [];
  for (const dim of DIMENSIONS) {
    const left = remaining[dim] ?? INF;
    if (demand[dim] > left) over.push({ dim, need: demand[dim], left });
  }

  if (over.length === 0) {
    return { verdict: 'admit', reason: 'fits remaining budget', step: { ...demand } };
  }

  const detail = over.map((o) => `${o.dim}: needs ${o.need}, only ${o.left} remaining`).join('; ');

  // A dimension with zero headroom can never be trimmed into fitting.
  if (over.some((o) => o.left <= 0)) {
    const dead = over.filter((o) => o.left <= 0);
    const why = dead.map((o) => `${o.dim} is exhausted`).join('; ');
    return { verdict: 'refuse', reason: `${why} (${detail})`, step: { ...demand } };
  }

  if (step.trim === false) {
    return { verdict: 'refuse', reason: `over budget and trim is disabled (${detail})`, step: { ...demand } };
  }

  // Trim: clamp each offending dimension down to its remaining headroom.
  const trimmed = { ...demand };
  for (const o of over) trimmed[o.dim] = o.left;
  const factor = Math.min(...over.map((o) => o.left / o.need));
  return {
    verdict: 'trim',
    reason: `trimmed ${over.map((o) => o.dim).join(', ')} to fit remaining budget (factor ${round(factor)})`,
    step: trimmed,
  };
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}