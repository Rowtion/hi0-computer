#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/**
 * @param {string | undefined} rawValue
 * @param {string} [envName]
 */
export function parseTestConcurrency(rawValue, envName = 'TEST_CONCURRENCY') {
  return parsePositiveIntEnv(envName, rawValue);
}

/**
 * @param {string} pkgRoot
 */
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
 * @param {{
 *   pkgRoot: string;
 *   env?: NodeJS.ProcessEnv;
 *   extraArgs?: string[];
 *   concurrencyEnv?: string;
 *   timeoutEnv?: string;
 *   forceExitEnv?: string;
 *   wasmJspi?: boolean;
 *   hasWasmSuspending?: boolean;
 * }} options
 */
export function buildNodeTestArgs({
  pkgRoot,
  env = process.env,
  extraArgs = [],
  concurrencyEnv,
  timeoutEnv,
  forceExitEnv,
  wasmJspi = false,
  hasWasmSuspending = typeof WebAssembly.Suspending === 'function',
}) {
  const concurrency = concurrencyEnv
    ? parseTestConcurrency(env[concurrencyEnv], concurrencyEnv)
    : undefined;
  const timeoutMs = timeoutEnv
    ? parsePositiveIntEnv(timeoutEnv, env[timeoutEnv])
    : undefined;
  const normalizedExtraArgs = extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs;

  // libfx falls back to WebAssembly + JSPI on platforms without a native addon (e.g. win32-x64).
  // Node 22.x requires --experimental-wasm-jspi, whereas Node 25+ enables JSPI by default and removes the flag.
  const runtimeFlags = wasmJspi && !hasWasmSuspending ? ['--experimental-wasm-jspi'] : [];

  const args = [...runtimeFlags, '--import', 'tsx', '--test'];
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
    forceExitEnv &&
    env[forceExitEnv] === '1' &&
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

function parseCliArgs(argv) {
  let label = 'package:test';
  let concurrencyEnv;
  let timeoutEnv;
  let forceExitEnv;
  let wasmJspi = false;
  let index = 0;

  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--label') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --label');
      }
      label = value;
      index += 2;
    } else if (arg === '--concurrency-env') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --concurrency-env');
      }
      concurrencyEnv = value;
      index += 2;
    } else if (arg === '--timeout-env') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --timeout-env');
      }
      timeoutEnv = value;
      index += 2;
    } else if (arg === '--force-exit-env') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --force-exit-env');
      }
      forceExitEnv = value;
      index += 2;
    } else if (arg === '--wasm-jspi') {
      wasmJspi = true;
      index += 1;
    } else {
      break;
    }
  }

  return {
    label,
    concurrencyEnv,
    timeoutEnv,
    forceExitEnv,
    wasmJspi,
    extraArgs: argv.slice(index),
  };
}

function main() {
  const pkgRoot = process.cwd();

  let options;
  let args;
  try {
    options = parseCliArgs(process.argv.slice(2));
    args = buildNodeTestArgs({
      pkgRoot,
      env: process.env,
      extraArgs: options.extraArgs,
      concurrencyEnv: options.concurrencyEnv,
      timeoutEnv: options.timeoutEnv,
      forceExitEnv: options.forceExitEnv,
      wasmJspi: options.wasmJspi,
    });
  } catch (error) {
    const prefix = options?.label ?? 'package:test';
    console.error(`[${prefix}] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const result = spawnSync(process.execPath, args, {
    cwd: pkgRoot,
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(`[${options.label}] Failed to launch node test runner: ${result.error.message}`);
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
