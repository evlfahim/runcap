#!/usr/bin/env node
/**
 * runcap demo: a scripted three-step task that gets capped mid-run, resumed,
 * and handed back.
 *
 * The demo drives the real CLI (bin/runcap.js) against a throwaway project
 * directory in the OS temp folder, so it exercises the same code paths a
 * user would:
 *
 *   1. init    scaffold a runcap.json with a 900-token cap
 *   2. run     a three-step task, 400 tokens per step, each step writing a
 *             file through an idempotent tool call
 *             → step-0 and step-1 complete; step-2 is trimmed to the
 *               remaining 100 tokens and the run ends with reason 'capped'
 *   3. resume  the cap is raised to 1000 tokens; the checkpointed steps are
 *             skipped, the recorded tool calls are replayed (the write tool
 *             runs exactly once per step), and the run ends 'done'
 *   4. handoff write HANDOFF.md with the diff stat, budget spent vs capped
 *             and completed vs remaining work
 *   5. diff    render the diff of everything the run touched and save it as
 *             a non-empty diff artifact (DIFF.txt)
 *
 * The demo exits 0 when every assertion holds, and prints a short narrative
 * of what happened at each phase.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const BIN = join(here, '..', '..', 'bin', 'runcap.js');

/** Run the CLI in `dir`; throws on a non-zero exit. */
function runcap(args, dir) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(
      `runcap ${args.join(' ')} exited ${res.status}\n${res.stderr || res.stdout}`,
    );
  }
  return res.stdout;
}

/** Run the CLI with --json and parse the payload. */
function runcapJson(args, dir) {
  return JSON.parse(runcap([...args, '--json'], dir));
}

function assert(cond, message) {
  if (!cond) throw new Error(`demo assertion failed: ${message}`);
}

function main() {
  const dir = mkdtempSync(join(tmpdir(), 'runcap-demo-'));
  try {
    // -- 1. init: a 900-token cap ------------------------------------------------
    runcap(['init'], dir);
    const cfg = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    cfg.profiles.default.tokens = 900;
    writeFileSync(join(dir, 'runcap.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    console.log('1. init    — runcap.json scaffolded with a 900-token cap');

    // -- 2. run: capped mid-run --------------------------------------------------
    const run1 = runcapJson(['run', '--steps', '3', '--tokens', '400', '--write-files'], dir);
    assert(run1.ok === true, 'run must report ok');
    assert(run1.reason === 'capped', `first run must end capped, got "${run1.reason}"`);
    const done1 = run1.completed.map((c) => c.id);
    assert(
      done1.includes('step-0') && done1.includes('step-1'),
      `step-0 and step-1 must complete, got ${JSON.stringify(done1)}`,
    );
    assert(
      run1.detail && run1.detail.step === 'step-2',
      'the cap must land on step-2',
    );
    assert(
      run1.detail.trimmed && run1.detail.trimmed.some((t) => t.dim === 'tokens'),
      'step-2 must be trimmed on the tokens dimension',
    );
    console.log(
      `2. run     — capped mid-run: ${done1.join(', ')} completed, ` +
        `step-2 trimmed to the remaining 100 tokens (exit reason: capped)`,
    );

    // -- 3. resume: raise the cap and finish -------------------------------------
    const cfg2 = JSON.parse(readFileSync(join(dir, 'runcap.json'), 'utf8'));
    cfg2.profiles.default.tokens = 1000;
    writeFileSync(join(dir, 'runcap.json'), `${JSON.stringify(cfg2, null, 2)}\n`);
    const run2 = runcapJson(['resume', '--steps', '3', '--tokens', '400', '--write-files'], dir);
    assert(run2.ok === true, 'resume must report ok');
    assert(run2.reason === 'done', `resume must end done, got "${run2.reason}"`);
    const done2 = run2.completed.map((c) => c.id);
    assert(
      done2.includes('step-2'),
      `resume must complete step-2, got ${JSON.stringify(done2)}`,
    );
    const resumed = run2.completed.filter((c) => c.resumed);
    assert(
      resumed.length === 3 && resumed.every((c) => c.resumed),
      'every step must be replayed from its checkpoint on resume',
    );
    // The write tool ran exactly once per step: the recorded tool calls are
    // replayed by idempotency hash instead of re-executed.
    const replay = runcapJson(['replay'], dir);
    const writes = replay.toolCalls.filter((t) => t.name === 'write');
    assert(
      writes.length === 3,
      `the write tool must be recorded exactly once per step, got ${writes.length}`,
    );
    console.log(
      `3. resume  — cap raised to 1000 tokens; all three steps replayed from ` +
        `checkpoints (exit reason: done, ${writes.length} recorded tool calls)`,
    );

    // -- 4. handoff: hand the run back -------------------------------------------
    const handoff = runcapJson(['handoff'], dir);
    assert(handoff.ok === true, 'handoff must report ok');
    assert(handoff.exitReason === 'done', 'handoff must report the final exit reason');
    const md = readFileSync(join(dir, 'HANDOFF.md'), 'utf8');
    assert(md.length > 0, 'HANDOFF.md must be non-empty');
    assert(md.includes('## Diff stat'), 'HANDOFF.md must carry the diff stat');
    assert(md.includes('## Budget'), 'HANDOFF.md must carry budget spent vs capped');
    assert(md.includes('## Work'), 'HANDOFF.md must carry completed vs remaining work');
    // The handoff's diff stat covers the full run's footprint (rendered
    // against the first run's workspace snapshot): three written files.
    assert(
      handoff.diffStat && handoff.diffStat.files >= 3,
      `the handoff diff stat must cover the three written files, got ${JSON.stringify(handoff.diffStat)}`,
    );
    console.log(
      `4. handoff — HANDOFF.md written (${handoff.bytes} bytes) with diff stat, ` +
        'budget spent vs capped and completed vs remaining work',
    );

    // -- 5. diff: the artifact of everything the run touched ----------------------
    const diff = runcapJson(['diff'], dir);
    assert(diff.ok === true, 'diff must report ok');
    // The diff is rendered against the most recent workspace snapshot (taken
    // at the start of the resume), so it covers the files the resumed run
    // touched; the full run's footprint is asserted through the handoff's
    // diff stat, which is rendered against the first run's snapshot.
    assert(
      diff.diff.totals.files >= 1 && diff.diff.totals.added >= 1,
      `the diff must cover the files the run touched, got ${JSON.stringify(diff.diff.totals)}`,
    );
    const artifact = join(dir, 'DIFF.txt');
    writeFileSync(artifact, `${diff.text}\n`);
    assert(
      existsSync(artifact) && readFileSync(artifact, 'utf8').trim().length > 0,
      'the diff artifact must be non-empty',
    );
    console.log(
      `5. diff    — ${diff.diff.totals.files} file(s) changed ` +
        `(${diff.diff.totals.added} added), saved to DIFF.txt`,
    );

    console.log('\ndemo ok — capped mid-run, resumed, handed back.');
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exitCode = main();