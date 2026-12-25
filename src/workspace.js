/**
  * runcap workspace: before/after file snapshots, per-file
  * added/modified/deleted classification with byte deltas, glob
  * allow/deny blast-radius enforcement, and a text diff renderer.
  *
  * A workspace is rooted at a directory. `snapshot()` walks it (skipping
  * ignore dirs like .git / node_modules / .runcap) and records each file's
  * relative path, byte size and sha256 content hash. `diff(before)` compares
  * a snapshot against the current state and classifies every touched file.
  *
  * Blast radius: `enforce(diff)` checks the touched set against
  *   - allow globs (when non-empty, every touched file must match one)
  *   - deny globs  (no touched file may match)
  *   - maxFiles    (total touched files)
  *   - maxBytesPerFile (largest single file in the after state)
  * and returns { verdict: 'admit' | 'refuse', reason, violations } — the run
  * cannot wander the repository.
  *
  * Glob syntax: `*` matches within a path segment, `**` matches across
  * segments, `?` matches one character, `{a,b}` alternation is supported.
  */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const DEFAULT_IGNORE = new Set(['.git', 'node_modules', '.runcap']);

/** Normalize a path to forward slashes so globs work on every platform. */
function toPosix(p) {
  return p.split(sep).join('/');
}

/**
 * Compile a glob pattern into a RegExp.
 * Supports `*` (within a segment), `**` (across segments), `?` and `{a,b}`.
 */
export function globToRegExp(pattern) {
  return new RegExp(`^${globBody(pattern)}$`);
}

function globBody(pattern) {
  let re = '';
  let i = 0;
  const p = pattern.replace(/\\/g, '/');
  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        // `**` — match anything including separators; swallow a trailing `/`.
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if (c === '{') {
      const close = p.indexOf('}', i);
      if (close === -1) throw new Error(`workspace: unbalanced '{' in glob '${pattern}'`);
      const alts = p.slice(i + 1, close).split(',');
      re += `(?:${alts.map((a) => globBody(a)).join('|')})`;
      i = close + 1;
      continue;
    }
    re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    i += 1;
  }
  return re;
}

/** Test one posix-relative path against a glob pattern. */
export function matchGlob(pattern, path) {
  return globToRegExp(pattern).test(toPosix(path));
}

function hashFile(absPath) {
  const buf = readFileSync(absPath);
  return {
    bytes: buf.length,
    hash: createHash('sha256').update(buf).digest('hex'),
  };
}

function walk(root, ignore, out, prefix) {
  const entries = readdirSync(join(root, prefix), { withFileTypes: true });
  for (const ent of entries) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (ignore.has(ent.name)) continue;
      walk(root, ignore, out, rel);
    } else if (ent.isFile()) {
      // `ignore` may also name files to skip (e.g. HANDOFF.md, so a handoff
      // diff stays stable across re-runs).
      if (ignore.has(ent.name)) continue;
      out[rel] = hashFile(join(root, rel));
    }
    // symlinks and other entry types are ignored
  }
}

/**
 * Create a workspace handle.
 *
 * @param {object} opts
 * @param {string} opts.root            directory to watch (required)
 * @param {string[]} [opts.allow]       glob allowlist for touched files
 * @param {string[]} [opts.deny]        glob denylist for touched files
 * @param {number}   [opts.maxFiles]    max total touched files
 * @param {number}   [opts.maxBytesPerFile] max bytes for any single file
 * @param {string[]} [opts.ignore]      extra directory names to skip
 */
export function createWorkspace({
  root,
  allow = [],
  deny = [],
  maxFiles = Infinity,
  maxBytesPerFile = Infinity,
  ignore = [],
} = {}) {
  if (!root) throw new Error('workspace: root is required');
  if (!existsSync(root)) throw new Error(`workspace: root '${root}' does not exist`);
  if (!statSync(root).isDirectory()) {
    throw new Error(`workspace: root '${root}' is not a directory`);
  }
  for (const [name, v] of [['maxFiles', maxFiles], ['maxBytesPerFile', maxBytesPerFile]]) {
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new Error(`workspace: ${name} must be a number >= 0, got ${JSON.stringify(v)}`);
    }
  }
  const ignoreSet = new Set([...DEFAULT_IGNORE, ...ignore]);

  return {
    root,
    allow: [...allow],
    deny: [...deny],
    maxFiles,
    maxBytesPerFile,

    /** Snapshot the current tree: { files: { relPath: { bytes, hash } } }. */
    snapshot() {
      const files = {};
      walk(root, ignoreSet, files, '');
      return { files };
    },

    /**
     * Diff a previous snapshot against the current tree.
     *
     * @param {{ files: object }} before  snapshot taken earlier
     * @returns {{
     *   added: Array<{ path, bytes }>,
     *   modified: Array<{ path, beforeBytes, afterBytes, deltaBytes }>,
     *   deleted: Array<{ path, bytes }>,
     *   touched: string[],
     *   totals: { files, added, modified, deleted, bytesAdded, bytesDeleted, netBytes }
     * }}
     */
    diff(before) {
      if (!before || typeof before !== 'object' || !before.files) {
        throw new Error('workspace: diff() expects a snapshot from snapshot()');
      }
      const after = this.snapshot();
      const added = [];
      const modified = [];
      const deleted = [];

      for (const [path, info] of Object.entries(after.files)) {
        const prev = before.files[path];
        if (!prev) {
          added.push({ path, bytes: info.bytes });
        } else if (prev.hash !== info.hash) {
          modified.push({
            path,
            beforeBytes: prev.bytes,
            afterBytes: info.bytes,
            deltaBytes: info.bytes - prev.bytes,
          });
        }
      }
      for (const [path, info] of Object.entries(before.files)) {
        if (!(path in after.files)) {
          deleted.push({ path, bytes: info.bytes });
        }
      }

      const byPath = (a, b) => (a.path < b.path ? -1 : 1);
      added.sort(byPath);
      modified.sort(byPath);
      deleted.sort(byPath);

      const bytesAdded = added.reduce((s, f) => s + f.bytes, 0)
        + modified.reduce((s, f) => s + Math.max(0, f.deltaBytes), 0);
      const bytesDeleted = deleted.reduce((s, f) => s + f.bytes, 0)
        + modified.reduce((s, f) => s + Math.max(0, -f.deltaBytes), 0);
      const touched = [
        ...added.map((f) => f.path),
        ...modified.map((f) => f.path),
        ...deleted.map((f) => f.path),
      ].sort();

      return {
        added,
        modified,
        deleted,
        touched,
        totals: {
          files: touched.length,
          added: added.length,
          modified: modified.length,
          deleted: deleted.length,
          bytesAdded,
          bytesDeleted,
          netBytes: bytesAdded - bytesDeleted,
        },
      };
    },

    /**
     * Blast-radius enforcement: check a diff against allow/deny globs and
     * file/byte caps. Pure — returns a verdict, never mutates.
     *
     * @param {object} d  a diff result from diff()
     */
    enforce(d) {
      const violations = [];

      if (this.allow.length > 0) {
        for (const path of d.touched) {
          if (!this.allow.some((g) => matchGlob(g, path))) {
            violations.push(`'${path}' is not covered by allow globs (${this.allow.join(', ')})`);
          }
        }
      }
      for (const path of d.touched) {
        for (const g of this.deny) {
          if (matchGlob(g, path)) {
            violations.push(`'${path}' matches deny glob '${g}'`);
          }
        }
      }
      if (d.totals.files > this.maxFiles) {
        violations.push(`touched ${d.totals.files} files, max is ${this.maxFiles}`);
      }
      const after = this.snapshot();
      for (const [path, info] of Object.entries(after.files)) {
        if (info.bytes > this.maxBytesPerFile) {
          violations.push(`'${path}' is ${info.bytes} bytes, max per file is ${this.maxBytesPerFile}`);
        }
      }

      if (violations.length === 0) {
        return { verdict: 'admit', reason: 'within blast radius', violations: [] };
      }
      return {
        verdict: 'refuse',
        reason: `blast radius exceeded: ${violations[0]}${violations.length > 1 ? ` (+${violations.length - 1} more)` : ''}`,
        violations,
      };
    },
  };
}

/**
 * Render a diff result as stable, TTY-free text (used by `runcap diff` and
 * HANDOFF.md).
 *
 * @param {object} d  a diff result from diff()
 * @returns {string}
 */
export function renderDiff(d) {
  const t = d.totals;
  const lines = [];
  lines.push(
    `${t.files} file${t.files === 1 ? '' : 's'} changed` +
    ` (${t.added} added, ${t.modified} modified, ${t.deleted} deleted),` +
    ` +${t.bytesAdded} / -${t.bytesDeleted} bytes (net ${t.netBytes >= 0 ? '+' : ''}${t.netBytes})`,
  );
  for (const f of d.added) lines.push(`+ ${f.path} (+${f.bytes} bytes)`);
  for (const f of d.modified) {
    const sign = f.deltaBytes >= 0 ? '+' : '';
    lines.push(`~ ${f.path} (${sign}${f.deltaBytes} bytes, ${f.beforeBytes} -> ${f.afterBytes})`);
  }
  for (const f of d.deleted) lines.push(`- ${f.path} (-${f.bytes} bytes)`);
  return lines.join('\n');
}