/**
 * Provider-layer tests: the offline deterministic fake provider, the HTTP
 * provider against a local mock server (node:http, zero deps), and the
 * tokenizer-optional estimator with its calibration hook.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createLedger,
  createBudget,
  createReserver,
  createCheckpoint,
  createEngine,
  createFakeProvider,
  createHttpProvider,
  createTokenizerEstimator,
  heuristicTokens,
} from '../src/api.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'runcap-provider-'));
}

/** Wire an engine over a temp dir with the given provider. */
function wireEngine({ caps, model, verify = null }) {
  const dir = makeTempDir();
  const ledger = createLedger({ dir: join(dir, '.runcap') });
  const budget = createBudget({ caps });
  const reserver = createReserver({ budget });
  const checkpoint = createCheckpoint({ ledger });
  const engine = createEngine({ budget, ledger, checkpoint, reserver, model, verify });
  return { dir, engine, budget };
}

// ---------------------------------------------------------------------------
// Fake provider
// ---------------------------------------------------------------------------

test('fake provider plans N deterministic steps with fixed demand', () => {
  const provider = createFakeProvider({ steps: 4, perStep: { tokens: 250 } });
  const plan = provider.plan();
  assert.equal(plan.length, 4);
  assert.deepEqual(
    plan.map((s) => s.id),
    ['step-0', 'step-1', 'step-2', 'step-3'],
  );
  for (const s of plan) assert.deepEqual(s.demand, { tokens: 250 });
  // Deterministic: a second plan() is identical.
  assert.deepEqual(provider.plan(), plan);
});

test('fake provider drives the engine to a capped exit', async () => {
  const provider = createFakeProvider({ steps: 3, perStep: { tokens: 400 } });
  const { engine, budget } = wireEngine({ caps: { tokens: 900 }, model: provider });
  const result = await engine.run();
  assert.equal(result.reason, 'capped');
  assert.equal(result.completed.length, 3);
  assert.equal(budget.toJSON().usage.tokens, 900);
});

test('fake provider writes files through ctx.runTool exactly once', async () => {
  const root = makeTempDir();
  const provider = createFakeProvider({ steps: 2, writeFiles: true, root });
  const { engine } = wireEngine({ caps: { tokens: 10000 }, model: provider });
  const result = await engine.run();
  assert.equal(result.reason, 'done');
  assert.equal(provider.toolRuns(), 2);
  assert.ok(existsSync(join(root, 'step-0.txt')));
  assert.equal(readFileSync(join(root, 'step-0.txt'), 'utf8'), 'step-0\n');
});

test('fake provider estimate() uses the injected counter or the heuristic', () => {
  const injected = createFakeProvider({ countTokens: (t) => t.length * 2 });
  assert.deepEqual(injected.estimate('abcd'), { tokens: 8, method: 'injected' });
  const plain = createFakeProvider();
  assert.deepEqual(plain.estimate('abcd'), { tokens: 1, method: 'heuristic' });
});

// ---------------------------------------------------------------------------
// HTTP provider against a local mock server
// ---------------------------------------------------------------------------

/**
 * Start a mock model server on an ephemeral port.
 *
 * The server records every request body so tests can assert the wire shape.
 * `planReply` / `stepReply` may be objects or functions of the request body.
 */
function startMockServer({ planReply, stepReply, status = 200 } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ path: req.url, headers: req.headers, body });
      const reply =
        req.url === '/plan'
          ? typeof planReply === 'function'
            ? planReply(body)
            : planReply
          : typeof stepReply === 'function'
            ? stepReply(body)
            : stepReply;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('http provider requires a baseUrl', () => {
  assert.throws(() => createHttpProvider({}), /baseUrl is required/);
});

test('http provider plan() and step() talk JSON to the mock server', async () => {
  const mock = await startMockServer({
    planReply: {
      steps: [
        { id: 'a', demand: { tokens: 100 } },
        { id: 'b', demand: { tokens: 100 } },
      ],
    },
    stepReply: (body) => ({
      result: { echoed: body.body.step.id },
      usage: { tokens: 100 },
    }),
  });
  try {
    const provider = createHttpProvider({ baseUrl: mock.baseUrl });
    assert.equal(provider.name, 'http');

    const plan = await provider.plan();
    assert.equal(plan.length, 2);
    assert.equal(plan[0].id, 'a');

    const out = await provider.step(plan[0], { index: 0, runTool: () => {}, remaining: {} });
    assert.deepEqual(out.result, { echoed: 'a' });
    assert.deepEqual(out.usage, { tokens: 100 });

    // Wire shape: POST /plan then POST /step, JSON bodies.
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].path, '/plan');
    assert.equal(mock.requests[0].headers['content-type'], 'application/json');
    assert.equal(mock.requests[1].path, '/step');
    assert.equal(mock.requests[1].body.body.step.id, 'a');
    assert.equal(mock.requests[1].body.body.index, 0);
    // The runTool closure is not serialized onto the wire.
    assert.equal('runTool' in mock.requests[1].body.body, false);
  } finally {
    await mock.close();
  }
});

test('http provider surfaces non-2xx replies as errors', async () => {
  const mock = await startMockServer({ status: 500, planReply: { steps: [] }, stepReply: {} });
  try {
    const provider = createHttpProvider({ baseUrl: mock.baseUrl });
    await assert.rejects(() => provider.plan(), /\/plan replied 500/);
  } finally {
    await mock.close();
  }
});

test('http provider rejects a plan reply without a steps array', async () => {
  const mock = await startMockServer({ planReply: { nope: true } });
  try {
    const provider = createHttpProvider({ baseUrl: mock.baseUrl });
    await assert.rejects(() => provider.plan(), /must carry a `steps` array/);
  } finally {
    await mock.close();
  }
});

test('http provider drives the engine end-to-end to a capped exit', async () => {
  const mock = await startMockServer({
    planReply: {
      steps: [
        { id: 'h-0', demand: { tokens: 400 } },
        { id: 'h-1', demand: { tokens: 400 } },
        { id: 'h-2', demand: { tokens: 400 } },
      ],
    },
    stepReply: (body) => ({ result: { ok: true, step: body.body.step.id }, usage: { tokens: 400 } }),
  });
  try {
    const provider = createHttpProvider({ baseUrl: mock.baseUrl });
    const { engine, budget } = wireEngine({ caps: { tokens: 900 }, model: provider });
    const result = await engine.run();
    assert.equal(result.reason, 'capped');
    assert.deepEqual(
      result.completed.map((c) => c.id),
      ['h-0', 'h-1', 'h-2'],
    );
    assert.equal(budget.toJSON().usage.tokens, 900);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// Tokenizer-optional estimator with calibration
// ---------------------------------------------------------------------------

test('estimator falls back to the chars-per-token heuristic', () => {
  const est = createTokenizerEstimator({ charsPerToken: 4 });
  assert.equal(est.isCalibrated(), false);
  assert.equal(est.factor(), 4);
  const { tokens, method } = est.estimate('x'.repeat(40));
  assert.equal(method, 'heuristic');
  assert.equal(tokens, 10);
  // Empty text still costs at least one token.
  assert.equal(est.estimate('').tokens, 1);
});

test('estimator uses the injected tokenizer when given', () => {
  const est = createTokenizerEstimator({ tokenizer: (t) => t.split(/\s+/).length });
  assert.deepEqual(est.estimate('one two three'), { tokens: 3, method: 'tokenizer' });
  // Calibration is a no-op when a tokenizer is injected: the factor stays
  // at the default.
  const r = est.calibrate([{ text: 'a b', tokens: 2 }]);
  assert.equal(r.factor, 4); // factor unchanged
});

test('estimator.calibrate() fits the heuristic against real counts', () => {
  const est = createTokenizerEstimator({ charsPerToken: 4 });
  // Real counts: 100 chars really tokenize to 20 tokens -> factor 5.
  const r = est.calibrate([
    { text: 'a'.repeat(100), tokens: 20 },
    { text: 'b'.repeat(100), tokens: 20 },
  ]);
  assert.equal(r.factor, 5);
  assert.equal(r.samples, 2);
  assert.equal(est.isCalibrated(), true);
  assert.equal(est.factor(), 5);
  // estimate() now applies the learned factor.
  assert.equal(est.estimate('a'.repeat(100)).tokens, 20);
});

test('estimator.calibrate() rejects malformed samples and empty input', () => {
  const est = createTokenizerEstimator();
  assert.throws(() => est.calibrate('nope'), /array of/);
  assert.throws(() => est.calibrate([{ text: 'a' }]), /bad sample/);
  // Zero real tokens: nothing to learn, default factor kept.
  const r = est.calibrate([{ text: 'abc', tokens: 0 }]);
  assert.equal(r.factor, 4);
  assert.equal(est.isCalibrated(), true);
});

test('estimator rejects a non-positive charsPerToken', () => {
  assert.throws(() => createTokenizerEstimator({ charsPerToken: 0 }), /charsPerToken must be > 0/);
});

test('heuristicTokens is exported and stable', () => {
  assert.equal(heuristicTokens('abcd'), 1);
  assert.equal(heuristicTokens('abcde'), 2);
  assert.equal(heuristicTokens(''), 1);
});