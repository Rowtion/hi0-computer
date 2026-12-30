import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildNodeTestArgs,
  discoverTestFiles,
  parseTestConcurrency,
} from './run-package-tests.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const runnerScript = resolve(here, 'run-package-tests.mjs');

function createPackageFixture(files = ['b.test.ts', 'a.test.ts', 'helper.ts']) {
  const pkgRoot = mkdtempSync(join(tmpdir(), 'hi0-run-package-tests-'));
  const testsDir = join(pkgRoot, 'tests');
  mkdirSync(testsDir, { recursive: true });
  for (const file of files) {
    writeFileSync(
      join(testsDir, file),
      "import test from 'node:test';\ntest('passes', () => {});\n",
      'utf8',
    );
  }
  return pkgRoot;
}

test('parseTestConcurrency accepts unset, empty string, and positive integers', () => {
  assert.equal(parseTestConcurrency(undefined, 'HI0_WLAND_TEST_CONCURRENCY'), undefined);
  assert.equal(parseTestConcurrency('', 'HI0_WLAND_TEST_CONCURRENCY'), undefined);
  assert.equal(parseTestConcurrency('1', 'HI0_WLAND_TEST_CONCURRENCY'), 1);
  assert.equal(parseTestConcurrency('2', 'HI0_WLAND_TEST_CONCURRENCY'), 2);
  assert.equal(parseTestConcurrency('16', 'HI0_CONSOLE_TEST_CONCURRENCY'), 16);
});

test('parseTestConcurrency rejects zero, negative, fractional, and non-numeric values', () => {
  for (const invalid of ['0', '-1', '-2', '1.5', 'abc', '2px', ' ', '02', '+2']) {
    assert.throws(
      () => parseTestConcurrency(invalid, 'HI0_WLAND_TEST_CONCURRENCY'),
      /Invalid HI0_WLAND_TEST_CONCURRENCY value/,
      `expected ${JSON.stringify(invalid)} to be rejected`,
    );
    assert.throws(
      () => parseTestConcurrency(invalid, 'HI0_CONSOLE_TEST_CONCURRENCY'),
      /Invalid HI0_CONSOLE_TEST_CONCURRENCY value/,
      `expected ${JSON.stringify(invalid)} to be rejected`,
    );
  }
});

test('discoverTestFiles finds sorted *.test.ts files and throws when none exist', () => {
  const pkgRoot = createPackageFixture(['z.test.ts', 'a.test.ts', 'notes.md', 'helper.ts']);
  try {
    assert.deepEqual(discoverTestFiles(pkgRoot), [
      join('tests', 'a.test.ts'),
      join('tests', 'z.test.ts'),
    ]);
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }

  const emptyPkg = createPackageFixture(['helper.ts']);
  try {
    assert.throws(() => discoverTestFiles(emptyPkg), /No \*\.test\.ts files found/);
  } finally {
    rmSync(emptyPkg, { recursive: true, force: true });
  }
});

test('buildNodeTestArgs includes --test-concurrency and --test-timeout only when configured and set', () => {
  const pkgRoot = createPackageFixture(['b.test.ts', 'a.test.ts']);
  try {
    const discovered = discoverTestFiles(pkgRoot);

    const uncapped = buildNodeTestArgs({
      pkgRoot,
      env: {},
      concurrencyEnv: 'HI0_WLAND_TEST_CONCURRENCY',
      timeoutEnv: 'HI0_WLAND_TEST_TIMEOUT_MS',
    });
    assert.deepEqual(uncapped, ['--import', 'tsx', '--test', ...discovered]);

    const emptyEnv = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_CONCURRENCY: '', HI0_WLAND_TEST_TIMEOUT_MS: '' },
      concurrencyEnv: 'HI0_WLAND_TEST_CONCURRENCY',
      timeoutEnv: 'HI0_WLAND_TEST_TIMEOUT_MS',
    });
    assert.deepEqual(emptyEnv, ['--import', 'tsx', '--test', ...discovered]);

    const capped = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_CONSOLE_TEST_CONCURRENCY: '2' },
      concurrencyEnv: 'HI0_CONSOLE_TEST_CONCURRENCY',
    });
    assert.deepEqual(capped, ['--import', 'tsx', '--test', '--test-concurrency=2', ...discovered]);

    const timed = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_CONCURRENCY: '2', HI0_WLAND_TEST_TIMEOUT_MS: '120000' },
      concurrencyEnv: 'HI0_WLAND_TEST_CONCURRENCY',
      timeoutEnv: 'HI0_WLAND_TEST_TIMEOUT_MS',
      extraArgs: ['tests/a.test.ts'],
    });
    assert.deepEqual(timed, [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=2',
      '--test-timeout=120000',
      'tests/a.test.ts',
    ]);

    const explicitTimeout = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_TIMEOUT_MS: '120000' },
      timeoutEnv: 'HI0_WLAND_TEST_TIMEOUT_MS',
      extraArgs: ['--test-timeout=5000', 'tests/a.test.ts'],
    });
    assert.deepEqual(explicitTimeout, [
      '--import',
      'tsx',
      '--test',
      '--test-timeout=5000',
      'tests/a.test.ts',
    ]);
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});

test('buildNodeTestArgs includes --test-force-exit only when forceExitEnv is 1 and not already passed', () => {
  const pkgRoot = createPackageFixture(['a.test.ts']);
  try {
    const enabled = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_FORCE_EXIT: '1' },
      forceExitEnv: 'HI0_WLAND_TEST_FORCE_EXIT',
      extraArgs: ['tests/a.test.ts'],
    });
    assert.deepEqual(enabled, [
      '--import',
      'tsx',
      '--test',
      '--test-force-exit',
      'tests/a.test.ts',
    ]);

    const disabledValues = [undefined, '', '0', 'true'];
    for (const rawValue of disabledValues) {
      const env = rawValue === undefined ? {} : { HI0_WLAND_TEST_FORCE_EXIT: rawValue };
      const args = buildNodeTestArgs({
        pkgRoot,
        env,
        forceExitEnv: 'HI0_WLAND_TEST_FORCE_EXIT',
        extraArgs: ['tests/a.test.ts'],
      });
      assert.deepEqual(args, ['--import', 'tsx', '--test', 'tests/a.test.ts']);
    }

    const explicitFlag = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_FORCE_EXIT: '1' },
      forceExitEnv: 'HI0_WLAND_TEST_FORCE_EXIT',
      extraArgs: ['--test-force-exit', 'tests/a.test.ts'],
    });
    assert.deepEqual(explicitFlag, [
      '--import',
      'tsx',
      '--test',
      '--test-force-exit',
      'tests/a.test.ts',
    ]);
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});

test('buildNodeTestArgs strips leading -- forwarded by pnpm', () => {
  const pkgRoot = createPackageFixture(['a.test.ts', 'b.test.ts']);
  try {
    const argsWithTarget = buildNodeTestArgs({
      pkgRoot,
      env: { HI0_WLAND_TEST_CONCURRENCY: '2' },
      concurrencyEnv: 'HI0_WLAND_TEST_CONCURRENCY',
      extraArgs: ['--', 'tests/a.test.ts'],
    });
    assert.deepEqual(argsWithTarget, [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=2',
      'tests/a.test.ts',
    ]);
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});

test('buildNodeTestArgs conditionally prepends --experimental-wasm-jspi when wasmJspi is enabled', () => {
  const pkgRoot = createPackageFixture(['a.test.ts']);
  try {
    const needsFlag = buildNodeTestArgs({
      pkgRoot,
      env: {},
      wasmJspi: true,
      hasWasmSuspending: false,
      extraArgs: ['tests/a.test.ts'],
    });
    assert.deepEqual(needsFlag, [
      '--experimental-wasm-jspi',
      '--import',
      'tsx',
      '--test',
      'tests/a.test.ts',
    ]);

    const nativeSuspending = buildNodeTestArgs({
      pkgRoot,
      env: {},
      wasmJspi: true,
      hasWasmSuspending: true,
      extraArgs: ['tests/a.test.ts'],
    });
    assert.deepEqual(nativeSuspending, ['--import', 'tsx', '--test', 'tests/a.test.ts']);

    const disabled = buildNodeTestArgs({
      pkgRoot,
      env: {},
      wasmJspi: false,
      hasWasmSuspending: false,
      extraArgs: ['tests/a.test.ts'],
    });
    assert.deepEqual(disabled, ['--import', 'tsx', '--test', 'tests/a.test.ts']);
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});

test('CLI exits with status 1 and logs label and env var name on invalid concurrency', () => {
  const pkgRoot = createPackageFixture(['a.test.ts']);
  try {
    const wlandResult = spawnSync(
      process.execPath,
      [
        runnerScript,
        '--label',
        'wland-hub:test',
        '--concurrency-env',
        'HI0_WLAND_TEST_CONCURRENCY',
      ],
      {
        cwd: pkgRoot,
        env: {
          ...process.env,
          HI0_WLAND_TEST_CONCURRENCY: '0',
        },
        encoding: 'utf8',
      },
    );

    assert.equal(wlandResult.status, 1);
    assert.match(
      wlandResult.stderr,
      /\[wland-hub:test\] Invalid HI0_WLAND_TEST_CONCURRENCY value "0"/,
    );

    const consoleResult = spawnSync(
      process.execPath,
      [
        runnerScript,
        '--label',
        'space-console:test',
        '--concurrency-env',
        'HI0_CONSOLE_TEST_CONCURRENCY',
      ],
      {
        cwd: pkgRoot,
        env: {
          ...process.env,
          HI0_CONSOLE_TEST_CONCURRENCY: 'abc',
        },
        encoding: 'utf8',
      },
    );

    assert.equal(consoleResult.status, 1);
    assert.match(
      consoleResult.stderr,
      /\[space-console:test\] Invalid HI0_CONSOLE_TEST_CONCURRENCY value "abc"/,
    );
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});

test('CLI propagates underlying node --test exit code on failure', () => {
  const pkgRoot = createPackageFixture(['a.test.ts']);
  try {
    const result = spawnSync(
      process.execPath,
      [
        runnerScript,
        '--label',
        'wland-hub:test',
        '--concurrency-env',
        'HI0_WLAND_TEST_CONCURRENCY',
        '--',
        'tests/__nonexistent-test-file__.test.ts',
      ],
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
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true });
  }
});
