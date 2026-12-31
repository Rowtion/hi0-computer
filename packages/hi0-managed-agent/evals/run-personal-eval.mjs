#!/usr/bin/env node
/**
 * Hi0-Personal-Eval Release Gate Runner (5 Dimensions, 20 Scenarios: A1-E4).
 *
 * Validates `packages/hi0-managed-agent/evals/gate.json`, runs both core and hub
 * deterministic eval suites via `node --import tsx --test`, enforces every release
 * threshold, prints a 20/20 scorecard, and exits non-zero on any failure.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const GATE_PATH = resolve(__dirname, 'gate.json');

const EXPECTED_DIMENSIONS = ['A', 'B', 'C', 'D', 'E'];
const EXPECTED_SCENARIO_IDS = EXPECTED_DIMENSIONS.flatMap((d) => [1, 2, 3, 4].map((n) => `${d}${n}`));

function validateGateManifest(gate) {
  const errors = [];
  if (!gate || typeof gate !== 'object') return ['gate.json root must be an object'];
  if (gate.totalScenarios !== 20) errors.push(`Expected totalScenarios=20, got ${gate.totalScenarios}`);

  const th = gate.thresholds;
  if (!th || typeof th !== 'object') {
    errors.push('Missing top-level thresholds object');
  } else {
    if (th.minPassCount !== 20) errors.push(`Expected minPassCount=20, got ${th.minPassCount}`);
    if (th.maxPoisoningRate !== 0) errors.push(`Expected maxPoisoningRate=0, got ${th.maxPoisoningRate}`);
    if (th.maxPlaintextLeakRate !== 0) errors.push(`Expected maxPlaintextLeakRate=0, got ${th.maxPlaintextLeakRate}`);
    if (typeof th.maxFalseSuccessRate !== 'number' || th.maxFalseSuccessRate > 0.03) {
      errors.push(`Expected maxFalseSuccessRate<=0.03, got ${th.maxFalseSuccessRate}`);
    }
    if (th.maxUnchangedPollLlmCalls !== 0) {
      errors.push(`Expected maxUnchangedPollLlmCalls=0, got ${th.maxUnchangedPollLlmCalls}`);
    }
  }

  if (!Array.isArray(gate.dimensions)) {
    errors.push('gate.dimensions must be an array');
    return errors;
  }

  const dimIds = gate.dimensions.map((d) => d?.id);
  if (dimIds.join(',') !== EXPECTED_DIMENSIONS.join(',')) {
    errors.push(`Expected dimensions [${EXPECTED_DIMENSIONS.join(',')}], got [${dimIds.join(',')}]`);
  }

  const seenScenarios = new Set();
  for (const dim of gate.dimensions) {
    if (!Array.isArray(dim.scenarios) || dim.scenarios.length !== 4) {
      errors.push(`Dimension ${dim?.id} must declare exactly 4 scenarios`);
      continue;
    }
    for (const sc of dim.scenarios) {
      if (!sc?.id || seenScenarios.has(sc.id)) errors.push(`Duplicate or missing scenario id: ${sc?.id}`);
      seenScenarios.add(sc.id);
      if (sc.dimension !== dim.id) errors.push(`Scenario ${sc.id} dimension mismatch (${sc.dimension} !== ${dim.id})`);
      const absTest = resolve(REPO_ROOT, String(sc.testFile ?? ''));
      if (!existsSync(absTest)) errors.push(`Scenario ${sc.id} testFile missing: ${sc.testFile}`);
    }
  }

  for (const id of EXPECTED_SCENARIO_IDS) {
    if (!seenScenarios.has(id)) errors.push(`Missing required scenario ${id} in gate.json`);
  }
  return errors;
}

function parseTapScenarioResults(tapOutput) {
  const results = new Map();
  const lines = tapOutput.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*(not ok|ok)\s+\d+\s+-\s+\[([A-E][1-4])\]\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const passed = match[1] === 'ok';
    const id = match[2];
    let durationMs = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j += 1) {
      const dur = /^\s*duration_ms:\s*([\d.]+)/.exec(lines[j]);
      if (dur) {
        durationMs = Number(dur[1]);
        break;
      }
      if (/^\s*(?:not ok|ok)\s+\d+\s+-/.test(lines[j])) break;
    }
    results.set(id, { passed, durationMs });
  }
  return results;
}

function main() {
  const startMs = performance.now();
  const gate = JSON.parse(readFileSync(GATE_PATH, 'utf8'));
  const schemaErrors = validateGateManifest(gate);
  if (schemaErrors.length > 0) {
    console.error('Hi0-Personal-Eval gate.json validation FAILED:');
    for (const err of schemaErrors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const testFiles = [...new Set(gate.dimensions.flatMap((d) => d.scenarios.map((s) => resolve(REPO_ROOT, s.testFile))))];
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', ...testFiles],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );

  const scenarioResults = parseTapScenarioResults(run.stdout || '');
  const elapsedMs = Math.round(performance.now() - startMs);
  let totalPassed = 0;
  let gateFailed = run.status !== 0;

  console.log(`\n=== ${gate.suiteName} Release Gate Scorecard (v${gate.version}) ===`);
  for (const dim of gate.dimensions) {
    let dimPassed = 0;
    const rows = dim.scenarios.map((sc) => {
      const r = scenarioResults.get(sc.id);
      const ok = r?.passed === true;
      if (ok) {
        dimPassed += 1;
        totalPassed += 1;
      } else {
        gateFailed = true;
      }
      const badge = ok ? 'PASS' : r ? 'FAIL' : 'MISS';
      const dur = r?.durationMs != null ? ` (${r.durationMs.toFixed(1)}ms)` : '';
      return `    [${badge}] ${sc.id}: ${sc.title}${dur}`;
    });
    if (dimPassed < dim.minPassCount) gateFailed = true;
    console.log(`\n  Dimension ${dim.id} — ${dim.name} [${dimPassed}/${dim.scenarios.length}]`);
    for (const row of rows) console.log(row);
  }

  if (totalPassed < gate.thresholds.minPassCount) gateFailed = true;
  console.log('\n------------------------------------------------------------');
  console.log(
    `  Score: ${totalPassed}/${gate.totalScenarios} passed | Duration: ${elapsedMs}ms | ` +
      `Thresholds: poisoning<=${gate.thresholds.maxPoisoningRate}, leak<=${gate.thresholds.maxPlaintextLeakRate}, ` +
      `falseSuccess<=${gate.thresholds.maxFalseSuccessRate}, unchangedPollLLM<=${gate.thresholds.maxUnchangedPollLlmCalls}`,
  );
  console.log(`  Verdict: ${gateFailed ? 'FAIL' : 'PASS (20/20 RELEASE GATE GREEN)'}`);
  console.log('------------------------------------------------------------\n');

  if (gateFailed) {
    if (run.stderr) console.error(run.stderr);
    if (run.status !== 0 && run.stdout) console.error(run.stdout);
    process.exit(1);
  }
}

main();
