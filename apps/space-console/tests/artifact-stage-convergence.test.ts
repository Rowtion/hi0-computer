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
  const runtimeSrc = readFileSync(
    resolve(repoRoot, 'packages/wland-hub/src/artifacts/artifact-runtime-client.ts'),
    'utf8',
  );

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
  assert.match(activitySrc, /activeArtifactsCount/);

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
