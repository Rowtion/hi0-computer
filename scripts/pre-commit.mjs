#!/usr/bin/env node
/**
 * Cross-platform Git pre-commit runner invoked by `.githooks/pre-commit`.
 * Inspects staged file paths and runs matching local verification checks in strict mode.
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const IS_WINDOWS = process.platform === 'win32';
const IS_MACOS = process.platform === 'darwin';

const TS_WORKSPACE_ROOT_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'knip.json',
]);

function getStagedFiles() {
  const result = spawnSync('git', ['diff', '--cached', '--name-only', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  });

  if (result.error) {
    console.error(`[pre-commit] Failed to inspect staged files: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }

  return (result.stdout || '')
    .split('\0')
    .map((entry) => entry.replace(/\\/g, '/').trim())
    .filter(Boolean);
}

function runCommand(label, command, args, options = {}) {
  console.log(`\n[pre-commit] Running: ${label}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdio: 'inherit',
    shell: options.shell ?? false,
  });

  if (result.error) {
    console.error(`[pre-commit] Failed to start "${command}": ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[pre-commit] "${label}" terminated by signal ${result.signal}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[pre-commit] Check failed (${result.status}): ${label}`);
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

  console.log(`\n[pre-commit] Running: ${label}`);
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
    console.error(`[pre-commit] Failed to run Python container tests: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[pre-commit] Python container tests terminated by signal ${result.signal}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[pre-commit] Check failed (${result.status}): ${label}`);
    process.exit(result.status ?? 1);
  }
}

function isTsWorkspaceFile(filePath) {
  if (filePath.startsWith('packages/') || filePath.startsWith('apps/space-console/')) {
    return true;
  }
  if (TS_WORKSPACE_ROOT_FILES.has(filePath)) {
    return true;
  }
  if (filePath.startsWith('scripts/') && /\.(mjs|cjs|js|ts|tsx)$/.test(filePath)) {
    return true;
  }
  return false;
}

function main() {
  const stagedFiles = getStagedFiles();
  if (stagedFiles.length === 0) {
    console.log('[pre-commit] No staged files detected; skipping checks.');
    return;
  }

  const hasDesignSystem = stagedFiles.some((f) => f.startsWith('packages/design-system/'));
  const hasTsWorkspace = stagedFiles.some(isTsWorkspaceFile);
  const hasContainer = stagedFiles.some((f) => f.startsWith('container/'));
  const hasMacShell = stagedFiles.some((f) => f.startsWith('apps/mac-shell/'));
  const hasWinShell = stagedFiles.some((f) => f.startsWith('apps/win-shell/'));

  let executed = 0;

  if (hasDesignSystem) {
    runPnpm('pnpm design:check', ['design:check']);
    executed += 1;
  }

  if (hasTsWorkspace) {
    runPnpm('pnpm typecheck', ['typecheck']);
    runPnpm('pnpm deadcode:check', ['deadcode:check']);
    executed += 2;
  }

  if (hasContainer) {
    runPythonContainerTests();
    executed += 1;
  }

  if (hasMacShell) {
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
      executed += 1;
    } else {
      console.log(
        `\n[pre-commit] Skipping macOS Swift typecheck on ${process.platform} (requires macOS / darwin).`,
      );
    }
  }

  if (hasWinShell) {
    if (IS_WINDOWS) {
      runCommand(
        'cargo test --target x86_64-pc-windows-msvc (apps/win-shell)',
        'cargo',
        ['test', '--target', 'x86_64-pc-windows-msvc'],
        { cwd: resolve(ROOT, 'apps/win-shell') },
      );
      executed += 1;
    } else {
      console.log(
        `\n[pre-commit] Skipping Windows Rust cargo test on ${process.platform} (requires Windows / win32).`,
      );
    }
  }

  if (executed === 0) {
    console.log('[pre-commit] No language checks matched staged files.');
  } else {
    console.log(`\n[pre-commit] All ${executed} matching check(s) passed.`);
  }
}

main();
