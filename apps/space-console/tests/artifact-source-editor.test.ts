import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('publishArtifactSourceUpdate sends files/baseVersion with agent=user and openOnStage=false, and distinguishes 409 conflicts from 400 errors', async () => {
  const { publishArtifactSourceUpdate } = await import('../src/artifacts/artifact-api');

  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  try {
    // 1. Success response
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          ok: true,
          version: { n: 2, createdAt: 1000, files: ['App.tsx'] },
          previewUrl: 'http://abc.a.localhost:1234/a/abc/',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const okRes = await publishArtifactSourceUpdate({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      baseVersion: 1,
      files: { 'App.tsx': 'export default function App() { return <div />; }' },
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.version.n, 2);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, '/api/artifacts');
    const payload = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
    assert.equal(payload.id, 'aaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(payload.baseVersion, 1);
    assert.equal(payload.agent, 'user');
    assert.equal(payload.openOnStage, false);
    assert.deepEqual(payload.files, {
      'App.tsx': 'export default function App() { return <div />; }',
    });

    // 2. 409 Conflict response
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'conflict',
          error: 'Artifact is at v3, not baseVersion v1.',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const conflictRes = await publishArtifactSourceUpdate({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      baseVersion: 1,
      files: { 'App.tsx': 'export default function App() { return <div />; }' },
    });
    assert.equal(conflictRes.ok, false);
    if (!conflictRes.ok) {
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.conflict, true);
      assert.match(conflictRes.error, /v3/);
    }

    // 3. 400 TSX syntax error response
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'invalid_content',
          error: 'Expected "}" but found end of file',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const syntaxRes = await publishArtifactSourceUpdate({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      baseVersion: 2,
      files: { 'App.tsx': 'export default function App() {' },
    });
    assert.equal(syntaxRes.ok, false);
    if (!syntaxRes.ok) {
      assert.equal(syntaxRes.status, 400);
      assert.equal(syntaxRes.conflict, false);
      assert.match(syntaxRes.error, /Expected/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ArtifactInspectorDrawer inline source editor has complete controls, keyboard shortcuts, read-only guards, host shell wiring, and EN/zh-Hans i18n parity', () => {
  const inspectorSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const standaloneSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/StandaloneArtifactViewer.tsx'),
    'utf8',
  );
  const enArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zhArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;

  // Inline source editor controls and shortcuts
  assert.match(inspectorSrc, /publishArtifactSourceUpdate/);
  assert.match(inspectorSrc, /hi0-art-source-textarea/);
  assert.match(inspectorSrc, /ev\.metaKey \|\| ev\.ctrlKey/);
  assert.match(inspectorSrc, /artifact\.source\.edit/);
  assert.match(inspectorSrc, /artifact\.source\.saveApply/);
  assert.match(inspectorSrc, /artifact\.source\.revert/);
  assert.match(inspectorSrc, /artifact\.source\.unsaved/);
  assert.match(inspectorSrc, /artifact\.source\.reloadLatest/);
  assert.match(inspectorSrc, /artifact\.source\.readOnlyBinary/);
  assert.match(inspectorSrc, /artifact\.source\.readOnlyHistorical/);
  assert.match(inspectorSrc, /pendingDiscardAction/);

  // Both host shells wire onVersionPublished
  assert.match(workbenchSrc, /onVersionPublished=/);
  assert.match(standaloneSrc, /onVersionPublished=/);

  // i18n parity for all new keys
  const requiredKeys = [
    'artifact.source.edit',
    'artifact.source.saveApply',
    'artifact.source.saving',
    'artifact.source.revert',
    'artifact.source.unsaved',
    'artifact.source.reloadLatest',
    'artifact.source.readOnlyBinary',
    'artifact.source.readOnlyHistorical',
    'artifact.source.conflictHint',
    'artifact.source.unsavedConfirm',
    'artifact.source.discard',
    'artifact.source.keepEditing',
    'artifact.source.editorLabel',
  ];
  for (const key of requiredKeys) {
    assert.ok(enArts[key], `Missing EN i18n key: ${key}`);
    assert.ok(zhArts[key], `Missing zh-Hans i18n key: ${key}`);
  }
});
