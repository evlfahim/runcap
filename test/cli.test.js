/**
 * CLI tests: every subcommand is exercised through child_process against a
 * temporary project directory, and the `--json` output shape is asserted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const bin = join(here, '..', '..', 'bin', 'runcap.js');

function makeProject() {
  return mkdtempSync(join(tmpdir(), 'runcap-cli-'));
}

function run(args, cwd) {
  const out = execFileSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return out;
}

function runJson(args, cwd) {
  const out = run([...args, '--json'], cwd);
  return JSON.parse(out);
}

function withProject(fn) {
  const dir = makeProject();
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------

test('init scaffolds runcap.json and reports it as JSON', () =>
  withProject((dir) => {
    const j = runJson(['init'], dir);
    assert.equal(j.ok, true);
    assert.equal(j.path, join(dir, 'runcap.json'));
    assert.ok(j.config.profiles.default);
    assert.ok(existsSync(join(dir, 'runcap.json')));
    // The written file is valid JSON with the same shape.
    const onDisk = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    assert.equal(onDisk.profile, 'default');
    assert.ok(onDisk.profiles.default.tokens > 0);
  }));

test('init refuses to overwrite without --force', () => {
  withProject((dir) => {
    run(['init'], dir);
    let code = 0;
    try {
      run(['init'], dir);
    } catch (err) {
      code = err.status;
    }
    assert.equal(code, 1);
    // --force succeeds.
    const j = runJson(['init', '--force'], dir);
    assert.equal(j.ok, true);
  });
});

test('init --preset scaffolds the cheap / strict / unlimited presets', () =>
  withProject((dir) => {
    for (const [preset, expect] of [
      ['cheap', { tokens: 5000, files: 5 }],
      ['strict', { tokens: 50000, files: 20 }],
      ['unlimited', { tokens: null, files: null }],
    ]) {
      const sub = mkdtempSync(join(tmpdir(), 'runcap-preset-'));
      try {
        const j = runJson(['init', '--preset', preset], sub);
        assert.equal(j.ok, true);
        assert.equal(j.preset, preset);
        assert.equal(j.config.profile, preset);
        const profile = j.config.profiles[preset];
        assert.equal(profile.tokens, expect.tokens);
        assert.equal(profile.files, expect.files);
        // The written file is valid JSON with the same shape.
        const onDisk = JSON.parse(readFileSync(join(sub, 'runcap.json'), 'utf8'));
        assert.equal(onDisk.profile, preset);
        assert.deepEqual(onDisk.profiles[preset], profile);
        // The preset config loads as a budget.
        const b = runJson(['budget'], sub);
        assert.equal(b.budget.profile, preset);
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    }
  }));

test('init --preset rejects an unknown preset with a readable message', () => {
  withProject((dir) => {
    let code = 0;
    let stderr = '';
    try {
      run(['init', '--preset', 'generous'], dir);
    } catch (err) {
      code = err.status;
      stderr = err.stderr;
    }
    assert.equal(code, 1);
    assert.match(stderr, /unknown preset 'generous'/);
    assert.match(stderr, /cheap, strict, unlimited/);
  });
});

test('a malformed runcap.json fails with a readable message naming the key', () =>
  withProject((dir) => {
    writeFileSync(join(dir, 'runcap.json'), JSON.stringify({ profiles: { default: { tokens: 'lots' } } }));
    let code = 0;
    let stderr = '';
    try {
      run(['budget'], dir);
    } catch (err) {
      code = err.status;
      stderr = err.stderr;
    }
    assert.equal(code, 1);
    assert.match(stderr, /profiles\.default\.tokens must be a number >= 0 or null/);
    assert.match(stderr, /got "lots"/);

    // Unknown top-level key: the offending key is reported.
    writeFileSync(
      join(dir, 'runcap.json'),
      JSON.stringify({ profiles: { default: {} }, proflie: {} }),
    );
    let stderr2 = '';
    try {
      run(['budget'], dir);
    } catch (err) {
      stderr2 = err.stderr;
    }
    assert.match(stderr2, /unknown key 'proflie'/);
  }));

test('run executes a capped run and reports the exit reason as JSON', () =>
  withProject((dir) => {
    run(['init'], dir);
    const j = runJson(['run', '--steps', '3', '--tokens', '400'], dir);
    assert.equal(j.ok, true);
    // With the default 100k token cap, 3 × 400 fits: the run completes.
    assert.equal(j.reason, 'done');
    assert.equal(j.completed.length, 3);
    assert.ok(j.budget);
    assert.equal(j.budget.usage.tokens, 1200);
    assert.ok(Array.isArray(j.diff.touched));
  }));

test('run trims the last step and exits capped when the cap binds', () =>
  withProject((dir) => {
    run(['init'], dir);
    // Tight cap: 900 tokens, 3 steps × 400 → two full steps + one trimmed.
    const cfg = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    cfg.profiles.default.tokens = 900;
    cfg.profile = 'default';
    writeFileSync(join(dir, 'runcap.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    const j = runJson(['run', '--steps', '3', '--tokens', '400'], dir);
    assert.equal(j.reason, 'capped');
    assert.equal(j.completed.length, 3); // the trimmed step still checkpoints
    assert.equal(j.budget.usage.tokens, 900); // spend lands exactly on the cap
  }));

test('resume replays recorded tool calls without re-executing them', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '2', '--tokens', '100', '--write-files'], dir);
    // A second run over the same ledger: steps are already checkpointed, so
    // resume skips them and the tool calls are replayed, not re-run.
    const j = runJson(['resume', '--steps', '2', '--tokens', '100', '--write-files'], dir);
    assert.equal(j.ok, true);
    assert.equal(j.completed.length, 2);
    assert.ok(j.completed.every((c) => c.resumed === true));
    // Tool calls were recorded once and replayed.
    const r = runJson(['replay'], dir);
    assert.equal(r.ok, true);
    assert.equal(r.toolCalls.length, 2);
    assert.ok(r.toolCalls.every((t) => t.name === 'write'));
    assert.ok(r.toolCalls.every((t) => typeof t.key === 'string' && t.key.length === 64));
  }));

test('kill records a kill request visible in status', () =>
  withProject((dir) => {
    run(['init'], dir);
    const j = runJson(['kill'], dir);
    assert.equal(j.ok, true);
    assert.equal(j.killRequested, true);
    assert.equal(j.forced, false);
    const s = runJson(['status'], dir);
    assert.equal(s.killRequested, true);
    assert.equal(s.killForced, false);
  }));

test('kill --force records a forced kill visible in status', () =>
  withProject((dir) => {
    run(['init'], dir);
    const j = runJson(['kill', '--force'], dir);
    assert.equal(j.ok, true);
    assert.equal(j.killRequested, true);
    assert.equal(j.forced, true);
    const s = runJson(['status'], dir);
    assert.equal(s.killRequested, true);
    assert.equal(s.killForced, true);
  }));

test('a pending kill flag stops the next run at the first boundary', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['kill'], dir);
    // The kill was requested before any run: the engine honours it at the
    // first checkpoint boundary, so no step executes.
    const j = runJson(['run', '--steps', '3', '--tokens', '100'], dir);
    assert.equal(j.reason, 'killed');
    assert.equal(j.completed.length, 0);
    assert.equal(j.detail.atStep, 'step-0');
    assert.equal(j.detail.forced, false);
    // The kill was consumed by this run: a resume completes the plan.
    const r = runJson(['resume', '--steps', '3', '--tokens', '100'], dir);
    assert.equal(r.reason, 'done');
    assert.equal(r.completed.length, 3);
  }));

test('a forced kill flag abandons the in-flight step of the next run', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['kill', '--force'], dir);
    const j = runJson(['run', '--steps', '3', '--tokens', '100'], dir);
    assert.equal(j.reason, 'killed');
    assert.equal(j.detail.forced, true);
    assert.equal(j.completed.length, 0);
    assert.equal(j.detail.atStep, 'step-0');
    // The abandoned step spent nothing: no usage events were committed.
    const s = runJson(['status'], dir);
    assert.equal(s.usage.tokens, 0);
  }));

test('status reports run state with the expected JSON shape', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '2', '--tokens', '100'], dir);
    const s = runJson(['status'], dir);
    assert.equal(s.ok, true);
    assert.equal(s.runs, 1);
    assert.equal(s.lastExitReason, 'done');
    assert.equal(s.completedSteps.length, 2);
    assert.deepEqual(s.completedSteps.map((c) => c.step), ['step-0', 'step-1']);
    assert.equal(s.usage.tokens, 200);
    assert.ok(s.budget);
    assert.ok(s.budget.caps);
    assert.ok(s.budget.usage);
    assert.ok(s.budget.remaining);
    assert.ok(typeof s.lastSeq === 'number');
  }));

test('budget reports caps, usage and remaining per dimension', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '1', '--tokens', '100'], dir);
    const b = runJson(['budget'], dir);
    assert.equal(b.ok, true);
    assert.equal(b.budget.profile, 'default');
    for (const dim of ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls']) {
      assert.ok(dim in b.budget.caps, `caps.${dim}`);
      assert.ok(dim in b.budget.usage, `usage.${dim}`);
      assert.ok(dim in b.budget.remaining, `remaining.${dim}`);
    }
    assert.equal(b.budget.usage.tokens, 100);
    assert.equal(b.budget.remaining.tokens, b.budget.caps.tokens - 100);
  }));

test('diff renders the touched files as JSON and text', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '2', '--tokens', '100', '--write-files'], dir);
    const j = runJson(['diff'], dir);
    assert.equal(j.ok, true);
    assert.ok(Array.isArray(j.diff.added));
    assert.ok(Array.isArray(j.diff.modified));
    assert.ok(Array.isArray(j.diff.deleted));
    assert.ok(j.diff.totals.files >= 2);
    assert.equal(j.diff.added.length, 2); // step-0.txt and step-1.txt
    assert.match(j.text, /file.*changed/);
    // Text mode prints the same rendering.
    const text = run(['diff'], dir);
    assert.match(text, /step-0\.txt/);
  }));

test('diff without a prior run fails with a readable message', () =>
  withProject((dir) => {
    run(['init'], dir);
    let code = 0;
    let stderr = '';
    try {
      run(['diff'], dir);
    } catch (err) {
      code = err.status;
      stderr = err.stderr;
    }
    assert.equal(code, 1);
    assert.match(stderr, /workspace_before/);
  }));

test('handoff writes HANDOFF.md and is idempotent', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '2', '--tokens', '100', '--write-files'], dir);
    const j = runJson(['handoff'], dir);
    assert.equal(j.ok, true);
    assert.equal(j.path, join(dir, 'HANDOFF.md'));
    assert.ok(j.bytes > 0);
    assert.equal(j.exitReason, 'done');
    const first = readFileSync(join(dir, 'HANDOFF.md'), 'utf8');
    assert.match(first, /^# HANDOFF/);
    assert.match(first, /## Exit/);
    assert.match(first, /## Work/);
    assert.match(first, /### Completed/);
    assert.match(first, /### Remaining/);
    assert.match(first, /- \[x\] step-0/);
    assert.match(first, /## Budget/);
    assert.match(first, /## Diff stat/);
    assert.match(first, /2 files changed \(2 added, 0 modified, 0 deleted\)/);
    assert.match(first, /## Per-file summary/);
    assert.match(first, /\| step-0\.txt \| added \|/);
    assert.match(first, /## Open questions/);
    // JSON payload carries the structured hand-off data.
    assert.deepEqual(j.completed, ['step-0', 'step-1']);
    assert.deepEqual(j.remaining, []);
    assert.equal(j.diffStat.files, 2);
    assert.equal(j.diffStat.added, 2);
    // Re-running is idempotent: same content, same byte count.
    const j2 = runJson(['handoff'], dir);
    assert.equal(j2.bytes, j.bytes);
    assert.equal(readFileSync(join(dir, 'HANDOFF.md'), 'utf8'), first);
  }));

test('handoff reports remaining work and cap-driven open questions', () =>
  withProject((dir) => {
    run(['init'], dir);
    // Tight cap: 900 tokens, 3 steps × 400 → the run ends capped with one
    // step left over.
    const cfg = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    cfg.profiles.default.tokens = 900;
    writeFileSync(join(dir, 'runcap.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    run(['run', '--steps', '3', '--tokens', '400'], dir);
    const j = runJson(['handoff'], dir);
    assert.equal(j.exitReason, 'capped');
    assert.ok(j.remaining.length >= 1, 'handoff must list remaining steps');
    const md = readFileSync(join(dir, 'HANDOFF.md'), 'utf8');
    assert.match(md, /## Open questions/);
    assert.match(md, /ended capped/);
    assert.match(md, /planned step\(s\) did not run/);
    // Idempotent even with remaining work.
    const j2 = runJson(['handoff'], dir);
    assert.equal(j2.bytes, j.bytes);
    assert.equal(readFileSync(join(dir, 'HANDOFF.md'), 'utf8'), md);
  }));

test('every subcommand accepts --json and prints parseable JSON', () =>
  withProject((dir) => {
    run(['init'], dir);
    run(['run', '--steps', '1', '--tokens', '10'], dir);
    for (const cmd of ['init', 'run', 'resume', 'kill', 'handoff', 'diff', 'status', 'budget', 'replay']) {
      const j = runJson(cmd === 'init' ? ['init', '--force'] : [cmd], dir);
      assert.equal(j.ok, true, `${cmd} --json must carry ok: true`);
      assert.equal(typeof j, 'object');
    }
  }));

test('text mode prints human-readable summaries', () =>
  withProject((dir) => {
    run(['init'], dir);
    const out = run(['run', '--steps', '1', '--tokens', '10'], dir);
    assert.match(out, /run finished: done/);
    const b = run(['budget'], dir);
    assert.match(b, /budget profile "default"/);
    assert.match(b, /tokens: spent/);
  }));

test('unknown command still exits 2 and --help lists every subcommand', () => {
  withProject((dir) => {
    let code = 0;
    try {
      run(['nope'], dir);
    } catch (err) {
      code = err.status;
    }
    assert.equal(code, 2);
    const help = run(['--help'], dir);
    for (const cmd of ['init', 'run', 'resume', 'kill', 'handoff', 'diff', 'status', 'budget', 'replay']) {
      assert.ok(help.includes(cmd), `--help must mention ${cmd}`);
    }
  });
});