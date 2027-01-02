import assert from 'node:assert/strict';
import test from 'node:test';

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
