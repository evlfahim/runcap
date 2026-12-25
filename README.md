# runcap

Local-first agent run cap: reserves token, time, file, byte and tool-call
budgets **before** a single call is made, checkpoints every step, and ends a
run by resuming, killing, or handing back a full diff of everything it
touched. Zero runtime dependencies, Node 18+.

## Status

Step 1 scaffold + step 2 ledger + step 3 budgets: repo layout, CLI entry
point, node:test runner, the crash-safe append-only JSONL ledger
(`src/ledger.js`), and the five-dimension budget engine with preflight
admission control (`src/budget.js`). Checkpoints, engine and the rest of the
subcommands land in later steps.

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

## Run

```sh
npm test                 # node:test suite
node bin/runcap.js --version
node bin/runcap.js --help
```

## Layout

- `bin/runcap.js` — CLI entry point (subcommands arrive in step 9)
- `src/api.js` — versioned public API seam (CLI/CI/VS Code extension)
- `src/ledger.js` — append-only JSONL ledger with snapshot compaction
- `src/budget.js` — five-dimension budgets, runcap.json profiles, preflight gate
- `test/` — node:test suite
- `.runcap/` — per-repo data directory (gitignored)