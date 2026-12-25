/**
 * runcap config: the runcap.json schema, the cheap / strict / unlimited
 * presets, and validation that reports the offending key.
 *
 * Schema (every key optional except `profiles`; `profile` defaults to
 * 'default'):
 *
 *   {
 *     "profile": "strict",                    // active profile name (string)
 *     "profiles": {                           // name -> profile object
 *       "strict": {
 *         "tokens": 50000,                    // number >= 0 or null (unlimited)
 *         "timeMs": 300000,
 *         "files": 10,
 *         "bytes": 200000,
 *         "toolCalls": 25,
 *         "allow": ["src/**"],                // blast-radius allow globs
 *         "deny": ["&#42;&#42;.lock"],              // blast-radius deny globs
 *         "maxFiles": 20,                     // max touched files
 *         "maxBytesPerFile": 100000           // max bytes for any single file
 *       }
 *     },
 *     "pricing": {                            // model -> price entry
 *       "gpt-4o": { "inputPer1k": 0.005, "outputPer1k": 0.015, "currency": "USD" }
 *     }
 *   }
 *
 * Validation errors always name the offending key, e.g.
 *   runcap.json: profiles.strict.tokens must be a number >= 0 or null, got "lots"
 *   runcap.json: unknown key 'proflie' (expected: profile, profiles, pricing)
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONFIG_NAME = 'runcap.json';

/** The five spend dimensions (caps). */
export const CAP_DIMENSIONS = ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls'];

/** Per-profile blast-radius keys. */
export const PROFILE_KEYS = [...CAP_DIMENSIONS, 'allow', 'deny', 'maxFiles', 'maxBytesPerFile'];

/** Top-level keys of runcap.json. */
export const TOP_KEYS = ['profile', 'profiles', 'pricing'];

/** Pricing entry keys. */
export const PRICING_KEYS = ['inputPer1k', 'outputPer1k', 'currency'];

/**
 * The three presets. `null` means unlimited for that dimension.
 *
 *   cheap     — small caps, tight blast radius: cheap experiments
 *   strict    — moderate caps, tight blast radius: default day-to-day
 *   unlimited — no caps at all: the cap only binds via kill / verify
 */
export const PRESETS = {
  cheap: {
    tokens: 5000,
    timeMs: 120000,
    files: 5,
    bytes: 50000,
    toolCalls: 10,
    allow: ['src/**', 'test/**', '*.md'],
    deny: ['node_modules/**'],
    maxFiles: 10,
    maxBytesPerFile: 20000,
  },
  strict: {
    tokens: 50000,
    timeMs: 600000,
    files: 20,
    bytes: 500000,
    toolCalls: 50,
    allow: ['src/**', 'test/**', 'bin/**', '*.md'],
    deny: ['node_modules/**'],
    maxFiles: 40,
    maxBytesPerFile: 100000,
  },
  unlimited: {
    tokens: null,
    timeMs: null,
    files: null,
    bytes: null,
    toolCalls: null,
    allow: [],
    deny: [],
    maxFiles: null,
    maxBytesPerFile: null,
  },
};

export const PRESET_NAMES = Object.keys(PRESETS);

/**
 * Build a config object for a preset (or the default 'strict' preset).
 *
 * @param {object} [opts]
 * @param {string} [opts.preset]  preset name: cheap | strict | unlimited
 * @param {string} [opts.profile] profile name to write (default: preset name)
 * @returns {object} a plain config object ready to serialize
 */
export function presetConfig({ preset = 'strict', profile } = {}) {
  if (!PRESETS[preset]) {
    throw new Error(
      `config: unknown preset '${preset}' (expected one of ${PRESET_NAMES.join(', ')})`,
    );
  }
  const name = profile ?? preset;
  return {
    profile: name,
    profiles: { [name]: { ...PRESETS[preset] } },
    pricing: {},
  };
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function quoteList(keys) {
  return keys.map((k) => `'${k}'`).join(', ');
}

/**
 * Validate a parsed runcap.json config. Throws an Error naming the offending
 * key on the first problem; returns the config untouched when valid.
 *
 * @param {any} config  parsed JSON value
 * @param {string} [where] label used in error messages (default 'runcap.json')
 * @param {string} [opts.profile] override the active profile (as `--profile`
 *        does on the CLI); when given, it must exist among the profiles
 */
export function validateConfig(config, where = CONFIG_NAME, { profile } = {}) {
  if (!isPlainObject(config)) {
    throw new Error(
      `${where}: must be an object with keys ${quoteList(TOP_KEYS)}, got ${JSON.stringify(config)}`,
    );
  }

  for (const key of Object.keys(config)) {
    if (!TOP_KEYS.includes(key)) {
      throw new Error(
        `${where}: unknown key '${key}' (expected: ${TOP_KEYS.join(', ')})`,
      );
    }
  }

  if (config.profile !== undefined) {
    if (typeof config.profile !== 'string' || !config.profile) {
      throw new Error(
        `${where}: 'profile' must be a non-empty string, got ${JSON.stringify(config.profile)}`,
      );
    }
  }

  if (config.profiles === undefined) {
    throw new Error(`${where}: 'profiles' is required (e.g. { "profiles": { "default": { "tokens": 1000 } } })`);
  }
  if (!isPlainObject(config.profiles)) {
    throw new Error(
      `${where}: 'profiles' must be an object of name -> profile, got ${JSON.stringify(config.profiles)}`,
    );
  }
  const names = Object.keys(config.profiles);
  if (names.length === 0) {
    throw new Error(`${where}: 'profiles' must define at least one profile`);
  }
  for (const name of names) {
    validateProfile(config.profiles[name], `${where}: profiles.${name}`);
  }

  const active = config.profile ?? 'default';
  if (
    profile !== undefined &&
    !Object.prototype.hasOwnProperty.call(config.profiles, profile)
  ) {
    throw new Error(
      `${where}: profile '${profile}' not found (available: ${quoteList(names)})`,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(config.profiles, active)) {
    throw new Error(
      `${where}: 'profile' names '${active}' but profiles defines ${quoteList(names)}`,
    );
  }

  if (config.pricing !== undefined) {
    if (!isPlainObject(config.pricing)) {
      throw new Error(
        `${where}: 'pricing' must be an object of model -> price entry, got ${JSON.stringify(config.pricing)}`,
      );
    }
    for (const model of Object.keys(config.pricing)) {
      validatePricing(config.pricing[model], `${where}: pricing.${model}`);
    }
  }

  return config;
}

function validateProfile(profile, where) {
  if (!isPlainObject(profile)) {
    throw new Error(
      `${where} must be an object with keys ${quoteList(PROFILE_KEYS)}, got ${JSON.stringify(profile)}`,
    );
  }
  for (const key of Object.keys(profile)) {
    if (!PROFILE_KEYS.includes(key)) {
      throw new Error(
        `${where}: unknown key '${key}' (expected: ${PROFILE_KEYS.join(', ')})`,
      );
    }
  }
  for (const dim of CAP_DIMENSIONS) {
    const v = profile[dim];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || Number.isNaN(v)) {
      throw new Error(
        `${where}.${dim} must be a number >= 0 or null (unlimited), got ${JSON.stringify(v)}`,
      );
    }
    if (v < 0) {
      throw new Error(`${where}.${dim} must be >= 0 or null, got ${v}`);
    }
  }
  for (const key of ['maxFiles', 'maxBytesPerFile']) {
    const v = profile[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new Error(
        `${where}.${key} must be a number >= 0 or null, got ${JSON.stringify(v)}`,
      );
    }
  }
  for (const key of ['allow', 'deny']) {
    const v = profile[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((g) => typeof g !== 'string')) {
      throw new Error(
        `${where}.${key} must be an array of glob strings, got ${JSON.stringify(v)}`,
      );
    }
  }
}

function validatePricing(entry, where) {
  if (!isPlainObject(entry)) {
    throw new Error(
      `${where} must be an object with keys ${quoteList(PRICING_KEYS)}, got ${JSON.stringify(entry)}`,
    );
  }
  for (const key of Object.keys(entry)) {
    if (!PRICING_KEYS.includes(key)) {
      throw new Error(
        `${where}: unknown key '${key}' (expected: ${PRICING_KEYS.join(', ')})`,
      );
    }
  }
  for (const key of ['inputPer1k', 'outputPer1k']) {
    const v = entry[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new Error(
        `${where}.${key} must be a number >= 0, got ${JSON.stringify(v)}`,
      );
    }
  }
  if (entry.currency !== undefined && typeof entry.currency !== 'string') {
    throw new Error(
      `${where}.currency must be a string, got ${JSON.stringify(entry.currency)}`,
    );
  }
}

/**
 * Read and validate runcap.json from `dir`.
 *
 * @param {object} [opts]
 * @param {string} [opts.dir] directory containing runcap.json (default '.')
 * @param {string} [opts.profile] override the active profile (as `--profile`
 *        does on the CLI)
 * @returns {object} the validated config
 */
export function loadConfig({ dir = '.', profile } = {}) {
  const configPath = join(dir, CONFIG_NAME);
  if (!existsSync(configPath)) {
    throw new Error(`config: no ${CONFIG_NAME} found in ${dir} (run \`runcap init\`)`);
  }
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`config: ${configPath} is not valid JSON: ${err.message}`);
  }
  validateConfig(config, `config: ${configPath}`, { profile });
  return config;
}

/**
 * The blast-radius settings of a profile, ready for createWorkspace().
 * Unlimited (null) blast-radius keys become Infinity.
 *
 * @param {object} profile a validated profile object
 */
export function blastRadius(profile = {}) {
  const num = (v) => (v === null || v === undefined ? Infinity : v);
  return {
    allow: profile.allow ?? [],
    deny: profile.deny ?? [],
    maxFiles: num(profile.maxFiles),
    maxBytesPerFile: num(profile.maxBytesPerFile),
  };
}