#!/usr/bin/env node
/**
 * runcap CLI entry point.
 *
 * Step 1 scaffold: only `--version` / `-v` / `--help` are implemented.
 * Subcommands (init, run, resume, kill, handoff, diff, status, budget, replay)
 * land in later steps; the dispatch table below is where they plug in.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const USAGE = `runcap v${readVersion()} — local-first agent run cap

Usage: runcap <command> [options]

Commands:
  --version, -v   print the runcap version and exit
  --help, -h      print this help and exit

(Init/run/resume/kill/handoff/diff/status/budget/replay arrive in later steps.)
`;

export function main(argv = process.argv.slice(2)) {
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
  process.stderr.write(`runcap: unknown command "${flag}" (try --help)\n`);
  return 2;
}

// Run as CLI only when invoked directly (not when imported by tests).
const invokedDirectly =
  process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (invokedDirectly) {
  process.exitCode = main();
}