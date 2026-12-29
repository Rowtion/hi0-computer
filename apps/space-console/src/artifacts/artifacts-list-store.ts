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

export type ArtifactsListStatus = 'idle' | 'loading' | 'ready' | 'error';

interface ArtifactsListSnapshot {
  items: readonly ArtifactSummaryItem[];
  status: ArtifactsListStatus;
  error: string | null;
}

const EMPTY_ARTIFACTS: readonly ArtifactSummaryItem[] = [];
let storeSnapshot: ArtifactsListSnapshot = {
  items: EMPTY_ARTIFACTS,
  status: 'idle',
  error: null,
};
let archivedSnapshot: readonly ArtifactSummaryItem[] = EMPTY_ARTIFACTS;
let hasFetched = false;
let hasLoadedOnce = false;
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
  return storeSnapshot.items;
}

function getArtifactsListStateSnapshot(): ArtifactsListSnapshot {
  return storeSnapshot;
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

async function refreshArtifactsList(forceLoading = false): Promise<readonly ArtifactSummaryItem[]> {
  if (inflightRefresh) return inflightRefresh;
  if (forceLoading || !hasLoadedOnce || storeSnapshot.status === 'error') {
    storeSnapshot = {
      items: storeSnapshot.items,
      status: 'loading',
      error: null,
    };
    emit();
  }
  inflightRefresh = (async () => {
    try {
      const res = await hubFetch('/api/artifacts');
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        artifacts?: ArtifactSummaryItem[];
      } | null;
      if (res.ok && body?.ok && Array.isArray(body.artifacts)) {
        hasFetched = true;
        hasLoadedOnce = true;
        storeSnapshot = {
          items: body.artifacts,
          status: 'ready',
          error: null,
        };
        emit();
      } else {
        const msg =
          typeof body?.error === 'string' && body.error.trim().length > 0
            ? body.error.trim()
            : `HTTP ${res.status}`;
        if (forceLoading || !hasLoadedOnce) {
          storeSnapshot = {
            items: storeSnapshot.items,
            status: 'error',
            error: msg,
          };
          emit();
        }
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : 'Network error';
      if (forceLoading || !hasLoadedOnce) {
        storeSnapshot = {
          items: storeSnapshot.items,
          status: 'error',
          error: msg,
        };
        emit();
      }
    } finally {
      inflightRefresh = null;
    }
    return storeSnapshot.items;
  })();
  return inflightRefresh;
}

function retryArtifactsList(): Promise<readonly ArtifactSummaryItem[]> {
  hasFetched = true;
  return refreshArtifactsList(true);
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
  const prevStore = storeSnapshot;
  const prevArchived = archivedSnapshot;

  const activeIdx = storeSnapshot.items.findIndex((a) => a.id === id);
  const archivedIdx = archivedSnapshot.findIndex((a) => a.id === id);
  if (activeIdx < 0 && archivedIdx < 0) {
    return () => {};
  }

  let nextActive = storeSnapshot.items.slice();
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

  storeSnapshot = { ...storeSnapshot, items: nextActive };
  archivedSnapshot = nextArchived;
  emit();

  return () => {
    storeSnapshot = prevStore;
    archivedSnapshot = prevArchived;
    emit();
  };
}

export function patchArtifactPinnedLocally(id: string, pinned: boolean): void {
  patchArtifactMetaLocally(id, { pinned });
}

export function patchArtifactArchivedLocally(id: string, archived: boolean): void {
  const idx = storeSnapshot.items.findIndex((a) => a.id === id);
  if (idx >= 0) {
    const current = storeSnapshot.items[idx]!;
    if (Boolean(current.archived) !== archived) {
      const updated = { ...current, archived };
      const next = storeSnapshot.items.slice();
      next[idx] = updated;
      storeSnapshot = { ...storeSnapshot, items: next };
      if (archived) {
        const archivedIdx = archivedSnapshot.findIndex((a) => a.id === id);
        if (archivedIdx >= 0) {
          const nextArch = archivedSnapshot.slice();
          nextArch[archivedIdx] = updated;
          archivedSnapshot = nextArch;
        } else {
          archivedSnapshot = [updated, ...archivedSnapshot];
        }
      } else if (archivedSnapshot.some((a) => a.id === id)) {
        archivedSnapshot = archivedSnapshot.filter((a) => a.id !== id);
      }
      emit();
    }
    return;
  }
  patchArtifactMetaLocally(id, { archived });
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
    const idx = storeSnapshot.items.findIndex((a) => a.id === item.id);
    if (idx >= 0) {
      const next = storeSnapshot.items.slice();
      next[idx] = item;
      storeSnapshot = { ...storeSnapshot, items: next };
    } else {
      storeSnapshot = { ...storeSnapshot, items: [item, ...storeSnapshot.items] };
    }
  }
  emit();
}

export function removeArtifactLocally(id: string): void {
  const inActive = storeSnapshot.items.some((a) => a.id === id);
  const inArchived = archivedSnapshot.some((a) => a.id === id);
  if (!inActive && !inArchived) return;
  if (inActive) {
    storeSnapshot = {
      ...storeSnapshot,
      items: storeSnapshot.items.filter((a) => a.id !== id),
    };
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

export function useArtifactsListState(): {
  items: readonly ArtifactSummaryItem[];
  status: ArtifactsListStatus;
  error: string | null;
  retry: () => Promise<readonly ArtifactSummaryItem[]>;
} {
  const state = useSyncExternalStore(
    subscribeArtifacts,
    getArtifactsListStateSnapshot,
    getArtifactsListStateSnapshot,
  );
  return {
    items: state.items,
    status: state.status,
    error: state.error,
    retry: retryArtifactsList,
  };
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
  storeSnapshot = {
    items: EMPTY_ARTIFACTS,
    status: 'idle',
    error: null,
  };
  archivedSnapshot = EMPTY_ARTIFACTS;
  hasFetched = false;
  hasLoadedOnce = false;
  hasFetchedArchived = false;
  archivedLoading = false;
  inflightRefresh = null;
  inflightArchivedRefresh = null;
  emit();
}
