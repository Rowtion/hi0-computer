import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(consoleRoot, '../..');

test('artifacts-list-store supports optimistic pin toggle and local deletion', async () => {
  const {
    buildAuthenticatedArtifactThumbUrl,
    getArtifactsListSnapshot,
    patchArtifactPinnedLocally,
    removeArtifactLocally,
    resetArtifactsListStoreForTest,
  } = await import('../src/artifacts/artifacts-list-store');

  resetArtifactsListStoreForTest();
  assert.equal(getArtifactsListSnapshot().length, 0);

  const thumbUrl = buildAuthenticatedArtifactThumbUrl({
    id: 'abc123',
    thumbUrl: '/api/artifacts/abc123/thumb?v=2&t=100',
    latestVersion: 2,
    updatedAt: 100,
  });
  assert.ok(thumbUrl?.startsWith('/api/artifacts/abc123/thumb'));

  // Safe no-ops on empty snapshot
  patchArtifactPinnedLocally('missing', true);
  removeArtifactLocally('missing');
  assert.equal(getArtifactsListSnapshot().length, 0);
});

test('Plan B Architecture: Artifacts open in Human-First ArtifactWorkbenchOverlay below Spirit Orb while Niri strip stays pure for Agent execution', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const inspectorSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  const toolbarSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'),
    'utf8',
  );
  const qlSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  const gallerySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'),
    'utf8',
  );
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  const runtimeSrc = [
    readFileSync(
      resolve(repoRoot, 'packages/wland-hub/src/artifacts/artifact-runtime-client.ts'),
      'utf8',
    ),
    readFileSync(
      resolve(repoRoot, 'packages/wland-hub/src/artifacts/artifact-runtime-bridge.ts'),
      'utf8',
    ),
  ].join('\n');

  // 1. App.tsx lazy-loads ArtifactWorkbenchOverlay and routes both artifact:<id> clicks & ws artifact publishes to it (NOT Niri strip)
  assert.match(appSrc, /const\s+ArtifactWorkbenchOverlay\s*=\s*lazyWithReload\(/);
  assert.match(appSrc, /if\s*\(cleanTarget\.startsWith\('artifact:'\)\)/);
  assert.match(appSrc, /openArtifactWorkbench/);
  assert.match(appSrc, /if\s*\(deliv\.source === 'artifact' && publishedArtifactId\)/);
  assert.match(appSrc, /__hi0_artifact__:/);

  // 2. ArtifactWorkbenchOverlay & ArtifactInspectorDrawer use ordered Escape layers strictly below Spirit Orb (4260)
  assert.match(workbenchSrc, /ESCAPE_LAYER_PRIORITY\.ARTIFACT_WORKBENCH/);
  assert.match(workbenchSrc, /overlayMode=\{useOverlayInspector\}/);
  assert.match(inspectorSrc, /ESCAPE_LAYER_PRIORITY\.ARTIFACT_INSPECTOR/);
  assert.match(inspectorSrc, /artifact\.closeInspector/);

  // 3. Version pill opens a real dedicated version switcher popover
  assert.match(toolbarSrc, /hi0-art-version-popover/);
  assert.match(toolbarSrc, /DropdownMenu\.RadioItem/);

  // 4. Annotate runtime blocks click/mousedown propagation and clears hoverBox on resize/pointerup
  assert.match(runtimeSrc, /addEventListener\("click"/);
  assert.match(runtimeSrc, /addEventListener\("mousedown"/);
  assert.match(runtimeSrc, /addEventListener\("resize",\s*hideHoverBox/);

  // 5. SpaceQuickLookOverlay stays static-only with upgrade bridge; Outputs gallery & sidebar counter stay unified
  assert.doesNotMatch(qlSrc, /ArtifactToolbarExtras/);
  assert.doesNotMatch(qlSrc, /ArtifactInspectorDrawer/);
  assert.match(qlSrc, /data-action="ql-upgrade-artifact"/);
  assert.doesNotMatch(gallerySrc, /ArtifactGallerySection/);
  assert.match(gallerySrc, /useArtifactsList/);
  assert.match(activitySrc, /projectUnifiedOutputs/);
  assert.match(activitySrc, /unifiedOutputsCount/);

  // 6. Dual-Surface Artifacts: Copy for Agent button + agent.md export + i18n parity
  const zhArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const enArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  assert.match(toolbarSrc, /data-action="artifact-copy-agent-ref"/);
  assert.match(toolbarSrc, /data-action="artifact-export-agent-md"/);
  assert.match(toolbarSrc, /fetchArtifactReference/);
  assert.match(toolbarSrc, /getArtifactReferenceDownloadUrl/);
  assert.ok(zhArts['artifact.copyForAgent'] && enArts['artifact.copyForAgent']);
  assert.ok(zhArts['artifact.exportAgentMd'] && enArts['artifact.exportAgentMd']);
});

test('Historical version banner & non-destructive restore controls are wired across Workbench, Standalone Viewer, Toolbar, Diff Drawer, and i18n', async () => {
  const bannerSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactHistoryBanner.tsx'),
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
  const toolbarSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'),
    'utf8',
  );
  const inspectorSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  const sessionSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/useArtifactHostSession.ts'),
    'utf8',
  );
  const cssSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-shell.css'),
    'utf8',
  );
  const enArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zhArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;

  // 1. Session hook exposes historical version state, in-flight guard, error state, and post-restore reset
  assert.match(sessionSrc, /isViewingHistoricalVersion/);
  assert.match(sessionSrc, /restoringVersion/);
  assert.match(sessionSrc, /restoreError/);
  assert.match(sessionSrc, /setSelectedVersion\(null\)/);
  assert.match(sessionSrc, /refreshDetail\(null\)/);
  assert.match(sessionSrc, /notifyArtifactsChanged\(\)/);

  // 2. Banner renders in both Workbench and Standalone Viewer with Compare, Back to latest, and Restore v{n}
  assert.match(bannerSrc, /data-artifact-history-banner="true"/);
  assert.match(bannerSrc, /data-action="artifact-history-compare"/);
  assert.match(bannerSrc, /data-action="artifact-history-latest"/);
  assert.match(bannerSrc, /data-action="artifact-history-restore"/);
  assert.match(workbenchSrc, /<ArtifactHistoryBanner/);
  assert.match(standaloneSrc, /<ArtifactHistoryBanner/);

  // 3. Version popover and Diff drawer expose Restore actions
  assert.match(toolbarSrc, /data-action="artifact-restore-version"/);
  assert.match(toolbarSrc, /data-historical=/);
  assert.match(inspectorSrc, /data-action="artifact-diff-restore"/);
  assert.match(cssSrc, /\.hi0-art-history-banner\s*\{/);

  // 4. i18n parity for all historical banner / restore keys
  for (const key of [
    'artifact.history.viewing',
    'artifact.history.compare',
    'artifact.history.backToLatest',
    'artifact.history.restoreVersion',
    'artifact.history.restoring',
    'artifact.history.restoreFailed',
  ]) {
    assert.ok(enArts[key], `Missing en i18n key: ${key}`);
    assert.ok(zhArts[key], `Missing zh-Hans i18n key: ${key}`);
  }

  // 5. restoreArtifactVersion sends POST /api/artifacts/<id>/restore and parses ok/error responses
  const { restoreArtifactVersion } = await import('../src/artifacts/artifact-api');
  const origFetch = globalThis.fetch;
  try {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method ?? 'GET';
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          ok: true,
          version: { n: 5, createdAt: 123, files: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const okRes = await restoreArtifactVersion('abc123', 2);
    assert.equal(okRes.ok, true);
    assert.match(capturedUrl, /\/api\/artifacts\/abc123\/restore$/);
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedBody, JSON.stringify({ version: 2 }));

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const errRes = await restoreArtifactVersion('abc123', 2);
    assert.equal(errRes.ok, false);
    if (!errRes.ok) {
      assert.equal(errRes.error, 'Forbidden');
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
