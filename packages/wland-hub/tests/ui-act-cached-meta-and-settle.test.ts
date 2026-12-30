import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InputArbiter } from '../src/arbiter.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  type HostBrowserLike,
  type HostBrowserRuntimeBridge,
} from '../src/host-browser-routes.js';
import {
  CDP_POST_ACTION_SETTLE_EXPRESSION,
  CDP_POST_ACTION_SETTLE_HELPER_KEY,
  PAGE_SUMMARY_EXPRESSION,
} from '../src/runtime/cdp-dom-engine.js';

function createHostBrowserHarness(opts: {
  cachedTabSummary?: { url: string; title: string; width: number; height: number } | null;
  afterPage?: { url: string; title: string; width: number; height: number };
  pageSummary?: { url: string; title: string; width: number; height: number };
  hostRunning?: boolean;
  shouldRouteDefaultCdp?: boolean;
  hasTrackedTarget?: boolean;
} = {}) {
  const arbiter = new InputArbiter();
  const evalLog: string[] = [];
  const cdpMethods: string[] = [];
  const cachedSummaryCalls: Array<string | undefined> = [];
  const afterPage = opts.afterPage ?? {
    url: 'https://example.com/after',
    title: 'After Title',
    width: 1280,
    height: 800,
  };
  const pageSummary = opts.pageSummary ?? {
    url: 'https://example.com/before',
    title: 'Before Title',
    width: 1280,
    height: 800,
  };

  const handleCdp = async <T = unknown>(method: string, params?: Record<string, unknown>) => {
    cdpMethods.push(method);
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      evalLog.push(expr);
      if (expr.includes('classifyDomSecretElement')) {
        return { ok: true, targetId: 'tab-1', result: { result: { value: { protected: false } } } as T };
      }
      if (expr.includes('window.innerWidth || 0')) {
        return { ok: true, targetId: 'tab-1', result: { result: { value: { width: 1280, height: 800 } } } as T };
      }
      if (expr.includes(PAGE_SUMMARY_EXPRESSION)) {
        return { ok: true, targetId: 'tab-1', result: { result: { value: pageSummary } } as T };
      }
      if (expr.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || expr.includes(CDP_POST_ACTION_SETTLE_EXPRESSION)) {
        return { ok: true, targetId: 'tab-1', result: { result: { value: afterPage } } as T };
      }
      return { ok: true, targetId: 'tab-1', result: { result: { value: null } } as T };
    }
    return { ok: true, targetId: 'tab-1', result: {} as T };
  };

  const hostRunning = opts.hostRunning ?? true;
  const hostBrowser: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => hostRunning,
    getActiveSurface: () => 'host-browser',
    getActiveTabId: () => 'tab-1',
    getCachedTabSummary: (targetId?: string) => {
      cachedSummaryCalls.push(targetId);
      return opts.cachedTabSummary === undefined
        ? { url: 'https://example.com/cached', title: 'Cached Title', width: 1280, height: 800 }
        : opts.cachedTabSummary;
    },
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => opts.shouldRouteDefaultCdp ?? true,
    hasTrackedTarget: () => opts.hasTrackedTarget ?? true,
    cdpTargets: async () => [
      { id: 'tab-1', targetId: 'tab-1', type: 'page', title: 'Cached Title', url: 'https://example.com/cached' },
    ],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) =>
      handleCdp<T>(method, params),
    cdpBatch: async (commands) => {
      for (const cmd of commands) {
        await handleCdp(cmd.method, cmd.params);
      }
      return { ok: true, targetId: 'tab-1', results: commands.map(() => ({ ok: true, result: {} })) };
    },
  };

  const mockVm = {
    cdpTargets: async () => [
      { id: 'ext-1', type: 'page', title: 'External', url: 'https://external.example/page' },
    ],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) =>
      handleCdp<T>(method, params),
  };

  const runtime = createMcpRuntime({ arbiter, hostBrowser, vm: mockVm as never });
  return { runtime, evalLog, cdpMethods, cachedSummaryCalls };
}

test('HostBrowserManager.getCachedTabSummary and HostBrowserRuntimeBridge return cached summary or null', () => {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-test-profile',
    downloadsDir: '/tmp/hi0-test-downloads',
    viewport: { width: 1440, height: 900, dpr: 2 },
  });

  // Not running -> null
  assert.equal(manager.getCachedTabSummary(), null);
  assert.equal(manager.getCachedTabSummary('tab-1'), null);

  // Inject running state and tracked tabs directly for deterministic unit check
  const internal = manager as unknown as {
    isRunning: () => boolean;
    activeTabId: string | null;
    tabs: Map<string, { targetId: string; title: string; url: string; canGoBack: boolean; canGoForward: boolean; historyDirty: boolean }>;
    closingTargets: Set<string>;
    offscreenProbeTargets: Set<string>;
  };
  let running = true;
  internal.isRunning = () => running;
  internal.activeTabId = 'tab-active';
  internal.tabs.set('tab-active', {
    targetId: 'tab-active',
    title: 'Active Page',
    url: 'https://example.com/active',
    canGoBack: false,
    canGoForward: false,
    historyDirty: false,
  });
  internal.tabs.set('tab-second', {
    targetId: 'tab-second',
    title: 'Second Page',
    url: 'https://example.com/second',
    canGoBack: false,
    canGoForward: false,
    historyDirty: false,
  });
  internal.tabs.set('tab-closing', {
    targetId: 'tab-closing',
    title: 'Closing',
    url: 'https://example.com/closing',
    canGoBack: false,
    canGoForward: false,
    historyDirty: false,
  });
  internal.closingTargets.add('tab-closing');
  internal.tabs.set('tab-probe', {
    targetId: 'tab-probe',
    title: 'Probe',
    url: 'https://example.com/probe',
    canGoBack: false,
    canGoForward: false,
    historyDirty: false,
  });
  internal.offscreenProbeTargets.add('tab-probe');

  assert.deepEqual(manager.getCachedTabSummary(), {
    url: 'https://example.com/active',
    title: 'Active Page',
    width: 1440,
    height: 900,
  });
  assert.deepEqual(manager.getCachedTabSummary('  tab-second  '), {
    url: 'https://example.com/second',
    title: 'Second Page',
    width: 1440,
    height: 900,
  });
  assert.equal(manager.getCachedTabSummary('tab-missing'), null);
  assert.equal(manager.getCachedTabSummary('tab-closing'), null);
  assert.equal(manager.getCachedTabSummary('tab-probe'), null);

  // Wire through HostBrowserRuntimeBridge
  const baseDeps = {
    hostBrowser: manager as unknown as HostBrowserLike,
    canForwardInput: () => true,
    shadowClientId: 'shadow-test',
    isValidShadowAuthToken: () => true,
    readJsonBody: async () => ({}),
    sendJson: () => {},
  };
  const routes = createHostBrowserRouteController({
    ...baseDeps,
    disabled: false,
  });
  const bridge = routes.getRuntimeBridge();
  assert.deepEqual(bridge.getCachedTabSummary?.(), {
    url: 'https://example.com/active',
    title: 'Active Page',
    width: 1440,
    height: 900,
  });
  assert.deepEqual(bridge.getCachedTabSummary?.('tab-second'), {
    url: 'https://example.com/second',
    title: 'Second Page',
    width: 1440,
    height: 900,
  });

  // Disabled or stopped -> bridge returns null
  const disabledBridge = createHostBrowserRouteController({
    ...baseDeps,
    disabled: true,
  }).getRuntimeBridge();
  assert.equal(disabledBridge.getCachedTabSummary?.(), null);
  running = false;
  assert.equal(bridge.getCachedTabSummary?.(), null);
});

test('ui_act uses cached hostBrowser tab metadata to skip PAGE_SUMMARY_EXPRESSION and viewport bounds eval', async () => {
  const h = createHostBrowserHarness({
    cachedTabSummary: { url: 'https://example.com/cached', title: 'Cached Title', width: 1024, height: 768 },
    afterPage: { url: 'https://example.com/next', title: 'Next Title', width: 1024, height: 768 },
  });
  try {
    // Coordinate click inside cached viewport skips PAGE_SUMMARY and window.innerWidth eval
    const clickRes = await h.runtime.executeTool('ui_act', {
      action: 'click',
      channel: 'cdp',
      targetId: 'tab-1',
      x: 500,
      y: 400,
      snapToSemantic: false,
    });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.delta?.urlChanged, 'https://example.com/next');
    assert.equal(clickRes.delta?.titleChanged, 'Next Title');
    assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
    assert.equal(h.evalLog.some((e) => e.includes('window.innerWidth || 0')), false);
    assert.ok(
      h.evalLog.some(
        (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
      ),
    );

    // Coordinate click outside cached viewport is rejected without extra viewport eval
    h.evalLog.length = 0;
    const oobRes = await h.runtime.executeTool('ui_act', {
      action: 'click',
      channel: 'cdp',
      targetId: 'tab-1',
      x: 1100,
      y: 400,
      snapToSemantic: false,
      returnDelta: false,
    });
    assert.equal(oobRes.ok, false);
    assert.equal(oobRes.error?.code, 'ACTION_BLOCKED');
    assert.match(oobRes.error?.message ?? '', /1024x768/);
    assert.equal(h.evalLog.some((e) => e.includes('window.innerWidth || 0')), false);

    // Press uses cached metadata and retains 1-rAF settle
    h.evalLog.length = 0;
    const pressRes = await h.runtime.executeTool('ui_act', {
      action: 'press',
      channel: 'cdp',
      targetId: 'tab-1',
      key: 'Enter',
    });
    assert.equal(pressRes.ok, true);
    assert.equal(pressRes.delta?.urlChanged, 'https://example.com/next');
    assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
    assert.ok(
      h.evalLog.some(
        (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
      ),
    );
  } finally {
    h.runtime.close();
  }
});

test('ui_act falls back to PAGE_SUMMARY_EXPRESSION when cached summary is unavailable or targeting external CDP port', async () => {
  // 1. Host browser returns null cached summary
  const hNull = createHostBrowserHarness({ cachedTabSummary: null });
  try {
    const res = await hNull.runtime.executeTool('ui_act', {
      action: 'press',
      channel: 'cdp',
      targetId: 'tab-1',
      key: 'Tab',
    });
    assert.equal(res.ok, true);
    assert.equal(hNull.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  } finally {
    hNull.runtime.close();
  }

  // 2. External non-host-browser CDP port
  const hExt = createHostBrowserHarness({
    cachedTabSummary: { url: 'https://example.com/cached', title: 'Cached', width: 1280, height: 800 },
  });
  try {
    const res = await hExt.runtime.executeTool('ui_act', {
      action: 'press',
      channel: 'cdp',
      cdpPort: 9223,
      targetId: 'ext-1',
      key: 'Enter',
    });
    assert.equal(res.ok, true);
    assert.equal(hExt.cachedSummaryCalls.length, 0);
    assert.equal(hExt.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  } finally {
    hExt.runtime.close();
  }
});

test('action-aware settle skips PAGE_SUMMARY and CDP_POST_ACTION_SETTLE for scroll and non-submit fill/type, and retains settle for submit/hover/dblclick', async () => {
  const h = createHostBrowserHarness({ cachedTabSummary: null });
  try {
    // scroll skips both PAGE_SUMMARY and CDP_POST_ACTION_SETTLE
    const scrollRes = await h.runtime.executeTool('ui_act', {
      action: 'scroll',
      channel: 'cdp',
      targetId: 'tab-1',
      deltaY: 320,
    });
    assert.equal(scrollRes.ok, true);
    assert.deepEqual(scrollRes.delta, { settled: true });
    assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
    assert.equal(
      h.evalLog.some(
        (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
      ),
      false,
    );

    // non-submit fill skips both PAGE_SUMMARY and CDP_POST_ACTION_SETTLE
    h.evalLog.length = 0;
    const fillRes = await h.runtime.executeTool('ui_act', {
      action: 'fill',
      channel: 'cdp',
      targetId: 'tab-1',
      x: 120,
      y: 80,
      text: 'hello',
      snapToSemantic: false,
    });
    assert.equal(fillRes.ok, true);
    assert.deepEqual(fillRes.delta, { settled: true });
    assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
    assert.equal(
      h.evalLog.some(
        (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
      ),
      false,
    );

    // non-submit type skips both PAGE_SUMMARY and CDP_POST_ACTION_SETTLE
    h.evalLog.length = 0;
    const typeRes = await h.runtime.executeTool('ui_act', {
      action: 'type',
      channel: 'cdp',
      targetId: 'tab-1',
      text: 'world',
    });
    assert.equal(typeRes.ok, true);
    assert.deepEqual(typeRes.delta, { settled: true });
    assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
    assert.equal(
      h.evalLog.some(
        (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
      ),
      false,
    );

    // submit / pressEnter / press_enter fill and type retain settle
    for (const submitFlag of [{ submit: true }, { pressEnter: true }, { press_enter: true }]) {
      h.evalLog.length = 0;
      const res = await h.runtime.executeTool('ui_act', {
        action: 'type',
        channel: 'cdp',
        targetId: 'tab-1',
        text: 'go',
        ...submitFlag,
      });
      assert.equal(res.ok, true);
      assert.ok(
        h.evalLog.some(
          (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
        ),
        `Expected settle for type with ${JSON.stringify(submitFlag)}`,
      );
    }

    // dblclick and hover retain settle
    for (const action of ['dblclick', 'hover'] as const) {
      h.evalLog.length = 0;
      const res = await h.runtime.executeTool('ui_act', {
        action,
        channel: 'cdp',
        targetId: 'tab-1',
        x: 120,
        y: 80,
        snapToSemantic: false,
      });
      assert.equal(res.ok, true);
      assert.ok(
        h.evalLog.some(
          (e) => e.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY) || e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION),
        ),
        `Expected settle for ${action}`,
      );
    }
  } finally {
    h.runtime.close();
  }
});

test('CDP_POST_ACTION_SETTLE_EXPRESSION resolves after 1 rAF (30ms cap) for standard actions and polls [role="option"] (180ms cap) for combobox fills', async () => {
  let rafCount = 0;
  let capturedTimeoutMs = -1;
  let hasOption = false;
  const rafQueue: Array<() => void> = [];

  const runSettle = (isComboboxFill: boolean) => {
    rafCount = 0;
    capturedTimeoutMs = -1;
    rafQueue.length = 0;
    const fakeWindow = { innerWidth: 1280, innerHeight: 800 };
    const fakeLocation = { href: 'https://example.com/settled' };
    const fakeDocument = {
      title: 'Settled',
      activeElement: null,
      getElementById: () => null,
      querySelectorAll: (sel: string) =>
        sel === '[role="option"]' && hasOption
          ? [{ getBoundingClientRect: () => ({ width: 120, height: 24, top: 40, bottom: 64 }) }]
          : [],
    };
    const fn = new Function(
      'window',
      'document',
      'location',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
      `return (${CDP_POST_ACTION_SETTLE_EXPRESSION});`,
    )(
      fakeWindow,
      fakeDocument,
      fakeLocation,
      (cb: () => void) => {
        rafCount += 1;
        rafQueue.push(cb);
        return rafCount;
      },
      (_cb: () => void, ms: number) => {
        capturedTimeoutMs = ms;
        return 1;
      },
      () => {},
    ) as (isCombo: boolean) => Promise<{ url: string; title: string; width: number; height: number }>;
    return fn(isComboboxFill);
  };

  // Standard action: 30ms timeout, resolves on 1st rAF tick
  const stdPromise = runSettle(false);
  assert.equal(capturedTimeoutMs, 30);
  assert.equal(rafCount, 1);
  rafQueue.shift()!();
  const stdResult = await stdPromise;
  assert.equal(rafCount, 1, 'Standard settle must resolve after 1 rAF, not 2');
  assert.equal(stdResult.url, 'https://example.com/settled');

  // Combobox fill: 180ms timeout, waits until visible [role="option"] appears
  hasOption = false;
  const comboPromise = runSettle(true);
  assert.equal(capturedTimeoutMs, 180);
  rafQueue.shift()!();
  assert.equal(rafCount, 2, 'Combobox settle should continue polling when no option is visible');
  hasOption = true;
  rafQueue.shift()!();
  const comboResult = await comboPromise;
  assert.equal(rafCount, 2);
  assert.equal(comboResult.title, 'Settled');
});

test('regression: CDP_POST_ACTION_SETTLE_EXPRESSION does not regress to frames >= 2 and ui_act does not restore unconditional PAGE_SUMMARY_EXPRESSION', () => {
  assert.equal(
    CDP_POST_ACTION_SETTLE_EXPRESSION.includes('frames >= 2'),
    false,
    'CDP_POST_ACTION_SETTLE_EXPRESSION must not wait for 2 animation frames',
  );
  assert.ok(
    CDP_POST_ACTION_SETTLE_EXPRESSION.includes('frames >= 1'),
    'CDP_POST_ACTION_SETTLE_EXPRESSION must use 1-rAF settle threshold',
  );
  assert.ok(
    CDP_POST_ACTION_SETTLE_EXPRESSION.includes('isComboboxFill ? 180 : 30'),
    'CDP_POST_ACTION_SETTLE_EXPRESSION must preserve 180ms combobox / 30ms standard timeout',
  );

  const mcpSrc = readFileSync(new URL('../src/mcp-runtime.ts', import.meta.url), 'utf8');
  assert.ok(
    mcpSrc.includes('getCachedTabSummary'),
    'mcp-runtime.ts must consult hostBrowser.getCachedTabSummary before PAGE_SUMMARY_EXPRESSION',
  );
  assert.ok(
    mcpSrc.includes('needsPostActionSettle'),
    'mcp-runtime.ts must gate PAGE_SUMMARY_EXPRESSION and CDP_POST_ACTION_SETTLE_EXPRESSION on needsPostActionSettle',
  );
});
