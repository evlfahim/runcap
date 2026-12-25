# runcap

Local-first agent run cap: reserves token, time, file, byte and tool-call
budgets **before** a single call is made, checkpoints every step, and ends a
run by resuming, killing, or handing back a full diff of everything it
touched. Zero runtime dependencies, Node 18+.

## Status

Step 1 scaffold: repo layout, CLI entry point, and the node:test runner.
Ledger, budgets, checkpoints, engine and the rest of the subcommands land in
later steps.

## Run

```sh
npm test                 # node:test suite
node bin/runcap.js --version
node bin/runcap.js --help
```

## Layout

- `bin/runcap.js` — CLI entry point (subcommands arrive in step 9)
- `src/api.js` — versioned public API seam (CLI/CI/VS Code extension)
- `test/` — node:test suite
- `.runcap/` — per-repo data directory (gitignored)