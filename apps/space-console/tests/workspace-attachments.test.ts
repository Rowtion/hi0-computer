import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPromptPayloadWithAttachments,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_PENDING_FILES,
  MAX_PENDING_IMAGES,
  planIncomingWorkspaceAttachments,
  shouldOrbDockHandleDragTarget,
  uploadSingleWorkspaceInputFile,
  type PendingAttachmentStatus,
  type PendingImageAttachment,
  type PendingWorkspaceFile,
  type PlannedWorkspaceAttachments,
  type WorkspaceAttachmentUploadErrorCode,
  type WorkspaceAttachmentUploadResult,
} from '../src/managed-agent/workspace-attachments';

function makeSizedFile(name: string, type: string, size: number): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: size, configurable: true });
  return file;
}

test('uploadSingleWorkspaceInputFile returns structured success and typed errors without leaking internal paths', async () => {
  const okFile = new File(['hello'], 'notes.md', { type: 'text/markdown' });
  const okRes: WorkspaceAttachmentUploadResult = await uploadSingleWorkspaceInputFile(okFile, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true, file: { path: '/workspace/input/notes.md' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  assert.deepEqual(okRes, { ok: true, path: '/workspace/input/notes.md' });

  let fetchCalled = false;
  const oversized = makeSizedFile('recording-4k.mov', 'video/quicktime', MAX_FILE_ATTACHMENT_BYTES + 1);
  const oversizeRes = await uploadSingleWorkspaceInputFile(oversized, {
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(oversizeRes.ok, false);
  if (!oversizeRes.ok) {
    assert.equal(oversizeRes.code, 'file_too_large');
    assert.equal(oversizeRes.maxBytes, MAX_FILE_ATTACHMENT_BYTES);
    assert.ok(!oversizeRes.message.includes('/api/workspace/input'));
  }

  const cases: Array<{
    status: number;
    body: unknown;
    expectedCode: WorkspaceAttachmentUploadErrorCode;
  }> = [
    { status: 413, body: { ok: false, maxBytes: 20 * 1024 * 1024 }, expectedCode: 'file_too_large' },
    { status: 403, body: { ok: false }, expectedCode: 'permission_denied' },
    { status: 500, body: { ok: false, error: 'stack trace' }, expectedCode: 'http_error' },
    { status: 200, body: { ok: false }, expectedCode: 'invalid_response' },
  ];

  for (const tc of cases) {
    const res = await uploadSingleWorkspaceInputFile(okFile, {
      fetchImpl: async () =>
        new Response(JSON.stringify(tc.body), {
          status: tc.status,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, tc.expectedCode);
      assert.ok(!res.message.includes('/api/workspace/input'));
      assert.ok(!res.message.includes('stack trace'));
    }
  }

  const netRes = await uploadSingleWorkspaceInputFile(okFile, {
    fetchImpl: async () => {
      throw new Error('ECONNRESET at /api/workspace/input');
    },
  });
  assert.equal(netRes.ok, false);
  if (!netRes.ok) {
    assert.equal(netRes.code, 'network_error');
    assert.ok(!netRes.message.includes('/api/workspace/input'));
  }
});

test('planIncomingWorkspaceAttachments enforces size limits and caps without evicting staged chips', () => {
  const validImg = makeSizedFile('shot.png', 'image/png', 1024);
  const bigImg = makeSizedFile('huge.png', 'image/png', MAX_IMAGE_ATTACHMENT_BYTES + 1);
  const validFile = makeSizedFile('notes.md', 'text/markdown', 2048);
  const bigFile = makeSizedFile('recording-4k.mov', 'video/quicktime', MAX_FILE_ATTACHMENT_BYTES + 1);

  const plan: PlannedWorkspaceAttachments = planIncomingWorkspaceAttachments(
    [validImg, bigImg, validFile, bigFile],
    { images: MAX_PENDING_IMAGES - 1, files: MAX_PENDING_FILES - 1 },
  );

  assert.equal(plan.acceptedImages.length, 1);
  assert.equal(plan.acceptedImages[0]?.name, 'shot.png');
  assert.equal(plan.oversizedImages.length, 1);
  assert.equal(plan.oversizedImages[0]?.name, 'huge.png');
  assert.equal(plan.acceptedFiles.length, 1);
  assert.equal(plan.acceptedFiles[0]?.name, 'notes.md');
  assert.equal(plan.oversizedFiles.length, 1);
  assert.equal(plan.oversizedFiles[0]?.name, 'recording-4k.mov');

  const capPlan = planIncomingWorkspaceAttachments(
    [
      makeSizedFile('img5.png', 'image/png', 512),
      makeSizedFile('file7.txt', 'text/plain', 512),
    ],
    { images: MAX_PENDING_IMAGES, files: MAX_PENDING_FILES },
  );
  assert.equal(capPlan.acceptedImages.length, 0);
  assert.equal(capPlan.excessImages.length, 1);
  assert.equal(capPlan.excessImages[0]?.name, 'img5.png');
  assert.equal(capPlan.acceptedFiles.length, 0);
  assert.equal(capPlan.excessFiles.length, 1);
  assert.equal(capPlan.excessFiles[0]?.name, 'file7.txt');
});

test('buildPromptPayloadWithAttachments blocks submission when any attachment is uploading or failed', () => {
  const readyImage: PendingImageAttachment = {
    id: 'img-1',
    mimeType: 'image/png',
    data: 'AAAA',
    previewUrl: 'data:image/png;base64,AAAA',
    name: 'desktop-shot.png',
    workspacePath: '/workspace/input/desktop-shot.png',
    status: 'ready',
  };
  const failedStatus: PendingAttachmentStatus = 'error';
  const failedFile: PendingWorkspaceFile = {
    id: 'file-1',
    name: 'crash-log.txt',
    path: '/workspace/input/crash-log.txt',
    uploading: false,
    status: failedStatus,
    errorCode: 'network_error',
    errorMessage: 'Network error during upload.',
  };

  assert.equal(
    buildPromptPayloadWithAttachments({
      text: 'Inspect the crash log',
      images: [readyImage],
      files: [failedFile],
      imageFallbackText: 'Image fallback',
      fileFallbackText: 'File fallback',
    }),
    null,
  );

  assert.equal(
    buildPromptPayloadWithAttachments({
      text: 'Inspect the screenshot',
      images: [{ ...readyImage, status: 'uploading' }],
      files: [],
      imageFallbackText: 'Image fallback',
      fileFallbackText: 'File fallback',
    }),
    null,
  );

  const okPayload = buildPromptPayloadWithAttachments({
    text: 'Inspect the crash log',
    images: [readyImage],
    files: [{ ...failedFile, status: 'ready', errorCode: undefined, errorMessage: undefined }],
    imageFallbackText: 'Image fallback',
    fileFallbackText: 'File fallback',
  });
  assert.ok(okPayload);
  assert.ok(okPayload.text.includes('/workspace/input/crash-log.txt'));
  assert.ok(okPayload.text.includes('/workspace/input/desktop-shot.png'));
});

test('shouldOrbDockHandleDragTarget ignores desktop stage and session composer targets outside the orb dock', () => {
  const makeTarget = (matchedSelectors: string[]) =>
    ({
      closest(selector: string) {
        const parts = selector.split(',').map((s) => s.trim());
        return parts.some((p) => matchedSelectors.includes(p)) ? {} : null;
      },
    }) as unknown as EventTarget;

  assert.equal(shouldOrbDockHandleDragTarget(makeTarget(['.hi0-live-stage'])), false);
  assert.equal(shouldOrbDockHandleDragTarget(makeTarget(['.hi0-msess__composer'])), false);
  assert.equal(shouldOrbDockHandleDragTarget(makeTarget(['.hi0-live-stage', '.hi0-spirit-dock'])), true);
  assert.equal(shouldOrbDockHandleDragTarget(makeTarget(['.hi0-orb-dock'])), true);
  assert.equal(shouldOrbDockHandleDragTarget(makeTarget([])), true);
  assert.equal(shouldOrbDockHandleDragTarget(null), true);
});
