import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  isValidScreenshotFilename,
  isValidScreenshotSessionId,
  ManagedSessionStore,
  ManagedStepScreenshotStore,
} from '../src/index.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('ManagedStepScreenshotStore saves, reads, enforces caps, blocks traversal, and deletes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-unit-'));
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 2,
      maxBytesPerSession: 4096,
    });

    const saved = await store.saveStepScreenshots(
      'sess_alpha_1',
      'call_1',
      [
        { mimeType: 'image/png', data: TINY_PNG_BASE64 },
        { mimeType: 'image/jpeg', data: TINY_PNG_BASE64 },
        { mimeType: 'image/png', data: TINY_PNG_BASE64 }, // exceeds maxScreenshotsPerSession=2
      ],
      1_700_000_000_000,
    );

    assert.equal(saved.length, 2);
    assert.equal(saved[0]!.mimeType, 'image/png');
    assert.ok(saved[0]!.filename.endsWith('.png'));
    assert.equal(saved[1]!.mimeType, 'image/jpeg');
    assert.ok(saved[1]!.filename.endsWith('.jpg'));

    const readBack = await store.readStepScreenshot('sess_alpha_1', saved[0]!.filename);
    assert.ok(readBack);
    assert.equal(readBack.mimeType, 'image/png');
    assert.equal(readBack.bytes, Buffer.from(TINY_PNG_BASE64, 'base64').length);

    // Path traversal & invalid identifiers must be rejected
    assert.equal(isValidScreenshotSessionId('../escape'), false);
    assert.equal(isValidScreenshotSessionId('a/b'), false);
    assert.equal(isValidScreenshotFilename('../secret.png'), false);
    assert.equal(isValidScreenshotFilename('sub/file.png'), false);
    assert.equal(isValidScreenshotFilename('script.js'), false);
    assert.equal(await store.readStepScreenshot('../escape', saved[0]!.filename), null);
    assert.equal(await store.readStepScreenshot('sess_alpha_1', '../secret.png'), null);

    // Byte cap enforcement
    const tightStore = new ManagedStepScreenshotStore({
      rootDir: join(root, 'tight'),
      maxScreenshotsPerSession: 10,
      maxBytesPerSession: 1024,
      maxSingleScreenshotBytes: 1024,
    });
    const bigBuf = Buffer.alloc(600, 0xaa).toString('base64');
    const first = await tightStore.saveStepScreenshots('sess_cap', 'call_1', [
      { mimeType: 'image/png', data: bigBuf },
    ]);
    assert.equal(first.length, 1);
    const second = await tightStore.saveStepScreenshots('sess_cap', 'call_2', [
      { mimeType: 'image/png', data: bigBuf },
    ]);
    assert.equal(second.length, 0);

    // Cleanup removes session directory from disk
    const sessionDir = join(root, 'sess_alpha_1');
    assert.equal(existsSync(sessionDir), true);
    await store.deleteSessionScreenshots('sess_alpha_1');
    assert.equal(existsSync(sessionDir), false);
    assert.equal(await store.readStepScreenshot('sess_alpha_1', saved[0]!.filename), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore preserves 0o700 directory and 0o600 file POSIX permissions', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX file mode assertions are not applicable on Windows');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-perms-'));
  try {
    const store = new ManagedStepScreenshotStore({ rootDir: root });
    const saved = await store.saveStepScreenshots('sess_perms', 'call_1', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(saved.length, 1);

    const sessionDir = join(root, 'sess_perms');
    const filePath = join(sessionDir, saved[0]!.filename);
    assert.equal(statSync(sessionDir).mode & 0o777, 0o700);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore scans session directory at most once per session and evicts ledger on delete', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-ledger-'));
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 10,
      maxBytesPerSession: 64 * 1024,
    });

    const readdirMock = t.mock.method(fsPromises, 'readdir');
    for (let i = 0; i < 10; i += 1) {
      const saved = await store.saveStepScreenshots('sess_scan', `call_${i}`, [
        { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      ]);
      assert.equal(saved.length, 1);
    }

    // 11th save hits the cached count cap without rescanning
    const capped = await store.saveStepScreenshots('sess_scan', 'call_10', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(capped.length, 0);
    assert.equal(readdirMock.mock.callCount(), 1);

    // Deleting the session evicts the ledger entry so subsequent saves succeed
    await store.deleteSessionScreenshots('sess_scan');
    const afterDelete = await store.saveStepScreenshots('sess_scan', 'call_after', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(afterDelete.length, 1);
    assert.equal(readdirMock.mock.callCount(), 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore enforces file and byte quotas under concurrent saves', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-conc-'));
  try {
    // 1. Concurrent count cap
    const countStore = new ManagedStepScreenshotStore({
      rootDir: join(root, 'count'),
      maxScreenshotsPerSession: 5,
      maxBytesPerSession: 1024 * 1024,
    });
    const countResults = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        countStore.saveStepScreenshots('sess_conc_count', `call_${i}`, [
          { mimeType: 'image/png', data: TINY_PNG_BASE64 },
        ]),
      ),
    );
    const totalCountSaved = countResults.reduce((acc, r) => acc + r.length, 0);
    assert.equal(totalCountSaved, 5);
    const diskCountFiles = await fsPromises.readdir(join(root, 'count', 'sess_conc_count'));
    assert.equal(diskCountFiles.length, 5);

    // 2. Concurrent byte cap (each payload is 400 bytes, cap is 1200 bytes -> max 3 files)
    const byteStore = new ManagedStepScreenshotStore({
      rootDir: join(root, 'bytes'),
      maxScreenshotsPerSession: 50,
      maxBytesPerSession: 1200,
      maxSingleScreenshotBytes: 1024,
    });
    const payload400 = Buffer.alloc(400, 0x55).toString('base64');
    const byteResults = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        byteStore.saveStepScreenshots('sess_conc_bytes', `call_${i}`, [
          { mimeType: 'image/png', data: payload400 },
        ]),
      ),
    );
    const totalByteSaved = byteResults.reduce((acc, r) => acc + r.length, 0);
    assert.equal(totalByteSaved, 3);
    const diskByteFiles = await fsPromises.readdir(join(root, 'bytes', 'sess_conc_bytes'));
    assert.equal(diskByteFiles.length, 3);

    // 3. New store instance lazily scans existing disk usage and honors remaining quota
    const restartedStore = new ManagedStepScreenshotStore({
      rootDir: join(root, 'bytes'),
      maxScreenshotsPerSession: 50,
      maxBytesPerSession: 1600,
      maxSingleScreenshotBytes: 1024,
    });
    const extraResults = await Promise.all([
      restartedStore.saveStepScreenshots('sess_conc_bytes', 'call_extra_1', [
        { mimeType: 'image/png', data: payload400 },
      ]),
      restartedStore.saveStepScreenshots('sess_conc_bytes', 'call_extra_2', [
        { mimeType: 'image/png', data: payload400 },
      ]),
    ]);
    assert.equal(
      extraResults.reduce((acc, r) => acc + r.length, 0),
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore ignores transient write failures without incrementing quota ledger', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-err-'));
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 1,
      maxBytesPerSession: 4096,
    });

    const origWriteFile = fsPromises.writeFile.bind(fsPromises);
    let failNext = true;
    t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof fsPromises.writeFile>) => {
      if (failNext) {
        failNext = false;
        throw new Error('EIO: simulated transient write error');
      }
      return origWriteFile(...args);
    });

    const failed = await store.saveStepScreenshots('sess_err', 'call_fail', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(failed.length, 0);

    // Quota must still be 0/1, so the next write succeeds
    const succeeded = await store.saveStepScreenshots('sess_err', 'call_ok', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(succeeded.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedSessionStore persists screenshot metadata and deletes session screenshot files on deleteSession', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-session-store-shots-'));
  const dbPath = join(root, 'managed-agent.sqlite');
  const sessionStore = new ManagedSessionStore({ dbPath });
  try {
    assert.ok(sessionStore.screenshotsDir);
    const shotStore = new ManagedStepScreenshotStore({ rootDir: sessionStore.screenshotsDir });
    const sess = sessionStore.createSession({ title: 'Visual Audit Run' });

    const saved = await shotStore.saveStepScreenshots(sess.id, 'call_shot_1', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(saved.length, 1);

    sessionStore.appendMessage({
      sessionId: sess.id,
      role: 'assistant',
      text: 'Captured desktop screenshot.',
      toolTraces: [
        {
          callId: 'call_shot_1',
          toolName: 'hi0_screenshot',
          status: 'completed',
          startedAt: 1000,
          endedAt: 1200,
          outputPreview: '{"ok":true}',
          screenshots: saved,
        },
      ],
    });

    const detail = sessionStore.getSessionDetail(sess.id);
    assert.ok(detail);
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0]!.toolTraces?.[0]?.screenshots?.length, 1);
    assert.equal(
      detail.messages[0]!.toolTraces?.[0]?.screenshots?.[0]?.filename,
      saved[0]!.filename,
    );

    const sessionShotDir = join(sessionStore.screenshotsDir, sess.id);
    assert.equal(existsSync(sessionShotDir), true);

    const deleted = sessionStore.deleteSession(sess.id);
    assert.equal(deleted, true);
    assert.equal(sessionStore.getSessionDetail(sess.id), null);
    assert.equal(existsSync(sessionShotDir), false);
  } finally {
    sessionStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('scheduleStepScreenshots returns before writeFile resolves and readStepScreenshot avoids 404 races', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-async-'));
  try {
    const store = new ManagedStepScreenshotStore({ rootDir: root });
    const origWriteFile = fsPromises.writeFile.bind(fsPromises);

    let writeStartedResolve!: () => void;
    const writeStarted = new Promise<void>((res) => {
      writeStartedResolve = res;
    });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((res) => {
      releaseWrite = res;
    });
    let writeResolved = false;

    t.mock.method(
      fsPromises,
      'writeFile',
      async (...args: Parameters<typeof fsPromises.writeFile>) => {
        writeStartedResolve();
        await writeGate;
        const result = await origWriteFile(...args);
        writeResolved = true;
        return result;
      },
    );

    const scheduled = store.scheduleStepScreenshots(
      'sess_async',
      'call_async_1',
      [{ mimeType: 'image/png', data: TINY_PNG_BASE64 }],
      1_700_000_001_000,
    );

    // Returns immediately before writeFile resolves
    assert.equal(scheduled.length, 1);
    assert.equal(writeResolved, false);
    assert.equal(scheduled[0]!.mimeType, 'image/png');
    assert.equal(scheduled[0]!.bytes, Buffer.from(TINY_PNG_BASE64, 'base64').length);

    // Wait until writeFile has actually started (still gated), then issue readStepScreenshot
    await writeStarted;
    assert.equal(writeResolved, false);

    const inflightReadPromise = store.readStepScreenshot('sess_async', scheduled[0]!.filename);
    releaseWrite();

    const inflightRead = await inflightReadPromise;
    assert.ok(inflightRead, 'in-flight read should serve screenshot without 404 race');
    assert.deepEqual(inflightRead.data, Buffer.from(TINY_PNG_BASE64, 'base64'));
    assert.equal(inflightRead.mimeType, 'image/png');

    await store.flush('sess_async');
    assert.equal(writeResolved, true);

    // Subsequent read serves from disk
    const diskRead = await store.readStepScreenshot('sess_async', scheduled[0]!.filename);
    assert.ok(diskRead);
    assert.deepEqual(diskRead.data, Buffer.from(TINY_PNG_BASE64, 'base64'));

    if (process.platform !== 'win32') {
      const sessionDir = join(root, 'sess_async');
      const filePath = join(sessionDir, scheduled[0]!.filename);
      assert.equal(statSync(sessionDir).mode & 0o777, 0o700);
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scheduleStepScreenshots rolls back quota on transient write failures without unhandled rejections', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-sched-err-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 1,
      maxBytesPerSession: 4096,
    });

    const origWriteFile = fsPromises.writeFile.bind(fsPromises);
    let failNext = true;
    t.mock.method(
      fsPromises,
      'writeFile',
      async (...args: Parameters<typeof fsPromises.writeFile>) => {
        if (failNext) {
          failNext = false;
          throw new Error('EIO: simulated background write error');
        }
        return origWriteFile(...args);
      },
    );

    const first = store.scheduleStepScreenshots('sess_sched_err', 'call_fail', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(first.length, 1);

    // In-flight read for failed write resolves cleanly to null
    const readFailed = await store.readStepScreenshot('sess_sched_err', first[0]!.filename);
    assert.equal(readFailed, null);

    await store.flush('sess_sched_err');

    // Quota was rolled back to 0/1, so the next scheduled write persists
    const second = store.scheduleStepScreenshots('sess_sched_err', 'call_ok', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(second.length, 1);
    await store.flush('sess_sched_err');

    const readOk = await store.readStepScreenshot('sess_sched_err', second[0]!.filename);
    assert.ok(readOk);
    assert.deepEqual(readOk.data, Buffer.from(TINY_PNG_BASE64, 'base64'));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(root, { recursive: true, force: true });
  }
});

test('restarted store skips over-quota optimistic scheduled writes and readStepScreenshot returns null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-restart-'));
  try {
    const payload400 = Buffer.alloc(400, 0x33).toString('base64');
    const initialStore = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 50,
      maxBytesPerSession: 1600,
      maxSingleScreenshotBytes: 1024,
    });
    // Seed 3 files (1200 bytes) on disk
    const seeded = await initialStore.saveStepScreenshots('sess_restart', 'call_seed', [
      { mimeType: 'image/png', data: payload400 },
      { mimeType: 'image/png', data: payload400 },
      { mimeType: 'image/png', data: payload400 },
    ]);
    assert.equal(seeded.length, 3);

    // Simulate process restart with 400 bytes remaining in quota
    const restartedStore = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 50,
      maxBytesPerSession: 1600,
      maxSingleScreenshotBytes: 1024,
    });

    const first = restartedStore.scheduleStepScreenshots('sess_restart', 'call_1', [
      { mimeType: 'image/png', data: payload400 },
    ]);
    const second = restartedStore.scheduleStepScreenshots('sess_restart', 'call_2', [
      { mimeType: 'image/png', data: payload400 },
    ]);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);

    const [firstRead, secondRead] = await Promise.all([
      restartedStore.readStepScreenshot('sess_restart', first[0]!.filename),
      restartedStore.readStepScreenshot('sess_restart', second[0]!.filename),
    ]);
    assert.ok(firstRead, 'within-quota write should succeed');
    assert.equal(secondRead, null, 'over-quota optimistic write should be skipped and return null');

    await restartedStore.flush();
    const diskFiles = await fsPromises.readdir(join(root, 'sess_restart'));
    assert.equal(diskFiles.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deleteSessionScreenshots drains pending writes before removal and clears directory cache', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-del-drain-'));
  try {
    const store = new ManagedStepScreenshotStore({ rootDir: root });
    const origWriteFile = fsPromises.writeFile.bind(fsPromises);

    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((res) => {
      releaseWrite = res;
    });
    let gatedOnce = true;

    t.mock.method(
      fsPromises,
      'writeFile',
      async (...args: Parameters<typeof fsPromises.writeFile>) => {
        if (gatedOnce) {
          gatedOnce = false;
          await writeGate;
        }
        return origWriteFile(...args);
      },
    );

    const scheduled = store.scheduleStepScreenshots('sess_del', 'call_1', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(scheduled.length, 1);

    // Queue deletion while the write is still in flight
    const deletePromise = store.deleteSessionScreenshots('sess_del');
    releaseWrite();
    await deletePromise;

    const sessionDir = join(root, 'sess_del');
    assert.equal(existsSync(sessionDir), false, 'deleted session directory must not be recreated');
    assert.equal(await store.readStepScreenshot('sess_del', scheduled[0]!.filename), null);

    // Subsequent write recreates the session directory cleanly
    const afterDelete = store.scheduleStepScreenshots('sess_del', 'call_2', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(afterDelete.length, 1);
    await store.flush('sess_del');
    assert.equal(existsSync(join(sessionDir, afterDelete[0]!.filename)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore caches mkdir per session and lowers tool-return latency on single- and multi-frame payloads', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-bench-'));
  try {
    const store = new ManagedStepScreenshotStore({ rootDir: root });
    const origWriteFile = fsPromises.writeFile.bind(fsPromises);
    const mkdirMock = t.mock.method(fsPromises, 'mkdir');

    const SIMULATED_WRITE_MS = 20;
    t.mock.method(
      fsPromises,
      'writeFile',
      async (...args: Parameters<typeof fsPromises.writeFile>) => {
        await new Promise((res) => setTimeout(res, SIMULATED_WRITE_MS));
        return origWriteFile(...args);
      },
    );

    const framePayload = Buffer.alloc(16 * 1024, 0x7f).toString('base64');
    const singleFrame = [{ mimeType: 'image/png', data: framePayload }];
    const multiFrame = Array.from({ length: 4 }, () => ({
      mimeType: 'image/png',
      data: framePayload,
    }));

    // Single-frame: blocking save vs non-blocking schedule
    const blockSingleStart = performance.now();
    await store.saveStepScreenshots('sess_bench_block', 'call_1', singleFrame);
    const blockSingleMs = performance.now() - blockSingleStart;

    const schedSingleStart = performance.now();
    const schedSingle = store.scheduleStepScreenshots('sess_bench_async', 'call_1', singleFrame);
    const schedSingleMs = performance.now() - schedSingleStart;
    assert.equal(schedSingle.length, 1);
    assert.ok(
      schedSingleMs < blockSingleMs,
      `expected single-frame schedule (${schedSingleMs.toFixed(2)}ms) < blocking save (${blockSingleMs.toFixed(2)}ms)`,
    );

    // Multi-frame: blocking save vs non-blocking schedule
    const blockMultiStart = performance.now();
    await store.saveStepScreenshots('sess_bench_block', 'call_2', multiFrame);
    const blockMultiMs = performance.now() - blockMultiStart;

    const schedMultiStart = performance.now();
    const schedMulti = store.scheduleStepScreenshots('sess_bench_async', 'call_2', multiFrame);
    const schedMultiMs = performance.now() - schedMultiStart;
    assert.equal(schedMulti.length, 4);
    assert.ok(
      schedMultiMs < blockMultiMs,
      `expected multi-frame schedule (${schedMultiMs.toFixed(2)}ms) < blocking save (${blockMultiMs.toFixed(2)}ms)`,
    );

    await store.flush();

    // Verify all 5 frames persisted in each session and mkdir ran only once per session (2 total)
    const asyncFiles = await fsPromises.readdir(join(root, 'sess_bench_async'));
    assert.equal(asyncFiles.length, 5);
    assert.equal(mkdirMock.mock.callCount(), 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
