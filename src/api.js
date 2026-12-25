/**
 * runcap public API surface (versioned).
 *
 * The core never imports the CLI or any DOM/TTY global; this module is the
 * single seam the CLI, CI jobs, and a later VS Code extension build on.
 * Later steps fill this in with: createLedger, loadBudget, preflight,
 * reserve, checkpoint, resume, kill, diff, handoff, status.
 */

export const API_VERSION = 1;

export { createLedger } from './ledger.js';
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
export { createReserver } from './reserve.js';
export { createCheckpoint, idempotencyKey } from './checkpoint.js';
export { createWorkspace, renderDiff, matchGlob, globToRegExp } from './workspace.js';
export { createEngine, EXIT_REASONS } from './engine.js';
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
export {
  createFakeProvider,
  createHttpProvider,
  createTokenizerEstimator,
  heuristicTokens,
} from './provider.js';

export function version() {
  return '0.1.0';
}