import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import {
  deleteSessionScreenshotsDirAsync,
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

test('ManagedStepScreenshotStore caches per-session usage without rescanning and resets quota on delete', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-cache-'));
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 10,
      maxBytesPerSession: 1024 * 1024,
    });

    const readdirSpy = t.mock.method(fsPromises, 'readdir');
    const statSpy = t.mock.method(fsPromises, 'stat');
    const mkdirSpy = t.mock.method(fsPromises, 'mkdir');

    for (let i = 0; i < 10; i += 1) {
      const saved = await store.saveStepScreenshots(
        'sess_cached',
        `call_${i}`,
        [{ mimeType: 'image/png', data: TINY_PNG_BASE64 }],
        1_700_000_000_000 + i,
      );
      assert.equal(saved.length, 1);
    }

    // 11th write is rejected by cached count cap without scanning disk again
    const overflow = await store.saveStepScreenshots('sess_cached', 'call_overflow', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(overflow.length, 0);

    // Exactly 1 initial hydration readdir, 0 per-step stat calls, and 1 mkdir for the session
    assert.equal(readdirSpy.mock.callCount(), 1);
    assert.equal(statSpy.mock.callCount(), 0);
    assert.equal(mkdirSpy.mock.callCount(), 1);

    // Deleting the session invalidates the usage cache and created-dir set so quota resets
    await store.deleteSessionScreenshots('sess_cached');
    assert.equal(existsSync(join(root, 'sess_cached')), false);

    const afterDelete = await store.saveStepScreenshots('sess_cached', 'call_after_delete', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(afterDelete.length, 1);
    assert.equal(existsSync(join(root, 'sess_cached', afterDelete[0]!.filename)), true);
    // One more hydration + mkdir after cache invalidation
    assert.equal(readdirSpy.mock.callCount(), 2);
    assert.equal(mkdirSpy.mock.callCount(), 2);
  } finally {
    mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore hydrates pre-existing files once on first write', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-hydrate-'));
  try {
    const firstStore = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 3,
      maxBytesPerSession: 1024 * 1024,
    });
    const seed = await firstStore.saveStepScreenshots('sess_restart', 'call_seed', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(seed.length, 2);

    // New store instance simulates hub restart with 2 files already on disk
    const restartedStore = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 3,
      maxBytesPerSession: 1024 * 1024,
    });
    const readdirSpy = t.mock.method(fsPromises, 'readdir');
    const statSpy = t.mock.method(fsPromises, 'stat');

    const third = await restartedStore.saveStepScreenshots('sess_restart', 'call_3', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(third.length, 1);

    const fourth = await restartedStore.saveStepScreenshots('sess_restart', 'call_4', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(fourth.length, 0);

    // Hydrated once (1 readdir + 2 stat calls for the 2 pre-existing files), no rescan on call_4
    assert.equal(readdirSpy.mock.callCount(), 1);
    assert.equal(statSpy.mock.callCount(), 2);
  } finally {
    mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedStepScreenshotStore async saves and reads yield to the Node.js event loop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-el-'));
  try {
    const store = new ManagedStepScreenshotStore({ rootDir: root });
    const payload = Buffer.alloc(64 * 1024, 0xcd).toString('base64');

    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks += 1;
    }, 1);

    try {
      const filenames: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        const saved = await store.saveStepScreenshots('sess_el', `call_${i}`, [
          { mimeType: 'image/png', data: payload },
        ]);
        assert.equal(saved.length, 1);
        filenames.push(saved[0]!.filename);
      }
      const reads = await Promise.all(
        filenames.map((fn) => store.readStepScreenshot('sess_el', fn)),
      );
      assert.equal(reads.length, 40);
      assert.ok(reads.every((r) => r !== null && r.bytes === 64 * 1024));
    } finally {
      clearInterval(timer);
    }

    assert.ok(timerTicks > 0, `expected timer ticks to fire during async I/O, got ${timerTicks}`);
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

    // When skipScreenshotDirDelete is set, deleteSession skips sync directory removal
    const sess2 = sessionStore.createSession({ title: 'Async Cleanup Run' });
    const saved2 = await shotStore.saveStepScreenshots(sess2.id, 'call_shot_2', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ]);
    assert.equal(saved2.length, 1);
    const sessionShotDir2 = join(sessionStore.screenshotsDir, sess2.id);
    assert.equal(existsSync(sessionShotDir2), true);

    const deleted2 = sessionStore.deleteSession(sess2.id, { skipScreenshotDirDelete: true });
    assert.equal(deleted2, true);
    assert.equal(existsSync(sessionShotDir2), true);

    await deleteSessionScreenshotsDirAsync(sessionStore.screenshotsDir, sess2.id);
    assert.equal(existsSync(sessionShotDir2), false);
  } finally {
    sessionStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});
