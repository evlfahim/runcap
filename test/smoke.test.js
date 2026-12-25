import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'bin', 'runcap.js');

test('`node bin/runcap.js --version` exits 0 and prints a version', () => {
  const out = execFileSync(process.execPath, [bin, '--version'], {
    encoding: 'utf8',
  });
  assert.match(out.trim(), /^\d+\.\d+\.\d+/);
});

test('`node bin/runcap.js --help` exits 0', () => {
  execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
});

test('unknown command exits non-zero', () => {
  let code = 0;
  try {
    execFileSync(process.execPath, [bin, 'nope'], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    code = err.status;
  }
  assert.equal(code, 2);
});