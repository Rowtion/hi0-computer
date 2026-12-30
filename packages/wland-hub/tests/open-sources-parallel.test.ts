import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  HostBrowserNavigateResult,
  HostBrowserTabItem,
  HostBrowserTabsResponse,
} from '../src/host-browser-manager.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import { runHostBrowserOpenSources } from '../src/open-sources-runner.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTab(id: string, url: string, title = ''): HostBrowserTabItem {
  return {
    id,
    targetId: id,
    appId: `host-tab:${id}`,
    title: title || url,
    url,
    canGoBack: false,
    canGoForward: false,
  };
}

function makeReadyCdpEval(
  getUrlForTarget: (targetId: string) => string,
  extraByTarget?: (targetId: string, url: string) => { organicLinks?: string[]; title?: string },
): HostBrowserRuntimeBridge['cdpCommand'] {
  return (async (_method, _params, targetId) => {
    const tid = targetId ?? '';
    const url = getUrlForTarget(tid);
    const extra = extraByTarget?.(tid, url) ?? {};
    return {
      ok: true,
      result: {
        result: {
          value: {
            url,
            title: extra.title ?? `Title ${url}`,
            readyState: 'complete',
            headings: [`Heading ${url}`],
            topItems: [`Item ${url}`],
            organicLinks: extra.organicLinks ?? [],
            textPreview: `Body for ${url}`,
          },
        },
      },
    };
  }) as HostBrowserRuntimeBridge['cdpCommand'];
}

test('6 non-duplicate URLs await index 0 first, dispatch indices 1..5 concurrently in background, and preserve deduped order', async () => {
  const urls = [
    'https://source-0.example/',
    'https://source-1.example/',
    'https://source-2.example/',
    'https://source-3.example/',
    'https://source-4.example/',
    'https://source-5.example/',
  ];

  const tabs: HostBrowserTabItem[] = [makeTab('T0', 'https://existing.example/')];
  const openEvents: Array<{ url: string; background: boolean }> = [];
  const leadDeferred = createDeferred<HostBrowserTabsResponse>();
  const secondaryDeferreds = new Map<string, Deferred<HostBrowserTabsResponse>>();
  let leadResolved = false;
  let secondaryInFlight = 0;
  let maxSecondaryInFlight = 0;
  let secondaryStartedBeforeLeadDone = false;
  let nextId = 1;

  const bridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser' as const,
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, results: [] }),
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp' as const,
      activeTabId: tabs[0]?.targetId ?? null,
      tabs: tabs.map((t) => ({ ...t })),
    }),
    openTab: async (url: string, opts?: { background?: boolean }) => {
      openEvents.push({ url, background: opts?.background === true });
      if (url === urls[0]) {
        return leadDeferred.promise;
      }
      if (!leadResolved) {
        secondaryStartedBeforeLeadDone = true;
      }
      secondaryInFlight += 1;
      maxSecondaryInFlight = Math.max(maxSecondaryInFlight, secondaryInFlight);
      const d = createDeferred<HostBrowserTabsResponse>();
      secondaryDeferreds.set(url, d);
      try {
        return await d.promise;
      } finally {
        secondaryInFlight -= 1;
      }
    },
    cdpCommand: makeReadyCdpEval((tid) => tabs.find((t) => t.targetId === tid)?.url ?? ''),
  } satisfies HostBrowserRuntimeBridge;

  const runPromise = runHostBrowserOpenSources({
    deduped: urls,
    replaceActive: false,
    searchQueries: [],
    bridge,
    isAllowedLoopbackUrl: () => false,
  });

  // Wait until index 0 openTab has been invoked
  while (openEvents.length < 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(openEvents.length, 1, 'Only index 0 should start before lead completes');
  assert.equal(openEvents[0]?.url, urls[0]);
  assert.equal(openEvents[0]?.background, false);

  // Resolve lead tab (index 0)
  const leadTab = makeTab(`T${nextId++}`, urls[0]!);
  tabs.push(leadTab);
  leadResolved = true;
  leadDeferred.resolve({
    ok: true,
    backend: 'host-cdp',
    tab: leadTab,
    activeTabId: leadTab.targetId,
    tabs: tabs.map((t) => ({ ...t })),
  });

  // All 5 secondary tabs (indices 1..5) must be dispatched concurrently before any resolves
  while (secondaryDeferreds.size < 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(secondaryStartedBeforeLeadDone, false, 'Secondary tabs must not start before lead finishes');
  assert.equal(maxSecondaryInFlight, 5, 'All 5 secondary opens must run concurrently');
  for (const ev of openEvents.slice(1)) {
    assert.equal(ev.background, true, `Secondary open for ${ev.url} must pass background: true`);
  }

  // Resolve secondary tabs in reverse order to prove deterministic ordering
  for (let i = urls.length - 1; i >= 1; i -= 1) {
    const u = urls[i]!;
    const tab = makeTab(`T${nextId++}`, u);
    tabs.push(tab);
    secondaryDeferreds.get(u)!.resolve({
      ok: true,
      backend: 'host-cdp',
      tab,
      activeTabId: leadTab.targetId,
      tabs: tabs.map((t) => ({ ...t })),
    });
  }

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.equal(res.data.mode, 'multi_source_parallel');
  assert.deepEqual(
    res.data.sources.map((s) => s.url),
    urls,
    'Sources must preserve original deduped order despite out-of-order completion',
  );
  assert.equal(res.data.sources[0]?.targetId, leadTab.targetId);
});

test('reusableBlankTab is claimed at most once across concurrent secondary sources', async () => {
  const tabs: HostBrowserTabItem[] = [
    makeTab('T-lead', 'https://lead.example/'),
    makeTab('T-blank', 'about:blank'),
  ];
  const navigated: Array<{ targetId: string; url: string }> = [];
  const opened: Array<{ url: string; background: boolean }> = [];
  const navDeferred = createDeferred<HostBrowserNavigateResult>();
  const openDeferreds = new Map<string, Deferred<HostBrowserTabsResponse>>();
  let inFlightMutations = 0;
  let maxInFlightMutations = 0;

  const bridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser' as const,
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, results: [] }),
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp' as const,
      activeTabId: 'T-lead',
      tabs: tabs.map((t) => ({ ...t })),
    }),
    activateTab: async (targetId: string) => ({
      ok: true,
      backend: 'host-cdp' as const,
      activeTabId: targetId,
      tabs: tabs.map((t) => ({ ...t })),
    }),
    navigateTab: async (targetId: string, url: string) => {
      navigated.push({ targetId, url });
      inFlightMutations += 1;
      maxInFlightMutations = Math.max(maxInFlightMutations, inFlightMutations);
      try {
        const r = await navDeferred.promise;
        const t = tabs.find((x) => x.targetId === targetId);
        if (t) t.url = url;
        return r;
      } finally {
        inFlightMutations -= 1;
      }
    },
    openTab: async (url: string, opts?: { background?: boolean }) => {
      opened.push({ url, background: opts?.background === true });
      inFlightMutations += 1;
      maxInFlightMutations = Math.max(maxInFlightMutations, inFlightMutations);
      const d = createDeferred<HostBrowserTabsResponse>();
      openDeferreds.set(url, d);
      try {
        return await d.promise;
      } finally {
        inFlightMutations -= 1;
      }
    },
    cdpCommand: makeReadyCdpEval((tid) => tabs.find((t) => t.targetId === tid)?.url ?? ''),
  } satisfies HostBrowserRuntimeBridge;

  const urls = [
    'https://lead.example/',
    'https://claim-blank.example/',
    'https://new-1.example/',
    'https://new-2.example/',
  ];

  const runPromise = runHostBrowserOpenSources({
    deduped: urls,
    replaceActive: false,
    searchQueries: [],
    bridge,
    isAllowedLoopbackUrl: () => false,
  });

  while (navigated.length < 1 || openDeferreds.size < 2) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(maxInFlightMutations, 3, 'Blank-tab navigate and both new_tab opens must run concurrently');
  assert.equal(navigated.length, 1, 'reusableBlankTab must be claimed at most once');
  assert.deepEqual(navigated[0], { targetId: 'T-blank', url: 'https://claim-blank.example/' });
  assert.deepEqual(opened, [
    { url: 'https://new-1.example/', background: true },
    { url: 'https://new-2.example/', background: true },
  ]);

  navDeferred.resolve({
    ok: true,
    backend: 'host-cdp',
    tabId: 'T-blank',
    url: 'https://claim-blank.example/',
  });
  let idx = 1;
  for (const [u, d] of openDeferreds) {
    const t = makeTab(`T-new-${idx++}`, u);
    tabs.push(t);
    d.resolve({
      ok: true,
      backend: 'host-cdp',
      tab: t,
      activeTabId: 'T-lead',
      tabs: tabs.map((x) => ({ ...x })),
    });
  }

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.data.sources.map((s) => ({ url: s.url, mode: s.mode, targetId: s.targetId })),
    [
      { url: 'https://lead.example/', mode: 'reuse_tab', targetId: 'T-lead' },
      { url: 'https://claim-blank.example/', mode: 'fast_navigate', targetId: 'T-blank' },
      { url: 'https://new-1.example/', mode: 'new_tab', targetId: 'T-new-1' },
      { url: 'https://new-2.example/', mode: 'new_tab', targetId: 'T-new-2' },
    ],
  );
});

test('concurrent openTab calls attribute targetId from created.tab instead of racing created.tabs diffing', async () => {
  const existing = makeTab('T0', 'https://existing.example/');
  const tabs: HostBrowserTabItem[] = [existing];
  const createdByUrl = new Map<string, HostBrowserTabItem>();
  const deferreds = new Map<string, Deferred<HostBrowserTabsResponse>>();

  const urls = [
    'https://existing.example/',
    'https://race-a.example/',
    'https://race-b.example/',
    'https://race-c.example/',
  ];

  const bridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser' as const,
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, results: [] }),
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp' as const,
      activeTabId: 'T0',
      tabs: tabs.map((t) => ({ ...t })),
    }),
    activateTab: async (targetId: string) => ({
      ok: true,
      backend: 'host-cdp' as const,
      activeTabId: targetId,
      tabs: tabs.map((t) => ({ ...t })),
    }),
    openTab: async (url: string) => {
      const tid = `T-${url.slice(8, 14)}`;
      const tab = makeTab(tid, url);
      createdByUrl.set(url, tab);
      tabs.push(tab);
      const d = createDeferred<HostBrowserTabsResponse>();
      deferreds.set(url, d);
      return d.promise;
    },
    cdpCommand: makeReadyCdpEval((tid) => tabs.find((t) => t.targetId === tid)?.url ?? ''),
  } satisfies HostBrowserRuntimeBridge;

  const runPromise = runHostBrowserOpenSources({
    deduped: urls,
    replaceActive: false,
    searchQueries: [],
    bridge,
    isAllowedLoopbackUrl: () => false,
  });

  while (deferreds.size < 3) {
    await new Promise((r) => setTimeout(r, 5));
  }

  // Every response returns the SAME shared `tabs` array containing all 3 new tabs,
  // with a deliberately scrambled order so `prevIds` diffing would pick the wrong tab.
  const scrambledTabs = [
    existing,
    createdByUrl.get('https://race-c.example/')!,
    createdByUrl.get('https://race-b.example/')!,
    createdByUrl.get('https://race-a.example/')!,
  ];
  for (const url of ['https://race-c.example/', 'https://race-a.example/', 'https://race-b.example/']) {
    deferreds.get(url)!.resolve({
      ok: true,
      backend: 'host-cdp',
      tab: createdByUrl.get(url)!,
      activeTabId: 'T0',
      tabs: scrambledTabs.map((t) => ({ ...t })),
    });
  }

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.data.sources.map((s) => ({ url: s.url, targetId: s.targetId })),
    [
      { url: 'https://existing.example/', targetId: 'T0' },
      { url: 'https://race-a.example/', targetId: 'T-race-a' },
      { url: 'https://race-b.example/', targetId: 'T-race-b' },
      { url: 'https://race-c.example/', targetId: 'T-race-c' },
    ],
  );
});

test('secondary openTab and navigateTab failures propagate ACTION_BLOCKED errors', async () => {
  // Case 1: secondary openTab fails
  {
    const tabs = [makeTab('T0', 'https://lead.example/')];
    const bridge = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveSurface: () => 'host-browser' as const,
      launchApp: async () => null,
      markWaylandActive: () => {},
      shouldPreferForDesktopScreenshot: () => false,
      shouldRouteDefaultCdp: () => true,
      cdpTargets: async () => [],
      cdpBatch: async () => ({ ok: true, results: [] }),
      listTabs: async () => ({
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: 'T0',
        tabs: tabs.map((t) => ({ ...t })),
      }),
      activateTab: async (targetId: string) => ({
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: targetId,
        tabs: tabs.map((t) => ({ ...t })),
      }),
      openTab: async (url: string) => {
        if (url === 'https://fail.example/') {
          return {
            ok: false,
            backend: 'host-cdp' as const,
            activeTabId: 'T0',
            tabs: tabs.map((t) => ({ ...t })),
            error: 'tab spawn failed',
          };
        }
        const t = makeTab('T1', url);
        tabs.push(t);
        return {
          ok: true,
          backend: 'host-cdp' as const,
          tab: t,
          activeTabId: 'T0',
          tabs: tabs.map((x) => ({ ...x })),
        };
      },
      cdpCommand: makeReadyCdpEval(() => ''),
    } satisfies HostBrowserRuntimeBridge;

    const res = await runHostBrowserOpenSources({
      deduped: ['https://lead.example/', 'https://ok.example/', 'https://fail.example/'],
      replaceActive: false,
      searchQueries: [],
      bridge,
      isAllowedLoopbackUrl: () => false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'ACTION_BLOCKED');
    assert.equal(res.error.message, 'tab spawn failed');
  }

  // Case 2: secondary fast_navigate on blank tab fails
  {
    const tabs = [makeTab('T0', 'https://lead.example/'), makeTab('T-blank', 'about:blank')];
    const bridge = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveSurface: () => 'host-browser' as const,
      launchApp: async () => null,
      markWaylandActive: () => {},
      shouldPreferForDesktopScreenshot: () => false,
      shouldRouteDefaultCdp: () => true,
      cdpTargets: async () => [],
      cdpBatch: async () => ({ ok: true, results: [] }),
      listTabs: async () => ({
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: 'T0',
        tabs: tabs.map((t) => ({ ...t })),
      }),
      activateTab: async (targetId: string) => ({
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: targetId,
        tabs: tabs.map((t) => ({ ...t })),
      }),
      navigateTab: async (targetId: string) => ({
        ok: false,
        backend: 'host-cdp' as const,
        tabId: targetId,
        error: 'blank nav failed',
      }),
      openTab: async (url: string) => {
        const t = makeTab('T2', url);
        tabs.push(t);
        return {
          ok: true,
          backend: 'host-cdp' as const,
          tab: t,
          activeTabId: 'T0',
          tabs: tabs.map((x) => ({ ...x })),
        };
      },
      cdpCommand: makeReadyCdpEval(() => ''),
    } satisfies HostBrowserRuntimeBridge;

    const res = await runHostBrowserOpenSources({
      deduped: ['https://lead.example/', 'https://nav-fail.example/', 'https://other.example/'],
      replaceActive: false,
      searchQueries: [],
      bridge,
      isAllowedLoopbackUrl: () => false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'ACTION_BLOCKED');
    assert.equal(res.error.message, 'blank nav failed');
  }
});

test('search follow-ups call listTabsNow once, run navigate/close/bonus open concurrently, and preserve deterministic order', async () => {
  const existingReal = makeTab('T-exist', 'https://existing-real.example/article');
  const tabs: HostBrowserTabItem[] = [existingReal];
  let listTabsCount = 0;
  let nextTabId = 1;

  // Barrier for follow-up phase: 1 duplicate close + 1 navigate + 1 bonus open = 3 concurrent ops
  const closeDeferred = createDeferred<HostBrowserTabsResponse>();
  const navDeferred = createDeferred<HostBrowserNavigateResult>();
  const bonusDeferred = createDeferred<HostBrowserTabsResponse>();
  let followUpInFlight = 0;
  let maxFollowUpInFlight = 0;
  let followUpStartedCount = 0;
  let bonusBackground: boolean | undefined;

  const searchUrl0 = 'https://duckduckgo.com/?q=alpha';
  const searchUrl1 = 'https://duckduckgo.com/?q=beta';

  const bridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser' as const,
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, results: [] }),
    listTabs: async () => {
      listTabsCount += 1;
      return {
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: tabs[0]?.targetId ?? null,
        tabs: tabs.map((t) => ({ ...t })),
      };
    },
    openTab: async (url: string, opts?: { background?: boolean }) => {
      if (url === 'https://bonus-real.example/post') {
        bonusBackground = opts?.background;
        followUpStartedCount += 1;
        followUpInFlight += 1;
        maxFollowUpInFlight = Math.max(maxFollowUpInFlight, followUpInFlight);
        try {
          return await bonusDeferred.promise;
        } finally {
          followUpInFlight -= 1;
        }
      }
      const t = makeTab(`T-search-${nextTabId++}`, url);
      tabs.push(t);
      return {
        ok: true,
        backend: 'host-cdp' as const,
        tab: t,
        activeTabId: t.targetId,
        tabs: tabs.map((x) => ({ ...x })),
      };
    },
    navigateTab: async (targetId: string, url: string) => {
      followUpStartedCount += 1;
      followUpInFlight += 1;
      maxFollowUpInFlight = Math.max(maxFollowUpInFlight, followUpInFlight);
      try {
        const res = await navDeferred.promise;
        const t = tabs.find((x) => x.targetId === targetId);
        if (t) t.url = url;
        return res;
      } finally {
        followUpInFlight -= 1;
      }
    },
    closeTab: async (targetId: string) => {
      followUpStartedCount += 1;
      followUpInFlight += 1;
      maxFollowUpInFlight = Math.max(maxFollowUpInFlight, followUpInFlight);
      try {
        const res = await closeDeferred.promise;
        const idx = tabs.findIndex((x) => x.targetId === targetId);
        if (idx >= 0) tabs.splice(idx, 1);
        return res;
      } finally {
        followUpInFlight -= 1;
      }
    },
    cdpCommand: makeReadyCdpEval(
      (tid) => tabs.find((t) => t.targetId === tid)?.url ?? '',
      (_tid, url) => {
        if (url === searchUrl0) {
          return {
            organicLinks: [
              'https://existing-real.example/article',
              'https://bonus-real.example/post',
            ],
          };
        }
        if (url === searchUrl1) {
          return {
            organicLinks: ['https://fresh-real.example/story'],
          };
        }
        return {};
      },
    ),
  } satisfies HostBrowserRuntimeBridge;

  const runPromise = runHostBrowserOpenSources({
    deduped: [searchUrl0, searchUrl1],
    replaceActive: false,
    searchQueries: ['alpha', 'beta'],
    bridge,
    isAllowedLoopbackUrl: () => false,
  });

  // All 3 follow-up mutations (duplicate close, navigate, bonus open) must be in-flight together
  while (followUpStartedCount < 3) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(maxFollowUpInFlight, 3, 'closeSlotTarget, navigateTab, and bonus openTab must run concurrently');
  assert.equal(bonusBackground, true, 'Bonus tab must open with background: true');
  assert.equal(listTabsCount, 2, 'Expected 1 initial listTabs + 1 single follow-up snapshot before mutations');

  // Resolve in scrambled order (bonus first, then navigate, then close)
  const bonusTab = makeTab('T-bonus', 'https://bonus-real.example/post');
  tabs.push(bonusTab);
  bonusDeferred.resolve({
    ok: true,
    backend: 'host-cdp',
    tab: bonusTab,
    activeTabId: 'T-exist',
    tabs: tabs.map((x) => ({ ...x })),
  });
  navDeferred.resolve({
    ok: true,
    backend: 'host-cdp',
    tabId: 'T-search-2',
    url: 'https://fresh-real.example/story',
  });
  closeDeferred.resolve({
    ok: true,
    backend: 'host-cdp',
    activeTabId: 'T-exist',
    tabs: tabs.map((x) => ({ ...x })),
  });

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.equal(listTabsCount, 3, 'Expected exactly 3 listTabs calls total (initial + follow-up + final)');
  assert.deepEqual(res.data.discoveredUrls, [
    'https://existing-real.example/article',
    'https://fresh-real.example/story',
    'https://bonus-real.example/post',
  ]);
  assert.deepEqual(
    res.data.sources.map((s) => ({ url: s.url, mode: s.mode, targetId: s.targetId })),
    [
      { url: 'https://existing-real.example/article', mode: 'reuse_tab', targetId: 'T-exist' },
      { url: 'https://fresh-real.example/story', mode: 'fast_navigate', targetId: 'T-search-2' },
      { url: 'https://bonus-real.example/post', mode: 'new_tab', targetId: 'T-bonus' },
    ],
  );
});

test('leftover search-engine tabs close concurrently before the single final listTabsNow call', async () => {
  const tabs: HostBrowserTabItem[] = [];
  let nextId = 1;
  const closeDeferreds = new Map<string, Deferred<HostBrowserTabsResponse>>();
  let closeInFlight = 0;
  let maxCloseInFlight = 0;
  let listTabsCount = 0;
  let listTabsAtCloseStart = 0;

  const realUrl = 'https://real-destination.example/';
  const searchA = 'https://duckduckgo.com/?q=empty-a';
  const searchB = 'https://duckduckgo.com/?q=empty-b';

  const bridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser' as const,
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, results: [] }),
    listTabs: async () => {
      listTabsCount += 1;
      return {
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: tabs[0]?.targetId ?? null,
        tabs: tabs.map((t) => ({ ...t })),
      };
    },
    openTab: async (url: string) => {
      const t = makeTab(`T-${nextId++}`, url);
      tabs.push(t);
      return {
        ok: true,
        backend: 'host-cdp' as const,
        tab: t,
        activeTabId: tabs[0]?.targetId ?? t.targetId,
        tabs: tabs.map((x) => ({ ...x })),
      };
    },
    closeTab: async (targetId: string) => {
      if (closeDeferreds.size === 0) {
        listTabsAtCloseStart = listTabsCount;
      }
      closeInFlight += 1;
      maxCloseInFlight = Math.max(maxCloseInFlight, closeInFlight);
      const d = createDeferred<HostBrowserTabsResponse>();
      closeDeferreds.set(targetId, d);
      try {
        const res = await d.promise;
        const idx = tabs.findIndex((x) => x.targetId === targetId);
        if (idx >= 0) tabs.splice(idx, 1);
        return res;
      } finally {
        closeInFlight -= 1;
      }
    },
    cdpCommand: makeReadyCdpEval((tid) => tabs.find((t) => t.targetId === tid)?.url ?? ''),
  } satisfies HostBrowserRuntimeBridge;

  const runPromise = runHostBrowserOpenSources({
    deduped: [realUrl, searchA, searchB],
    replaceActive: false,
    searchQueries: ['empty-a', 'empty-b'],
    bridge,
    isAllowedLoopbackUrl: () => false,
  });

  // Both leftover search-engine tabs (T-2, T-3) must be closing concurrently before final listTabsNow()
  while (closeDeferreds.size < 2) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(maxCloseInFlight, 2, 'Both leftover search tabs must close concurrently');
  assert.equal(listTabsCount, listTabsAtCloseStart, 'Final listTabsNow must not run until leftover closes finish');

  for (const [, d] of closeDeferreds) {
    d.resolve({
      ok: true,
      backend: 'host-cdp',
      activeTabId: 'T-1',
      tabs: tabs.map((x) => ({ ...x })),
    });
  }

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.equal(listTabsCount, listTabsAtCloseStart + 1, 'Exactly one final listTabsNow call after leftover closes');
  assert.deepEqual(
    res.data.sources.map((s) => s.url),
    [realUrl],
    'Leftover search-engine tabs must be stripped from returned sources',
  );
});
