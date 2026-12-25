# runcap

Local-first agent run cap: reserves token, time, file, byte and tool-call
budgets **before** a single call is made, checkpoints every step, and ends a
run by resuming, killing, or handing back a full diff of everything it
touched. Zero runtime dependencies, Node 18+.

## Status

The engine is complete: crash-safe JSONL ledger, five-dimension budgets with
preflight admission control, two-phase spend reservation, checkpointed
resumable runs, kill semantics, workspace diff + hand-back, fake/HTTP model
providers, and the full CLI (`init`, `run`, `resume`, `kill`, `handoff`,
`diff`, `status`, `budget`, `replay`) with `--json` on every command.
159/159 tests pass via `npm test`.

## Install

Requires Node 18+ and nothing else — zero runtime dependencies.

```sh
git clone <this repo> && cd runcap
npm install            # no-op: there are no runtime dependencies
npm test               # 159 tests, all offline
```

Or install it as a CLI from a checkout:

```sh
npm link               # exposes `runcap` on your PATH
runcap --version
```

Or consume it as a library: `import { ... } from 'runcap'` resolves to
[`src/api.js`](src/api.js), the versioned public surface (see
[Plugin API](#plugin-api)).

## 60-second quickstart

From any directory:

```sh
node bin/runcap.js init --preset cheap   # 1. scaffold runcap.json with a cheap profile
node bin/runcap.js run --steps 3 --tokens 400 --write-files
                                         # 2. run a 3-step task against the cap;
                                         #    the third step gets trimmed and the
                                         #    run exits with reason `capped`
node bin/runcap.js status                # 3. exit reason, completed steps, usage,
                                         #    burn rate, ETA, recommended --cap-at
node bin/runcap.js handoff               # 4. write HANDOFF.md: diff stat, budget
                                         #    spent vs capped, done vs remaining
node bin/runcap.js diff                  # 5. diff of everything the run touched
```

Every command accepts `--json` for machine-readable output, and `--dir/-C`
to point at another repo. Prefer a guided tour? `npm run demo` runs the
whole capped → resumed → handed-back flow in a temp directory (see
[Demo](#demo)).

## Budgets

`src/budget.js` (exposed as `createBudget`, `loadBudget`, `priceUsage` and
`preflight` from `src/api.js`) caps five independent dimensions — tokens,
wall-clock time, files touched, bytes written, tool calls — loaded from
per-task profiles in `runcap.json`. Missing caps mean unlimited; cost is
reported as `'unknown'` when a model has no price entry rather than invented.

`preflight(step, remaining)` is a pure admission gate: it returns
`admit` when the step fits, `trim` (with the clamped demand) when it only
fits after scaling down, or `refuse` when a dimension is exhausted or
trimming is disabled — always with a human-readable reason.

```js
import { createBudget, preflight } from './src/api.js';
const b = createBudget({ caps: { tokens: 1000, toolCalls: 4 } });
preflight({ tokens: 5000 }, b.remaining());
// { verdict: 'trim', reason: 'trimmed tokens to fit remaining budget ...', step: { tokens: 1000, ... } }
```

## Ledger

`src/ledger.js` (exposed as `createLedger` from `src/api.js`) stores events in
`<dir>/events.jsonl` with monotonic sequence numbers, recovers a torn final
line after a crash, and compacts via an atomic `snapshot.json` (tmp + rename).
No database required.

```js
import { createLedger } from './src/api.js';
const ledger = createLedger({ dir: '.runcap' });
ledger.append('step.start', { step: 'plan' });
ledger.read();          // { events, lastSeq }
ledger.compact();       // fold into snapshot.json
```

## Reservations

`src/reserve.js` (exposed as `createReserver` from `src/api.js`) implements
two-phase spend so concurrent runs cannot oversell the same cap:

1. `hold(demand, { ttlMs })` reserves headroom for a step. The hold counts
   against remaining headroom immediately but is not yet spend. A demand that
   does not fit is **refused** (verdict `'refuse'` with a reason), never
   silently clamped — trimming is preflight's job.
2. `commit(id, { actual })` turns a hold into real spend; `actual` may settle
   for less than the held amount (the unused part is released back), and
   omitting it settles at the full held demand.
3. `release(id)` drops a hold without spending.

Holds carry a TTL and are swept lazily on any read (plus an explicit
`sweep()`), so a crashed run's reservations do not leak headroom forever.

```js
import { createBudget, createReserver } from './src/api.js';
const budget = createBudget({ caps: { tokens: 1000 } });
const res = createReserver({ budget });
const h = res.hold({ tokens: 700 });          // { verdict: 'hold', id: 'h1', ... }
res.hold({ tokens: 500 }).verdict;            // 'refuse' — only 300 headroom left
res.commit(h.id);                             // spends 700 tokens
```

## Checkpoints

`src/checkpoint.js` (exposed as `createCheckpoint` and `idempotencyKey` from
`src/api.js`) makes a run resumable:

- **Step cursor** — `recordStepDone(stepId, index, result)` appends a
  `step_done` event to the ledger; `cursor()` reports completed steps, the
  last index, and the next index.
- **Idempotent tool calls** — `runTool(name, args, fn)` hashes
  `(name, args)` with a canonical-JSON sha256 idempotency key. If the key is
  already recorded, the stored result is replayed and `fn` is never called;
  otherwise `fn()` runs once and its result is recorded as a `tool_call`
  event.
- **Resume** — after a kill, a fresh handle over the same ledger directory
  rebuilds the cursor and tool-call log from the events (compaction-safe), so
  a resumed run replays recorded calls instead of re-executing them.

```js
import { createLedger, createCheckpoint } from './src/api.js';
const ck = createCheckpoint({ ledger: createLedger({ dir: '.runcap' }) });
ck.recordStepDone('plan', 0, { ok: true });
ck.runTool('write', { path: 'a.txt' }, () => doWrite()); // runs once
// ... kill, restart, reopen ...
ck.resume();                                             // cursor at index 1
ck.runTool('write', { path: 'a.txt' }, () => doWrite()); // replayed, not run
```

## Workspace

`src/workspace.js` (exposed as `createWorkspace`, `renderDiff`, `matchGlob`
and `globToRegExp` from `src/api.js`) tracks what a run touched:

- **Snapshots** — `ws.snapshot()` records every file under the root (skipping
  `.git`, `node_modules` and dot-dirs) with byte size and a sha256 content
  hash.
- **Diff** — `ws.diff(before)` classifies each file as added / modified /
  deleted with byte deltas; `renderDiff(diff)` renders a stable text summary
  (`4 files changed (2 added, 1 modified, 1 deleted)` plus per-file lines).
- **Blast radius** — `ws.enforce(diff)` checks the diff against per-glob
  `allow`/`deny` patterns, `maxFiles` and `maxBytesPerFile`, returning
  `admit | trim | refuse` with human-readable violations.

```js
import { createWorkspace, renderDiff } from './src/api.js';
const ws = createWorkspace({ root: '.', allow: ['src/**'], maxFiles: 20 });
const before = ws.snapshot();
// ... the run mutates files ...
const d = ws.diff(before);
const v = ws.enforce(d); // { verdict: 'admit', violations: [] }
console.log(renderDiff(d));
```

## Providers

Model adapters behind one interface (`plan()` / `step(step, ctx)` — the engine
awaits both, so providers may be sync or async):

```js
import { createFakeProvider, createHttpProvider, createTokenizerEstimator } from 'runcap';

// Offline, deterministic — zero I/O, fixed demand per step.
const fake = createFakeProvider({ steps: 3, perStep: { tokens: 400 } });

// HTTP — POSTs { path, body } JSON to a base URL (Node 18+ fetch).
const http = createHttpProvider({ baseUrl: 'http://127.0.0.1:8123' });

// Tokenizer-optional estimator: injected tokenizer wins, otherwise a
// chars-per-token heuristic that calibrate() fits against real counts.
const est = createTokenizerEstimator({ charsPerToken: 4 });
est.calibrate([{ text: 'real sample', tokens: 12 }]); // learns the factor
est.estimate('some text'); // { tokens, method: 'heuristic' }
```

## Run

```sh
npm test                 # node:test suite
node bin/runcap.js --version
node bin/runcap.js --help
```

## Engine

`src/engine.js` (exposed as `createEngine` from `src/api.js`) drives the
plan → step → verify → checkpoint loop and ends with a structured exit
reason: `done | capped | killed | refused | verify-failed`.

### Kill semantics

- **Graceful kill** — `engine.requestKill()` (or `runcap kill`, which appends
  a `kill_requested` event to the shared ledger) sets a flag. The engine
  re-reads the ledger at every checkpoint boundary, so a kill issued from
  another process while a long step is running is honoured at the next
  boundary: the in-flight step finishes and checkpoints, then the run exits
  with reason `killed`. A resumed run picks up at the unconsumed step.
- **Forced kill** — `requestKill({ forced: true })` (or `runcap kill --force`,
  a `kill_forced` ledger event) skips the boundary drain: the in-flight step
  is abandoned mid-run — its hold is released, its usage is NOT committed,
  and the step is not checkpointed, so a resume re-executes it from scratch.
- **Consumption** — kill events are counted since the previous `run_end`, so
  a kill consumed by one run does not kill the next resume, while a kill
  issued before a run starts is honoured at the first boundary.

## CLI

`bin/runcap.js` ships every subcommand, and `--json` on any command prints
machine-readable output (a dashboard, CI job or editor can consume it):

```sh
node bin/runcap.js init                      # scaffold runcap.json (--force to overwrite)
node bin/runcap.js init --preset cheap       # cheap | strict | unlimited presets
node bin/runcap.js run --steps 3 --tokens 400 --write-files
node bin/runcap.js resume                    # replay checkpointed steps, re-run nothing
node bin/runcap.js kill                      # graceful kill at the next checkpoint boundary
node bin/runcap.js handoff                   # write HANDOFF.md (idempotent)
node bin/runcap.js diff                      # diff of everything the run touched
node bin/runcap.js status                    # exit reason, completed steps, usage
node bin/runcap.js budget                    # caps / usage / remaining per dimension
node bin/runcap.js replay                    # recorded tool calls (idempotency-keyed)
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

### Resume / kill / handoff walkthrough

A complete lifecycle in one sitting (each command prints the same payload
with `--json`):

```sh
# 1. Set a cap that will bind mid-run: 3 steps × 400 tokens against 900.
node bin/runcap.js init --force
node bin/runcap.js run --steps 3 --tokens 400 --write-files
#    steps 1–2 checkpoint; step 3 is trimmed to the remaining 100 tokens
#    and the run exits with reason `capped`.

# 2. Inspect the run: exit reason, completed steps, usage, burn rate,
#    projected overrun, ETA and a recommended --cap-at per dimension.
node bin/runcap.js status

# 3. Kill semantics — either works before or during a run:
#    graceful kill drains to the next checkpoint boundary (the in-flight
#    step finishes and checkpoints, then the run exits `killed`);
#    `kill --force` abandons the in-flight step mid-run (its hold is
#    released, its usage is NOT committed, and a resume re-executes it).
node bin/runcap.js kill
node bin/runcap.js kill --force

# 4. Resume: raise the cap, then resume. Checkpointed steps are skipped and
#    recorded tool calls are replayed by idempotency hash — the write tool
#    runs exactly once per step, never twice.
node bin/runcap.js run --tokens 1000        # or edit the profile in runcap.json
node bin/runcap.js resume

# 5. Hand back: HANDOFF.md carries the diff stat, per-file summary, budget
#    spent vs capped, completed vs remaining work, and open questions.
#    Re-running it is idempotent (byte-identical output).
node bin/runcap.js handoff

# 6. See everything the run touched: per-file added/modified/deleted with
#    byte deltas, gated by the blast-radius rules in runcap.json.
node bin/runcap.js diff
```

The same flow is scripted end to end in [`examples/demo.js`](examples/demo.js)
(`npm run demo`), which asserts each phase and exits 0.

### runcap.json and presets

`runcap init` scaffolds a `runcap.json`; `runcap init --preset <name>`
scaffolds one of three presets (the profile name matches the preset):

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
(unlimited), got "lots"` or `runcap.json: unknown key 'proflie' (expected:
profile, profiles, pricing)`. The blast-radius keys (`allow`, `deny`,
`maxFiles`, `maxBytesPerFile`) are enforced by the workspace during `run`,
`diff` and `handoff`.

### HANDOFF.md

`runcap handoff` writes a `HANDOFF.md` in the project directory and is
idempotent — re-running it produces byte-identical output. It contains:

- **Exit** — the structured exit reason (done | capped | killed | refused | verify-failed) and detail
- **Work** — completed steps (`- [x]`) vs remaining planned steps (`- [ ]`); a step the run stopped on (trimmed/capped) counts as remaining
- **Budget (spent vs capped)** — a per-dimension table of spent / cap / remaining
- **Diff stat** — files changed, added/modified/deleted counts, byte deltas
- **Per-file summary** — a table of every touched file with its status and byte delta
- **Open questions** — derived from the exit reason and unfinished work

With `--json` it also returns `{ completed, remaining, diffStat, exitReason }`
for editors and CI.

### `runcap status` — burn rate, ETA and `--cap-at`

`runcap status` reports the run state (exit reason, completed steps, kill
flags, usage) plus a spend projection derived from the ledger's own
timestamps:

- **Burn rate** — per-dimension spend per millisecond of run wall-clock time
  (`burn: tokens 400/ms, ...`), measured from the run window in the ledger.
- **Binding dimension** — the dimension that hits its cap first at the
  current burn rate.
- **Projected overrun / ETA** — how many milliseconds past the run window the
  binding dimension would take to exhaust its cap, and the resulting ETA for
  the run to finish (`projection: binding dimension tokens — overrun 244ms,
  ETA 250ms`).
- **Recommended `--cap-at`** — the cap value at which the run would end
  exactly at the ETA rather than overshooting, per dimension
  (`recommended --cap-at: tokens 1440, ...`). Feed it back as
  `runcap run --cap-at tokens=1440` (or edit the profile in `runcap.json`) to
  make the next run finish on time.

```sh
node bin/runcap.js status          # human-readable projection
node bin/runcap.js status --json   # full structured payload
```

The `--json` payload carries `{ runs, lastExitReason, completedSteps,
killRequested, killForced, usage, budget: { profile, caps, usage, remaining },
projection: { durationMs, burnPerMs, perDim: { <dim>: { cap, spent,
remaining, burnPerMs, projectedOverrunMs, etaMs } } } }` — dimensions that
are not burning report `null` overrun/ETA instead of invented numbers.

### `runcap budget` — caps, usage and projection per dimension

`runcap budget` renders the same projection as a per-dimension summary:
spent / cap / remaining, and for each burning dimension its burn rate,
projected overrun, ETA and recommended `--cap-at`. Dimensions with no
planned demand on them print no projection line rather than a fabricated
`--cap-at 0`.

```text
budget profile "default":
  tokens: spent 1200 / cap 100000 (remaining 98800)
    burn 400/ms, projected overrun 244ms, ETA 250ms, recommended --cap-at 1440
  timeMs: spent 0 / cap 600000 (remaining 600000)
  files: spent 0 / cap 20 (remaining 20)
  bytes: spent 0 / cap 500000 (remaining 500000)
  toolCalls: spent 0 / cap 50 (remaining 50)
```

## Plugin API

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

### Wrapping runcap as a VS Code extension

The extension is a thin wrapper — it owns the UI, runcap owns the work. Two
options, both documented in [docs/plugin-api.md](docs/plugin-api.md):

- **Spawn the CLI** — `runcap <cmd> --json` per command; every subcommand
  already prints machine-readable JSON, so the extension never parses human
  text.
- **Call `src/api.js` in-process** — bundle it with esbuild into the extension
  host and call `statusCommand` / `runCommand` / `handoffCommand` directly.

Suggested mapping: `runcap: Init/Run/Resume/Kill/Status/Budget/Diff/Replay/Handoff`
command-palette entries to the matching command functions; render
`status.payload.projection` (burn rate, binding dimension, ETA, recommended
`--cap-at`) as a tree view and `diffCommand().payload.diff` as a file tree;
surface `payload.lastExitReason` (`done | capped | killed | refused |
verify-failed`) in the status bar.

```js
import { statusCommand, runCommand } from './src/api.js';

const status = statusCommand({ dir: '/repo' });
status.payload.projection.bindingDimension;  // which cap binds first
status.payload.projection.recommendedCapAt;  // suggested --cap-at per dimension

const run = await runCommand({ dir: '/repo', steps: 3, tokens: 400 });
run.payload.reason;                          // 'capped' | 'done' | 'killed' | ...
```

## Demo

`npm run demo` runs a scripted three-step task end to end in a throwaway
temp directory, driving the real CLI:

1. **init** — scaffold a `runcap.json` with a 900-token cap
2. **run** — a three-step task, 400 tokens per step, each step writing a
   file through an idempotent tool call; step-2 is trimmed to the remaining
   100 tokens and the run ends with exit reason `capped`
3. **resume** — the cap is raised to 1000 tokens; checkpointed steps are
   skipped and recorded tool calls are replayed (the write tool runs exactly
   once per step), and the run ends `done`
4. **handoff** — write `HANDOFF.md` with the diff stat, budget spent vs
   capped and completed vs remaining work
5. **diff** — render the diff of everything the run touched and save it as a
   non-empty `DIFF.txt` artifact

The demo exits 0 when every assertion holds and prints a short narrative of
each phase. `test/demo.test.js` pins the contract: the demo exits 0 and
writes a non-empty diff artifact.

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
- `test/` — node:test suite
- `.runcap/` — per-repo data directory (gitignored)