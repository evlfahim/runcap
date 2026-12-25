import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createWorkspace,
  renderDiff,
  matchGlob,
  globToRegExp,
} from '../src/workspace.js';
import * as api from '../src/api.js';

/**
 * Build a fixture repo with a known mutation set:
 *   before:  keep.txt (A), edit.txt (B), gone.txt (C), sub/nested.txt (D)
 *   after:   keep.txt (A), edit.txt (B'), gone.txt deleted,
 *            sub/nested.txt (D), new.txt (E), sub/deep/deeper.txt (F)
 */
function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'runcap-ws-'));
  writeFileSync(join(dir, 'keep.txt'), 'unchanged\n');
  writeFileSync(join(dir, 'edit.txt'), 'before\n');
  writeFileSync(join(dir, 'gone.txt'), 'delete me\n');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'nested.txt'), 'nested\n');
  // ignored dirs must not appear in snapshots
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'node_modules', 'dep.js'), 'module.exports = 1;\n');
  return dir;
}

function mutate(dir) {
  writeFileSync(join(dir, 'edit.txt'), 'after and longer\n'); // modified
  unlinkSync(join(dir, 'gone.txt')); // deleted
  writeFileSync(join(dir, 'new.txt'), 'brand new\n'); // added
  mkdirSync(join(dir, 'sub', 'deep'));
  writeFileSync(join(dir, 'sub', 'deep', 'deeper.txt'), 'deep\n'); // added
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('snapshot: records every file with byte size and content hash', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir });
    const snap = ws.snapshot();
    const paths = Object.keys(snap.files).sort();
    assert.deepEqual(paths, ['edit.txt', 'gone.txt', 'keep.txt', 'sub/nested.txt']);
    assert.equal(snap.files['keep.txt'].bytes, 'unchanged\n'.length);
    assert.match(snap.files['keep.txt'].hash, /^[0-9a-f]{64}$/);
  } finally {
    cleanup(dir);
  }
});

test('snapshot: skips .git, node_modules and .runcap by default', () => {
  const dir = fixtureRepo();
  try {
    mkdirSync(join(dir, '.runcap'));
    writeFileSync(join(dir, '.runcap', 'events.jsonl'), '{}\n');
    const ws = createWorkspace({ root: dir });
    const paths = Object.keys(ws.snapshot().files);
    assert.ok(!paths.some((p) => p.startsWith('.git/')));
    assert.ok(!paths.some((p) => p.startsWith('node_modules/')));
    assert.ok(!paths.some((p) => p.startsWith('.runcap/')));
  } finally {
    cleanup(dir);
  }
});

test('diff: classifies the known mutation set with byte deltas', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir });
    const before = ws.snapshot();
    mutate(dir);
    const d = ws.diff(before);

    assert.deepEqual(d.added.map((f) => f.path), [
      'new.txt',
      'sub/deep/deeper.txt',
    ]);
    assert.deepEqual(d.deleted.map((f) => f.path), ['gone.txt']);
    assert.deepEqual(d.modified.map((f) => f.path), ['edit.txt']);

    const edit = d.modified[0];
    assert.equal(edit.beforeBytes, 'before\n'.length);
    assert.equal(edit.afterBytes, 'after and longer\n'.length);
    assert.equal(edit.deltaBytes, 'after and longer\n'.length - 'before\n'.length);

    assert.deepEqual(d.totals, {
      files: 4,
      added: 2,
      modified: 1,
      deleted: 1,
      bytesAdded: 'brand new\n'.length + 'deep\n'.length + edit.deltaBytes,
      bytesDeleted: 'delete me\n'.length,
      netBytes:
        'brand new\n'.length + 'deep\n'.length + edit.deltaBytes - 'delete me\n'.length,
    });
    assert.deepEqual(d.touched, [
      'edit.txt',
      'gone.txt',
      'new.txt',
      'sub/deep/deeper.txt',
    ]);
  } finally {
    cleanup(dir);
  }
});

test('diff: unchanged files are not reported', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir });
    const before = ws.snapshot();
    const d = ws.diff(before);
    assert.deepEqual(d.touched, []);
    assert.equal(d.totals.files, 0);
  } finally {
    cleanup(dir);
  }
});

test('diff: rejects a non-snapshot argument', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir });
    assert.throws(() => ws.diff({}), /expects a snapshot/);
  } finally {
    cleanup(dir);
  }
});

test('glob: * stays within a segment, ** crosses segments, ? and {a,b} work', () => {
  assert.ok(matchGlob('*.txt', 'a.txt'));
  assert.ok(!matchGlob('*.txt', 'sub/a.txt'));
  assert.ok(matchGlob('sub/**', 'sub/deep/deeper.txt'));
  assert.ok(matchGlob('sub/**', 'sub/a.txt'));
  assert.ok(!matchGlob('sub/**', 'other/a.txt'));
  assert.ok(matchGlob('?.txt', 'a.txt'));
  assert.ok(!matchGlob('?.txt', 'ab.txt'));
  assert.ok(matchGlob('*.{txt,md}', 'notes.md'));
  assert.ok(matchGlob('*.{txt,md}', 'notes.txt'));
  assert.ok(!matchGlob('*.{txt,md}', 'notes.js'));
  assert.ok(globToRegExp('a/b').test('a/b'));
  assert.throws(() => globToRegExp('a{b'), /unbalanced/);
});

test('enforce: allow globs refuse files outside the radius', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir, allow: ['src/**'] });
    const before = ws.snapshot();
    mutate(dir);
    const d = ws.diff(before);
    const v = ws.enforce(d);
    assert.equal(v.verdict, 'refuse');
    assert.ok(v.violations.some((x) => x.includes('new.txt')));
    assert.ok(v.violations.some((x) => x.includes('edit.txt')));
    // sub/deep/deeper.txt is outside the src/** allow radius, so it must violate
    assert.ok(v.violations.some((x) => x.includes('sub/deep/deeper.txt')));
  } finally {
    cleanup(dir);
  }
});

test('enforce: deny globs refuse matching files even when allowed', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir, deny: ['**/*.txt'] });
    const before = ws.snapshot();
    mutate(dir);
    const d = ws.diff(before);
    const v = ws.enforce(d);
    assert.equal(v.verdict, 'refuse');
    assert.ok(v.violations.some((x) => x.includes("deny glob '**/*.txt'")));
  } finally {
    cleanup(dir);
  }
});

test('enforce: maxFiles and maxBytesPerFile caps', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir, maxFiles: 3 });
    const before = ws.snapshot();
    mutate(dir);
    const d = ws.diff(before);
    const v = ws.enforce(d);
    assert.equal(v.verdict, 'refuse');
    assert.ok(v.violations.some((x) => x.includes('max is 3')));

    const ws2 = createWorkspace({ root: dir, maxBytesPerFile: 5 });
    const v2 = ws2.enforce(ws2.diff(before));
    assert.equal(v2.verdict, 'refuse');
    assert.ok(v2.violations.some((x) => x.includes('max per file is 5')));
  } finally {
    cleanup(dir);
  }
});

test('enforce: admits when everything is within the radius', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir, allow: ['**'], maxFiles: 10 });
    const before = ws.snapshot();
    mutate(dir);
    const v = ws.enforce(ws.diff(before));
    assert.equal(v.verdict, 'admit');
    assert.deepEqual(v.violations, []);
  } finally {
    cleanup(dir);
  }
});

test('renderDiff: stable text summary of the mutation set', () => {
  const dir = fixtureRepo();
  try {
    const ws = createWorkspace({ root: dir });
    const before = ws.snapshot();
    mutate(dir);
    const text = renderDiff(ws.diff(before));
    const lines = text.split('\n');
    assert.match(lines[0], /^4 files changed \(2 added, 1 modified, 1 deleted\)/);
    assert.ok(lines.includes('+ new.txt (+10 bytes)'));
    assert.ok(lines.some((l) => l.startsWith('~ edit.txt (')));
    assert.ok(lines.includes('- gone.txt (-10 bytes)'));
    assert.ok(lines.includes('+ sub/deep/deeper.txt (+5 bytes)'));
  } finally {
    cleanup(dir);
  }
});

test('workspace: validation errors for bad options', () => {
  assert.throws(() => createWorkspace({}), /root is required/);
  assert.throws(() => createWorkspace({ root: '/no/such/dir' }), /does not exist/);
  assert.throws(
    () => createWorkspace({ root: '/no/such/dir', maxFiles: -1 }),
    /does not exist/,
  );
  const dir = fixtureRepo();
  try {
    assert.throws(
      () => createWorkspace({ root: dir, maxFiles: -2 }),
      /maxFiles must be a number >= 0/,
    );
    assert.throws(
      () => createWorkspace({ root: dir, maxBytesPerFile: 'x' }),
      /maxBytesPerFile must be a number >= 0/,
    );
  } finally {
    cleanup(dir);
  }
});

test('api: workspace helpers are re-exported from src/api.js', () => {
  assert.equal(typeof api.createWorkspace, 'function');
  assert.equal(typeof api.renderDiff, 'function');
  assert.equal(typeof api.matchGlob, 'function');
  assert.equal(typeof api.globToRegExp, 'function');
});