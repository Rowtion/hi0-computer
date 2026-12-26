import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

test('ManagedStepScreenshotStore saves, reads, enforces caps, blocks traversal, and deletes', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-step-shots-unit-'));
  try {
    const store = new ManagedStepScreenshotStore({
      rootDir: root,
      maxScreenshotsPerSession: 2,
      maxBytesPerSession: 4096,
    });

    const saved = store.saveStepScreenshots(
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

    const readBack = store.readStepScreenshot('sess_alpha_1', saved[0]!.filename);
    assert.ok(readBack);
    assert.equal(readBack.mimeType, 'image/png');
    assert.equal(readBack.bytes, Buffer.from(TINY_PNG_BASE64, 'base64').length);

    // Path traversal & invalid identifiers must be rejected
    assert.equal(isValidScreenshotSessionId('../escape'), false);
    assert.equal(isValidScreenshotSessionId('a/b'), false);
    assert.equal(isValidScreenshotFilename('../secret.png'), false);
    assert.equal(isValidScreenshotFilename('sub/file.png'), false);
    assert.equal(isValidScreenshotFilename('script.js'), false);
    assert.equal(store.readStepScreenshot('../escape', saved[0]!.filename), null);
    assert.equal(store.readStepScreenshot('sess_alpha_1', '../secret.png'), null);

    // Byte cap enforcement
    const tightStore = new ManagedStepScreenshotStore({
      rootDir: join(root, 'tight'),
      maxScreenshotsPerSession: 10,
      maxBytesPerSession: 1024,
      maxSingleScreenshotBytes: 1024,
    });
    const bigBuf = Buffer.alloc(600, 0xaa).toString('base64');
    const first = tightStore.saveStepScreenshots('sess_cap', 'call_1', [
      { mimeType: 'image/png', data: bigBuf },
    ]);
    assert.equal(first.length, 1);
    const second = tightStore.saveStepScreenshots('sess_cap', 'call_2', [
      { mimeType: 'image/png', data: bigBuf },
    ]);
    assert.equal(second.length, 0);

    // Cleanup removes session directory from disk
    const sessionDir = join(root, 'sess_alpha_1');
    assert.equal(existsSync(sessionDir), true);
    store.deleteSessionScreenshots('sess_alpha_1');
    assert.equal(existsSync(sessionDir), false);
    assert.equal(store.readStepScreenshot('sess_alpha_1', saved[0]!.filename), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ManagedSessionStore persists screenshot metadata and deletes session screenshot files on deleteSession', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-session-store-shots-'));
  const dbPath = join(root, 'managed-agent.sqlite');
  const sessionStore = new ManagedSessionStore({ dbPath });
  try {
    assert.ok(sessionStore.screenshotsDir);
    const shotStore = new ManagedStepScreenshotStore({ rootDir: sessionStore.screenshotsDir });
    const sess = sessionStore.createSession({ title: 'Visual Audit Run' });

    const saved = shotStore.saveStepScreenshots(sess.id, 'call_shot_1', [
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
