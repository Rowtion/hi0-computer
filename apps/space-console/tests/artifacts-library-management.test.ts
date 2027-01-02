import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArtifactSummaryItem } from '../src/artifacts/artifacts-list-store';

function makeArtifact(overrides: Partial<ArtifactSummaryItem> = {}): ArtifactSummaryItem {
  return {
    id: overrides.id ?? 'art-1',
    title: overrides.title ?? 'Quarterly Revenue Dashboard',
    description: overrides.description ?? 'Interactive dashboard',
    folder: overrides.folder,
    pinned: overrides.pinned ?? false,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_100_000,
    latestVersion: overrides.latestVersion ?? 1,
    capabilities: overrides.capabilities ?? ['db'],
    previewUrl: overrides.previewUrl ?? 'https://preview.local/a/art-1/',
    lanShared: overrides.lanShared ?? false,
    publicShare: overrides.publicShare ?? null,
  };
}

test('artifacts-list-store supports optimistic metadata patch, folder clear, archive/unarchive, and rollback', async () => {
  const {
    getArchivedArtifactsListSnapshot,
    getArtifactsListSnapshot,
    patchArtifactMetaLocally,
    removeArtifactLocally,
    resetArtifactsListStoreForTest,
    upsertArtifactLocally,
  } = await import('../src/artifacts/artifacts-list-store');

  resetArtifactsListStoreForTest();
  assert.equal(getArtifactsListSnapshot().length, 0);
  assert.equal(getArchivedArtifactsListSnapshot().length, 0);

  // Upsert active artifact
  upsertArtifactLocally(makeArtifact({ id: 'art-1', title: 'Initial Title', folder: 'Finance' }));
  assert.equal(getArtifactsListSnapshot().length, 1);
  assert.equal(getArtifactsListSnapshot()[0]?.title, 'Initial Title');
  assert.equal(getArtifactsListSnapshot()[0]?.folder, 'Finance');

  // Rename + rollback
  const rollbackRename = patchArtifactMetaLocally('art-1', { title: 'Renamed Title' });
  assert.equal(getArtifactsListSnapshot()[0]?.title, 'Renamed Title');
  rollbackRename();
  assert.equal(getArtifactsListSnapshot()[0]?.title, 'Initial Title');

  // Assign and clear folder (folder: null)
  patchArtifactMetaLocally('art-1', { folder: 'Client Demos' });
  assert.equal(getArtifactsListSnapshot()[0]?.folder, 'Client Demos');
  const rollbackClear = patchArtifactMetaLocally('art-1', { folder: null });
  assert.equal(getArtifactsListSnapshot()[0]?.folder, undefined);
  rollbackClear();
  assert.equal(getArtifactsListSnapshot()[0]?.folder, 'Client Demos');

  // Archive moves item from active snapshot to archived snapshot, rollback reverses cleanly
  const rollbackArchive = patchArtifactMetaLocally('art-1', { archived: true });
  assert.equal(getArtifactsListSnapshot().length, 0);
  assert.equal(getArchivedArtifactsListSnapshot().length, 1);
  assert.equal(getArchivedArtifactsListSnapshot()[0]?.archived, true);
  rollbackArchive();
  assert.equal(getArtifactsListSnapshot().length, 1);
  assert.equal(getArchivedArtifactsListSnapshot().length, 0);

  // Commit archive then unarchive
  patchArtifactMetaLocally('art-1', { archived: true });
  assert.equal(getArchivedArtifactsListSnapshot().length, 1);
  patchArtifactMetaLocally('art-1', { archived: false });
  assert.equal(getArtifactsListSnapshot().length, 1);
  assert.equal(getArtifactsListSnapshot()[0]?.archived, false);
  assert.equal(getArchivedArtifactsListSnapshot().length, 0);

  // Remove works across both active and archived caches
  patchArtifactMetaLocally('art-1', { archived: true });
  removeArtifactLocally('art-1');
  assert.equal(getArchivedArtifactsListSnapshot().length, 0);
  assert.equal(getArtifactsListSnapshot().length, 0);
});
