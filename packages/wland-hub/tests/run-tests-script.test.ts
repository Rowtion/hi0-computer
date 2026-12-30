import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildNodeTestArgs,
  discoverTestFiles,
  parseTestConcurrency,
} from '../scripts/run-tests.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const runnerScript = join(pkgRoot, 'scripts', 'run-tests.mjs');

test('parseTestConcurrency accepts unset, empty string, and positive integers', () => {
  assert.equal(parseTestConcurrency(undefined), undefined);
  assert.equal(parseTestConcurrency(''), undefined);
  assert.equal(parseTestConcurrency('1'), 1);
  assert.equal(parseTestConcurrency('2'), 2);
  assert.equal(parseTestConcurrency('16'), 16);
});

test('parseTestConcurrency rejects zero, negative, fractional, and non-numeric values', () => {
  for (const invalid of ['0', '-1', '-2', '1.5', 'abc', '2px', ' ', '02', '+2']) {
    assert.throws(
      () => parseTestConcurrency(invalid),
      /Invalid HI0_WLAND_TEST_CONCURRENCY value/,
      `expected ${JSON.stringify(invalid)} to be rejected`,
    );
  }
});

test('buildNodeTestArgs includes --test-concurrency only when HI0_WLAND_TEST_CONCURRENCY is set', () => {
  const discovered = discoverTestFiles(pkgRoot);
  assert.ok(discovered.length > 0);
  assert.ok(discovered.every((file) => file.endsWith('.test.ts')));

  const uncapped = buildNodeTestArgs({ pkgRoot, env: {} });
  assert.deepEqual(uncapped.slice(0, 3), ['--import', 'tsx', '--test']);
  assert.ok(!uncapped.some((arg) => arg.startsWith('--test-concurrency=')));
  assert.deepEqual(uncapped.slice(3), discovered);

  const emptyEnv = buildNodeTestArgs({
    pkgRoot,
    env: { HI0_WLAND_TEST_CONCURRENCY: '' },
  });
  assert.ok(!emptyEnv.some((arg) => arg.startsWith('--test-concurrency=')));

  const capped = buildNodeTestArgs({
    pkgRoot,
    env: { HI0_WLAND_TEST_CONCURRENCY: '2' },
  });
  assert.deepEqual(capped.slice(0, 4), [
    '--import',
    'tsx',
    '--test',
    '--test-concurrency=2',
  ]);
  assert.deepEqual(capped.slice(4), discovered);

  const timed = buildNodeTestArgs({
    pkgRoot,
    env: { HI0_WLAND_TEST_CONCURRENCY: '2', HI0_WLAND_TEST_TIMEOUT_MS: '120000' },
    extraArgs: ['tests/run-tests-script.test.ts'],
  });
  assert.deepEqual(timed, [
    '--import',
    'tsx',
    '--test',
    '--test-concurrency=2',
    '--test-timeout=120000',
    'tests/run-tests-script.test.ts',
  ]);
});

test('run-tests.mjs exits non-zero with a clear error on invalid HI0_WLAND_TEST_CONCURRENCY', () => {
  const result = spawnSync(process.execPath, [runnerScript], {
    cwd: pkgRoot,
    env: {
      ...process.env,
      HI0_WLAND_TEST_CONCURRENCY: '0',
    },
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid HI0_WLAND_TEST_CONCURRENCY value "0"/);
});

test('buildNodeTestArgs strips leading -- forwarded by pnpm', () => {
  const argsWithTarget = buildNodeTestArgs({
    pkgRoot,
    env: { HI0_WLAND_TEST_CONCURRENCY: '2' },
    extraArgs: ['--', 'tests/run-tests-script.test.ts'],
  });
  assert.deepEqual(argsWithTarget, [
    '--import',
    'tsx',
    '--test',
    '--test-concurrency=2',
    'tests/run-tests-script.test.ts',
  ]);
});

test('run-tests.mjs propagates underlying node --test exit code on failure', () => {
  const result = spawnSync(
    process.execPath,
    [runnerScript, 'tests/__nonexistent-test-file__.test.ts'],
    {
      cwd: pkgRoot,
      env: {
        ...process.env,
        HI0_WLAND_TEST_CONCURRENCY: '2',
      },
      encoding: 'utf8',
    },
  );

  assert.notEqual(result.status, 0);
});
