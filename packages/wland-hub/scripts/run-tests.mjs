#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONCURRENCY_ENV = 'HI0_WLAND_TEST_CONCURRENCY';
const TIMEOUT_ENV = 'HI0_WLAND_TEST_TIMEOUT_MS';
const FORCE_EXIT_ENV = 'HI0_WLAND_TEST_FORCE_EXIT';

function parsePositiveIntEnv(envName, rawValue) {
  if (rawValue === undefined || rawValue === '') {
    return undefined;
  }
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(
      `Invalid ${envName} value ${JSON.stringify(rawValue)}: expected a positive integer.`,
    );
  }
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(
      `Invalid ${envName} value ${JSON.stringify(rawValue)}: expected a safe positive integer.`,
    );
  }
  return parsed;
}

export function parseTestConcurrency(rawValue) {
  return parsePositiveIntEnv(CONCURRENCY_ENV, rawValue);
}

export function discoverTestFiles(pkgRoot) {
  const testsDir = join(pkgRoot, 'tests');
  const entries = readdirSync(testsDir, { withFileTypes: true });
  const testFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => join('tests', entry.name))
    .sort((a, b) => a.localeCompare(b));

  if (testFiles.length === 0) {
    throw new Error(`No *.test.ts files found in ${testsDir}`);
  }
  return testFiles;
}

/**
 * @param {{ pkgRoot: string; env?: NodeJS.ProcessEnv; extraArgs?: string[] }} options
 */
export function buildNodeTestArgs({ pkgRoot, env = process.env, extraArgs = [] }) {
  const concurrency = parseTestConcurrency(env[CONCURRENCY_ENV]);
  const timeoutMs = parsePositiveIntEnv(TIMEOUT_ENV, env[TIMEOUT_ENV]);
  const normalizedExtraArgs = extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs;
  const args = ['--import', 'tsx', '--test'];
  if (concurrency !== undefined) {
    args.push(`--test-concurrency=${concurrency}`);
  }
  const hasExplicitTimeout = normalizedExtraArgs.some(
    (arg) => arg === '--test-timeout' || arg.startsWith('--test-timeout='),
  );
  if (timeoutMs !== undefined && !hasExplicitTimeout) {
    args.push(`--test-timeout=${timeoutMs}`);
  }
  if (
    env[FORCE_EXIT_ENV] === '1' &&
    !normalizedExtraArgs.includes('--test-force-exit')
  ) {
    args.push('--test-force-exit');
  }
  const hasExplicitTargets = normalizedExtraArgs.some((arg) => !arg.startsWith('-'));
  if (hasExplicitTargets) {
    args.push(...normalizedExtraArgs);
  } else {
    args.push(...discoverTestFiles(pkgRoot), ...normalizedExtraArgs);
  }
  return args;
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, '..');

  let args;
  try {
    args = buildNodeTestArgs({
      pkgRoot,
      env: process.env,
      extraArgs: process.argv.slice(2),
    });
  } catch (error) {
    console.error(`[wland-hub:test] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const runtimeFlags =
    typeof WebAssembly.Suspending !== 'function' ? ['--experimental-wasm-jspi'] : [];

  const result = spawnSync(process.execPath, [...runtimeFlags, ...args], {
    cwd: pkgRoot,
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(`[wland-hub:test] Failed to launch node test runner: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exit(result.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
