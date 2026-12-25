import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLedger } from '../src/ledger.js';
import { createLedger as apiCreateLedger } from '../src/api.js';

function tempLedger(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runcap-ledger-'));
  return { dir, ledger: createLedger({ dir, ...opts }) };
}

test('append assigns monotonic sequence numbers and read returns them in order', () => {
  const { dir, ledger } = tempLedger();
  try {
    const a = ledger.append('step.start', { step: 'plan' });
    const b = ledger.append('step.done', { step: 'plan' });
    const c = ledger.append('tool.call', { id: 'x' });
    assert.equal(a.seq, 1);
    assert.equal(b.seq, 2);
    assert.equal(c.seq, 3);

    const { events, lastSeq } = ledger.read();
    assert.equal(lastSeq, 3);
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3]
    );
    assert.deepEqual(
      events.map((e) => e.type),
      ['step.start', 'step.done', 'tool.call']
    );
    assert.equal(events[2].data.id, 'x');
    for (const ev of events) {
      assert.ok(typeof ev.ts === 'string' && !Number.isNaN(Date.parse(ev.ts)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sequence numbers continue across reopen (durability)', () => {
  const { dir } = tempLedger();
  try {
    const l1 = createLedger({ dir });
    l1.append('a');
    l1.append('b');

    const l2 = createLedger({ dir });
    const ev = l2.append('c');
    assert.equal(ev.seq, 3);
    assert.deepEqual(
      l2.read().events.map((e) => e.seq),
      [1, 2, 3]
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compact folds events into an atomic snapshot and keeps seqs monotonic', () => {
  const { dir, ledger } = tempLedger();
  try {
    for (let i = 0; i < 5; i++) ledger.append('tick', { i });
    const result = ledger.compact();
    assert.equal(result.lastSeq, 5);
    assert.equal(result.events, 5);

    // Snapshot file exists and holds everything; events.jsonl is emptied.
    const snap = JSON.parse(readFileSync(ledger.paths.snapshot, 'utf8'));
    assert.equal(snap.lastSeq, 5);
    assert.equal(snap.events.length, 5);
    assert.equal(readFileSync(ledger.paths.events, 'utf8'), '');

    // Appending after compaction continues past the snapshot.
    const ev = ledger.append('after', {});
    assert.equal(ev.seq, 6);

    // Reopen: full history is still readable, in order, exactly once.
    const reopened = createLedger({ dir });
    const { events, lastSeq } = reopened.read();
    assert.equal(lastSeq, 6);
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3, 4, 5, 6]
    );
    assert.equal(events[5].type, 'after');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compact is idempotent and safe with no new events', () => {
  const { dir, ledger } = tempLedger();
  try {
    ledger.append('x');
    ledger.compact();
    const second = ledger.compact();
    assert.equal(second.lastSeq, 1);
    assert.equal(second.events, 1);
    const { events } = createLedger({ dir }).read();
    assert.equal(events.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('torn final line is recovered: half-written event is dropped, log repaired', () => {
  const { dir, ledger } = tempLedger();
  try {
    ledger.append('one');
    ledger.append('two');

    // Simulate a crash mid-write: append a truncated JSON line without newline.
    appendFileSync(ledger.paths.events, '{"seq":3,"type":"three","da');

    const reopened = createLedger({ dir });
    const { events, lastSeq } = reopened.read();
    assert.deepEqual(
      events.map((e) => e.type),
      ['one', 'two']
    );
    assert.equal(lastSeq, 2);

    // The file was repaired: no torn line remains, and appends continue at 3.
    const raw = readFileSync(ledger.paths.events, 'utf8');
    assert.ok(raw.endsWith('\n'));
    assert.ok(!raw.includes('"three"'));
    const ev = reopened.append('three');
    assert.equal(ev.seq, 3);
    assert.deepEqual(
      reopened.read().events.map((e) => e.seq),
      [1, 2, 3]
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('torn line after a snapshot is dropped without losing snapshot history', () => {
  const { dir, ledger } = tempLedger();
  try {
    ledger.append('a');
    ledger.append('b');
    ledger.compact();
    ledger.append('c');
    appendFileSync(ledger.paths.events, '{"seq":4,"type":"d","dat');

    const reopened = createLedger({ dir });
    const { events, lastSeq } = reopened.read();
    assert.deepEqual(
      events.map((e) => e.type),
      ['a', 'b', 'c']
    );
    assert.equal(lastSeq, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compactThreshold auto-compacts during append', () => {
  const { dir, ledger } = tempLedger({ compactThreshold: 3 });
  try {
    ledger.append('a');
    ledger.append('b');
    // Snapshot should not exist yet (only 2 events, threshold is 3).
    assert.ok(!existsSync(ledger.paths.snapshot));
    ledger.append('c'); // triggers compaction at threshold
    const snap = JSON.parse(readFileSync(ledger.paths.snapshot, 'utf8'));
    assert.equal(snap.events.length, 3);
    const ev = ledger.append('d');
    assert.equal(ev.seq, 4);
    const { events } = createLedger({ dir }).read();
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3, 4]
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createLedger requires a dir and is exposed via src/api.js', () => {
  assert.equal(typeof createLedger, 'function');
  assert.equal(apiCreateLedger, createLedger);
  assert.throws(() => createLedger({}), /dir is required/);
});