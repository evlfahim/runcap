/**
 * runcap checkpoint: step cursor + idempotent tool-call replay.
 *
 * Checkpoints are events in the append-only ledger (src/ledger.js), so a
 * checkpointed run survives a kill and resumes exactly where it stopped:
 *
 *   step_done   { step, index, result }        a step finished and verified
 *   tool_call   { key, name, args, result }    a tool call and its result,
 *                                              keyed by an idempotency hash
 *
 * The idempotency key is sha256 over a canonical JSON encoding of
 * (name, args). On resume, `runTool` looks the key up in the recorded log
 * and replays the stored result *without re-executing* the tool, so a
 * side-effecting tool (file write, API call, shell command) runs exactly
 * once per (name, args) pair even across kills and restarts.
 */
import { createHash } from 'node:crypto';

/**
 * Canonical JSON: object keys sorted recursively, so {a:1,b:2} and {b:2,a:1}
 * hash identically. Arrays keep order. undefined values are dropped.
 */
function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonical(value[k])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Idempotency hash for a tool call: sha256 of canonical(name + args).
 * Returns a hex digest string.
 */
export function idempotencyKey(name, args = {}) {
  const payload = canonical({ name, args });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Create (or reopen) a checkpoint store backed by a ledger.
 *
 * @param {object} opts
 * @param {object} opts.ledger  a ledger handle from createLedger()
 * @returns checkpoint handle
 */
export function createCheckpoint({ ledger } = {}) {
  if (!ledger || typeof ledger.append !== 'function') {
    throw new Error('createCheckpoint: ledger is required');
  }

  /**
   * Rebuild in-memory state by replaying the ledger. Called lazily on first
   * use; safe to call again after a fresh handle is created over the same
   * directory (i.e. after a kill + restart).
   */
  function rebuild() {
    const { events } = ledger.read();
    const state = {
      /** Ordered list of completed steps: { step, index, result, seq }. */
      completedSteps: [],
      /** Highest completed step index (-1 when nothing finished). */
      lastIndex: -1,
      /** idempotency key -> { key, name, args, result, seq }. */
      toolCalls: new Map(),
    };
    for (const ev of events) {
      if (ev.type === 'step_done') {
        const entry = {
          step: ev.data.step,
          index: ev.data.index,
          result: ev.data.result,
          seq: ev.seq,
        };
        state.completedSteps.push(entry);
        state.lastIndex = Math.max(state.lastIndex, ev.data.index);
      } else if (ev.type === 'tool_call') {
        state.toolCalls.set(ev.data.key, {
          key: ev.data.key,
          name: ev.data.name,
          args: ev.data.args,
          result: ev.data.result,
          seq: ev.seq,
        });
      }
    }
    return state;
  }

  let state = null;
  function S() {
    if (!state) state = rebuild();
    return state;
  }

  /**
   * Current step cursor: what has finished and what comes next.
   */
  function cursor() {
    const s = S();
    return {
      completedSteps: s.completedSteps.map((e) => ({
        step: e.step,
        index: e.index,
        result: e.result,
      })),
      lastIndex: s.lastIndex,
      nextIndex: s.lastIndex + 1,
      isDone: (stepId) =>
        s.completedSteps.some((e) => e.step === stepId),
    };
  }

  /**
   * Mark a step done. Appends a step_done event to the ledger.
   */
  function recordStepDone(stepId, index, result = null) {
    if (typeof stepId !== 'string' || !stepId) {
      throw new Error('recordStepDone: step id is required');
    }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw new Error('recordStepDone: index must be a non-negative integer');
    }
    const s = S();
    if (s.completedSteps.some((e) => e.step === stepId)) {
      throw new Error(`recordStepDone: step "${stepId}" already checkpointed`);
    }
    const ev = ledger.append('step_done', { step: stepId, index, result });
    s.completedSteps.push({ step: stepId, index, result, seq: ev.seq });
    s.lastIndex = Math.max(s.lastIndex, index);
    return ev;
  }

  /**
   * Look up a recorded tool call by (name, args). Returns the recorded
   * entry or null.
   */
  function lookupTool(name, args = {}) {
    const key = idempotencyKey(name, args);
    return S().toolCalls.get(key) || null;
  }

  /**
   * Run a tool exactly once per (name, args):
   *  - if a recorded result exists for the idempotency key, replay it and
   *    report replayed: true (fn is NOT called);
   *  - otherwise call fn(), record the result in the ledger, and report
   *    replayed: false.
   *
   * @param {string} name  tool name
   * @param {object} args  tool arguments (canonicalized for the hash)
   * @param {() => any} fn the tool implementation
   */
  function runTool(name, args, fn) {
    if (typeof name !== 'string' || !name) {
      throw new Error('runTool: name is required');
    }
    if (typeof fn !== 'function') {
      throw new Error('runTool: fn is required');
    }
    const key = idempotencyKey(name, args);
    const recorded = S().toolCalls.get(key);
    if (recorded) {
      return { key, name, args, result: recorded.result, replayed: true };
    }
    const result = fn();
    const ev = ledger.append('tool_call', { key, name, args, result });
    S().toolCalls.set(key, { key, name, args, result, seq: ev.seq });
    return { key, name, args, result, replayed: false };
  }

  /**
   * Resume: rebuild state from the ledger and return the cursor plus the
   * recorded tool-call count. Used after a kill/restart to pick up where
   * the run stopped.
   */
  function resume() {
    state = rebuild();
    const c = cursor();
    return { ...c, toolCalls: state.toolCalls.size };
  }

  return {
    cursor,
    recordStepDone,
    lookupTool,
    runTool,
    resume,
    idempotencyKey,
  };
}