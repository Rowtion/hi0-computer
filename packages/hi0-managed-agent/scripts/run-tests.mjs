#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function discoverTestFiles(pkgRoot) {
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

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, '..');
  const extraArgs = process.argv.slice(2);
  const normalizedExtraArgs = extraArgs[0] === '--' ? extraArgs.slice(1) : extraArgs;
  const hasExplicitTargets = normalizedExtraArgs.some((arg) => !arg.startsWith('-'));

  // libfx falls back to WebAssembly + JSPI on platforms without a native addon (e.g. win32-x64).
  // Node 22.x requires --experimental-wasm-jspi, whereas Node 25+ enables JSPI by default and removes the flag.
  const runtimeFlags =
    typeof WebAssembly.Suspending !== 'function' ? ['--experimental-wasm-jspi'] : [];

  const args = [
    ...runtimeFlags,
    '--import',
    'tsx',
    '--test',
    ...(hasExplicitTargets
      ? normalizedExtraArgs
      : [...discoverTestFiles(pkgRoot), ...normalizedExtraArgs]),
  ];

  const result = spawnSync(process.execPath, args, {
    cwd: pkgRoot,
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(
      `[hi0-managed-agent:test] Failed to launch node test runner: ${result.error.message}`,
    );
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exit(result.status ?? 1);
}

main();
