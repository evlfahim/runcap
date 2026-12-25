/**
 * Config tests: the runcap.json schema, the cheap / strict / unlimited
 * presets, and validation errors that report the offending key.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CONFIG_NAME,
  CAP_DIMENSIONS,
  PROFILE_KEYS,
  TOP_KEYS,
  PRESETS,
  PRESET_NAMES,
  presetConfig,
  validateConfig,
  loadConfig,
  blastRadius,
} from '../src/config.js';
import { loadBudget } from '../src/budget.js';
import * as api from '../src/api.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'runcap-config-'));
}

function write(dir, obj) {
  writeFileSync(join(dir, CONFIG_NAME), JSON.stringify(obj));
}

// ---------------------------------------------------------------------------
// schema constants
// ---------------------------------------------------------------------------

test('schema constants describe the runcap.json shape', () => {
  assert.equal(CONFIG_NAME, 'runcap.json');
  assert.deepEqual(CAP_DIMENSIONS, ['tokens', 'timeMs', 'files', 'bytes', 'toolCalls']);
  assert.deepEqual(TOP_KEYS, ['profile', 'profiles', 'pricing']);
  assert.deepEqual(PROFILE_KEYS, [
    'tokens', 'timeMs', 'files', 'bytes', 'toolCalls',
    'allow', 'deny', 'maxFiles', 'maxBytesPerFile',
  ]);
});

// ---------------------------------------------------------------------------
// presets
// ---------------------------------------------------------------------------

test('PRESETS defines cheap, strict and unlimited', () => {
  assert.deepEqual(PRESET_NAMES, ['cheap', 'strict', 'unlimited']);
  for (const name of PRESET_NAMES) {
    assert.ok(PRESETS[name], `preset ${name} exists`);
    for (const key of PROFILE_KEYS) {
      assert.ok(key in PRESETS[name], `preset ${name} defines ${key}`);
    }
  }
  // cheap is tighter than strict on every capped dimension; unlimited is all
  // null (unlimited).
  for (const dim of CAP_DIMENSIONS) {
    assert.ok(PRESETS.cheap[dim] < PRESETS.strict[dim], `cheap.${dim} < strict.${dim}`);
    assert.equal(PRESETS.unlimited[dim], null);
  }
  assert.equal(PRESETS.unlimited.maxFiles, null);
  assert.equal(PRESETS.unlimited.maxBytesPerFile, null);
});

test('presetConfig builds a valid config for each preset', () => {
  for (const name of PRESET_NAMES) {
    const cfg = presetConfig({ preset: name });
    assert.doesNotThrow(() => validateConfig(cfg));
    assert.equal(cfg.profile, name);
    assert.ok(cfg.profiles[name]);
    assert.deepEqual(cfg.profiles[name], PRESETS[name]);
  }
  // A custom profile name is honoured.
  const cfg = presetConfig({ preset: 'cheap', profile: 'experiment' });
  assert.equal(cfg.profile, 'experiment');
  assert.ok(cfg.profiles.experiment);
  assert.equal(cfg.profiles.experiment.tokens, PRESETS.cheap.tokens);
});

test('presetConfig rejects an unknown preset', () => {
  assert.throws(
    () => presetConfig({ preset: 'generous' }),
    /unknown preset 'generous' .*cheap, strict, unlimited/,
  );
});

// ---------------------------------------------------------------------------
// validateConfig: happy paths
// ---------------------------------------------------------------------------

test('validateConfig accepts a full config and returns it untouched', () => {
  const cfg = {
    profile: 'strict',
    profiles: {
      strict: { tokens: 50000, files: 10, allow: ['src/**'], deny: ['**/*.lock'], maxFiles: 20 },
      cheap: { tokens: 5000 },
    },
    pricing: { 'fake-model': { inputPer1k: 0.001, outputPer1k: 0.002, currency: 'USD' } },
  };
  assert.equal(validateConfig(cfg), cfg);
});

test('validateConfig accepts null (unlimited) caps and empty profiles values', () => {
  const cfg = {
    profile: 'free',
    profiles: {
      free: { tokens: null, timeMs: null, files: null, bytes: null, toolCalls: null },
      partial: { allow: [], deny: [], maxFiles: null, maxBytesPerFile: null },
    },
  };
  assert.doesNotThrow(() => validateConfig(cfg));
});

// ---------------------------------------------------------------------------
// validateConfig: errors report the offending key
// ---------------------------------------------------------------------------

test('validateConfig: unknown top-level key is reported', () => {
  assert.throws(
    () => validateConfig({ profile: 'default', profiles: { default: {} }, proflie: {} }),
    /unknown key 'proflie' \(expected: profile, profiles, pricing\)/,
  );
});

test('validateConfig: unknown profile key is reported', () => {
  assert.throws(
    () => validateConfig({ profiles: { default: { tokens: 1, dollars: 3 } } }),
    /profiles\.default: unknown key 'dollars' \(expected: tokens, timeMs, files, bytes, toolCalls, allow, deny, maxFiles, maxBytesPerFile\)/,
  );
});

test('validateConfig: bad cap values report the key', () => {
  assert.throws(
    () => validateConfig({ profiles: { default: { tokens: 'lots' } } }),
    /profiles\.default\.tokens must be a number >= 0 or null \(unlimited\), got "lots"/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: { files: -5 } } }),
    /profiles\.default\.files must be >= 0 or null, got -5/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: { maxFiles: 'many' } } }),
    /profiles\.default\.maxFiles must be a number >= 0 or null, got "many"/,
  );
});

test('validateConfig: bad allow/deny globs report the key', () => {
  assert.throws(
    () => validateConfig({ profiles: { default: { allow: 'src/**' } } }),
    /profiles\.default\.allow must be an array of glob strings/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: { deny: [1] } } }),
    /profiles\.default\.deny must be an array of glob strings/,
  );
});

test('validateConfig: missing / empty / wrong-typed profiles report the key', () => {
  assert.throws(() => validateConfig({ profile: 'default' }), /'profiles' is required/);
  assert.throws(() => validateConfig({ profiles: {} }), /'profiles' must define at least one profile/);
  assert.throws(
    () => validateConfig({ profiles: [] }),
    /'profiles' must be an object of name -> profile/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: 5 } }),
    /profiles\.default must be an object/,
  );
});

test('validateConfig: profile not among the defined profiles is reported', () => {
  assert.throws(
    () => validateConfig({ profile: 'strict', profiles: { cheap: {}, strictish: {} } }),
    /'profile' names 'strict' but profiles defines 'cheap', 'strictish'/,
  );
});

test('validateConfig: bad profile value reports the key', () => {
  assert.throws(
    () => validateConfig({ profile: 7, profiles: { default: {} } }),
    /'profile' must be a non-empty string/,
  );
});

test('validateConfig: pricing errors report the key', () => {
  assert.throws(
    () => validateConfig({ profiles: { default: {} }, pricing: [] }),
    /'pricing' must be an object of model -> price entry/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: {} }, pricing: { m: { per1k: 1 } } }),
    /pricing\.m: unknown key 'per1k' \(expected: inputPer1k, outputPer1k, currency\)/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: {} }, pricing: { m: { inputPer1k: -1 } } }),
    /pricing\.m\.inputPer1k must be a number >= 0/,
  );
  assert.throws(
    () => validateConfig({ profiles: { default: {} }, pricing: { m: { currency: 42 } } }),
    /pricing\.m\.currency must be a string/,
  );
});

test('validateConfig: non-object config is reported', () => {
  assert.throws(() => validateConfig([]), /must be an object with keys 'profile', 'profiles', 'pricing'/);
  assert.throws(() => validateConfig(null), /must be an object/);
});

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

test('loadConfig reads and validates runcap.json from a directory', () => {
  const dir = tempDir();
  try {
    assert.throws(() => loadConfig({ dir }), /no runcap\.json found .*run `runcap init`/);

    write(dir, '{ not json');
    assert.throws(() => loadConfig({ dir }), /not valid JSON|must be an object/);

    write(dir, { profiles: { default: { tokens: 100 } } });
    const cfg = loadConfig({ dir });
    assert.equal(cfg.profiles.default.tokens, 100);

    // A malformed config fails with a readable message naming the key.
    write(dir, { profiles: { default: { tokens: 'lots' } } });
    assert.throws(
      () => loadConfig({ dir }),
      /profiles\.default\.tokens must be a number >= 0 or null \(unlimited\), got "lots"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// blastRadius + loadBudget integration
// ---------------------------------------------------------------------------

test('blastRadius maps null/unlimited keys to Infinity', () => {
  assert.deepEqual(blastRadius({}), {
    allow: [],
    deny: [],
    maxFiles: Infinity,
    maxBytesPerFile: Infinity,
  });
  const br = blastRadius({ allow: ['src/**'], deny: ['*.lock'], maxFiles: 3, maxBytesPerFile: null });
  assert.deepEqual(br.allow, ['src/**']);
  assert.deepEqual(br.deny, ['*.lock']);
  assert.equal(br.maxFiles, 3);
  assert.equal(br.maxBytesPerFile, Infinity);
});

test('loadBudget carries the profile blast radius onto the budget', () => {
  const dir = tempDir();
  try {
    write(dir, {
      profile: 'strict',
      profiles: {
        strict: { tokens: 50000, allow: ['src/**'], deny: ['**/*.lock'], maxFiles: 20, maxBytesPerFile: 100000 },
      },
    });
    const b = loadBudget({ dir });
    assert.equal(b.profile, 'strict');
    assert.deepEqual(b.blastRadius.allow, ['src/**']);
    assert.deepEqual(b.blastRadius.deny, ['**/*.lock']);
    assert.equal(b.blastRadius.maxFiles, 20);
    assert.equal(b.blastRadius.maxBytesPerFile, 100000);

    // A preset config loads through the same path.
    write(dir, presetConfig({ preset: 'unlimited' }));
    const u = loadBudget({ dir });
    assert.equal(u.blastRadius.maxFiles, Infinity);
    assert.equal(u.blastRadius.maxBytesPerFile, Infinity);
    assert.equal(u.remaining().tokens, Infinity);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api.js re-exports the config surface', () => {
  assert.equal(typeof api.presetConfig, 'function');
  assert.equal(typeof api.validateConfig, 'function');
  assert.equal(typeof api.loadConfig, 'function');
  assert.equal(typeof api.blastRadius, 'function');
  assert.deepEqual(api.PRESET_NAMES, PRESET_NAMES);
  assert.equal(api.CONFIG_NAME, CONFIG_NAME);
});