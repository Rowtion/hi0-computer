import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ArtifactSummaryItem } from '../src/artifacts/artifacts-list-store';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

test('ArtifactsLibraryWindow and ArtifactWorkbenchOverlay wire menus, folders, inline rename, and delete dialogs safely', () => {
  const libSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const toolbarSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'),
    'utf8',
  );
  const apiSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-api.ts'),
    'utf8',
  );

  // 1. Library exposes Archived tab, folder filter pills, DropdownMenu, inline rename, and dialogs
  assert.match(libSrc, /useArchivedArtifactsList/);
  assert.match(libSrc, /artifactsLibrary\.filterArchived/);
  assert.match(libSrc, /hi0-artlib-folders/);
  assert.match(libSrc, /hi0-artlib-folder-pill/);
  assert.match(libSrc, /DropdownMenu\.Root/);
  assert.match(libSrc, /data-action="artifact-menu-rename"/);
  assert.match(libSrc, /data-action="artifact-menu-move-folder"/);
  assert.match(libSrc, /data-action="artifact-menu-duplicate"/);
  assert.match(libSrc, /artifact-menu-archive/);
  assert.match(libSrc, /artifact-menu-unarchive/);
  assert.match(libSrc, /data-action="artifact-menu-delete"/);
  assert.match(libSrc, /<ArtifactMoveFolderDialog/);
  assert.match(libSrc, /<ArtifactDeleteConfirmDialog/);
  // No raw hubFetch DELETE in ArtifactsLibraryWindow
  assert.doesNotMatch(libSrc, /method:\s*['"]DELETE['"]/);

  // 2. Workbench wires inline title editing, duplicate, archive, and delete confirmation dialog
  assert.match(workbenchSrc, /data-action="artifact-workbench-rename"/);
  assert.match(workbenchSrc, /duplicateArtifactById/);
  assert.match(workbenchSrc, /onDuplicate=\{/);
  assert.match(workbenchSrc, /onToggleArchive=\{/);
  assert.match(workbenchSrc, /<ArtifactDeleteConfirmDialog/);
  assert.match(toolbarSrc, /data-action="artifact-duplicate"/);
  assert.match(toolbarSrc, /artifact-archive/);
  assert.match(apiSrc, /export async function duplicateArtifactById/);

  // 3. EN and zh-Hans i18n parity for all new artifact & library keys
  const enArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zhArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const enDesk = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDesk = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;

  for (const key of [
    'artifact.gallery.duplicate',
    'artifact.gallery.deleteConfirm',
    'artifact.gallery.rename',
    'artifact.gallery.moveToFolder',
    'artifact.gallery.archive',
    'artifact.gallery.unarchive',
    'artifact.gallery.delete',
    'artifact.gallery.deleteDialogDesc',
    'artifact.gallery.deleteShareWarning',
    'artifact.gallery.deleteConfirmAction',
    'artifact.gallery.folderDialogTitle',
    'artifact.gallery.folderClear',
    'artifact.gallery.folderSave',
  ]) {
    assert.ok(enArts[key], `Missing EN artifacts key: ${key}`);
    assert.ok(zhArts[key], `Missing zh-Hans artifacts key: ${key}`);
  }

  for (const key of [
    'artifactsLibrary.filterArchived',
    'artifactsLibrary.allFolders',
    'artifactsLibrary.uncategorized',
    'artifactsLibrary.moreOptionsAria',
    'artifactsLibrary.emptyArchived',
    'artifactsLibrary.loadingArchived',
  ]) {
    assert.ok(enDesk[key], `Missing EN desktop key: ${key}`);
    assert.ok(zhDesk[key], `Missing zh-Hans desktop key: ${key}`);
  }
});
