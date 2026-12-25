# runcap

> A local-first agent run cap that reserves token, time, file and tool-call budgets before a single call is made, checkpoints every step, and ends a run by resuming, killing, or handing back a full diff of everything it touched.

Task: RunCap: local-first agent run cap that sets token/time/file budgets per task, checkpoints mid-run and ends in resume, kill or hand back with a diff of everything it touched; better than agent dashboards by capping spend before it happens and staying resumable, later a VS Code plugin #productivity #vscode #web _(idea from Jarvis)_

## Why it is better than what exists
- agent dashboards that report spend after the fact — runcap prices each step against the remaining cap and refuses or trims it before it happens
- huleidada/matterloop's 12-package install sprawl and DAG orchestration weight — runcap is one zero-dep package that caps a single run
- gravion-ux/aegis's default-deny tool registry and honest `unknown` pricing, which it adds to file/blast-radius budgets and a real hand-back diff
- predator17/openxagent's hard caps and human sign-off, but as a general run cap rather than an X content studio
- 0xrutabaga/agentflow's SQLite-only checkpoints — runcap uses an append-only JSONL ledger with torn-line recovery so it runs anywhere Node runs
- Kulraj69/stateful-agent's atomic snapshots and budgeted stops, plus the missing piece: a diff of everything the run touched
- camatlala/runbook's token gating, extended to time, files, bytes and tool calls with two-phase reservation for parallel runs

## Features
- Preflight admission control: every step is priced against the remaining budget and admitted, trimmed, or refused before it spends anything
- Two-phase spend reservation (hold → commit → release with TTL) so concurrent runs cannot oversell the same cap
- Five independent budget dimensions — tokens, wall-clock time, files touched, bytes written, tool calls — plus cost reported as `unknown` rather than invented when no price exists
- Blast-radius file budgets: per-glob allow/deny, max files, max bytes per file, so a run cannot wander the repository
- Crash-safe append-only JSONL ledger with monotonic sequence numbers, torn-line recovery and snapshot compaction; no database required
- Exact checkpoint resume that replays recorded tool calls by idempotency hash instead of re-executing them
- Graceful kill at a checkpoint boundary with a structured exit reason: done | capped | killed | refused | verify-failed
- Hand-back diff: per-file added/modified/deleted with byte deltas, plus a generated HANDOFF.md carrying budget spent vs capped, what finished, and open questions
- Per-step verify gate: a step only checkpoints as done if its acceptance command passes, so unverified work never accumulates
- Model-agnostic adapters: an offline deterministic fake provider for tests, an HTTP provider for anything else, and a tokenizer-optional cost estimator with calibration
- `--json` on every command so a dashboard, CI job, or editor can consume the run state
- Zero runtime dependencies, Node 18+, one gitignored `.runcap/` data directory per repo

## Stack
TypeScript-authored ESM JavaScript on Node 18+ with zero runtime dependencies: node:test for tests, node:fs/node:child_process only, append-only JSONL ledger + atomic snapshots for state, optional node:sqlite as a drop-in index. CLI-first (`bin/runcap.js`) over a DOM-free core in `src/` so the same engine powers the CLI, CI, and a later VS Code extension.

## Becoming a plugin
The core never imports the CLI or any DOM/TTY global: `src/api.js` is the single versioned public surface (createLedger, loadBudget, preflight, reserve, checkpoint, resume, kill, diff, handoff, status) and a test asserts it pulls in no `process.stdout` or readline code. The VS Code extension is then a thin wrapper — it spawns `runcap <cmd> --json` (or calls `src/api.js` in-process via esbuild), maps commands to `runcap init/run/resume/kill/handoff/diff/status`, renders `status` and `diff` JSON in a webview tree view, and surfaces the exit reason as a status-bar item. The final step documents this seam and ships `docs/plugin-api.md` so the extension can be built without touching engine code.

## Steps
- [x] 1. Scaffold the repo: package.json (type: module, no runtime deps), src/ + bin/ + test/ layout, a node:test runner wired to `npm test`, and one smoke test asserting `node bin/runcap.js --version` exits 0; verify with `npm test`.
- [x] 2. Implement the append-only JSONL ledger in src/ledger.js: append events with monotonic sequence numbers, atomic snapshot compaction, and read-back that recovers a torn final line; test append/read/compact/torn-line with `npm test`.
- [x] 3. Implement src/budget.js: token, time, files, bytes and tool-call dimensions, per-task profiles loaded from runcap.json, `unknown` pricing fallback, and a pure `preflight(step, remaining)` returning admit | trim | refuse with a reason; test each dimension and each verdict.
- [x] 4. Implement src/reserve.js two-phase spend: hold → commit → release with TTL expiry, and assert that a second concurrent hold which would overspend is refused rather than silently clamped.
- [x] 5. Implement src/checkpoint.js: step cursor, recorded tool-call results keyed by an idempotency hash, and resume that replays recorded calls without re-executing; test by killing mid-run, resuming, and asserting the tool ran exactly once.
- [x] 6. Implement src/workspace.js: before/after file snapshots, per-file added/modified/deleted classification with byte deltas, glob allow/deny blast-radius enforcement, and a `diff` renderer; test against a fixture repo with a known mutation set.
- [x] 7. Fix the Infinity/null serialization bug: in src/budget.js make `toJSON().remaining()` preserve Infinity (or use a sentinel like -1) so that `preflight` correctly treats unlimited dimensions as infinite; add a unit test in test/budget.test.js that round-trips a budget through JSON and asserts `preflight` still admits unlimited-dimension steps; verify with `npm test`.
- [x] 8. Fix the engine loop logic for trim verdicts: when `preflight` returns `trim`, the engine should either (a) re-plan the step to fit the remaining budget or (b) execute the trimmed portion and then stop with reason `capped` — implement option (b) in src/engine.js so that after a trimmed hold+commit the loop breaks with `EXIT_REASONS.CAPPED`; update the 6 failing tests in test/engine.test.js to expect `capped` instead of `done` where appropriate; verify all 74 tests pass with `npm test`.
- [x] 9. Add the deterministic fake model test that exercises the full plan→step→verify→checkpoint loop and stops with reason `capped`: create a fake model in test/engine.test.js that produces 3 steps each costing 400 tokens against a 900-token cap, assert the first two steps checkpoint successfully, the third is trimmed, and the exit reason is `capped`; verify with `npm test` and confirm the test file has no remaining failures.
- [x] 10. Implement the adapter layer: an offline deterministic provider, an HTTP provider behind one interface, and a tokenizer-optional token estimator with a calibration hook; test the HTTP provider against a local mock server with `npm test`.
- [x] 11. Build bin/runcap.js with subcommands init, run, resume, kill, handoff, diff, status, budget, replay and a global `--json` flag; test each subcommand through child_process and assert JSON shape.
- [x] 12. Implement `runcap handoff`: write HANDOFF.md containing the diff stat, per-file summary, budget spent vs capped, completed vs remaining work, and open questions; test that re-running it is idempotent.
- [x] 13. Implement kill semantics: `runcap kill` sets a flag, the engine drains to the next checkpoint boundary and exits with reason `killed`; test both graceful kill and forced kill on a long-running fake step.
- [x] 14. Fix the 5 failing tests in `test/report.test.js`: run `node --test test/report.test.js`, debug `remainingPlanDemand` by probing the fixture ledger events (ensure plan events precede usage events and step_done events carry correct `data.step`), verify `projectRun` overrides (`durationMs`, `usage`) produce correct overrun/ETA/cap-at values, and fix any assertion mismatches in the golden-output tests so all 13 report tests pass.
- [x] 15. Wire `runcap status` and `runcap budget` CLI output to the fixed `src/report.js` helpers: ensure `bin/runcap.js` `status` subcommand prints burn rate, projected overrun, ETA, binding dimension, and recommended `--cap-at` in both human-readable and `--json` modes; ensure `budget` subcommand renders the golden summary with projection lines; run `node bin/runcap.js status --json` and `node bin/runcap.js budget` against a fixture `.runcap/` directory and verify the output matches the golden snapshots in `test/report.test.js`.
- [x] 16. Run the full test suite (`npm test`) to confirm all 115+ tests pass (including the 13 new report tests and all prior tests), fix any regressions in engine/CLI tests caused by the report integration, then update the README with a `runcap status` / `runcap budget` usage section documenting burn rate, ETA, and `--cap-at` recommendation, and commit.
- [x] 17. Write the runcap.json schema plus `runcap init` scaffolding with cheap / strict / unlimited presets and validation errors that report the offending key; test that a malformed config fails with a readable message.
- [x] 18. Add examples/demo: a scripted three-step task that gets capped mid-run, resumed, and handed back; wire `npm run demo` and assert the demo exits 0 and writes a non-empty diff artifact.
- [ ] 19. Add a 'Plugin API' section to README.md that links to `docs/plugin-api.md` and `src/api.js`, describes the versioned public surface (createLedger, loadBudget, preflight, reserve, checkpoint, resume, kill, diff, handoff, status), and explains how a VS Code extension wraps it — verify with `grep -c 'Plugin API' README.md` returning ≥1 and `npm test` passing 159/159.
- [ ] 20. Run `git add -A && git commit -m 'feat: extract plugin seam — freeze src/api.js, add no-CLI/TTY/DOM test, write docs/plugin-api.md'` and verify with `git log --oneline -1` showing the commit message and `npm test` still passing 159/159.
- [ ] 21. Run the full test suite one final time (`npm test`) to confirm all 159 tests pass with no regressions, then verify `docs/plugin-api.md` exists and is non-empty (`test -s docs/plugin-api.md`), `src/api.js` exports all 10 surface functions (`node -e "import('./src/api.js').then(m => console.log(Object.keys(m)))"`), and `test/api.test.js` passes in isolation (`node --test test/api.test.js`).
- [ ] 22. Write the README: install, 60-second quickstart, budget config reference, resume/kill/handoff walkthrough, the exit-reason table, how to run the demo, and how to wrap it as a VS Code extension; verify no section is truncated and every headline deliverable exists.
