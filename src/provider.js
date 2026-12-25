/**
 * runcap provider layer: model adapters behind one interface, plus a
 * tokenizer-optional token estimator with a calibration hook.
 *
 * A provider is anything exposing:
 *
 *   {
 *     name: string,
 *     plan() -> Promise<Step[]>,
 *     step(step, ctx) -> Promise<{ result, usage }>,
 *     estimate(text) -> { tokens, method }   // optional
 *   }
 *
 * `plan()` and `step()` may be sync or async — the engine awaits both — so
 * the offline deterministic provider stays synchronous while the HTTP
 * provider talks to a real endpoint.
 *
 * Providers:
 *   - createFakeProvider(opts)   offline, deterministic, zero I/O. Produces
 *                                N steps of fixed demand and reports exactly
 *                                that demand as usage.
 *   - createHttpProvider(opts)   POSTs { path, body } to a base URL via
 *                                fetch (Node 18+ global) and maps the JSON
 *                                reply onto the same interface.
 *   - createTokenizerEstimator(opts)  tokenizer-optional: uses an injected
 *                                tokenizer when given, otherwise a
 *                                chars-per-token heuristic. `calibrate()`
 *                                fits the heuristic against real counts and
 *                                `estimate()` applies the learned factor.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Offline deterministic provider.
 *
 * Produces `steps` steps, each demanding `perStep` (default 400 tokens) and
 * reporting exactly that demand as usage. Optionally writes a file per step
 * through ctx.runTool so workspace diffs are exercised.
 *
 * @param {object} [opts]
 * @param {number} [opts.steps=3]        number of steps to plan
 * @param {object} [opts.perStep]        demand per step, e.g. { tokens: 400 }
 * @param {string} [opts.idPrefix]       step id prefix (default 'step')
 * @param {boolean} [opts.writeFiles]    write `<id>.txt` per step via a tool
 * @param {string} [opts.root]           directory to write into when writeFiles
 * @param {(text: string) => number} [opts.countTokens] token counter override
 */
export function createFakeProvider({
  steps = 3,
  perStep = { tokens: 400 },
  idPrefix = 'step',
  writeFiles = false,
  root = null,
  countTokens = null,
} = {}) {
  let toolRuns = 0;
  const usage = { ...perStep };

  return {
    name: 'fake',

    plan() {
      return Array.from({ length: steps }, (_, i) => ({
        id: `${idPrefix}-${i}`,
        demand: { ...usage },
      }));
    },

    step(step, ctx) {
      if (writeFiles && root) {
        ctx.runTool('write', { path: `${step.id}.txt` }, () => {
          toolRuns += 1;
          writeFileSync(join(root, `${step.id}.txt`), `${step.id}\n`);
        });
      }
      return { result: { ok: true, step: step.id }, usage: { ...usage } };
    },

    estimate(text) {
      const tokens = countTokens ? countTokens(String(text)) : heuristicTokens(text);
      return { tokens, method: countTokens ? 'injected' : 'heuristic' };
    },

    /** Test/inspection hook: how many times the write tool actually ran. */
    toolRuns: () => toolRuns,
  };
}

/**
 * HTTP provider: one interface, remote model.
 *
 * POSTs `{ path, body }` as JSON to `${baseUrl}${path}` and expects a JSON
 * reply. Two endpoints are used:
 *   - plan:    reply `{ steps: Step[] }`
 *   - step:    reply `{ result, usage }`
 *
 * @param {object} opts
 * @param {string} opts.baseUrl   e.g. 'http://127.0.0.1:8123'
 * @param {string} [opts.planPath='/plan']
 * @param {string} [opts.stepPath='/step']
 * @param {object} [opts.headers] extra request headers
 * @param {number} [opts.timeoutMs=10000] abort timeout per request
 * @param {(input: object) => object} [opts.body] body builder; defaults to
 *        `{ path, body }` where body is the payload (steps for plan,
 *        { step, ctx } for step — ctx is JSON-safe: runTool is dropped).
 */
export function createHttpProvider({
  baseUrl,
  planPath = '/plan',
  stepPath = '/step',
  headers = {},
  timeoutMs = 10000,
  body = null,
} = {}) {
  if (!baseUrl) throw new Error('http provider: baseUrl is required');

  async function post(path, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const wire = body ? body({ path, body: payload }) : { path, body: payload };
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(wire),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`http provider: ${path} replied ${res.status}`);
      }
      return res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    name: 'http',

    async plan() {
      const reply = await post(planPath, {});
      if (!Array.isArray(reply?.steps)) {
        throw new Error('http provider: plan reply must carry a `steps` array');
      }
      return reply.steps;
    },

    async step(step, ctx) {
      // ctx.runTool is a closure; send only the JSON-safe parts.
      const reply = await post(stepPath, {
        step,
        index: ctx.index,
        remaining: ctx.remaining ?? null,
      });
      return { result: reply?.result ?? null, usage: reply?.usage ?? {} };
    },
  };
}

/**
 * Tokenizer-optional token estimator with a calibration hook.
 *
 * Without a tokenizer the estimator falls back to a chars-per-token
 * heuristic (default 4 chars/token, the common English-English rule of
 * thumb). `calibrate(samples)` fits the heuristic against real counts:
 *
 *   samples: [{ text, tokens }]  — e.g. provider-reported usage vs estimate
 *
 * and returns the learned factor. `estimate()` then applies it, so a
 * mis-calibrated heuristic self-corrects instead of silently drifting.
 *
 * @param {object} [opts]
 * @param {(text: string) => number} [opts.tokenizer] injected tokenizer
 *        (e.g. a tiktoken-style function). When given, calibration is a
 *        no-op and estimate() reports method 'tokenizer'.
 * @param {number} [opts.charsPerToken=4] heuristic default
 */
export function createTokenizerEstimator({ tokenizer = null, charsPerToken = 4 } = {}) {
  if (!(charsPerToken > 0)) {
    throw new Error(`estimator: charsPerToken must be > 0, got ${charsPerToken}`);
  }
  let factor = charsPerToken;
  let calibrated = false;

  return {
    /** Current chars-per-token factor (learned after calibration). */
    factor: () => factor,
    isCalibrated: () => calibrated,

    /**
     * Fit the heuristic against real token counts.
     *
     * @param {Array<{ text: string, tokens: number }>} samples
     * @returns {{ factor: number, samples: number }} the learned factor
     */
    calibrate(samples = []) {
      if (!Array.isArray(samples)) {
        throw new Error('estimator: calibrate expects an array of { text, tokens }');
      }
      let charTotal = 0;
      let tokenTotal = 0;
      for (const s of samples) {
        if (!s || typeof s.text !== 'string' || typeof s.tokens !== 'number') {
          throw new Error(`estimator: bad sample ${JSON.stringify(s)}`);
        }
        charTotal += s.text.length;
        tokenTotal += s.tokens;
      }
      if (tokenTotal <= 0) {
        // Nothing to learn from — keep the default.
        calibrated = true;
        return { factor, samples: samples.length };
      }
      if (tokenTotal <= 0) {
        // Nothing to learn from — keep the default.
        calibrated = true;
        return { factor, samples: samples.length };
      }
      // With an injected tokenizer the factor is unused; calibration is a
      // no-op that only records that it ran.
      if (!tokenizer) factor = charTotal / tokenTotal;
      calibrated = true;
      return { factor, samples: samples.length };
    },

    /**
     * Estimate tokens for `text`.
     * @returns {{ tokens: number, method: 'tokenizer'|'heuristic' }}
     */
    estimate(text) {
      const s = String(text ?? '');
      if (tokenizer) {
        return { tokens: tokenizer(s), method: 'tokenizer' };
      }
      return { tokens: Math.max(1, Math.ceil(s.length / factor)), method: 'heuristic' };
    },
  };
}

/** Default heuristic: ~4 chars per token, at least 1 token. */
export function heuristicTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}