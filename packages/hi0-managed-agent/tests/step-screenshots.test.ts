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
