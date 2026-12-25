# runcap

Local-first agent run cap: reserves token, time, file, byte and tool-call
budgets **before** a single call is made, checkpoints every step, and ends a
run by resuming, killing, or handing back a full diff of everything it
touched. Zero runtime dependencies, Node 18+.

## Status

Step 1 scaffold + step 2 ledger: repo layout, CLI entry point, node:test
runner, and the crash-safe append-only JSONL ledger (`src/ledger.js`).
Budgets, checkpoints, engine and the rest of the subcommands land in later
steps.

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
- `test/` — node:test suite
- `.runcap/` — per-repo data directory (gitignored)