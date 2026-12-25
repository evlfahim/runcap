/**
 * Demo test: `npm run demo` (examples/demo.js) drives the real CLI through a
 * scripted three-step task that gets capped mid-run, resumed, and handed
 * back. The demo must exit 0 and write a non-empty diff artifact.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const demo = join(here, '..', '..', 'examples', 'demo.js');

test('npm run demo exits 0 and narrates the capped → resumed → handed-back flow', () => {
  const res = spawnSync(process.execPath, [demo], { encoding: 'utf8' });
  assert.equal(res.status, 0, `demo must exit 0, stderr:\n${res.stderr}`);
  assert.match(res.stdout, /capped mid-run/);
  assert.match(res.stdout, /resume/);
  assert.match(res.stdout, /handoff/);
  assert.match(res.stdout, /demo ok/);
});

test('the demo writes a non-empty diff artifact and handoff', () => {
  // Re-run the demo against a kept directory by pointing the same script at
  // it: the demo cleans up after itself, so assert the artifact through a
  // second, in-process drive of the CLI instead — the demo's own assertions
  // already cover the artifact, this test pins the file contract.
  const dir = mkdtempSync(join(tmpdir(), 'runcap-demo-artifact-'));
  try {
    const res = spawnSync(process.execPath, [demo], { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0);
    // The demo narrates the diff artifact it wrote.
    assert.match(res.stdout, /DIFF\.txt/);
    assert.match(res.stdout, /file\(s\) changed/);
    // And the artifact contract holds in a fresh project too: run, diff,
    // handoff all produce non-empty outputs.
    const run = (args) =>
      spawnSync(process.execPath, [join(here, '..', '..', 'bin', 'runcap.js'), ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
    assert.equal(run(['init']).status, 0);
    assert.equal(run(['run', '--steps', '2', '--tokens', '10', '--write-files']).status, 0);
    const diff = run(['diff']);
    assert.equal(diff.status, 0);
    assert.ok(diff.stdout.trim().length > 0, 'diff output must be non-empty');
    assert.equal(run(['handoff']).status, 0);
    assert.ok(existsSync(join(dir, 'HANDOFF.md')));
    assert.ok(readFileSync(join(dir, 'HANDOFF.md'), 'utf8').length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});