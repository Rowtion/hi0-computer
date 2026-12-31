import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { BrowserTabItem } from '../src/components/hi0-browser-helpers';
import { reconcileHostBrowserTabs } from '../src/components/host-browser-helpers';
import {
  areBrowserTabsEqual,
  getHostBrowserStageMetadata,
  hasHostBrowserStageMetadataChanged,
  isHostBrowserTabStateEqual,
  planHostBrowserTabSync,
} from '../src/components/host-browser-tab-sync';
import {
  syncTitlebarButtonLabel,
  syncWindowTitlebarButtonLabels,
  type TitlebarLabelTarget,
} from '../src/stage-decoration-guards';
import { createRafCoalescer, type RafScheduler } from '../src/window-layout';

function makeTab(overrides: Partial<BrowserTabItem> = {}): BrowserTabItem {
  return {
    id: 'tab-1',
    appId: 'chromium',
    targetId: 'target-1',
    title: 'Example Docs',
    url: 'https://example.com/docs',
    canGoBack: false,
    canGoForward: false,
    loading: false,
    snapshotSeq: 1,
    ownerSessionId: 'sess-1',
    ownerClient: 'client-a',
    ...overrides,
  };
}

function createManualRafScheduler() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  let scheduledCount = 0;
  let canceledCount = 0;

  const scheduler: RafScheduler = {
    requestAnimationFrame(cb) {
      const id = nextId++;
      scheduledCount += 1;
      queued.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (queued.delete(id)) {
        canceledCount += 1;
      }
    },
  };

  const stepFrame = (timestamp = 16.67) => {
    const callbacks = Array.from(queued.entries());
    queued.clear();
    for (const [, cb] of callbacks) {
      cb(timestamp);
    }
  };

  return {
    scheduler,
    stepFrame,
    get pendingCount() {
      return queued.size;
    },
    get scheduledCount() {
      return scheduledCount;
    },
    get canceledCount() {
      return canceledCount;
    },
  };
}

function createInstrumentedButton(initial?: { ariaLabel?: string | null; title?: string }) {
  let ariaLabel: string | null = initial?.ariaLabel ?? null;
  let titleValue = initial?.title ?? '';
  let ariaWrites = 0;
  let titleWrites = 0;

  const button: TitlebarLabelTarget = {
    getAttribute(name: string) {
      return name === 'aria-label' ? ariaLabel : null;
    },
    setAttribute(name: string, value: string) {
      if (name === 'aria-label') {
        ariaWrites += 1;
        ariaLabel = value;
      }
    },
    get title() {
      return titleValue;
    },
    set title(value: string) {
      titleWrites += 1;
      titleValue = value;
    },
  };

  return {
    button,
    get ariaLabel() {
      return ariaLabel;
    },
    get title() {
      return titleValue;
    },
    get ariaWrites() {
      return ariaWrites;
    },
    get titleWrites() {
      return titleWrites;
    },
  };
}

test('areBrowserTabsEqual and isHostBrowserTabStateEqual compare all BrowserTabItem fields and activeTabId', () => {
  const base = makeTab();
  const clone = makeTab();

  assert.equal(areBrowserTabsEqual([base], [clone]), true);
  assert.equal(isHostBrowserTabStateEqual([base], 'tab-1', [clone], 'tab-1'), true);
  assert.equal(isHostBrowserTabStateEqual([base], 'tab-1', [clone], 'tab-2'), false);
  assert.equal(areBrowserTabsEqual([base], [clone, makeTab({ id: 'tab-2' })]), false);

  const singleFieldMutations: Array<[keyof BrowserTabItem, Partial<BrowserTabItem>]> = [
    ['id', { id: 'tab-9' }],
    ['appId', { appId: 'firefox' }],
    ['targetId', { targetId: 'target-9' }],
    ['title', { title: 'Updated Title' }],
    ['url', { url: 'https://example.com/other' }],
    ['canGoBack', { canGoBack: true }],
    ['canGoForward', { canGoForward: true }],
    ['loading', { loading: true }],
    ['snapshotSeq', { snapshotSeq: 2 }],
    ['ownerSessionId', { ownerSessionId: 'sess-2' }],
    ['ownerClient', { ownerClient: 'client-b' }],
  ];

  for (const [field, patch] of singleFieldMutations) {
    assert.equal(
      areBrowserTabsEqual([base], [makeTab(patch)]),
      false,
      `expected field "${field}" change to break equality`,
    );
  }
});

test('unchanged reconciled state snapshots suppress onTabsSynced despite fresh array allocation', () => {
  const currentTabs = [makeTab(), makeTab({ id: 'tab-2', targetId: 'target-2', title: 'Second' })];
  const closingIds = new Set<string>();
  const reconciled = reconcileHostBrowserTabs(
    [makeTab(), makeTab({ id: 'tab-2', targetId: 'target-2', title: 'Second' })],
    closingIds,
    'tab-1',
    'tab-1',
    'tab-1',
    false,
  );

  assert.notEqual(reconciled.tabs, currentTabs, 'reconcileHostBrowserTabs allocates a fresh array');
  assert.equal(
    isHostBrowserTabStateEqual(currentTabs, 'tab-1', reconciled.tabs, reconciled.activeTabId),
    true,
  );

  const plan = planHostBrowserTabSync(
    currentTabs,
    'tab-1',
    reconciled.tabs,
    reconciled.activeTabId,
    false,
  );
  assert.deepEqual(plan, {
    tabsChanged: false,
    activeTabChanged: false,
    shouldSyncState: false,
    shouldPublishStage: false,
  });
});

test('non-stage tab field updates sync React tab state without scheduling publishCurrent', () => {
  const prevTabs = [
    makeTab({ id: 'tab-1', title: 'Docs', loading: false, url: 'https://example.com/a', snapshotSeq: 1 }),
    makeTab({ id: 'tab-2', title: 'Background', loading: false }),
  ];

  const nonStageUpdates: BrowserTabItem[][] = [
    [makeTab({ id: 'tab-1', title: 'Docs', loading: true, url: 'https://example.com/a', snapshotSeq: 1 }), prevTabs[1]],
    [makeTab({ id: 'tab-1', title: 'Docs', loading: false, url: 'https://example.com/b', snapshotSeq: 1 }), prevTabs[1]],
    [makeTab({ id: 'tab-1', title: 'Docs', canGoBack: true, canGoForward: true }), prevTabs[1]],
    [makeTab({ id: 'tab-1', title: 'Docs', snapshotSeq: 42 }), prevTabs[1]],
    [makeTab({ id: 'tab-1', title: 'Docs', ownerSessionId: 'sess-9', ownerClient: 'client-z' }), prevTabs[1]],
    [prevTabs[0], makeTab({ id: 'tab-2', title: 'Background Renamed' })],
  ];

  for (const nextTabs of nonStageUpdates) {
    assert.equal(
      hasHostBrowserStageMetadataChanged(prevTabs, 'tab-1', nextTabs, 'tab-1'),
      false,
    );
    const plan = planHostBrowserTabSync(prevTabs, 'tab-1', nextTabs, 'tab-1', false);
    assert.equal(plan.tabsChanged, true);
    assert.equal(plan.activeTabChanged, false);
    assert.equal(plan.shouldSyncState, true);
    assert.equal(plan.shouldPublishStage, false);
  }
});

test('stage-visible changes (tab presence, tab count, active tab title, empty-to-non-empty) schedule publishCurrent', () => {
  const tab1 = makeTab({ id: 'tab-1', title: 'Home' });
  const tab2 = makeTab({ id: 'tab-2', title: 'Settings' });

  // Empty -> non-empty
  const opened = planHostBrowserTabSync([], null, [tab1], 'tab-1', true);
  assert.deepEqual(opened, {
    tabsChanged: true,
    activeTabChanged: true,
    shouldSyncState: true,
    shouldPublishStage: true,
  });

  // Tab count 1 -> 2
  const added = planHostBrowserTabSync([tab1], 'tab-1', [tab1, tab2], 'tab-1', false);
  assert.equal(added.shouldSyncState, true);
  assert.equal(added.shouldPublishStage, true);

  // Active tab title changed
  const renamed = planHostBrowserTabSync(
    [tab1, tab2],
    'tab-1',
    [makeTab({ id: 'tab-1', title: 'Dashboard' }), tab2],
    'tab-1',
    false,
  );
  assert.equal(renamed.shouldSyncState, true);
  assert.equal(renamed.shouldPublishStage, true);

  // Active tab switched to a tab with a different title
  const switchedDifferentTitle = planHostBrowserTabSync([tab1, tab2], 'tab-1', [tab1, tab2], 'tab-2', false);
  assert.equal(switchedDifferentTitle.tabsChanged, false);
  assert.equal(switchedDifferentTitle.activeTabChanged, true);
  assert.equal(switchedDifferentTitle.shouldSyncState, true);
  assert.equal(switchedDifferentTitle.shouldPublishStage, true);

  // Active tab switched to a tab with the exact same title
  const tab2SameTitle = makeTab({ id: 'tab-2', title: 'Home' });
  const switchedSameTitle = planHostBrowserTabSync(
    [tab1, tab2SameTitle],
    'tab-1',
    [tab1, tab2SameTitle],
    'tab-2',
    false,
  );
  assert.equal(switchedSameTitle.tabsChanged, false);
  assert.equal(switchedSameTitle.activeTabChanged, true);
  assert.equal(switchedSameTitle.shouldSyncState, true);
  assert.equal(switchedSameTitle.shouldPublishStage, false);

  // Non-empty -> empty
  const closedAll = planHostBrowserTabSync([tab1], 'tab-1', [], null, false);
  assert.equal(closedAll.shouldSyncState, true);
  assert.equal(closedAll.shouldPublishStage, true);

  // Fallback to first tab when activeTabId is null or unknown
  assert.deepEqual(getHostBrowserStageMetadata([tab1, tab2], null), {
    hasTabs: true,
    tabCount: 2,
    activeTabTitle: 'Home',
  });
  assert.deepEqual(getHostBrowserStageMetadata([tab1, tab2], 'missing'), {
    hasTabs: true,
    tabCount: 2,
    activeTabTitle: 'Home',
  });
});

test('rAF coalescing collapses rapid publishCurrent schedules to one invocation per frame and cancels cleanly', () => {
  const raf = createManualRafScheduler();
  let publishRuns = 0;
  const coalescer = createRafCoalescer<void>(() => {
    publishRuns += 1;
  }, raf.scheduler);

  coalescer.schedule(undefined);
  coalescer.schedule(undefined);
  coalescer.schedule(undefined);
  assert.equal(raf.scheduledCount, 1);
  assert.equal(publishRuns, 0);

  raf.stepFrame(16.67);
  assert.equal(publishRuns, 1);
  assert.equal(raf.pendingCount, 0);

  // Next frame schedules again
  coalescer.schedule(undefined);
  coalescer.schedule(undefined);
  assert.equal(raf.scheduledCount, 2);

  // Unmount cancellation drops pending callback
  coalescer.cancel();
  assert.equal(raf.canceledCount, 1);
  raf.stepFrame(33.33);
  assert.equal(publishRuns, 1);
});

test('titlebar DOM write guards skip redundant aria-label and title writes when values are unchanged', () => {
  const menu = createInstrumentedButton();
  const minimize = createInstrumentedButton();
  const maximize = createInstrumentedButton();
  const close = createInstrumentedButton();

  const selectors: Record<string, TitlebarLabelTarget> = {
    '.hi0-win-ghost--menu': menu.button,
    '.hi0-win-ghost--minimize': minimize.button,
    '.hi0-win-ghost--maximize': maximize.button,
    '.hi0-win-ghost--close': close.button,
  };
  const fakeBar = {
    querySelector<T extends TitlebarLabelTarget>(selector: string): T | null {
      return (selectors[selector] as T | undefined) ?? null;
    },
  };

  const labels = {
    menu: 'Window actions',
    minimize: 'Minimize',
    maximize: 'Maximize',
    close: 'Close',
  };

  // First pass writes every button once
  assert.equal(syncWindowTitlebarButtonLabels(fakeBar, labels), 4);
  for (const btn of [menu, minimize, maximize, close]) {
    assert.equal(btn.ariaWrites, 1);
    assert.equal(btn.titleWrites, 1);
  }

  // Subsequent passes with identical labels perform zero DOM writes
  assert.equal(syncWindowTitlebarButtonLabels(fakeBar, labels), 0);
  assert.equal(syncWindowTitlebarButtonLabels(fakeBar, labels), 0);
  for (const btn of [menu, minimize, maximize, close]) {
    assert.equal(btn.ariaWrites, 1);
    assert.equal(btn.titleWrites, 1);
  }

  // Updating one label only mutates that single button
  assert.equal(
    syncWindowTitlebarButtonLabels(fakeBar, { ...labels, close: 'Close window' }),
    1,
  );
  assert.equal(close.ariaWrites, 2);
  assert.equal(close.titleWrites, 2);
  assert.equal(menu.ariaWrites, 1);
  assert.equal(minimize.ariaWrites, 1);
  assert.equal(maximize.ariaWrites, 1);

  // Guarding handles partial mismatch (aria-label matches, title differs) and null target
  const partial = createInstrumentedButton({ ariaLabel: 'Minimize', title: 'Old' });
  assert.equal(syncTitlebarButtonLabel(partial.button, 'Minimize'), true);
  assert.equal(partial.ariaWrites, 0);
  assert.equal(partial.titleWrites, 1);
  assert.equal(syncTitlebarButtonLabel(null, 'Minimize'), false);
});

test('host-browser-helpers.ts and WlandStage.tsx wire tab gating, stage decoupling, coalesced publishCurrent, and titlebar guards', () => {
  const consoleSrc = path.resolve(import.meta.dirname, '..', 'src');
  const helpersSrc = readFileSync(path.join(consoleSrc, 'components', 'host-browser-helpers.ts'), 'utf8');
  const stageSrc = readFileSync(path.join(consoleSrc, 'WlandStage.tsx'), 'utf8');

  assert.match(
    helpersSrc,
    /if\s*\(!isHostBrowserTabStateEqual\(prevTabs,\s*prevActiveTabId,\s*reconciled\.tabs,\s*reconciled\.activeTabId\)\)\s*\{\s*cur\.onTabsSynced\(/,
  );
  assert.match(stageSrc, /planHostBrowserTabSync\(/);
  assert.match(stageSrc, /if\s*\(plan\.shouldPublishStage\)\s*\{\s*schedulePublishCurrent\(\);/);
  assert.match(stageSrc, /syncWindowTitlebarButtonLabels\(bar,/);
  assert.doesNotMatch(
    stageSrc,
    /requestAnimationFrame\(\(\)\s*=>\s*publishCurrent\(\)\)/,
    'WlandStage should route rAF publishCurrent calls through coalesced schedulePublishCurrent',
  );
});
