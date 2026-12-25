#!/usr/bin/env node
/**
 * runcap CLI entry point — the terminal half of the plugin seam.
 *
 * Every subcommand is implemented once, DOM-free, in src/commands.js; this
 * file only parses argv, picks a command, prints its `text` (or its JSON
 * `payload` with --json) and maps errors to exit codes. A VS Code extension
 * calls the same src/commands.js functions (or src/api.js in-process) and
 * never needs any of this.
 *
 * Subcommands:
 *   init     scaffold runcap.json in the project directory
 *   run      run a capped run (offline fake provider by default)
 *   resume   continue a killed/capped run from its checkpoint cursor
 *   kill     request a graceful kill (drains at the next checkpoint boundary)
 *   handoff  write HANDOFF.md (diff stat, budget spent vs capped, open work)
 *   diff     render the diff of everything the run touched
 *   status   run state: exit reason, completed steps, usage totals
 *   budget   caps / usage / remaining per dimension
 *   replay   list recorded tool calls (idempotency-keyed, replayed on resume)
 *
 * Global flags:
 *   --json          machine-readable output on every command
 *   --dir, -C <d>   project directory (default: cwd)
 *   --profile <p>   budget profile from runcap.json
 *   --steps <n>     fake provider: number of steps (default 3)
 *   --tokens <n>    fake provider: tokens demanded per step (default 400)
 *   --write-files   fake provider: write one file per step through a tool
 *   --force         init: overwrite an existing runcap.json
 *                   kill: forced kill (abandon the in-flight step)
 */
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  COMMANDS,
  ASYNC_COMMANDS,
  CONFIG_NAME,
  HANDOFF_NAME,
  readVersion,
} from '../src/commands.js';

const USAGE = `runcap v${readVersion()} — local-first agent run cap

Usage: runcap <command> [options]

Commands:
  init                 scaffold runcap.json in the project directory
  run                  run a capped run (offline fake provider)
  resume               resume a killed/capped run from its checkpoint
  kill                 request a graceful kill (drains at the next checkpoint boundary)
                     kill --force  abandon the in-flight step instead
  handoff              write HANDOFF.md with diff, budget and open work
  diff                 render the diff of everything the run touched
  status               run state: exit reason, completed steps, usage
  budget               caps / usage / remaining per budget dimension
  replay               list recorded tool calls (idempotency-keyed)

Global flags:
  --json               machine-readable output
  --dir, -C <dir>      project directory (default: cwd)
  --profile <name>     budget profile from runcap.json
  --preset <name>      init: preset to scaffold (cheap | strict | unlimited)
  --steps <n>          fake provider: number of steps (default 3)
  --tokens <n>         fake provider: tokens per step (default 400)
  --write-files        fake provider: write one file per step
  --force              init: overwrite an existing runcap.json
                     kill: forced kill (abandon the in-flight step)

Other:
  --version, -v        print the runcap version and exit
  --help, -h           print this help and exit
`;

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--write-files') flags.writeFiles = true;
    else if (a === '--dir' || a === '-C') flags.dir = argv[++i];
    else if (a === '--profile') flags.profile = argv[++i];
    else if (a === '--preset') flags.preset = argv[++i];
    else if (a === '--steps') flags.steps = Number(argv[++i]);
    else if (a === '--tokens') flags.tokens = Number(argv[++i]);
    else positional.push(a);
  }
  return { command: positional[0] ?? null, rest: positional.slice(1), flags };
}

function requireNumber(flags, name) {
  const v = flags[name];
  if (v === undefined) return undefined;
  if (!Number.isFinite(v) || v < 0) {
    throw new Error(`--${name} must be a non-negative number, got ${JSON.stringify(v)}`);
  }
  return v;
}

function emit(ctx, payload, text) {
  if (ctx.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

function fail(message) {
  process.stderr.write(`runcap: ${message}\n`);
  return 1;
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }
  const flag = argv[0];
  if (flag === '--version' || flag === '-v') {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (flag === '--help' || flag === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  const { command, flags } = parseArgs(argv);
  if (!command) {
    process.stdout.write(USAGE);
    return 0;
  }
  const handler = COMMANDS[command];
  if (!handler) {
    process.stderr.write(`runcap: unknown command "${command}" (try --help)\n`);
    return 2;
  }

  try {
    requireNumber(flags, 'steps');
    requireNumber(flags, 'tokens');
    const ctx = { dir: flags.dir ?? '.', json: Boolean(flags.json) };
    const result = await handler({
      dir: ctx.dir,
      profile: flags.profile,
      preset: flags.preset,
      force: flags.force,
      steps: flags.steps,
      tokens: flags.tokens,
      writeFiles: flags.writeFiles,
    });
    emit(ctx, result.payload, result.text);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

// Re-exported so tests and the extension can assert the CLI's own constants
// without re-reading the source.
export { CONFIG_NAME, HANDOFF_NAME };

// Run as CLI only when invoked directly (not when imported by tests).
const here = fileURLToPath(import.meta.url);
const invokedDirectly = process.argv[1] && here === join(process.argv[1]);
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}