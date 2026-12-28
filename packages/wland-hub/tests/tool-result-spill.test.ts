import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  flushToolResultSpillPrunes,
  pruneToolResultSpillDir,
  scheduleToolResultSpillPrune,
  spillJsonPayloadToWorkspace,
} from '../src/tool-result-spill.js';

test('spillJsonPayloadToWorkspace reuses valid precomputed totalBytes and falls back on invalid values', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-spill-bytes-'));
  const spillDir = join(wsDir, '.hi0', 'tool-results');
  try {
    const payload = JSON.stringify({ text: 'héllo 🚀', n: 42 });
    const actualBytes = Buffer.byteLength(payload, 'utf8');

    const reused = await spillJsonPayloadToWorkspace(payload, {
      workspaceDir: wsDir,
      runId: 'reuse_valid',
      totalBytes: 12345,
    });
    assert.equal(reused.totalBytes, 12345);
    assert.match(reused.hint, /12345 bytes/);

    const zero = await spillJsonPayloadToWorkspace(payload, {
      workspaceDir: wsDir,
      runId: 'reuse_zero',
      totalBytes: 0,
    });
    assert.equal(zero.totalBytes, 0);

    for (const [idx, invalid] of [-1, Number.NaN, Number.POSITIVE_INFINITY, 12.5, undefined].entries()) {
      const desc = await spillJsonPayloadToWorkspace(payload, {
        workspaceDir: wsDir,
        runId: `fallback_${idx}`,
        totalBytes: invalid,
      });
      assert.equal(desc.totalBytes, actualBytes, `Expected fallback for totalBytes=${String(invalid)}`);
    }

    await flushToolResultSpillPrunes(spillDir);
  } finally {
    await flushToolResultSpillPrunes(spillDir);
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('pruneToolResultSpillDir parallelizes lstat/rm across >16 files and respects keepFileNames and symlink safety', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-spill-prune-'));
  const spillDir = join(root, 'tool-results');
  const outsideDir = join(root, 'outside');
  mkdirSync(spillDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  try {
    const baseMs = Date.now() - 100_000;
    // Create 40 spill files with strictly increasing mtimes so ordering is deterministic
    for (let i = 0; i < 40; i += 1) {
      const filePath = join(spillDir, `spill_${String(i).padStart(2, '0')}.json`);
      writeFileSync(filePath, JSON.stringify({ idx: i, pad: 'x'.repeat(256) }), 'utf8');
      const t = new Date(baseMs + i * 1000);
      utimesSync(filePath, t, t);
    }

    // Create an external target and a symlink inside spillDir pointing to it
    const outsideSecret = join(outsideDir, 'secret.json');
    writeFileSync(outsideSecret, '{"secret":true}', 'utf8');
    const symlinkInSpill = join(spillDir, 'linked.json');
    symlinkSync(outsideSecret, symlinkInSpill);

    // Protect two older files via keepFileNames and cap to maxFiles=5
    await pruneToolResultSpillDir(spillDir, {
      maxFiles: 5,
      keepFileNames: new Set(['spill_00.json', 'spill_01.json']),
    });

    const remaining = readdirSync(spillDir)
      .filter((f) => f.endsWith('.json'))
      .sort();

    // Symlink entry is ignored (not deleted, target untouched), plus 2 explicitly kept + 3 newest (or 5 total regular files)
    assert.ok(remaining.includes('spill_00.json'), 'Expected keepFileNames entry spill_00.json to survive');
    assert.ok(remaining.includes('spill_01.json'), 'Expected keepFileNames entry spill_01.json to survive');
    assert.ok(remaining.includes('spill_39.json'), 'Expected newest file spill_39.json to survive');
    assert.ok(remaining.includes('linked.json'), 'Expected symlinked file not to be removed by prune');
    assert.equal(readFileSync(outsideSecret, 'utf8'), '{"secret":true}');

    const regularRemaining = remaining.filter((f) => f !== 'linked.json');
    assert.equal(regularRemaining.length, 5, `Expected 5 regular files remaining, got ${regularRemaining.length}`);

    // Symlinked spill directory itself must be skipped safely
    const symlinkedDir = join(root, 'symlink-dir');
    symlinkSync(outsideDir, symlinkedDir);
    await pruneToolResultSpillDir(symlinkedDir, { maxFiles: 1, maxAgeMs: 1 });
    assert.ok(existsSync(outsideSecret), 'Expected symlinked spill dir not to be traversed');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('scheduleToolResultSpillPrune coalesces concurrent spills and preserves newly renamed files', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-spill-coalesce-'));
  const spillDir = join(wsDir, '.hi0', 'tool-results');
  try {
    const payload = JSON.stringify({ data: 'y'.repeat(1024) });
    // Fire 24 concurrent spills with maxFiles=6
    const descriptors = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        spillJsonPayloadToWorkspace(payload, {
          workspaceDir: wsDir,
          runId: `conc_${String(i).padStart(2, '0')}`,
          maxFiles: 6,
        }),
      ),
    );
    assert.equal(descriptors.length, 24);
    for (const d of descriptors) {
      assert.equal(d.truncated, true);
    }

    await flushToolResultSpillPrunes(spillDir);

    const remaining = readdirSync(spillDir).filter((f) => f.endsWith('.json'));
    assert.ok(
      remaining.length <= 6 && remaining.length >= 1,
      `Expected between 1 and 6 files after coalesced concurrent spills, got ${remaining.length}`,
    );
  } finally {
    await flushToolResultSpillPrunes(spillDir);
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('scheduleToolResultSpillPrune throttles within window and bypasses throttle on burst threshold', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-spill-burst-'));
  const spillDir = join(root, 'tool-results');
  mkdirSync(spillDir, { recursive: true });

  const seedFiles = (prefix: string, count: number, startOffsetMs: number) => {
    const baseMs = Date.now() - 500_000 + startOffsetMs;
    for (let i = 0; i < count; i += 1) {
      const p = join(spillDir, `${prefix}_${String(i).padStart(2, '0')}.json`);
      writeFileSync(p, JSON.stringify({ prefix, i }), 'utf8');
      const t = new Date(baseMs + i * 1000);
      utimesSync(p, t, t);
    }
  };

  try {
    // 1. First schedule runs immediately in background (no prior prune for this dir)
    seedFiles('init', 5, 0);
    scheduleToolResultSpillPrune(spillDir, {
      maxFiles: 3,
      throttleMs: 60_000,
      burstThreshold: 4,
    });
    // Wait briefly for the immediate background prune to finish (do NOT flush yet so cooldown stays active)
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const count = readdirSync(spillDir).filter((f) => f.endsWith('.json')).length;
      if (count <= 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(readdirSync(spillDir).filter((f) => f.endsWith('.json')).length, 3);

    // 2. Add 2 files and schedule 2 prunes (< burstThreshold=4) inside the 60s throttle window:
    //    prune should remain deferred while throttled.
    seedFiles('throttled', 2, 10_000);
    scheduleToolResultSpillPrune(spillDir, {
      keepFileName: 'throttled_00.json',
      maxFiles: 3,
      throttleMs: 60_000,
      burstThreshold: 4,
    });
    scheduleToolResultSpillPrune(spillDir, {
      keepFileName: 'throttled_01.json',
      maxFiles: 3,
      throttleMs: 60_000,
      burstThreshold: 4,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      readdirSync(spillDir).filter((f) => f.endsWith('.json')).length,
      5,
      'Expected prune to be deferred during throttle window below burst threshold',
    );

    // 3. Push pendingSpills to burstThreshold=4: throttle timer should be bypassed immediately.
    seedFiles('burst', 2, 20_000);
    scheduleToolResultSpillPrune(spillDir, {
      keepFileName: 'burst_00.json',
      maxFiles: 3,
      throttleMs: 60_000,
      burstThreshold: 4,
    });
    scheduleToolResultSpillPrune(spillDir, {
      keepFileName: 'burst_01.json',
      maxFiles: 3,
      throttleMs: 60_000,
      burstThreshold: 4,
    });

    // Wait for burst prune to complete without calling flushToolResultSpillPrunes
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const count = readdirSync(spillDir).filter((f) => f.endsWith('.json')).length;
      if (count <= 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterBurst = readdirSync(spillDir).filter((f) => f.endsWith('.json'));
    assert.equal(afterBurst.length, 3, `Expected burst threshold to trigger immediate prune, got ${afterBurst.length}`);
    assert.ok(afterBurst.includes('burst_01.json'), 'Expected newest burst file to be preserved');

    // Clean up cooldown timer
    await flushToolResultSpillPrunes(spillDir);
  } finally {
    await flushToolResultSpillPrunes(spillDir);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
