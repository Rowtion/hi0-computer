#!/usr/bin/env node
/**
 * Architecture & File-Size Ratchet Gate for Hi0 Computer.
 *
 * Freezes legacy oversized source/test files against net growth while enforcing
 * strict ceilings on all new files:
 *   - Production source files (.ts, .tsx, .rs, .swift, .py): <= 800 lines
 *   - Test files (tests/, __tests__/, *.test.*, test_*.py):  <= 1,500 lines
 *
 * Usage:
 *   node scripts/check-architecture-ratchet.mjs                 # Verify against baseline
 *   node scripts/check-architecture-ratchet.mjs --ratchet       # Monotonically tighten baseline
 *   node scripts/check-architecture-ratchet.mjs --write-baseline # Initialize baseline once
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(__dirname, '..');
const DEFAULT_BASELINE_REL = 'scripts/architecture-ratchet-baseline.json';

export const PROD_MAX_LINES = 800;
export const TEST_MAX_LINES = 1500;
export const LEGACY_HOTFIX_BUFFER = 20;
export const PARTIAL_SHRINK_HINT_SLACK = 60;

const SCOPE_PREFIX_RE = /^(?:packages|apps|container)\//;
const SCANNED_EXT_RE = /\.(?:ts|tsx|rs|swift|py)$/;
const EXCLUDED_PATH_RE =
  /(?:^|\/)(?:dist|node_modules|generated)\/|\.d\.ts$|(?:^|\/)generated-tokens\.[^/]+$/;
const TEST_PATH_RE =
  /(?:^|\/)(?:tests|__tests__)\/|\.test\.[^/]+$|(?:^|\/)test_[^/]+\.py$/;

function toPosixPath(relPath) {
  return String(relPath).replace(/\\/g, '/');
}

function asciiSort(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isScannedFile(relPath) {
  const posix = toPosixPath(relPath);
  if (!SCOPE_PREFIX_RE.test(posix)) return false;
  if (!SCANNED_EXT_RE.test(posix)) return false;
  if (EXCLUDED_PATH_RE.test(posix)) return false;
  return true;
}

export function isTestFile(relPath) {
  return TEST_PATH_RE.test(toPosixPath(relPath));
}

export function getLineLimit(relPath) {
  return isTestFile(relPath) ? TEST_MAX_LINES : PROD_MAX_LINES;
}

export function countLines(content) {
  return String(content).split(/\r?\n/).length;
}

function listTrackedFiles(rootDir) {
  const raw = execFileSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return raw.split('\0').filter(Boolean).map(toPosixPath);
}

function scanRepositoryLineCounts(rootDir) {
  const counts = new Map();
  const tracked = listTrackedFiles(rootDir);
  for (const relPath of tracked) {
    if (!isScannedFile(relPath)) continue;
    const absPath = join(rootDir, relPath);
    if (!existsSync(absPath)) continue;
    const content = readFileSync(absPath, 'utf8');
    counts.set(relPath, countLines(content));
  }
  return counts;
}

function loadBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    throw new Error(
      `Missing architecture ratchet baseline at ${baselinePath}. Run 'node scripts/check-architecture-ratchet.mjs --write-baseline' to initialize it.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Invalid JSON in architecture ratchet baseline ${baselinePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid architecture ratchet baseline ${baselinePath}: root must be an object`);
  }
  const filesObj = parsed.files;
  if (!filesObj || typeof filesObj !== 'object' || Array.isArray(filesObj)) {
    throw new Error(
      `Invalid architecture ratchet baseline ${baselinePath}: expected object at "files"`,
    );
  }
  const entries = new Map();
  for (const [rawKey, rawMax] of Object.entries(filesObj)) {
    const key = toPosixPath(rawKey);
    if (key !== rawKey) {
      throw new Error(
        `Baseline key '${rawKey}' must use POSIX forward slashes ('${key}')`,
      );
    }
    if (!Number.isInteger(rawMax) || rawMax <= 0) {
      throw new Error(
        `Invalid maxLines value for '${key}' in baseline: expected positive integer, got ${JSON.stringify(rawMax)}`,
      );
    }
    entries.set(key, rawMax);
  }
  return entries;
}

function formatBaselineJson(entriesMap) {
  const sortedKeys = [...entriesMap.keys()].sort(asciiSort);
  const files = {};
  for (const key of sortedKeys) {
    files[key] = entriesMap.get(key);
  }
  return `${JSON.stringify({ files }, null, 2)}\n`;
}

export function buildInitialBaseline(countsMap) {
  const entries = new Map();
  const sortedKeys = [...countsMap.keys()].sort(asciiSort);
  for (const relPath of sortedKeys) {
    const lines = countsMap.get(relPath);
    if (lines > getLineLimit(relPath)) {
      entries.set(relPath, lines + LEGACY_HOTFIX_BUFFER);
    }
  }
  return entries;
}

export function computeRatchetedBaseline(countsMap, baselineMap) {
  const next = new Map();
  const removed = [];
  const tightened = [];

  for (const key of [...baselineMap.keys()].sort(asciiSort)) {
    const prevMax = baselineMap.get(key);
    if (!countsMap.has(key)) {
      removed.push({ path: key, reason: 'ghost', prevMax });
      continue;
    }
    const currentLines = countsMap.get(key);
    const limit = getLineLimit(key);
    if (currentLines <= limit) {
      removed.push({ path: key, reason: 'graduated', prevMax, currentLines, limit });
      continue;
    }
    // Monotonic downward-only ratchet: never increase an existing cap and never add new files.
    const nextMax = Math.min(prevMax, currentLines + LEGACY_HOTFIX_BUFFER);
    next.set(key, nextMax);
    if (nextMax < prevMax) {
      tightened.push({ path: key, prevMax, nextMax, currentLines });
    }
  }

  return { next, removed, tightened };
}

export function evaluateArchitectureRatchet(countsMap, baselineMap) {
  const violations = [];
  const hints = [];

  for (const relPath of [...countsMap.keys()].sort(asciiSort)) {
    const currentLines = countsMap.get(relPath);
    const limit = getLineLimit(relPath);
    const kind = isTestFile(relPath) ? 'test' : 'production';

    if (!baselineMap.has(relPath)) {
      if (currentLines > limit) {
        violations.push({
          type: 'unregistered-over-limit',
          path: relPath,
          currentLines,
          limit,
          kind,
          message:
            `[NEW OVER-LIMIT] ${relPath}: ${currentLines} lines > ${limit} (${kind} limit). ` +
            `Split into cohesive submodules (<= 500 lines); do not manually add new files to the baseline.`,
        });
      }
      continue;
    }

    const maxLines = baselineMap.get(relPath);
    if (currentLines > maxLines) {
      violations.push({
        type: 'legacy-growth',
        path: relPath,
        currentLines,
        maxLines,
        limit,
        kind,
        message:
          `[LEGACY GROWTH] ${relPath}: ${currentLines} lines > baseline cap ${maxLines} (+${currentLines - maxLines}). ` +
          `Extract a cohesive submodule (<= 500 lines) in a dedicated structural PR first and tighten via 'pnpm arch:ratchet'.`,
      });
    } else if (currentLines <= limit) {
      violations.push({
        type: 'graduated-entry',
        path: relPath,
        currentLines,
        maxLines,
        limit,
        kind,
        message:
          `[GRADUATED ENTRY] ${relPath}: ${currentLines} lines <= ${limit} standard ${kind} limit (still capped at ${maxLines}). ` +
          `Run 'pnpm arch:ratchet' in this PR to remove it from the baseline.`,
      });
    } else if (maxLines - currentLines > PARTIAL_SHRINK_HINT_SLACK) {
      hints.push({
        type: 'ratchet-hint',
        path: relPath,
        currentLines,
        maxLines,
        slack: maxLines - currentLines,
        message:
          `[RATCHET HINT] ${relPath}: ${currentLines} lines (baseline cap ${maxLines}, -${maxLines - currentLines} slack). ` +
          `Run 'pnpm arch:ratchet' to tighten the baseline cap to ${currentLines + LEGACY_HOTFIX_BUFFER}.`,
      });
    }
  }

  for (const key of [...baselineMap.keys()].sort(asciiSort)) {
    if (!countsMap.has(key)) {
      const maxLines = baselineMap.get(key);
      violations.push({
        type: 'ghost-entry',
        path: key,
        maxLines,
        message:
          `[GHOST ENTRY] ${key}: listed in baseline (cap ${maxLines}) but no longer exists in tracked scope. ` +
          `Run 'pnpm arch:ratchet' to prune stale baseline entries.`,
      });
    }
  }

  return { ok: violations.length === 0, violations, hints };
}

function parseCliArgs(argv) {
  let mode = 'check';
  let rootDir = DEFAULT_ROOT;
  let baselinePath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write-baseline') {
      if (mode !== 'check') throw new Error('Cannot combine --write-baseline and --ratchet');
      mode = 'write-baseline';
    } else if (arg === '--ratchet') {
      if (mode !== 'check') throw new Error('Cannot combine --write-baseline and --ratchet');
      mode = 'ratchet';
    } else if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --root');
      rootDir = resolve(value);
    } else if (arg === '--baseline') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --baseline');
      baselinePath = resolve(value);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    mode,
    rootDir,
    baselinePath: baselinePath ?? join(rootDir, DEFAULT_BASELINE_REL),
  };
}

function main(argv) {
  const { mode, rootDir, baselinePath } = parseCliArgs(argv);
  const counts = scanRepositoryLineCounts(rootDir);

  if (mode === 'write-baseline') {
    const entries = buildInitialBaseline(counts);
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, formatBaselineJson(entries), 'utf8');
    let prodCount = 0;
    let testCount = 0;
    for (const key of entries.keys()) {
      if (isTestFile(key)) testCount += 1;
      else prodCount += 1;
    }
    console.log(
      `✓ Wrote architecture ratchet baseline (${entries.size} files: ${prodCount} production, ${testCount} test) to ${baselinePath}`,
    );
    return 0;
  }

  const baseline = loadBaseline(baselinePath);

  if (mode === 'ratchet') {
    const { next, removed, tightened } = computeRatchetedBaseline(counts, baseline);
    writeFileSync(baselinePath, formatBaselineJson(next), 'utf8');
    console.log(
      `✓ Ratcheted architecture baseline: ${next.size} tracked (${removed.length} removed, ${tightened.length} tightened).`,
    );
    for (const item of removed) {
      console.log(`  - removed (${item.reason}): ${item.path} (was cap ${item.prevMax})`);
    }
    for (const item of tightened) {
      console.log(
        `  - tightened: ${item.path} (${item.prevMax} -> ${item.nextMax}, current ${item.currentLines})`,
      );
    }
    return 0;
  }

  const result = evaluateArchitectureRatchet(counts, baseline);
  for (const hint of result.hints) {
    console.warn(hint.message);
  }
  if (!result.ok) {
    console.error(
      `✗ Architecture & file-size ratchet failed (${result.violations.length} violation${result.violations.length === 1 ? '' : 's'}):`,
    );
    for (const violation of result.violations) {
      console.error(`  ${violation.message}`);
    }
    return 1;
  }

  console.log(
    `✓ Architecture & file-size ratchet passed (${counts.size} files scanned, ${baseline.size} legacy baseline entries frozen).`,
  );
  return 0;
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
