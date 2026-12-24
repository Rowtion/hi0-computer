#!/usr/bin/env node
/**
 * Configure Git `core.hooksPath` to `.githooks` for local clones.
 * Invoked automatically via the `prepare` script on `pnpm install`.
 * Exits cleanly when running in CI or when `.git` is not present.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function isCiEnvironment() {
  const ci = process.env.CI;
  if (!ci) return false;
  const normalized = ci.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

if (isCiEnvironment()) {
  process.exit(0);
}

if (!existsSync(resolve(ROOT, '.git'))) {
  process.exit(0);
}

const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], {
  cwd: ROOT,
  stdio: 'inherit',
});

if (result.error) {
  console.error(`[prepare] Failed to configure git core.hooksPath: ${result.error.message}`);
  process.exit(1);
}

if (typeof result.status === 'number' && result.status !== 0) {
  process.exit(result.status);
}
