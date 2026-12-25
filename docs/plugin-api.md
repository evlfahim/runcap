# runcap plugin API

`src/api.js` is runcap's **versioned public surface**. Everything the CLI does,
a CI job can do, and a VS Code extension can do — through the same functions,
with no terminal, no DOM and no TTY in the way.

```js
import * as runcap from 'runcap';            // resolves to src/api.js (package "main")
// or, from inside the repo:
import { statusCommand, runCommand } from './src/api.js';
```

- `API_VERSION` — the major contract (currently `1`).
- `API_SURFACE` — the frozen list of every export the contract covers.
  `test/api.test.js` asserts the module exports exactly that set, so a rename
  or a removal is a visible, test-covered change.
- `version()` — the package version, read from `package.json`.

Versioning rule: additive changes (new exports, new optional payload fields)
bump the minor; a rename, a removal, or a changed payload shape bumps the
major.

---

## The two layers

### 1. Commands — the DOM-free half of every subcommand

Each command is a function of an options object and returns
`{ payload, text }`:

| field   | what it is |
|---------|------------|
| `payload` | JSON-safe structured result. Unlimited budget dimensions are encoded as the `-1` sentinel (see `budget.toJSON()`), so `JSON.stringify` never emits `Infinity` or `NaN`. This is what `runcap <cmd> --json` prints and what a webview renders. |
| `text`    | The human-readable rendering. TTY-free: no ANSI, no cursor control, no readline. Safe to drop into a webview, a log line or a CI annotation. |

| command | function | async | options |
|---|---|---|---|
| `init`   | `initCommand`   | no  | `dir`, `preset` (`cheap` \| `strict` \| `unlimited`), `force` |
| `run`    | `runCommand`    | **yes** | `dir`, `profile`, `steps`, `tokens`, `writeFiles`, `model`, `verify` |
| `resume` | `runCommand`    | **yes** | same as `run` — resume *is* run: the engine replays checkpoints |
| `kill`   | `killCommand`   | no  | `dir`, `force` (forced kill abandons the in-flight step) |
| `status` | `statusCommand` | no  | `dir`, `profile` |
| `budget` | `budgetCommand` | no  | `dir`, `profile` |
| `diff`   | `diffCommand`   | no  | `dir`, `profile` |
| `replay` | `replayCommand` | no  | `dir` |
| `handoff`| `handoffCommand`| no  | `dir`, `profile` |

`dir` defaults to the process cwd; pass it explicitly when the extension
drives a run in a different workspace folder. `COMMANDS`, `COMMAND_NAMES` and
`ASYNC_COMMANDS` are exported so a wrapper can build its command palette from
the same table the CLI dispatches on.

```js
import { initCommand, runCommand, statusCommand, handoffCommand } from 'runcap';

initCommand({ dir: '/repo', preset: 'strict', force: true });

const run = await runCommand({ dir: '/repo', steps: 3, tokens: 400 });
// run.payload.reason  -> 'capped' | 'done' | 'killed' | 'refused' | 'verify-failed'
// run.payload.completed / .remainingSteps / .budget / .diff

const status = statusCommand({ dir: '/repo' });
status.payload.projection.bindingDimension;   // which cap binds first
status.payload.projection.recommendedCapAt;   // suggested --cap-at per dimension

const handoff = handoffCommand({ dir: '/repo' });
handoff.payload.path;                         // HANDOFF.md on disk
```

### 2. Handles — the building blocks

Use these when you want to drive a run yourself (your own model, your own
verify gate, your own tool registry):

| export | purpose |
|---|---|
| `createLedger({ dir, compactThreshold })` | append-only JSONL ledger: monotonic sequence numbers, atomic snapshot compaction, torn-line recovery |
| `loadBudget({ dir, profile })`, `createBudget(...)` | the five budget dimensions (tokens, timeMs, files, bytes, toolCalls) with `remaining()`, `spend()`, `toJSON()` |
| `preflight(step, remaining)` | pure admission control: `{ verdict: 'admit' \| 'trim' \| 'refuse', reason, step }` |
| `createReserver({ budget })` | two-phase spend: `hold` → `commit` → `release`, with TTL expiry |
| `createCheckpoint({ ledger })` | step cursor + tool calls keyed by an idempotency hash (`idempotencyKey`) |
| `createWorkspace({ root, allow, deny, maxFiles, maxBytesPerFile })` | before/after snapshots, `diff(before)`, `enforce(diff)`, `renderDiff(d)` |
| `createEngine({ budget, ledger, checkpoint, reserver, workspace, model, verify })` | the plan → step → verify → checkpoint loop; `run()` and `requestKill({ forced })` |
| `createFakeProvider`, `createHttpProvider`, `createTokenizerEstimator` | model adapters; the fake is deterministic and offline |
| `projectRun`, `burnRate`, `usageTotals`, `lastRunWindow`, `windowDurationMs`, `remainingPlanDemand`, `renderBudgetSummary`, `formatDuration` | the report helpers behind `runcap status` / `runcap budget` |
| `loadConfig`, `validateConfig`, `presetConfig`, `blastRadius`, `PRESETS`, `PRESET_NAMES` | the `runcap.json` schema, the cheap/strict/unlimited presets, and validation errors that name the offending key |

A minimal in-process run:

```js
import {
  createLedger, loadBudget, createReserver, createCheckpoint,
  createWorkspace, createEngine, createFakeProvider,
} from 'runcap';

const dir = '/repo';
const budget = loadBudget({ dir });
const ledger = createLedger({ dir: `${dir}/.runcap` });
const workspace = createWorkspace({ root: dir });
ledger.append('workspace_before', workspace.snapshot());

const engine = createEngine({
  budget,
  ledger,
  checkpoint: createCheckpoint({ ledger }),
  reserver: createReserver({ budget }),
  workspace,
  model: createFakeProvider({ steps: 3, perStep: { tokens: 400 }, root: dir }),
  verify: (step) => ({ ok: true }),
});

const result = await engine.run();
```

---

## Wrapping runcap as a VS Code extension

The extension is a thin wrapper. It owns the UI; runcap owns the work.

### Option A — spawn the CLI (zero bundling)

```ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function runcap(args: string[], cwd: string) {
  const { stdout } = await run('runcap', [...args, '--json'], { cwd });
  return JSON.parse(stdout);
}

// command palette
await runcap(['init', '--preset', 'strict'], folder);
await runcap(['run', '--steps', '3'], folder);
await runcap(['resume'], folder);
await runcap(['kill'], folder);
const status = await runcap(['status'], folder);
const diff = await runcap(['diff'], folder);
```

Every subcommand already accepts `--json`, so the extension never parses the
human text. Exit codes: `0` success, `1` a readable error on stderr, `2` an
unknown command.

### Option B — call `src/api.js` in-process (no subprocess)

Bundle `src/api.js` with esbuild into the extension host and call the command
functions directly:

```ts
import { statusCommand, runCommand, handoffCommand } from 'runcap/api';

const status = statusCommand({ dir: workspaceFolder.uri.fsPath });
treeView.data = status.payload;          // render in a webview tree
statusBar.text = `runcap: ${status.payload.lastExitReason ?? 'idle'}`;

const handoff = handoffCommand({ dir: workspaceFolder.uri.fsPath });
openHandoff(handoff.payload.path);
```

`runCommand`/`resume` are the only async commands (`ASYNC_COMMANDS`); await
them and read `payload.reason` for the status bar.

### Suggested extension surface

| extension command | runcap call |
|---|---|
| `runcap: Init` | `initCommand({ dir, preset })` |
| `runcap: Run` | `await runCommand({ dir, steps, tokens })` |
| `runcap: Resume` | `await runCommand({ dir })` |
| `runcap: Kill` | `killCommand({ dir, force })` |
| `runcap: Status` | `statusCommand({ dir })` |
| `runcap: Budget` | `budgetCommand({ dir })` |
| `runcap: Diff` | `diffCommand({ dir })` |
| `runcap: Replay` | `replayCommand({ dir })` |
| `runcap: Handoff` | `handoffCommand({ dir })` |

Render `status.payload.projection` (burn rate, binding dimension, projected
overrun, ETA, recommended `--cap-at`) as a tree view, and
`diffCommand().payload.diff` as a file tree with `added` / `modified` /
`deleted` groups. Surface `payload.lastExitReason` in the status bar; the
five reasons are `done`, `capped`, `killed`, `refused`, `verify-failed`
(`EXIT_REASONS`).

### The seam, in one sentence

`bin/runcap.js` is the only file that touches `process.stdout`, `process.argv`
and exit codes; `src/` is the only place the work happens. `test/api.test.js`
enforces it: it scans every module in `src/` (comments stripped) and fails if
any of `process.stdout`, `process.stderr`, `process.argv`, `process.exit`,
`readline`, `console.`, `document`, `window.` or `require(` appears in code —
so the extension can never accidentally depend on the terminal.