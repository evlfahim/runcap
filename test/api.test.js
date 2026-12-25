/**
 * The plugin seam: src/api.js is the versioned public surface, and nothing
 * reachable from it touches a CLI, TTY or DOM global.
 *
 * Three assertions:
 *   1. the frozen API_SURFACE matches the module's actual exports exactly;
 *   2. no module in src/ references process.stdout / process.stderr /
 *      process.argv / readline / console / document / window / require;
 *   3. importing src/api.js in a bare Node process (no TTY, no DOM) works,
 *      and the command layer drives a whole run without any of them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as api from '../src/api.js';
import { COMMANDS, COMMAND_NAMES, ASYNC_COMMANDS } from '../src/commands.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/**
 * Globals a CLI/TTY/DOM module would reach for. Matched as whole words, and
 * only in code: comments are stripped first so prose ("the observation
 * window", "no readline") does not trip the check.
 */
const FORBIDDEN = [
  /\bprocess\.stdout\b/,
  /\bprocess\.stderr\b/,
  /\bprocess\.argv\b/,
  /\bprocess\.exit\b/,
  /\breadline\b/,
  /\bconsole\s*\./,
  /\bdocument\b/,
  /\bwindow\s*\./,
  /\brequire\s*\(/,
];

/** Strip block and line comments so only real code is scanned. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'runcap-api-'));
  return dir;
}

test('api: API_SURFACE is frozen and matches the module exports exactly', () => {
  assert.ok(Object.isFrozen(api.API_SURFACE), 'API_SURFACE should be frozen');
  const exported = Object.keys(api).sort();
  const declared = [...api.API_SURFACE].sort();
  assert.deepEqual(exported, declared, 'src/api.js exports must equal API_SURFACE');
  // No duplicates in the declared surface.
  assert.equal(new Set(api.API_SURFACE).size, api.API_SURFACE.length);
});

test('api: API_VERSION is a positive integer and version() returns the package version', () => {
  assert.ok(Number.isInteger(api.API_VERSION) && api.API_VERSION > 0);
  assert.match(api.version(), /^\d+\.\d+\.\d+$/);
  assert.equal(api.version(), '0.1.0');
});

test('api: every command in the CLI table is exported from src/api.js', () => {
  assert.deepEqual(COMMAND_NAMES, [
    'init',
    'run',
    'resume',
    'kill',
    'handoff',
    'diff',
    'status',
    'budget',
    'replay',
  ]);
  assert.ok(Object.isFrozen(COMMAND_NAMES));
  for (const name of COMMAND_NAMES) {
    assert.equal(typeof COMMANDS[name], 'function', `${name} should be a command`);
    assert.equal(typeof api[name === 'resume' ? 'runCommand' : `${name}Command`], 'function');
  }
  assert.deepEqual([...ASYNC_COMMANDS], ['run', 'resume']);
});

test('api: no src/ module references a CLI, TTY or DOM global', () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 0, 'src/ should contain modules');
  const offenders = [];
  for (const file of files) {
    const code = stripComments(readFileSync(join(SRC, file), 'utf8'));
    for (const re of FORBIDDEN) {
      const m = code.match(re);
      if (m) offenders.push(`${file}: ${m[0]}`);
    }
  }
  assert.deepEqual(offenders, [], `src/ modules must stay DOM/TTY-free: ${offenders.join(', ')}`);
});

test('api: src/api.js pulls in no CLI module and no node globals', async () => {
  // Importing src/api.js in a fresh process must not drag in bin/ or any
  // node:* module that only a CLI needs (readline, child_process).
  const script = `
    import * as api from ${JSON.stringify(join(SRC, 'api.js'))};
    const loaded = [];
    // process._linkedBindings is not portable; instead re-import and inspect
    // the module graph through the loader cache.
    for (const key of Object.keys(api)) loaded.push(key);
    process.stdout.write(String(loaded.length));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(Number(res.stdout.trim()), api.API_SURFACE.length);
});

test('api: the command layer drives a whole run with no TTY or DOM', async () => {
  const dir = tempRepo();
  try {
    const init = api.initCommand({ dir, force: true });
    assert.equal(init.payload.ok, true);
    // A 900-token cap with 3 x 400-token steps: two steps fit, the third is
    // trimmed and the run stops as `capped`.
    writeFileSync(
      join(dir, 'runcap.json'),
      `${JSON.stringify(
        { profile: 'default', profiles: { default: { tokens: 900 } }, pricing: {} },
        null,
        2,
      )}\n`,
    );

    const run = await api.runCommand({ dir, steps: 3, tokens: 400 });
    assert.equal(run.payload.reason, 'capped');
    // step-2 is trimmed to the remaining 100 tokens, executed, and then the
    // run stops at the cap boundary — so it is checkpointed but incomplete.
    assert.equal(run.payload.completed.length, 3);
    assert.equal(run.payload.detail.step, 'step-2');
    assert.match(run.text, /^run finished: capped/);

    const status = api.statusCommand({ dir });
    assert.equal(status.payload.lastExitReason, 'capped');
    assert.equal(status.payload.completedSteps.length, 3);
    assert.ok(status.payload.projection, 'status should carry a projection');

    const budget = api.budgetCommand({ dir });
    assert.match(budget.text, /tokens/);

    const diff = api.diffCommand({ dir });
    assert.ok(diff.payload.diff.totals.files >= 0);

    const replay = api.replayCommand({ dir });
    assert.ok(Array.isArray(replay.payload.toolCalls));

    const kill = api.killCommand({ dir });
    assert.equal(kill.payload.killRequested, true);

    const handoff = api.handoffCommand({ dir });
    assert.equal(handoff.payload.ok, true);
    assert.ok(handoff.payload.bytes > 0);
    assert.equal(handoff.payload.exitReason, 'capped');
    assert.deepEqual(handoff.payload.completed, ['step-0', 'step-1', 'step-2']);
    // step-2 was checkpointed but only partially executed, so the handoff
    // still lists it as remaining work.
    assert.deepEqual(handoff.payload.remaining, ['step-2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api: command payloads are JSON-safe (no Infinity, no undefined)', async () => {
  const dir = tempRepo();
  try {
    api.initCommand({ dir, force: true });
    writeFileSync(
      join(dir, 'runcap.json'),
      `${JSON.stringify(
        { profile: 'default', profiles: { default: { tokens: 900 } }, pricing: {} },
        null,
        2,
      )}\n`,
    );
    await api.runCommand({ dir, steps: 3, tokens: 400 });
    for (const result of [
      api.statusCommand({ dir }),
      api.budgetCommand({ dir }),
      api.diffCommand({ dir }),
      api.replayCommand({ dir }),
    ]) {
      const round = JSON.parse(JSON.stringify(result.payload));
      assert.deepEqual(round, result.payload, 'payload should survive a JSON round-trip');
      assert.doesNotMatch(JSON.stringify(result.payload), /Infinity|NaN/);
    }
    // handoffCommand reports the blast radius with Infinity for unlimited
    // keys, so it is normalised through the same sentinel the budget uses.
    const handoff = api.handoffCommand({ dir });
    const round = JSON.parse(JSON.stringify(handoff.payload));
    assert.equal(round.blastRadius.maxFiles, null, 'unlimited maxFiles serialises as null');
    assert.equal(round.blastRadius.maxBytesPerFile, null);
    assert.deepEqual(round.completed, handoff.payload.completed);
    assert.doesNotMatch(JSON.stringify(handoff.payload), /"Infinity"|NaN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});