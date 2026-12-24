#!/usr/bin/env node
/**
 * Run all portable CI verification checks locally in sequence, plus
 * host-matching macOS Swift and Windows Rust checks.
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const IS_WINDOWS = process.platform === 'win32';
const IS_MACOS = process.platform === 'darwin';

function runCommand(label, command, args, options = {}) {
  console.log(`\n[verify:local] Running: ${label}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdio: 'inherit',
    shell: options.shell ?? false,
  });

  if (result.error) {
    console.error(`[verify:local] Failed to start "${command}": ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[verify:local] "${label}" terminated by signal ${result.signal}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[verify:local] Check failed (${result.status}): ${label}`);
    process.exit(result.status ?? 1);
  }
}

function runPnpm(label, args) {
  runCommand(label, 'pnpm', args, { shell: IS_WINDOWS });
}

function runPythonContainerTests() {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  const args = ['-B', '-m', 'unittest', 'discover', '-s', 'container/tests'];
  const label = 'PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s container/tests';

  console.log(`\n[verify:local] Running: ${label}`);
  let result = spawnSync('python3', args, {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });

  if (result.error?.code === 'ENOENT' && IS_WINDOWS) {
    result = spawnSync('python', args, {
      cwd: ROOT,
      env,
      stdio: 'inherit',
    });
  }

  if (result.error) {
    console.error(`[verify:local] Failed to run Python container tests: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[verify:local] Python container tests terminated by signal ${result.signal}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[verify:local] Check failed (${result.status}): ${label}`);
    process.exit(result.status ?? 1);
  }
}

function main() {
  runPnpm('pnpm build', ['build']);
  runPnpm('pnpm typecheck', ['typecheck']);

  if (IS_MACOS) {
    runCommand(
      'swiftc -typecheck apps/mac-shell/Sources/main.swift',
      'swiftc',
      [
        '-typecheck',
        '-target',
        'arm64-apple-macosx15.0',
        '-framework',
        'Cocoa',
        '-framework',
        'WebKit',
        '-framework',
        'AVFoundation',
        'apps/mac-shell/Sources/main.swift',
      ],
    );
  } else {
    console.log(
      `\n[verify:local] Skipping macOS Swift typecheck on ${process.platform} (requires macOS / darwin).`,
    );
  }

  runPnpm('pnpm test', ['test']);
  runPnpm('pnpm design:check', ['design:check']);
  runPnpm('pnpm deadcode:check', ['deadcode:check']);
  runPythonContainerTests();

  if (IS_WINDOWS) {
    runCommand(
      'cargo test --target x86_64-pc-windows-msvc (apps/win-shell)',
      'cargo',
      ['test', '--target', 'x86_64-pc-windows-msvc'],
      { cwd: resolve(ROOT, 'apps/win-shell') },
    );
  } else {
    console.log(
      `\n[verify:local] Skipping Windows Rust cargo test on ${process.platform} (requires Windows / win32).`,
    );
  }

  console.log('\n[verify:local] All applicable local verification checks passed.');
}

main();
