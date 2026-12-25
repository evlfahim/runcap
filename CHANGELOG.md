# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
this project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.0] — first release

### Added

- **Preflight admission control** — every step is priced against the remaining
  budget and admitted, trimmed, or refused before it spends anything
  (`src/budget.js`, pure `preflight(step, remaining)`).
- **Five independent budget dimensions** — tokens, wall-clock time, files
  touched, bytes written, tool calls — loaded from per-task profiles in
  `runcap.json`; missing caps mean unlimited; cost reported as `unknown`
  rather than invented when a model has no price entry.
- **Two-phase spend reservation** — `hold` → `commit` → `release` with TTL
  expiry and lazy sweeping, so concurrent runs cannot oversell the same cap
  (`src/reserve.js`).
- **Blast-radius file budgets** — per-glob allow/deny, `maxFiles`,
  `maxBytesPerFile`, enforced against the run's diff (`src/workspace.js`).
- **Crash-safe append-only JSONL ledger** — monotonic sequence numbers, torn
  final-line recovery, atomic snapshot compaction; no database required
  (`src/ledger.js`).
- **Exact checkpoint resume** — step cursor plus tool-call results keyed by a
  canonical-JSON sha256 idempotency hash; a resumed run replays recorded calls
  instead of re-executing them (`src/checkpoint.js`).
- **Engine loop with structured exit reasons** — plan → step → verify →
  checkpoint, ending in `done | capped | killed | refused | verify-failed`;
  trimmed steps execute the trimmed portion and stop with reason `capped`
  (`src/engine.js`).
- **Kill semantics** — graceful kill drains to the next checkpoint boundary;
  forced kill abandons the in-flight step (hold released, usage not
  committed); kill events are consumed per run so a kill does not kill the
  next resume.
- **Hand-back diff** — per-file added/modified/deleted classification with
  byte deltas, a stable text renderer, and an idempotent `HANDOFF.md` carrying
  the diff stat, budget spent vs capped, completed vs remaining work, and open
  questions (`src/workspace.js`, `handoffCommand`).
- **Per-step verify gate** — a step only checkpoints as done if its acceptance
  command passes.
- **Model-agnostic adapters** — an offline deterministic fake provider, an HTTP
  provider behind one interface, and a tokenizer-optional token estimator with
  a calibration hook (`src/provider.js`).
- **Spend projection** — `runcap status` and `runcap budget` report burn rate,
  binding dimension, projected overrun, ETA, and a recommended `--cap-at` per
  dimension (`src/report.js`).
- **Config presets and validation** — `runcap init` scaffolds `runcap.json`
  with `cheap` / `strict` / `unlimited` presets; malformed configs fail with a
  readable message naming the offending key (`src/config.js`).
- **Full CLI** — `init`, `run`, `resume`, `kill`, `handoff`, `diff`, `status`,
  `budget`, `replay`, with `--json` on every command and `--dir/-C` for other
  repos (`bin/runcap.js`).
- **Scripted demo** — `npm run demo` drives a three-step task through capped →
  resumed → handed back in a temp directory and asserts each phase
  (`examples/demo.js`).
- **Versioned plugin API** — `src/api.js` is the frozen public surface
  (`createLedger`, `loadBudget`, `preflight`, `createReserver`,
  `createCheckpoint`, `createEngine`, `createWorkspace`/`renderDiff`,
  `handoffCommand`, `statusCommand`, `killCommand`), asserted DOM/CLI-free by
  tests, documented in `docs/plugin-api.md` for wrapping as a VS Code
  extension.
- **Zero runtime dependencies**, Node 18+, TypeScript-authored ESM JavaScript,
  one gitignored `.runcap/` data directory per repo.
- **Test suite** — 159 offline `node:test` tests covering ledger, budgets,
  reservations, checkpoints, workspace, engine, providers, CLI, config, demo
  and the plugin API seam.

[0.1.0]: https://github.com/OWNER/runcap/releases/tag/v0.1.0