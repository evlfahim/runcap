/**
 * runcap public API surface (versioned).
 *
 * This module is the single seam the CLI, CI jobs and a later VS Code
 * extension build on. The core never imports the CLI or any DOM/TTY global:
 * nothing reachable from here touches `process.stdout`, `process.stderr`,
 * `process.argv`, `readline`, `document` or `window` (asserted by
 * test/api.test.js).
 *
 * Two layers are exported:
 *
 *   1. Handles — the building blocks (createLedger, loadBudget, preflight,
 *      createReserver, createCheckpoint, createWorkspace, createEngine,
 *      providers, report helpers). Use these to drive a run yourself.
 *
 *   2. Commands — the DOM-free half of every `runcap <cmd>` subcommand
 *      (initCommand, runCommand, killCommand, statusCommand, budgetCommand,
 *      diffCommand, replayCommand, handoffCommand). Each returns
 *      `{ payload, text }`: `payload` is JSON-safe and `text` is the
 *      human rendering. `bin/runcap.js` prints them; an extension renders
 *      them in a webview. See docs/plugin-api.md.
 *
 * Versioning: `API_VERSION` is the major contract. Additive changes (new
 * exports, new optional fields) bump the minor; a rename or a removed export
 * bumps the major. `API_SURFACE` is the frozen list of export names the
 * contract covers, and test/api.test.js asserts the module still exports
 * exactly it.
 */
import { readVersion } from './commands.js';

export const API_VERSION = 1;

// --- handles: ledger --------------------------------------------------------
export { createLedger } from './ledger.js';

// --- handles: config --------------------------------------------------------
export {
  CONFIG_NAME,
  CAP_DIMENSIONS,
  PROFILE_KEYS,
  TOP_KEYS,
  PRICING_KEYS,
  PRESETS,
  PRESET_NAMES,
  presetConfig,
  validateConfig,
  loadConfig,
  blastRadius,
} from './config.js';

// --- handles: budget / preflight -------------------------------------------
export {
  createBudget,
  loadBudget,
  priceUsage,
  preflight,
  fromJSON,
  jsonSafeUsage,
  jsonSafeRemaining,
  DIMENSIONS,
} from './budget.js';

// --- handles: two-phase reservation ----------------------------------------
export { createReserver } from './reserve.js';

// --- handles: checkpoints / idempotent tool calls --------------------------
export { createCheckpoint, idempotencyKey } from './checkpoint.js';

// --- handles: workspace snapshots / blast radius / diff --------------------
export { createWorkspace, renderDiff, matchGlob, globToRegExp } from './workspace.js';

// --- handles: the plan → step → verify → checkpoint loop -------------------
export { createEngine, EXIT_REASONS } from './engine.js';

// --- report helpers (burn rate, projection, budget summary) ----------------
export {
  projectRun,
  burnRate,
  usageTotals,
  lastRunWindow,
  windowDurationMs,
  remainingPlanDemand,
  renderBudgetSummary,
  formatDuration,
  CAP_AT_HEADROOM,
} from './report.js';

// --- model adapters --------------------------------------------------------
export {
  createFakeProvider,
  createHttpProvider,
  createTokenizerEstimator,
  heuristicTokens,
} from './provider.js';

// --- commands: the DOM-free half of every subcommand ----------------------
export {
  DATA_DIR,
  HANDOFF_NAME,
  DEFAULT_CONFIG,
  readVersion,
  ctxFor,
  openLedger,
  loadBudgetOr,
  loadBudgetSeeded,
  initCommand,
  runCommand,
  killCommand,
  statusCommand,
  budgetCommand,
  diffCommand,
  replayCommand,
  handoffCommand,
  COMMANDS,
  ASYNC_COMMANDS,
  COMMAND_NAMES,
} from './commands.js';

/**
 * The frozen public surface. Every name below is part of the API contract;
 * test/api.test.js asserts the module exports exactly this set.
 */
export const API_SURFACE = Object.freeze([
  // handles: ledger
  'createLedger',
  // handles: config
  'CONFIG_NAME',
  'CAP_DIMENSIONS',
  'PROFILE_KEYS',
  'TOP_KEYS',
  'PRICING_KEYS',
  'PRESETS',
  'PRESET_NAMES',
  'presetConfig',
  'validateConfig',
  'loadConfig',
  'blastRadius',
  // handles: budget / preflight
  'createBudget',
  'loadBudget',
  'priceUsage',
  'preflight',
  'fromJSON',
  'jsonSafeUsage',
  'jsonSafeRemaining',
  'DIMENSIONS',
  // handles: reservation
  'createReserver',
  // handles: checkpoints
  'createCheckpoint',
  'idempotencyKey',
  // handles: workspace
  'createWorkspace',
  'renderDiff',
  'matchGlob',
  'globToRegExp',
  // handles: engine
  'createEngine',
  'EXIT_REASONS',
  // report helpers
  'projectRun',
  'burnRate',
  'usageTotals',
  'lastRunWindow',
  'windowDurationMs',
  'remainingPlanDemand',
  'renderBudgetSummary',
  'formatDuration',
  'CAP_AT_HEADROOM',
  // adapters
  'createFakeProvider',
  'createHttpProvider',
  'createTokenizerEstimator',
  'heuristicTokens',
  // commands
  'DATA_DIR',
  'HANDOFF_NAME',
  'DEFAULT_CONFIG',
  'readVersion',
  'ctxFor',
  'openLedger',
  'loadBudgetOr',
  'loadBudgetSeeded',
  'initCommand',
  'runCommand',
  'killCommand',
  'statusCommand',
  'budgetCommand',
  'diffCommand',
  'replayCommand',
  'handoffCommand',
  'COMMANDS',
  'ASYNC_COMMANDS',
  'COMMAND_NAMES',
  // meta
  'API_VERSION',
  'API_SURFACE',
  'version',
]);

/** The package version (read from package.json). */
export function version() {
  return readVersion();
}