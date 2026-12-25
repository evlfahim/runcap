# runcap

**A local-first agent run cap: it prices every step against the remaining budget *before* a single call is made, checkpoints each step, and ends a run by resuming, killing, or handing back a full diff of everything it touched.**

Zero runtime dependencies · Node 18+ · CLI + library · 159/159 tests pass

## Screenshots

No screenshots yet — the fastest tour is the scripted demo:

```sh
npm run demo   # capped → resumed → handed back, in a throwaway temp dir
```

## Why runcap?

Agent dashboards report spend *after the fact*. runcap caps spend *before it
happens* — and stays resumable when the cap binds.

| Alternative | What it does well | What runcap adds |
|---|---|---|
| Agent dashboards (report spend after the fact) | pretty charts | preflight admission: every step is priced against the remaining cap and admitted, trimmed, or refused **before** it spends anything |
| matterloop (12-package DAG orchestration) | multi-agent graphs | one zero-dep package that caps a **single** run |
| aegis (default-deny tool registry, honest `unknown` pricing) | honest cost reporting | honest `unknown` pricing **plus** file/blast-radius budgets and a real hand-back diff |
| openxagent (hard caps + human sign-off) | safety gates | the same hard caps as a general run cap, not tied to one content studio |
| agentflow (SQLite-only checkpoints) | durable state | append-only JSONL ledger with torn-line recovery — runs anywhere Node runs, no database |
| stateful-agent (atomic snapshots, budgeted stops) | clean stops | budgeted stops **plus** the missing piece: a diff of everything the run touched |
| runbook (token gating) | token budgets | token gating extended to time, files, bytes and tool calls, with two-phase reservation for parallel runs |

## Features

- **Preflight admission control** — every step is priced against the remaining budget and admitted, trimmed, or refused before it spends anything.
- **Two-phase spend reservation** — hold → commit → release with TTL expiry, so concurrent runs cannot oversell the same cap.
- **Five independent budget dimensions** — tokens, wall-clock time, files touched, bytes written, tool calls; cost is reported as `unknown` rather than invented when no price exists.
- **Blast-radius file budgets** — per-glob allow/deny, max files, max bytes per file, so a run cannot wander the repository.
- **Crash-safe append-only JSONL ledger** — monotonic sequence numbers, torn-line recovery, snapshot compaction; no database required.
- **Exact checkpoint resume** — recorded tool calls are replayed by idempotency hash instead of re-executed.
- **Graceful kill** at a checkpoint boundary with a structured exit reason: `done | capped | killed | refused | verify-failed`.
- **Hand-back diff** — per-file added/modified/deleted with byte deltas, plus a generated `HANDOFF.md` carrying budget spent vs capped, what finished, and open questions.
- **Per-step verify gate** — a step only checkpoints as done if its acceptance command passes.
- **Model-agnostic adapters** — an offline deterministic fake provider, an HTTP provider, and a tokenizer-optional cost estimator with calibration.
- **`--json` on every command** so a dashboard, CI job, or editor can consume the run state.
- **Zero runtime dependencies**, Node 18+, one gitignored `.runcap/` data directory per repo.

## Install

Requires Node 18+ and nothing else.

```sh
git clone <this repo> && cd runcap
npm install            # no-op: there are no runtime dependencies
npm link               # exposes `runcap` on your PATH
runcap --version
```

Or consume it as a library: `import { ... } from 'runcap'` resolves to
[`src/api.js`](src/api.js), the versioned public surface (see
[Plugin API](#plugin-api)).

## Run

### 60-second quickstart

```sh
runcap init --preset cheap              # 1. scaffold runcap.json with a cheap profile
runcap run --steps 3 --tokens 400 --write-files
                                        # 2. run a 3-step task against the cap;
                                        #    the third step gets trimmed and the
                                        #    run exits with reason `capped`
runcap status                           # 3. exit reason, completed steps, usage,
                                        #    burn rate, ETA, recommended --cap-at
runcap handoff                          # 4. write HANDOFF.md: diff stat, budget
                                        #    spent vs capped, done vs remaining
runcap diff                             # 5. diff of everything the run touched
```

Every command accepts `--json` for machine-readable output, and `--dir/-C` to
point at another repo.

### CLI reference

```sh
runcap init                      # scaffold runcap.json (--force to overwrite)
runcap init --preset cheap       # cheap | strict | unlimited presets
runcap run --steps 3 --tokens 400 --write-files
runcap resume                    # replay checkpointed steps, re-run nothing
runcap kill                      # graceful kill at the next checkpoint boundary
runcap kill --force              # forced kill: abandon the in-flight step
runcap handoff                   # write HANDOFF.md (idempotent)
runcap diff                      # diff of everything the run touched
runcap status                    # exit reason, usage, burn rate, ETA, --cap-at
runcap budget                    # caps / usage / remaining per dimension
runcap replay                    # recorded tool calls (idempotency-keyed)
```

Global flags: `--json`, `--dir/-C <d>`, `--profile <p>`, `--preset <p>` (init),
`--steps <n>`, `--tokens <n>`, `--write-files`, `--force`.

### Exit reasons

Every run ends with exactly one structured exit reason, reported by
`runcap status`, `runcap run` and the `run_end` ledger event:

| reason | when it happens | what a resume does |
|---|---|---|
| `done` | every planned step completed and verified | nothing to do — the plan is finished |
| `capped` | a budget dimension was exhausted: the step was trimmed to the remaining headroom, executed, and the run stopped at the cap boundary | raise the cap (edit the profile or `--cap-at`) and resume; checkpointed steps are skipped |
| `killed` | `runcap kill` (graceful: drains to the next checkpoint boundary) or `runcap kill --force` (forced: the in-flight step is abandoned, hold released, usage not committed) | graceful: resumes at the unconsumed step; forced: re-executes the abandoned step from scratch |
| `refused` | preflight refused the next step outright — a dimension was already exhausted or trimming is disabled | free up budget (or disable the refusal) before resuming |
| `verify-failed` | the step's acceptance gate failed, so it never checkpointed as done | fix the underlying issue and resume; the failed step re-runs |

### Budget config

`runcap init` scaffolds a `runcap.json`; `runcap init --preset <name>` picks
one of three presets:

| preset | tokens | timeMs | files | bytes | toolCalls | blast radius |
|---|---|---|---|---|---|---|
| `cheap` | 5 000 | 120 000 | 5 | 50 000 | 10 | allow `src/**`, `test/**`, `*.md`; maxFiles 10 |
| `strict` | 50 000 | 600 000 | 20 | 500 000 | 50 | allow `src/**`, `test/**`, `bin/**`, `*.md`; maxFiles 40 |
| `unlimited` | — | — | — | — | — | no caps at all |

The schema (every key optional except `profiles`; `null` means unlimited):

```json
{
  "profile": "strict",
  "profiles": {
    "strict": {
      "tokens": 50000, "timeMs": 300000, "files": 10,
      "bytes": 200000, "toolCalls": 25,
      "allow": ["src/**"], "deny": ["**/*.lock"],
      "maxFiles": 20, "maxBytesPerFile": 100000
    }
  },
  "pricing": { "gpt-4o": { "inputPer1k": 0.005, "outputPer1k": 0.015, "currency": "USD" } }
}
```

A malformed config fails with a readable message naming the offending key,
e.g. `runcap.json: profiles.strict.tokens must be a number >= 0 or null
(unlimited), got "lots"`.

### Resume / kill / handoff walkthrough

```sh
# 1. Set a cap that will bind mid-run: 3 steps × 400 tokens against 900.
runcap init --force
runcap run --steps 3 --tokens 400 --write-files
#    steps 1–2 checkpoint; step 3 is trimmed to the remaining 100 tokens
#    and the run exits with reason `capped`.

# 2. Inspect the run: exit reason, completed steps, usage, burn rate,
#    projected overrun, ETA and a recommended --cap-at per dimension.
runcap status

# 3. Kill semantics — either works before or during a run:
#    graceful kill drains to the next checkpoint boundary; `kill --force`
#    abandons the in-flight step mid-run (hold released, usage not committed).
runcap kill
runcap kill --force

# 4. Resume: raise the cap, then resume. Checkpointed steps are skipped and
#    recorded tool calls are replayed by idempotency hash — the write tool
#    runs exactly once per step, never twice.
runcap run --tokens 1000        # or edit the profile in runcap.json
runcap resume

# 5. Hand back: HANDOFF.md carries the diff stat, per-file summary, budget
#    spent vs capped, completed vs remaining work, and open questions.
#    Re-running it is idempotent (byte-identical output).
runcap handoff

# 6. See everything the run touched: per-file added/modified/deleted with
#    byte deltas, gated by the blast-radius rules in runcap.json.
runcap diff
```

The same flow is scripted end to end in [`examples/demo.js`](examples/demo.js)
(`npm run demo`), which asserts each phase and exits 0.

## Tests

```sh
npm test    # node:test suite — 159 tests, all offline, ~16s
npm run demo
```

The suite covers the ledger (append/read/compact/torn-line recovery), budgets
and preflight verdicts, two-phase reservations, checkpoint resume with
idempotent replay, workspace diffing and blast radius, the engine loop
(including trim → `capped` and kill semantics), providers (fake + HTTP against
a local mock server), the CLI (every subcommand through `child_process`),
config validation, the demo contract, and the plugin API seam.

## Plugin API — becoming a VS Code extension

The engine is a library, not just a CLI. [`src/api.js`](src/api.js) is the
single **versioned public surface** (`API_VERSION`, frozen `API_SURFACE` list,
asserted by `test/api.test.js`), and [`docs/plugin-api.md`](docs/plugin-api.md)
documents it in full. Nothing reachable from `src/api.js` touches
`process.stdout`, `process.argv`, `readline`, `document` or `window` — a test
scans every module in `src/` and fails if one appears — so the same engine
powers the CLI, CI jobs and an editor extension.

The surface covers the whole run lifecycle:

| function | what it does |
|---|---|
| `createLedger({ dir })` | open the append-only JSONL ledger (torn-line recovery, snapshot compaction) |
| `loadBudget({ dir, profile })` | load the five-dimension budget from `runcap.json` |
| `preflight(step, remaining)` | pure admission gate: `admit` \| `trim` \| `refuse`, with a reason |
| `createReserver({ budget })` | two-phase spend: `hold` → `commit` → `release` with TTL expiry |
| `createCheckpoint({ ledger })` | step cursor + tool calls keyed by an idempotency hash |
| `createEngine(...)` / `engine.run()` | the plan → step → verify → checkpoint loop |
| `engine.requestKill({ forced })` | graceful kill at the next checkpoint boundary, or forced |
| `createWorkspace(...)` / `renderDiff(d)` | before/after snapshots, per-file diff, blast-radius gate |
| `handoffCommand({ dir })` | write `HANDOFF.md` (idempotent) |
| `statusCommand({ dir })` | exit reason, usage, burn rate, ETA and recommended `--cap-at` |

Every CLI subcommand is also exported as a DOM-free command function
(`initCommand`, `runCommand`, `killCommand`, `statusCommand`, `budgetCommand`,
`diffCommand`, `replayCommand`, `handoffCommand`) returning
`{ payload, text }`: `payload` is JSON-safe (unlimited dimensions use the `-1`
sentinel, never `Infinity`) and `text` is the human rendering. `bin/runcap.js`
is the only file that touches the terminal; an extension renders the same
payloads in a webview.

A VS Code extension is then a thin wrapper — it owns the UI, runcap owns the
work. Two options, both documented in [docs/plugin-api.md](docs/plugin-api.md):

- **Spawn the CLI** — `runcap <cmd> --json` per command; every subcommand
  already prints machine-readable JSON, so the extension never parses human
  text.
- **Call `src/api.js` in-process** — bundle it with esbuild into the extension
  host and call `statusCommand` / `runCommand` / `handoffCommand` directly.

Suggested mapping: `runcap: Init/Run/Resume/Kill/Status/Budget/Diff/Replay/Handoff`
command-palette entries to the matching command functions; render
`status.payload.projection` (burn rate, binding dimension, ETA, recommended
`--cap-at`) as a tree view and `diffCommand().payload.diff` as a file tree;
surface `payload.lastExitReason` in the status bar.

```js
import { statusCommand, runCommand } from './src/api.js';

const status = statusCommand({ dir: '/repo' });
status.payload.projection.bindingDimension;  // which cap binds first
status.payload.projection.recommendedCapAt;  // suggested --cap-at per dimension

const run = await runCommand({ dir: '/repo', steps: 3, tokens: 400 });
run.payload.reason;                          // 'capped' | 'done' | 'killed' | ...
```

## Layout

- `bin/runcap.js` — CLI entry point (init, run, resume, kill, handoff, diff, status, budget, replay)
- `src/api.js` — versioned public API seam (CLI/CI/VS Code extension)
- `src/ledger.js` — append-only JSONL ledger with snapshot compaction
- `src/budget.js` — five-dimension budgets, runcap.json profiles, preflight gate
- `src/config.js` — runcap.json schema, cheap/strict/unlimited presets, key-reporting validation
- `src/reserve.js` — two-phase hold → commit → release with TTL expiry
- `src/checkpoint.js` — step cursor + idempotent tool-call replay
- `src/workspace.js` — file snapshots, diff classification, blast-radius gate
- `src/engine.js` — plan → preflight → hold → step → commit → verify → checkpoint loop
- `src/provider.js` — fake / HTTP model providers + tokenizer-optional estimator
- `examples/demo.js` — scripted capped → resumed → handed-back demo (`npm run demo`)
- `test/` — node:test suite (159 tests)
- `.runcap/` — per-repo data directory (gitignored)

## License

MIT