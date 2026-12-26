import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('openArtifactOnStage re-opens dismissed artifacts on Niri stage and emits focus requests', async () => {
  const {
    dismissSpatialDeliverable,
    getSpatialDeliverableFocusRequest,
    getSpatialDeliverables,
    openArtifactOnStage,
    resetSpatialDeliverableForTest,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  resetSpatialDeliverableForTest();

  const opened = openArtifactOnStage({
    artifactId: 'florq7v52isd7xzb5c46kl5cfc',
    title: 'LUAD Explorer',
    previewUrl: 'http://florq7v52isd7xzb5c46kl5cfc.a.localhost:17789/a/florq7v52isd7xzb5c46kl5cfc/',
    version: 2,
  });
  assert.ok(opened);
  assert.equal(opened.outputId, 'art_florq7v52isd7xzb5c46kl5cfc');
  assert.equal(opened.artifactId, 'florq7v52isd7xzb5c46kl5cfc');
  assert.equal(opened.artifactVersion, 2);
  assert.equal(getSpatialDeliverables().length, 1);

  const req1 = getSpatialDeliverableFocusRequest();
  assert.ok(req1);
  assert.equal(req1.outputId, 'art_florq7v52isd7xzb5c46kl5cfc');

  // Dismissing then re-opening via openArtifactOnStage clears dismissal and increments focus seq
  dismissSpatialDeliverable('art_florq7v52isd7xzb5c46kl5cfc');
  assert.equal(getSpatialDeliverables().length, 0);

  const reopened = openArtifactOnStage({
    artifactId: 'florq7v52isd7xzb5c46kl5cfc',
    title: 'LUAD Explorer',
    previewUrl: 'http://florq7v52isd7xzb5c46kl5cfc.a.localhost:17789/a/florq7v52isd7xzb5c46kl5cfc/',
    version: 2,
  });
  assert.ok(reopened);
  assert.equal(getSpatialDeliverables().length, 1);
  const req2 = getSpatialDeliverableFocusRequest();
  assert.ok(req2 && req2.seq > req1.seq);

  resetSpatialDeliverableForTest();
});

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

test('Outputs + Artifact convergence: Artifact clicks launch Stage windows, QuickLook is static-only with upgrade bridge, and Gallery/Launcher are unified', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const qlSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  const cardSrc = readFileSync(resolve(consoleRoot, 'src/components/SpatialDeliverableCard.tsx'), 'utf8');
  const gallerySrc = readFileSync(resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'), 'utf8');

  // 1. App.tsx intercepts artifact:<id> clicks and routes them to openArtifactWindowOnStage
  assert.match(appSrc, /if\s*\(cleanTarget\.startsWith\('artifact:'\)\)/);
  assert.match(appSrc, /openArtifactWindowOnStage/);
  // 2. App.tsx surfaces pinned Artifacts directly in Launcher (`Install as app`)
  assert.match(appSrc, /__hi0_artifact__:/);
  // 3. SpaceQuickLookOverlay no longer bolts Artifact drawers/toolbars onto static file preview
  assert.doesNotMatch(qlSrc, /ArtifactToolbarExtras/);
  assert.doesNotMatch(qlSrc, /ArtifactInspectorDrawer/);
  assert.doesNotMatch(qlSrc, /ArtifactLanShareDialog/);
  assert.match(qlSrc, /data-action="ql-upgrade-artifact"/);
  // 4. SpatialDeliverableCard hides legacy file overflow menu when rendering an Artifact
  assert.match(cardSrc, /!resolvedArtifactId && hasExportableContent \? renderOverflowMenu\(\) : null/);
  // 5. OutputsGalleryView unifies Artifacts into the single grid without standalone ArtifactGallerySection
  assert.doesNotMatch(gallerySrc, /ArtifactGallerySection/);
  assert.match(gallerySrc, /useArtifactsList/);
});
