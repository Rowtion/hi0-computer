import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);
import {
  deleteArtifactById,
  deleteArtifactComment,
  deleteArtifactDbDoc,
  fetchArtifactComments,
  fetchArtifactDbDocs,
  fetchArtifactDiff,
  fetchArtifactSources,
  getArtifactDetail,
  toggleArtifactLanShare,
  updateArtifactComment,
} from '../src/artifacts/artifact-api';
import {
  getArtifactsListSnapshot,
  resetArtifactsListStoreForTest,
  useArtifactsList,
  useArtifactsListState,
} from '../src/artifacts/artifacts-list-store';
import { loadI18nNamespace, setLocale } from '../src/i18n';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, '../src');

function withMockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = prevFetch;
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('artifact-api read helpers return typed ok/not_found/server/network results without throwing', async () => {
  await withMockFetch(async () => jsonResponse({ ok: false, error: 'Not found' }, 404), async () => {
    const res = await getArtifactDetail('missing-id');
    assert.deepEqual(res, {
      ok: false,
      kind: 'not_found',
      status: 404,
      error: 'Not found',
    });
  });

  await withMockFetch(
    async () => jsonResponse({ ok: false, error: 'Database unavailable' }, 503),
    async () => {
      const detail = await getArtifactDetail('art-1');
      assert.deepEqual(detail, {
        ok: false,
        kind: 'server',
        status: 503,
        error: 'Database unavailable',
      });

      const sources = await fetchArtifactSources('art-1', 2);
      assert.equal(sources.ok, false);
      if (!sources.ok) {
        assert.equal(sources.kind, 'server');
        assert.equal(sources.status, 503);
        assert.equal(sources.error, 'Database unavailable');
      }

      const diff = await fetchArtifactDiff('art-1', 1, 2);
      assert.equal(diff.ok, false);
      if (!diff.ok) {
        assert.equal(diff.kind, 'server');
        assert.equal(diff.status, 503);
      }

      const comments = await fetchArtifactComments('art-1');
      assert.equal(comments.ok, false);
      if (!comments.ok) {
        assert.equal(comments.kind, 'server');
        assert.equal(comments.status, 503);
      }

      const dbDocs = await fetchArtifactDbDocs('art-1');
      assert.equal(dbDocs.ok, false);
      if (!dbDocs.ok) {
        assert.equal(dbDocs.kind, 'server');
        assert.equal(dbDocs.status, 503);
      }
    },
  );

  await withMockFetch(
    async () => {
      throw new TypeError('Failed to fetch');
    },
    async () => {
      const res = await getArtifactDetail('art-1');
      assert.deepEqual(res, {
        ok: false,
        kind: 'network',
        status: null,
        error: 'Failed to fetch',
      });
    },
  );

  await withMockFetch(
    async () =>
      jsonResponse({
        ok: true,
        artifact: {
          id: 'art-1',
          title: 'Budget Planner',
          createdAt: 1,
          updatedAt: 2,
          versions: [{ n: 1, createdAt: 1, files: ['index.html'] }],
        },
        version: { n: 1, createdAt: 1, files: ['index.html'] },
        previewUrl: 'http://127.0.0.1:4100/a/art-1/',
        dbStats: { docs: 0, bytes: 0 },
        assets: { files: [], usage: { files: 0, bytes: 0 } },
        lan: { shared: false, primaryUrl: null },
      }),
    async () => {
      const res = await getArtifactDetail('art-1');
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data.artifact.title, 'Budget Planner');
        assert.equal(res.data.previewUrl, 'http://127.0.0.1:4100/a/art-1/');
      }
    },
  );
});

test('artifact-api mutation helpers return typed error results on failure without throwing', async () => {
  await withMockFetch(
    async () => jsonResponse({ ok: false, error: 'Write rejected' }, 500),
    async () => {
      const delArt = await deleteArtifactById('art-1');
      assert.deepEqual(delArt, {
        ok: false,
        kind: 'server',
        status: 500,
        error: 'Write rejected',
      });

      const updComment = await updateArtifactComment('art-1', 'th-1', { resolved: true });
      assert.deepEqual(updComment, {
        ok: false,
        kind: 'server',
        status: 500,
        error: 'Write rejected',
      });

      const delComment = await deleteArtifactComment('art-1', 'th-1');
      assert.deepEqual(delComment, {
        ok: false,
        kind: 'server',
        status: 500,
        error: 'Write rejected',
      });

      const delDb = await deleteArtifactDbDoc('art-1', 'settings/main');
      assert.deepEqual(delDb, {
        ok: false,
        kind: 'server',
        status: 500,
        error: 'Write rejected',
      });

      const lan = await toggleArtifactLanShare('art-1', true);
      assert.deepEqual(lan, {
        ok: false,
        kind: 'server',
        status: 500,
        error: 'Write rejected',
      });
    },
  );

  await withMockFetch(
    async () => {
      throw new Error('Offline');
    },
    async () => {
      const delArt = await deleteArtifactById('art-1');
      assert.deepEqual(delArt, {
        ok: false,
        kind: 'network',
        status: null,
        error: 'Offline',
      });

      const lan = await toggleArtifactLanShare('art-1', true);
      assert.deepEqual(lan, {
        ok: false,
        kind: 'network',
        status: null,
        error: 'Offline',
      });
    },
  );
});

test('artifacts-list-store preserves useArtifactsList shape and exposes loading/error/retry via useArtifactsListState', async () => {
  resetArtifactsListStoreForTest();
  assert.equal(typeof useArtifactsList, 'function');
  assert.equal(typeof useArtifactsListState, 'function');
  assert.deepEqual(getArtifactsListSnapshot(), []);

  const captured: { state: ReturnType<typeof useArtifactsListState> | null } = { state: null };
  function Probe() {
    captured.state = useArtifactsListState();
    return null;
  }

  renderToStaticMarkup(React.createElement(Probe));
  assert.ok(captured.state);
  assert.equal(captured.state.status, 'idle');
  assert.equal(captured.state.error, null);
  assert.deepEqual(captured.state.items, []);

  // Retry against a failing endpoint transitions store to error
  await withMockFetch(
    async () => jsonResponse({ ok: false, error: 'Hub offline' }, 503),
    async () => {
      await captured.state!.retry();
    },
  );

  renderToStaticMarkup(React.createElement(Probe));
  assert.equal(captured.state!.status, 'error');
  assert.equal(captured.state!.error, 'Hub offline');
  assert.deepEqual(getArtifactsListSnapshot(), []);

  // Retry against a healthy endpoint recovers to ready with items
  await withMockFetch(
    async () =>
      jsonResponse({
        ok: true,
        artifacts: [
          {
            id: 'art-1',
            title: 'Budget Planner',
            createdAt: 1,
            updatedAt: 2,
            latestVersion: 2,
            capabilities: ['html'],
            previewUrl: '/a/art-1/',
          },
        ],
      }),
    async () => {
      await captured.state!.retry();
    },
  );

  renderToStaticMarkup(React.createElement(Probe));
  assert.equal(captured.state!.status, 'ready');
  assert.equal(captured.state!.error, null);
  assert.equal(captured.state!.items.length, 1);
  assert.equal(getArtifactsListSnapshot().length, 1);
  resetArtifactsListStoreForTest();
});

test('ArtifactsLibraryWindow renders distinct loading and error states with Retry and uses useKeyedCopyFeedback', async () => {
  await setLocale('en', { persist: false });
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');

  const loadingHtml = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts: [],
      status: 'loading',
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );
  assert.match(loadingHtml, /data-library-state="loading"/);
  assert.match(loadingHtml, /Loading artifacts/);
  assert.doesNotMatch(loadingHtml, /No artifacts yet/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts: [],
      status: 'error',
      error: 'Server timed out',
      onRetry: () => undefined,
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );
  assert.match(errorHtml, /data-library-state="error"/);
  assert.match(errorHtml, /Could not load artifacts/);
  assert.match(errorHtml, /Server timed out/);
  assert.match(errorHtml, /Try again/);

  const libSrc = readFileSync(join(SRC_DIR, 'artifacts/ArtifactsLibraryWindow.tsx'), 'utf8');
  assert.match(libSrc, /useKeyedCopyFeedback/);
  assert.doesNotMatch(libSrc, /copyTextToClipboard\(/);
});

test('StandaloneArtifactViewer, ArtifactWorkbenchOverlay, ArtifactInspectorDrawer, and ArtifactLanShareDialog wire inline recovery states and i18n parity', async () => {
  await Promise.all([
    loadI18nNamespace('artifacts', 'en'),
    loadI18nNamespace('artifacts', 'zh-Hans'),
  ]);

  const enArtifacts = JSON.parse(
    readFileSync(join(SRC_DIR, 'i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zhArtifacts = JSON.parse(
    readFileSync(join(SRC_DIR, 'i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  assert.deepEqual(Object.keys(enArtifacts).sort(), Object.keys(zhArtifacts).sort());

  const viewerSrc = readFileSync(join(SRC_DIR, 'artifacts/StandaloneArtifactViewer.tsx'), 'utf8');
  assert.match(viewerSrc, /session\.detailStatus === 'not_found'/);
  assert.match(viewerSrc, /session\.detailStatus === 'error'/);
  assert.match(viewerSrc, /session\.refreshDetail\(\)/);

  const workbenchSrc = readFileSync(join(SRC_DIR, 'artifacts/ArtifactWorkbenchOverlay.tsx'), 'utf8');
  assert.match(workbenchSrc, /session\.detailStatus === 'not_found'/);
  assert.match(workbenchSrc, /session\.detailStatus === 'error'/);
  assert.match(workbenchSrc, /setDeleteError/);
  assert.match(workbenchSrc, /notifyWarning/);

  const drawerSrc = readFileSync(join(SRC_DIR, 'artifacts/ArtifactInspectorDrawer.tsx'), 'utf8');
  assert.match(drawerSrc, /sourceStatus === 'error'/);
  assert.match(drawerSrc, /diffStatus === 'error'/);
  assert.match(drawerSrc, /commentsStatus === 'error'/);
  assert.match(drawerSrc, /dbStatus === 'error'/);
  assert.match(drawerSrc, /handleToggleResolveComment/);
  assert.match(drawerSrc, /handleDeleteComment/);
  assert.match(drawerSrc, /handleClearDb/);
  assert.match(drawerSrc, /handleDeleteDbDoc/);

  const shareSrc = readFileSync(join(SRC_DIR, 'artifacts/ArtifactLanShareDialog.tsx'), 'utf8');
  const alertMatches = shareSrc.match(/<Alert tone="danger"/g) ?? [];
  assert.equal(alertMatches.length, 2, 'Error Alert must be rendered in both LAN and Public Link panels');
  assert.match(shareSrc, /setErrorMsg\(res\.error \|\| t\('artifact\.shareLanFailed'\)\)/);
});
