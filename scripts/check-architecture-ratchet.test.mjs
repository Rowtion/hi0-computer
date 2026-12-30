import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LEGACY_HOTFIX_BUFFER,
  PARTIAL_SHRINK_HINT_SLACK,
  PROD_MAX_LINES,
  TEST_MAX_LINES,
  buildInitialBaseline,
  computeRatchetedBaseline,
  countLines,
  evaluateArchitectureRatchet,
  getLineLimit,
  isScannedFile,
  isTestFile,
} from './check-architecture-ratchet.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = resolve(__dirname, 'check-architecture-ratchet.mjs');

function makeLines(count, eol = '\n') {
  if (count <= 0) return '';
  return Array.from({ length: count }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`).join(
    eol,
  );
}

function writeRepoFile(repoDir, relPath, content) {
  const fullPath = join(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function createTempGitRepo(t) {
  const repoDir = mkdtempSync(join(tmpdir(), 'hi0-arch-ratchet-test-'));
  t.after(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  return repoDir;
}

function gitAddAll(repoDir) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
}

function runCli(repoDir, args = []) {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, '--root', repoDir, ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: typeof res.status === 'number' ? res.status : 1,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

test('line counting and path filters match cross-platform rules', () => {
  assert.equal(countLines(makeLines(800, '\n')), 800);
  assert.equal(countLines(makeLines(800, '\r\n')), 800);

  assert.equal(isScannedFile('packages/wland-hub/src/server.ts'), true);
  assert.equal(isScannedFile('apps/space-console/src/App.tsx'), true);
  assert.equal(isScannedFile('apps/win-shell/src/main.rs'), true);
  assert.equal(isScannedFile('apps/mac-shell/Sources/main.swift'), true);
  assert.equal(isScannedFile('container/firewall.py'), true);

  assert.equal(isScannedFile('packages/wland-hub/dist/server.js'), false);
  assert.equal(isScannedFile('packages/wland-hub/dist/server.ts'), false);
  assert.equal(isScannedFile('packages/wland-hub/src/types.d.ts'), false);
  assert.equal(isScannedFile('apps/space-console/src/styles/generated-tokens.ts'), false);
  assert.equal(isScannedFile('scripts/check-architecture-ratchet.mjs'), false);
  assert.equal(isScannedFile('apps/space-console/src/console.css'), false);

  assert.equal(isTestFile('packages/wland-hub/tests/foo.ts'), true);
  assert.equal(isTestFile('apps/space-console/src/__tests__/bar.tsx'), true);
  assert.equal(isTestFile('apps/space-console/src/foo.test.ts'), true);
  assert.equal(isTestFile('container/tests/test_firewall.py'), true);
  assert.equal(isTestFile('container/firewall.py'), false);

  assert.equal(getLineLimit('packages/wland-hub/src/server.ts'), PROD_MAX_LINES);
  assert.equal(getLineLimit('packages/wland-hub/tests/server.test.ts'), TEST_MAX_LINES);
});

test('fails when a new non-baseline production or test file exceeds threshold', (t) => {
  const repoDir = createTempGitRepo(t);
  writeRepoFile(repoDir, 'packages/demo/src/ok.ts', makeLines(PROD_MAX_LINES));
  writeRepoFile(repoDir, 'packages/demo/tests/ok.test.ts', makeLines(TEST_MAX_LINES));
  gitAddAll(repoDir);

  const init = runCli(repoDir, ['--write-baseline']);
  assert.equal(init.status, 0, init.stderr);
  assert.equal(runCli(repoDir).status, 0);

  // Add oversized production file (801 lines)
  writeRepoFile(repoDir, 'packages/demo/src/too-big.ts', makeLines(PROD_MAX_LINES + 1));
  gitAddAll(repoDir);
  const prodFail = runCli(repoDir);
  assert.equal(prodFail.status, 1);
  assert.match(prodFail.stderr, /\[NEW OVER-LIMIT\] packages\/demo\/src\/too-big\.ts: 801 lines > 800/);

  // Fix production file, add oversized test file (1501 lines)
  writeRepoFile(repoDir, 'packages/demo/src/too-big.ts', makeLines(100));
  writeRepoFile(repoDir, 'packages/demo/tests/too-big.test.ts', makeLines(TEST_MAX_LINES + 1));
  gitAddAll(repoDir);
  const testFail = runCli(repoDir);
  assert.equal(testFail.status, 1);
  assert.match(
    testFail.stderr,
    /\[NEW OVER-LIMIT\] packages\/demo\/tests\/too-big\.test\.ts: 1501 lines > 1500/,
  );
});

test('blocks legacy baseline growth beyond buffer while permitting small hotfixes', (t) => {
  const repoDir = createTempGitRepo(t);
  writeRepoFile(repoDir, 'packages/wland-hub/src/mega.ts', makeLines(1200));
  gitAddAll(repoDir);

  assert.equal(runCli(repoDir, ['--write-baseline']).status, 0);
  const baselinePath = join(repoDir, 'scripts/architecture-ratchet-baseline.json');
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.files['packages/wland-hub/src/mega.ts'], 1200 + LEGACY_HOTFIX_BUFFER);

  // Within hotfix buffer (+20) -> passes
  writeRepoFile(repoDir, 'packages/wland-hub/src/mega.ts', makeLines(1200 + LEGACY_HOTFIX_BUFFER));
  assert.equal(runCli(repoDir).status, 0);

  // Beyond hotfix buffer (+21) -> fails
  writeRepoFile(
    repoDir,
    'packages/wland-hub/src/mega.ts',
    makeLines(1200 + LEGACY_HOTFIX_BUFFER + 1),
  );
  const fail = runCli(repoDir);
  assert.equal(fail.status, 1);
  assert.match(
    fail.stderr,
    /\[LEGACY GROWTH\] packages\/wland-hub\/src\/mega\.ts: 1221 lines > baseline cap 1220/,
  );
});

test('handles partial shrink hints without false CI reds, enforces graduated/ghost removal, and ratchets strictly downward', (t) => {
  const repoDir = createTempGitRepo(t);
  writeRepoFile(repoDir, 'packages/wland-hub/src/alpha.ts', makeLines(1400));
  writeRepoFile(repoDir, 'packages/wland-hub/src/beta.ts', makeLines(950));
  writeRepoFile(repoDir, 'container/legacy.py', makeLines(900));
  gitAddAll(repoDir);

  assert.equal(runCli(repoDir, ['--write-baseline']).status, 0);

  // 1) Partial shrink (> 60 lines below cap, still > 800): non-fatal hint so deletion PRs never break main
  writeRepoFile(repoDir, 'packages/wland-hub/src/alpha.ts', makeLines(1100));
  const hintRun = runCli(repoDir);
  assert.equal(hintRun.status, 0, hintRun.stderr);
  assert.match(
    hintRun.stderr,
    /\[RATCHET HINT\] packages\/wland-hub\/src\/alpha\.ts: 1100 lines \(baseline cap 1420/,
  );
  assert.ok(1420 - 1100 > PARTIAL_SHRINK_HINT_SLACK);

  // 2) Graduated entry (<= 800) + ghost entry (deleted file) both MUST fail check until --ratchet runs
  writeRepoFile(repoDir, 'packages/wland-hub/src/beta.ts', makeLines(780));
  unlinkSync(join(repoDir, 'container/legacy.py'));
  gitAddAll(repoDir);

  // Also add an unregistered oversized file to verify --ratchet NEVER adds new files to baseline
  writeRepoFile(repoDir, 'packages/wland-hub/src/rogue.ts', makeLines(900));
  gitAddAll(repoDir);

  const fail = runCli(repoDir);
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /\[GRADUATED ENTRY\] packages\/wland-hub\/src\/beta\.ts/);
  assert.match(fail.stderr, /\[GHOST ENTRY\] container\/legacy\.py/);
  assert.match(fail.stderr, /\[NEW OVER-LIMIT\] packages\/wland-hub\/src\/rogue\.ts/);

  // 3) Run --ratchet: tightens alpha, removes beta & legacy, does NOT add rogue
  const ratchet = runCli(repoDir, ['--ratchet']);
  assert.equal(ratchet.status, 0, ratchet.stderr);
  const updated = JSON.parse(
    readFileSync(join(repoDir, 'scripts/architecture-ratchet-baseline.json'), 'utf8'),
  );
  assert.deepEqual(updated, {
    files: {
      'packages/wland-hub/src/alpha.ts': 1100 + LEGACY_HOTFIX_BUFFER,
    },
  });

  // Check still blocks rogue.ts until split below 800 lines
  assert.equal(runCli(repoDir).status, 1);
  writeRepoFile(repoDir, 'packages/wland-hub/src/rogue.ts', makeLines(400));
  assert.equal(runCli(repoDir).status, 0);
});

test('pure helpers never raise existing caps when running computeRatchetedBaseline', () => {
  const initial = buildInitialBaseline(new Map([['packages/a/src/x.ts', 1000]]));
  assert.equal(initial.get('packages/a/src/x.ts'), 1020);

  // Even if file grew past cap, --ratchet must NEVER raise maxLines
  const { next } = computeRatchetedBaseline(new Map([['packages/a/src/x.ts', 1050]]), initial);
  assert.equal(next.get('packages/a/src/x.ts'), 1020);

  const evalRes = evaluateArchitectureRatchet(new Map([['packages/a/src/x.ts', 1050]]), next);
  assert.equal(evalRes.ok, false);
  assert.equal(evalRes.violations[0].type, 'legacy-growth');
});
