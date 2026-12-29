import { useEffect, useSyncExternalStore } from 'react';
import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';
import type { ArtifactMetaPatch } from './artifact-api';

export interface ArtifactSummaryItem {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  folder?: string;
  sessionId?: string;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
  latestVersion: number;
  capabilities: string[];
  previewUrl: string | null;
  hasThumbnail?: boolean;
  thumbUrl?: string | null;
  lanShared?: boolean;
  publicShared?: boolean;
  publicUrl?: string | null;
  publicShare?: { url: string; slug: string } | null;
}

const EMPTY_ARTIFACTS: readonly ArtifactSummaryItem[] = [];
let snapshot: readonly ArtifactSummaryItem[] = EMPTY_ARTIFACTS;
let archivedSnapshot: readonly ArtifactSummaryItem[] = EMPTY_ARTIFACTS;
let hasFetched = false;
let hasFetchedArchived = false;
let archivedLoading = false;
let inflightRefresh: Promise<readonly ArtifactSummaryItem[]> | null = null;
let inflightArchivedRefresh: Promise<readonly ArtifactSummaryItem[]> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getArtifactsListSnapshot(): readonly ArtifactSummaryItem[] {
  return snapshot;
}

export function getArchivedArtifactsListSnapshot(): readonly ArtifactSummaryItem[] {
  return archivedSnapshot;
}

function getArchivedLoadingSnapshot(): boolean {
  return archivedLoading;
}

export function buildAuthenticatedArtifactThumbUrl(
  item: Pick<ArtifactSummaryItem, 'id' | 'thumbUrl' | 'latestVersion' | 'updatedAt'>,
): string | null {
  if (!item.thumbUrl) return null;
  return appendViewerTokenToUrl(item.thumbUrl);
}

async function refreshArtifactsList(): Promise<readonly ArtifactSummaryItem[]> {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    try {
      const res = await hubFetch('/api/artifacts');
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        artifacts?: ArtifactSummaryItem[];
      } | null;
      if (res.ok && body?.ok && Array.isArray(body.artifacts)) {
        snapshot = body.artifacts;
        hasFetched = true;
        emit();
      }
    } catch {
      // Keep last known snapshot on transient network error
    } finally {
      inflightRefresh = null;
    }
    return snapshot;
  })();
  return inflightRefresh;
}

async function refreshArchivedArtifactsList(): Promise<readonly ArtifactSummaryItem[]> {
  if (inflightArchivedRefresh) return inflightArchivedRefresh;
  archivedLoading = true;
  emit();
  inflightArchivedRefresh = (async () => {
    try {
      const res = await hubFetch('/api/artifacts?scope=archived');
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        artifacts?: ArtifactSummaryItem[];
      } | null;
      if (res.ok && body?.ok && Array.isArray(body.artifacts)) {
        archivedSnapshot = body.artifacts;
        hasFetchedArchived = true;
        emit();
      }
    } catch {
      // Keep last known snapshot on transient network error
    } finally {
      archivedLoading = false;
      inflightArchivedRefresh = null;
      emit();
    }
    return archivedSnapshot;
  })();
  return inflightArchivedRefresh;
}

export function notifyArtifactsChanged(): void {
  void refreshArtifactsList();
  if (hasFetchedArchived) {
    void refreshArchivedArtifactsList();
  }
}

function applyMetaPatch(item: ArtifactSummaryItem, patch: ArtifactMetaPatch): ArtifactSummaryItem {
  const next: ArtifactSummaryItem = { ...item };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.icon !== undefined) next.icon = patch.icon;
  if (patch.folder === null) {
    delete next.folder;
  } else if (patch.folder !== undefined) {
    const trimmed = patch.folder.trim();
    if (trimmed) {
      next.folder = trimmed;
    } else {
      delete next.folder;
    }
  }
  if (patch.pinned !== undefined) next.pinned = patch.pinned;
  if (patch.archived !== undefined) next.archived = patch.archived;
  return next;
}

/**
 * Optimistically patches an artifact across the active and archived snapshots.
 * Returns a rollback closure that restores the exact previous snapshots on API failure.
 */
export function patchArtifactMetaLocally(
  id: string,
  patch: ArtifactMetaPatch,
): () => void {
  const prevActive = snapshot;
  const prevArchived = archivedSnapshot;

  const activeIdx = snapshot.findIndex((a) => a.id === id);
  const archivedIdx = archivedSnapshot.findIndex((a) => a.id === id);
  if (activeIdx < 0 && archivedIdx < 0) {
    return () => {};
  }

  let nextActive = snapshot.slice();
  let nextArchived = archivedSnapshot.slice();

  if (patch.archived === true) {
    const source = activeIdx >= 0 ? nextActive[activeIdx]! : nextArchived[archivedIdx]!;
    const updated = applyMetaPatch(source, patch);
    if (activeIdx >= 0) {
      nextActive.splice(activeIdx, 1);
    }
    const existingArchivedIdx = nextArchived.findIndex((a) => a.id === id);
    if (existingArchivedIdx >= 0) {
      nextArchived[existingArchivedIdx] = updated;
    } else {
      nextArchived = [updated, ...nextArchived];
    }
  } else if (patch.archived === false) {
    const source = archivedIdx >= 0 ? nextArchived[archivedIdx]! : nextActive[activeIdx]!;
    const updated = applyMetaPatch(source, patch);
    if (archivedIdx >= 0) {
      nextArchived.splice(archivedIdx, 1);
    }
    const existingActiveIdx = nextActive.findIndex((a) => a.id === id);
    if (existingActiveIdx >= 0) {
      nextActive[existingActiveIdx] = updated;
    } else {
      nextActive = [updated, ...nextActive];
    }
  } else {
    if (activeIdx >= 0) {
      nextActive[activeIdx] = applyMetaPatch(nextActive[activeIdx]!, patch);
    }
    if (archivedIdx >= 0) {
      nextArchived[archivedIdx] = applyMetaPatch(nextArchived[archivedIdx]!, patch);
    }
  }

  snapshot = nextActive;
  archivedSnapshot = nextArchived;
  emit();

  return () => {
    snapshot = prevActive;
    archivedSnapshot = prevArchived;
    emit();
  };
}

export function patchArtifactPinnedLocally(id: string, pinned: boolean): void {
  patchArtifactMetaLocally(id, { pinned });
}

export function upsertArtifactLocally(item: ArtifactSummaryItem): void {
  if (item.archived) {
    const idx = archivedSnapshot.findIndex((a) => a.id === item.id);
    if (idx >= 0) {
      const next = archivedSnapshot.slice();
      next[idx] = item;
      archivedSnapshot = next;
    } else {
      archivedSnapshot = [item, ...archivedSnapshot];
    }
  } else {
    const idx = snapshot.findIndex((a) => a.id === item.id);
    if (idx >= 0) {
      const next = snapshot.slice();
      next[idx] = item;
      snapshot = next;
    } else {
      snapshot = [item, ...snapshot];
    }
  }
  emit();
}

export function removeArtifactLocally(id: string): void {
  const inActive = snapshot.some((a) => a.id === id);
  const inArchived = archivedSnapshot.some((a) => a.id === id);
  if (!inActive && !inArchived) return;
  if (inActive) {
    snapshot = snapshot.filter((a) => a.id !== id);
  }
  if (inArchived) {
    archivedSnapshot = archivedSnapshot.filter((a) => a.id !== id);
  }
  emit();
}

function subscribeArtifacts(listener: () => void): () => void {
  listeners.add(listener);
  if (!hasFetched && typeof window !== 'undefined') {
    hasFetched = true;
    void refreshArtifactsList();
  }
  return () => {
    listeners.delete(listener);
  };
}

function subscribeArchivedStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useArtifactsList(): readonly ArtifactSummaryItem[] {
  return useSyncExternalStore(
    subscribeArtifacts,
    getArtifactsListSnapshot,
    getArtifactsListSnapshot,
  );
}

export function useArchivedArtifactsList(enabled: boolean): {
  artifacts: readonly ArtifactSummaryItem[];
  loading: boolean;
} {
  const artifacts = useSyncExternalStore(
    subscribeArchivedStore,
    getArchivedArtifactsListSnapshot,
    getArchivedArtifactsListSnapshot,
  );
  const loading = useSyncExternalStore(
    subscribeArchivedStore,
    getArchivedLoadingSnapshot,
    getArchivedLoadingSnapshot,
  );

  useEffect(() => {
    if (!enabled || hasFetchedArchived || typeof window === 'undefined') return;
    void refreshArchivedArtifactsList();
  }, [enabled]);

  return { artifacts, loading };
}

export function resetArtifactsListStoreForTest(): void {
  snapshot = EMPTY_ARTIFACTS;
  archivedSnapshot = EMPTY_ARTIFACTS;
  hasFetched = false;
  hasFetchedArchived = false;
  archivedLoading = false;
  inflightRefresh = null;
  inflightArchivedRefresh = null;
  emit();
}
