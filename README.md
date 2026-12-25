# runcap

Local-first agent run cap: reserves token, time, file, byte and tool-call
budgets **before** a single call is made, checkpoints every step, and ends a
run by resuming, killing, or handing back a full diff of everything it
touched. Zero runtime dependencies, Node 18+.

## Status

Step 1 scaffold + step 2 ledger + step 3 budgets + step 4 reservations: repo
layout, CLI entry point, node:test runner, the crash-safe append-only JSONL
ledger (`src/ledger.js`), the five-dimension budget engine with preflight
admission control (`src/budget.js`), and two-phase spend reservation
(`src/reserve.js`). Checkpoints, engine and the rest of the subcommands land
in later steps.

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
- `src/reserve.js` — two-phase hold → commit → release with TTL expiry
- `test/` — node:test suite
- `.runcap/` — per-repo data directory (gitignored)