import type { GuestAppInfo } from '../app-catalog';
import { appendViewerTokenToUrl } from '../lib/hub-auth';

export interface BrowserTabItem {
  id: string;
  appId: string;
  targetId?: string | null;
  title: string;
  url: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  snapshotSeq?: number;
  ownerSessionId?: string | null;
  ownerClient?: string | null;
}

export type BrowserStageLayoutMode = 'overview' | 'single' | 'strip';

export interface SpatialWaylandCardItem {
  key: string;
  cardId: string;
  appId: string;
  title: string;
  app?: GuestAppInfo | null;
  bodyWidth: number;
  bodyHeight: number;
}

export interface WaylandCardScreenPlacement {
  screenX: number;
  screenY: number;
  screenWidth: number;
  screenHeight: number;
  bodyWidth: number;
  bodyHeight: number;
  scale: number;
  interactive: boolean;
  stripNeighbor: boolean;
  enterFromScreenX?: number;
  enterFromScreenY?: number;
}

export type WaylandCanvasProjection =
  | { mode: 'hidden' }
  | {
      mode: 'canvas';
      focusedKey: string | null;
      panning: boolean;
      placements: ReadonlyMap<string, WaylandCardScreenPlacement>;
    };

export function makeSpatialWaylandCardId(key: string): string {
  return `wayland:${key}`;
}

export function resolveEffectiveBrowserLayoutMode(
  tabCount: number,
  preferred?: BrowserStageLayoutMode | null,
  hasDeliverableCard = false,
  waylandCardCount = 0,
): 'overview' | 'single' {
  const safeTabCount = Number.isFinite(tabCount) && tabCount > 0 ? Math.floor(tabCount) : 0;
  const safeWaylandCount =
    Number.isFinite(waylandCardCount) && waylandCardCount > 0 ? Math.floor(waylandCardCount) : 0;
  const totalCanvasCards = safeTabCount + safeWaylandCount + (hasDeliverableCard ? 1 : 0);
  if (hasDeliverableCard && safeTabCount === 0 && safeWaylandCount === 0) {
    return 'overview';
  }
  if (totalCanvasCards <= 1) {
    return 'single';
  }
  if (preferred === 'single') {
    return 'single';
  }
  return 'overview';
}

export function buildBrowserTabSnapshotUrl(
  tab: Pick<BrowserTabItem, 'id' | 'targetId' | 'snapshotSeq'>,
): string {
  const target = (tab.targetId || tab.id || '').trim();
  const seq =
    typeof tab.snapshotSeq === 'number' && Number.isFinite(tab.snapshotSeq) && tab.snapshotSeq >= 0
      ? Math.floor(tab.snapshotSeq)
      : 0;
  return appendViewerTokenToUrl(
    `/api/browser/tabs/snapshot?id=${encodeURIComponent(target)}&v=${seq}`,
  );
}

export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserContextMenuState {
  clientX: number;
  clientY: number;
  linkUrl?: string;
  selectionText?: string;
  isEditable?: boolean;
}

export type BrowserHistoryAction = 'back' | 'forward' | 'reload' | 'stop';

export const NEW_TAB_PATH_RE = /^\/new-tab\/?$/;

export function isNewTabBrowserUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    const u = new URL(rawUrl);
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      NEW_TAB_PATH_RE.test(u.pathname)
    ) {
      return true;
    }
  } catch {
    // Non-URL string
  }
  return false;
}
