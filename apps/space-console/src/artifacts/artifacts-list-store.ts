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

const EMPTY_ARTIFACTS: readonly ArtifactSummaryItem[] = [];
let snapshot: readonly ArtifactSummaryItem[] = EMPTY_ARTIFACTS;
let hasFetched = false;
let inflightRefresh: Promise<readonly ArtifactSummaryItem[]> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getArtifactsListSnapshot(): readonly ArtifactSummaryItem[] {
  return snapshot;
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

export function notifyArtifactsChanged(): void {
  void refreshArtifactsList();
}

export function patchArtifactPinnedLocally(id: string, pinned: boolean): void {
  const idx = snapshot.findIndex((a) => a.id === id);
  if (idx < 0) return;
  const next = snapshot.slice();
  next[idx] = { ...next[idx]!, pinned };
  snapshot = next;
  emit();
}

export function patchArtifactArchivedLocally(id: string, archived: boolean): void {
  const idx = snapshot.findIndex((a) => a.id === id);
  if (idx < 0) return;
  if (Boolean(snapshot[idx]!.archived) === archived) return;
  const next = snapshot.slice();
  next[idx] = { ...next[idx]!, archived };
  snapshot = next;
  emit();
}

export function removeArtifactLocally(id: string): void {
  if (!snapshot.some((a) => a.id === id)) return;
  snapshot = snapshot.filter((a) => a.id !== id);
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

export function resetArtifactsListStoreForTest(): void {
  snapshot = EMPTY_ARTIFACTS;
  hasFetched = false;
  inflightRefresh = null;
  emit();
}
