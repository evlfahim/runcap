/**
 * runcap append-only JSONL ledger.
 *
 * A crash-safe event log that runs anywhere Node runs — no database:
 *
 *   <dir>/events.jsonl    append-only event log, one JSON object per line
 *   <dir>/snapshot.json   atomic compaction snapshot (written via tmp+rename)
 *
 * Guarantees:
 *  - Monotonic sequence numbers: every appended event gets seq = lastSeq + 1,
 *    starting at 1, and seqs never repeat or go backwards across restarts.
 *  - Torn-line recovery: a truncated final line (crash mid-write) is dropped
 *    on read and the file is repaired atomically, so a half-written event
 *    never poisons the log.
 *  - Atomic snapshot compaction: compact() writes the full event list to
 *    snapshot.json via tmp+rename, then rewrites events.jsonl to hold only
 *    events after the snapshot. A crash between the two writes is harmless:
 *    duplicate events in the log are filtered by seq on load.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const EVENTS_NAME = 'events.jsonl';
const SNAPSHOT_NAME = 'snapshot.json';

function atomicWrite(path, content) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/**
 * Create (or reopen) a ledger rooted at `dir`.
 *
 * @param {object}  opts
 * @param {string}  opts.dir               data directory for the ledger
 * @param {number} [opts.compactThreshold] if > 0, append() auto-compacts once
 *                                         this many events are pending past
 *                                         the snapshot
 * @returns ledger handle
 */
export function createLedger({ dir, compactThreshold = 0 } = {}) {
  if (!dir) throw new Error('createLedger: dir is required');
  mkdirSync(dir, { recursive: true });

  const eventsPath = join(dir, EVENTS_NAME);
  const snapshotPath = join(dir, SNAPSHOT_NAME);

  /** @type {{ lastSeq: number, events: object[] } | null} */
  let snapshot = null;
  /** Events in events.jsonl with seq > snapshot.lastSeq. */
  let tail = [];
  let lastSeq = 0;
  let loaded = false;

  function parseEvent(line) {
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev.seq === 'number' && typeof ev.type === 'string') {
        return ev;
      }
      return null;
    } catch {
      return null;
    }
  }

  function load() {
    if (loaded) return;
    loaded = true;

    if (existsSync(snapshotPath)) {
      try {
        const parsed = JSON.parse(readFileSync(snapshotPath, 'utf8'));
        if (parsed && Array.isArray(parsed.events)) {
          snapshot = parsed;
          lastSeq = parsed.lastSeq || 0;
        }
      } catch {
        snapshot = null; // corrupt snapshot: fall back to the raw log
      }
    }

    const raw = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '';
    let repaired = false;
    let text = raw;

    // A file that does not end in "\n" has a torn final line.
    if (text.length > 0 && !text.endsWith('\n')) {
      repaired = true;
      text = text.slice(0, text.lastIndexOf('\n') + 1);
    }

    const parsedEvents = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const ev = parseEvent(line);
      if (ev) {
        parsedEvents.push(ev);
      } else {
        // Unparseable line: treat as torn and drop it.
        repaired = true;
      }
    }

    // Filter events already covered by the snapshot (crash between the
    // snapshot write and the events rewrite can leave duplicates).
    const snapshotSeq = snapshot ? snapshot.lastSeq : 0;
    tail = parsedEvents.filter((ev) => ev.seq > snapshotSeq);

    // Repair the log file if we dropped anything.
    if (repaired) {
      atomicWrite(
        eventsPath,
        tail.map((ev) => JSON.stringify(ev)).join('') +
          (tail.length ? '\n' : '')
      );
    }

    lastSeq = Math.max(
      lastSeq,
      ...tail.map((ev) => ev.seq),
      ...(snapshot ? snapshot.events.map((ev) => ev.seq) : [0])
    );
  }

  function allEvents() {
    load();
    const snapEvents = snapshot ? snapshot.events : [];
    return [...snapEvents, ...tail];
  }

  /**
   * Append one event. Returns the stored event (with its assigned seq).
   */
  function append(type, data = {}) {
    load();
    const seq = lastSeq + 1;
    const event = { seq, ts: new Date().toISOString(), type, data };
    appendFileSync(eventsPath, `${JSON.stringify(event)}\n`);
    lastSeq = seq;
    tail.push(event);
    if (compactThreshold > 0 && tail.length >= compactThreshold) {
      compact();
    }
    return event;
  }

  /**
   * Read back every event in order, plus the current sequence high-water mark.
   */
  function read() {
    load();
    return { events: allEvents(), lastSeq };
  }

  /**
   * Compact: fold the whole log into snapshot.json (atomically), then rewrite
   * events.jsonl to hold only events after the snapshot. Safe to interrupt.
   */
  function compact() {
    load();
    const events = allEvents();
    const next = {
      lastSeq,
      compactedAt: new Date().toISOString(),
      events,
    };
    atomicWrite(snapshotPath, `${JSON.stringify(next)}\n`);
    atomicWrite(eventsPath, '');
    snapshot = next;
    tail = [];
    return { lastSeq, events: events.length };
  }

  return {
    dir,
    paths: { events: eventsPath, snapshot: snapshotPath },
    append,
    read,
    compact,
    lastSeq: () => {
      load();
      return lastSeq;
    },
  };
}