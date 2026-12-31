import type { BrowserTabItem } from './hi0-browser-helpers';

export interface HostBrowserStageMetadata {
  hasTabs: boolean;
  tabCount: number;
  activeTabTitle: string;
}

export interface HostBrowserTabSyncPlan {
  tabsChanged: boolean;
  activeTabChanged: boolean;
  shouldSyncState: boolean;
  shouldPublishStage: boolean;
}

export function areBrowserTabsEqual(
  prev: readonly BrowserTabItem[],
  next: readonly BrowserTabItem[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.appId !== b.appId ||
      a.targetId !== b.targetId ||
      a.title !== b.title ||
      a.url !== b.url ||
      a.canGoBack !== b.canGoBack ||
      a.canGoForward !== b.canGoForward ||
      a.loading !== b.loading ||
      a.snapshotSeq !== b.snapshotSeq ||
      a.ownerSessionId !== b.ownerSessionId ||
      a.ownerClient !== b.ownerClient
    ) {
      return false;
    }
  }
  return true;
}

export function isHostBrowserTabStateEqual(
  prevTabs: readonly BrowserTabItem[],
  prevActiveTabId: string | null,
  nextTabs: readonly BrowserTabItem[],
  nextActiveTabId: string | null,
): boolean {
  return prevActiveTabId === nextActiveTabId && areBrowserTabsEqual(prevTabs, nextTabs);
}

export function getHostBrowserStageMetadata(
  tabs: readonly BrowserTabItem[],
  activeTabId: string | null,
): HostBrowserStageMetadata {
  const activeTab =
    (activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined) ?? tabs[0];
  return {
    hasTabs: tabs.length > 0,
    tabCount: tabs.length,
    activeTabTitle: activeTab?.title ?? '',
  };
}

export function hasHostBrowserStageMetadataChanged(
  prevTabs: readonly BrowserTabItem[],
  prevActiveTabId: string | null,
  nextTabs: readonly BrowserTabItem[],
  nextActiveTabId: string | null,
  becameNonEmpty = false,
): boolean {
  if (becameNonEmpty) return true;
  const prev = getHostBrowserStageMetadata(prevTabs, prevActiveTabId);
  const next = getHostBrowserStageMetadata(nextTabs, nextActiveTabId);
  return (
    prev.hasTabs !== next.hasTabs ||
    prev.tabCount !== next.tabCount ||
    prev.activeTabTitle !== next.activeTabTitle
  );
}

export function planHostBrowserTabSync(
  prevTabs: readonly BrowserTabItem[],
  prevActiveTabId: string | null,
  nextTabs: readonly BrowserTabItem[],
  nextActiveTabId: string | null,
  becameNonEmpty: boolean,
): HostBrowserTabSyncPlan {
  const tabsChanged = !areBrowserTabsEqual(prevTabs, nextTabs);
  const activeTabChanged = prevActiveTabId !== nextActiveTabId;
  const shouldSyncState = tabsChanged || activeTabChanged || becameNonEmpty;
  const shouldPublishStage =
    becameNonEmpty ||
    hasHostBrowserStageMetadataChanged(prevTabs, prevActiveTabId, nextTabs, nextActiveTabId);
  return {
    tabsChanged,
    activeTabChanged,
    shouldSyncState,
    shouldPublishStage,
  };
}
