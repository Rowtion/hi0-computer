import { useSyncExternalStore } from 'react';
import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';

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
let hasFetched = false;
let hasLoadedOnce = false;
let inflightRefresh: Promise<readonly ArtifactSummaryItem[]> | null = null;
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

export function notifyArtifactsChanged(): void {
  void refreshArtifactsList();
}

export function patchArtifactPinnedLocally(id: string, pinned: boolean): void {
  const idx = storeSnapshot.items.findIndex((a) => a.id === id);
  if (idx < 0) return;
  const next = storeSnapshot.items.slice();
  next[idx] = { ...next[idx]!, pinned };
  storeSnapshot = { ...storeSnapshot, items: next };
  emit();
}

export function patchArtifactArchivedLocally(id: string, archived: boolean): void {
  const idx = storeSnapshot.items.findIndex((a) => a.id === id);
  if (idx < 0) return;
  if (Boolean(storeSnapshot.items[idx]!.archived) === archived) return;
  const next = storeSnapshot.items.slice();
  next[idx] = { ...next[idx]!, archived };
  storeSnapshot = { ...storeSnapshot, items: next };
  emit();
}

export function removeArtifactLocally(id: string): void {
  if (!storeSnapshot.items.some((a) => a.id === id)) return;
  storeSnapshot = {
    ...storeSnapshot,
    items: storeSnapshot.items.filter((a) => a.id !== id),
  };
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

export function resetArtifactsListStoreForTest(): void {
  storeSnapshot = {
    items: EMPTY_ARTIFACTS,
    status: 'idle',
    error: null,
  };
  hasFetched = false;
  hasLoadedOnce = false;
  inflightRefresh = null;
  emit();
}
