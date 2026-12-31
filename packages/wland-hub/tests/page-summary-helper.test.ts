import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  createLiveReflexActuators,
  isBlankOrNewTabPageUrl,
  isDomPageSummaryReady,
} from '../src/managed-live-reflex.js';
import {
  evalCachedPageSummary,
  pollCachedPageSummary,
  PROBE_PAGE_SUMMARY_READINESS_EXPR,
  READ_PAGE_SUMMARY_EXPR,
  READ_PAGE_SUMMARY_HELPER_EXPR,
  READ_PAGE_SUMMARY_HELPER_KEY,
  shouldDeferFullPageSummary,
  type PageSummaryCdpCommand,
  type RawDomPageSummary,
} from '../src/page-summary-helper.js';
import { buildCdpHelperKey } from '../src/ui-commitment-guard.js';

interface InstrumentedElement {
  tagName: string;
  textContent: string;
  innerText?: string;
  href?: string;
  chromeNoise?: boolean;
  visible?: boolean;
  getBoundingClientRect: () => { width: number; height: number };
  closest: (selector: string) => object | null;
  getAttribute: (name: string) => string | null;
  querySelector: () => null;
}

function createInstrumentedElement(
  opts: {
    tagName?: string;
    textContent: string;
    innerText?: string;
    href?: string;
    chromeNoise?: boolean;
    visible?: boolean;
  },
  counters: {
    closestCalls: number;
    rectCalls: number;
    innerTextCalls: number;
  },
): InstrumentedElement {
  const el: InstrumentedElement = {
    tagName: opts.tagName ?? 'A',
    textContent: opts.textContent,
    href: opts.href,
    chromeNoise: opts.chromeNoise,
    visible: opts.visible ?? true,
    closest: () => {
      counters.closestCalls += 1;
      return opts.chromeNoise ? { matched: true } : null;
    },
    getBoundingClientRect: () => {
      counters.rectCalls += 1;
      return opts.visible === false ? { width: 0, height: 0 } : { width: 120, height: 24 };
    },
    getAttribute: (name: string) => (name === 'href' ? (opts.href ?? null) : null),
    querySelector: () => null,
  };
  Object.defineProperty(el, 'innerText', {
    get() {
      counters.innerTextCalls += 1;
      return opts.innerText ?? opts.textContent;
    },
  });
  return el;
}

test('READ_PAGE_SUMMARY_HELPER_KEY is derived from buildCdpHelperKey content hash', () => {
  assert.equal(
    READ_PAGE_SUMMARY_HELPER_KEY,
    buildCdpHelperKey('__hi0ReadPageSummary', READ_PAGE_SUMMARY_HELPER_EXPR),
  );
  assert.match(READ_PAGE_SUMMARY_HELPER_KEY, /^__hi0ReadPageSummary_[0-9a-f]{12}$/);
});

test('READ_PAGE_SUMMARY_EXPR runs isChromeNoise and textContent length pre-filter before getBoundingClientRect, getComputedStyle, and innerText', () => {
  const counters = {
    closestCalls: 0,
    rectCalls: 0,
    computedStyleCalls: 0,
    innerTextCalls: 0,
  };

  // Headings: chrome-noise heading, short 1-char heading, and valid visible heading
  const noiseHeading = createInstrumentedElement(
    { tagName: 'H1', textContent: 'Navigation Header Title', chromeNoise: true },
    counters,
  );
  const shortHeading = createInstrumentedElement(
    { tagName: 'H2', textContent: ' X ', chromeNoise: false },
    counters,
  );
  const goodHeading = createInstrumentedElement(
    { tagName: 'H1', textContent: 'Main Article Heading', chromeNoise: false },
    counters,
  );

  // Links/items: chrome-noise link, short link (< 6 chars), and valid visible headline
  const noiseItem = createInstrumentedElement(
    { tagName: 'A', textContent: 'Footer Privacy Link Long Enough', chromeNoise: true },
    counters,
  );
  const shortItem = createInstrumentedElement(
    { tagName: 'A', textContent: 'Short', chromeNoise: false },
    counters,
  );
  const goodItem = createInstrumentedElement(
    { tagName: 'A', textContent: 'Breaking Engineering Headline Today', chromeNoise: false },
    counters,
  );

  const document = {
    readyState: 'complete',
    title: 'Pre-filter Order Test',
    body: null,
    querySelectorAll: (selector: string) => {
      if (selector.includes('h1, h2, h3')) {
        return [noiseHeading, shortHeading, goodHeading];
      }
      if (selector.includes('.titleline')) {
        return [noiseItem, shortItem, goodItem];
      }
      return [];
    },
  };
  const window = {
    getComputedStyle: () => {
      counters.computedStyleCalls += 1;
      return { visibility: 'visible', display: 'block', opacity: '1' };
    },
  };
  const location = { href: 'https://news.example.com/front', hostname: 'news.example.com' };

  const summary = JSON.parse(
    JSON.stringify(
      runInNewContext(READ_PAGE_SUMMARY_EXPR, {
        document,
        location,
        window,
        URL,
      }),
    ),
  ) as RawDomPageSummary;

  assert.deepEqual(summary.headings, ['Main Article Heading']);
  assert.deepEqual(summary.topItems, ['Breaking Engineering Headline Today']);

  // All 6 elements checked isChromeNoise, but ONLY the 2 passing elements invoked layout/style/innerText!
  assert.equal(counters.closestCalls, 6);
  assert.equal(counters.rectCalls, 2, 'getBoundingClientRect must be skipped for chrome-noise and short elements');
  assert.equal(counters.computedStyleCalls, 2, 'getComputedStyle must be skipped for chrome-noise and short elements');
  assert.equal(counters.innerTextCalls, 2, 'innerText must be skipped for chrome-noise and short elements');
});

test('evalCachedPageSummary installs once, reuses short warm call, and reinstalls after navigation or context destruction', async () => {
  const vmContexts = new Map<string, Record<string, unknown>>();
  const evalExpressions: string[] = [];
  let failNextWithContextDestroyed = false;

  const createFreshContext = (url: string, title: string, headingText: string) => ({
    document: {
      readyState: 'complete',
      title,
      body: null,
      querySelectorAll: (selector: string) =>
        selector.includes('h1, h2, h3')
          ? [
              {
                textContent: headingText,
                innerText: headingText,
                closest: () => null,
                getBoundingClientRect: () => ({ width: 200, height: 30 }),
              },
            ]
          : [],
    },
    location: { href: url, hostname: new URL(url).hostname },
    window: {
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    },
    URL,
  });

  vmContexts.set('tab-1', createFreshContext('https://example.com/a', 'Page A', 'Heading A'));

  const cdpCommand: PageSummaryCdpCommand = async <R = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
  ) => {
    assert.equal(method, 'Runtime.evaluate');
    const expr = String(params?.expression ?? '');
    evalExpressions.push(expr);
    if (failNextWithContextDestroyed) {
      failNextWithContextDestroyed = false;
      return { ok: false, error: 'Execution context was destroyed.' };
    }
    const ctx = vmContexts.get(targetId ?? '__default__')!;
    const value = JSON.parse(JSON.stringify(runInNewContext(expr, ctx))) as R;
    return { ok: true, result: { result: { value } } as unknown as R };
  };

  const scope = { id: 'browser-instance-1' };

  // 1. Cold call: installs helper on globalThis
  const res1 = await evalCachedPageSummary(cdpCommand, { targetId: 'tab-1', cacheScope: scope });
  assert.equal(res1.ok, true);
  assert.equal(res1.value?.title, 'Page A');
  assert.deepEqual(res1.value?.headings, ['Heading A']);
  assert.ok(evalExpressions[0].length > 5_000, 'first call should install full helper');

  // 2. Warm call (even with a freshly bound cdpCommand wrapper sharing cacheScope): sends compact call
  const boundCmd: PageSummaryCdpCommand = (m, p, tid, opts) => cdpCommand(m, p, tid, opts);
  const res2 = await evalCachedPageSummary(boundCmd, { targetId: 'tab-1', cacheScope: scope });
  assert.equal(res2.ok, true);
  assert.equal(res2.value?.title, 'Page A');
  assert.ok(
    evalExpressions[1].length < 200,
    `expected compact warm call (<200 bytes), got ${evalExpressions[1].length}`,
  );
  assert.ok(evalExpressions[1].includes(READ_PAGE_SUMMARY_HELPER_KEY));

  // 3. Simulate navigation resetting globalThis (missing helper sentinel -> automatic reinstall)
  vmContexts.set('tab-1', createFreshContext('https://example.com/b', 'Page B', 'Heading B'));
  const res3 = await evalCachedPageSummary(cdpCommand, { targetId: 'tab-1', cacheScope: scope });
  assert.equal(res3.ok, true);
  assert.equal(res3.value?.title, 'Page B');
  assert.deepEqual(res3.value?.headings, ['Heading B']);
  assert.equal(evalExpressions.length, 4, 'warm miss should trigger immediate reinstall');
  assert.ok(evalExpressions[2].length < 200);
  assert.ok(evalExpressions[3].length > 5_000);

  // 4. Simulate Execution context was destroyed error on warm call -> automatic reinstall without throwing
  failNextWithContextDestroyed = true;
  const res4 = await evalCachedPageSummary(cdpCommand, { targetId: 'tab-1', cacheScope: scope });
  assert.equal(res4.ok, true);
  assert.equal(res4.value?.title, 'Page B');
  assert.equal(evalExpressions.length, 6);
  assert.ok(evalExpressions[4].length < 200);
  assert.ok(evalExpressions[5].length > 5_000);
});

test('pollCachedPageSummary gates loading/blank/previousUrl polls with compact readiness probe and runs deadline fallback', async () => {
  // Part A: loading -> blank -> previousUrl -> ready
  const expressions: string[] = [];
  let pollStep = 0;
  const cdpCommand: PageSummaryCdpCommand = async <R = unknown>(
    _method: string,
    params?: Record<string, unknown>,
  ) => {
    const expr = String(params?.expression ?? '');
    expressions.push(expr);
    if (expr === PROBE_PAGE_SUMMARY_READINESS_EXPR) {
      pollStep += 1;
      if (pollStep === 1) {
        return {
          ok: true,
          result: { result: { value: { readyState: 'loading', url: 'https://target.example/' } } } as unknown as R,
        };
      }
      if (pollStep === 2) {
        return {
          ok: true,
          result: { result: { value: { readyState: 'complete', url: 'about:blank' } } } as unknown as R,
        };
      }
      if (pollStep === 3) {
        return {
          ok: true,
          result: { result: { value: { readyState: 'complete', url: 'https://prev.example/' } } } as unknown as R,
        };
      }
      return {
        ok: true,
        result: { result: { value: { readyState: 'interactive', url: 'https://target.example/' } } } as unknown as R,
      };
    }
    return {
      ok: true,
      result: {
        result: {
          value: {
            readyState: 'interactive',
            url: 'https://target.example/',
            title: 'Target Loaded',
            headings: ['Target Headline'],
            topItems: [],
            organicLinks: [],
            textPreview: '',
          },
        },
      } as unknown as R,
    };
  };

  const summary = await pollCachedPageSummary(cdpCommand, {
    targetId: 'tab-gate',
    expectedUrl: 'https://target.example/',
    previousUrl: 'https://prev.example/',
    deadline: Date.now() + 1_000,
    pollIntervalMs: 5,
    isBlankUrl: isBlankOrNewTabPageUrl,
    isSummaryReady: isDomPageSummaryReady,
  });

  assert.equal(summary?.title, 'Target Loaded');
  assert.deepEqual(summary?.headings, ['Target Headline']);
  // First 4 calls were compact readiness probes; only the 5th call ran full DOM extraction!
  assert.equal(expressions.length, 5);
  assert.equal(expressions[0], PROBE_PAGE_SUMMARY_READINESS_EXPR);
  assert.equal(expressions[1], PROBE_PAGE_SUMMARY_READINESS_EXPR);
  assert.equal(expressions[2], PROBE_PAGE_SUMMARY_READINESS_EXPR);
  assert.equal(expressions[3], PROBE_PAGE_SUMMARY_READINESS_EXPR);
  assert.ok(expressions[4].includes(READ_PAGE_SUMMARY_HELPER_KEY));

  // Part B: deadline expires while page is still loading -> performs one final fallback extraction
  const fallbackExprs: string[] = [];
  const loadingCdp: PageSummaryCdpCommand = async <R = unknown>(
    _method: string,
    params?: Record<string, unknown>,
  ) => {
    const expr = String(params?.expression ?? '');
    fallbackExprs.push(expr);
    if (expr === PROBE_PAGE_SUMMARY_READINESS_EXPR) {
      return {
        ok: true,
        result: { result: { value: { readyState: 'loading', url: 'https://slow.example/' } } } as unknown as R,
      };
    }
    return {
      ok: true,
      result: {
        result: {
          value: {
            readyState: 'loading',
            url: 'https://slow.example/',
            title: 'Partial Slow Title',
            headings: ['Partial Heading'],
            topItems: [],
            organicLinks: [],
            textPreview: '',
          },
        },
      } as unknown as R,
    };
  };

  const fallbackSummary = await pollCachedPageSummary(loadingCdp, {
    targetId: 'tab-slow',
    expectedUrl: 'https://slow.example/',
    deadline: Date.now() + 20,
    pollIntervalMs: 10,
    isBlankUrl: isBlankOrNewTabPageUrl,
    isSummaryReady: isDomPageSummaryReady,
  });

  assert.equal(fallbackSummary?.title, 'Partial Slow Title');
  assert.deepEqual(fallbackSummary?.headings, ['Partial Heading']);
  assert.ok(fallbackExprs.length >= 2);
  assert.equal(fallbackExprs[0], PROBE_PAGE_SUMMARY_READINESS_EXPR);
  assert.ok(
    fallbackExprs[fallbackExprs.length - 1].includes(READ_PAGE_SUMMARY_HELPER_KEY),
    'final call after deadline expiry must extract best-effort summary',
  );
});

test('shouldDeferFullPageSummary matches isDomPageSummaryReady deferral semantics', () => {
  assert.equal(
    shouldDeferFullPageSummary({ readyState: 'loading', url: 'https://a.example/' }, 'https://a.example/', undefined, isBlankOrNewTabPageUrl),
    true,
  );
  assert.equal(
    shouldDeferFullPageSummary({ readyState: 'complete', url: 'about:blank' }, 'https://a.example/', undefined, isBlankOrNewTabPageUrl),
    true,
  );
  assert.equal(
    shouldDeferFullPageSummary({ readyState: 'complete', url: 'https://prev.example/' }, 'https://next.example/', 'https://prev.example/', isBlankOrNewTabPageUrl),
    true,
  );
  assert.equal(
    shouldDeferFullPageSummary({ readyState: 'interactive', url: 'https://next.example/' }, 'https://next.example/', 'https://prev.example/', isBlankOrNewTabPageUrl),
    false,
  );
});

test('managed-live-reflex read_page reuses cached page summary helper across calls on the same hostBrowser', async () => {
  const summaryExpressions: string[] = [];
  const ctx = {
    document: {
      readyState: 'complete',
      title: 'Cached Reflex Page',
      body: null,
      querySelectorAll: (selector: string) =>
        selector.includes('h1, h2, h3')
          ? [
              {
                textContent: 'Reflex Heading',
                innerText: 'Reflex Heading',
                closest: () => null,
                getBoundingClientRect: () => ({ width: 200, height: 30 }),
              },
            ]
          : [],
    },
    location: { href: 'https://reflex.example/', hostname: 'reflex.example' },
    window: {
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    },
    URL,
  };

  const hostBrowser = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveTabId: () => 'tab-reflex',
    launchApp: async () => ({ ok: true }),
    cdpTargets: async () => [
      { targetId: 'tab-reflex', type: 'page', title: 'Cached Reflex Page', url: 'https://reflex.example/' },
    ],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes(READ_PAGE_SUMMARY_HELPER_KEY)) {
          summaryExpressions.push(expr);
          const value = JSON.parse(JSON.stringify(runInNewContext(expr, ctx)));
          return { ok: true, result: { result: { value } } as unknown as T };
        }
        // Interactive state probe
        return {
          ok: true,
          result: {
            result: {
              value: {
                __hi0InteractiveProbe: true,
                url: 'https://reflex.example/',
                title: 'Cached Reflex Page',
                scrollY: 0,
                viewportW: 1280,
                viewportH: 800,
                activeDialog: null,
                visibleButtons: [],
                hasPasswordField: false,
                liveStateSummary: '',
                stateSig: 'sig-1',
              },
            },
          } as unknown as T,
        };
      }
      return { ok: true };
    },
  };

  const actuators = createLiveReflexActuators({ hostBrowser });
  const r1 = await actuators.browserAction({ sessionId: 'test-session', action: 'read_page' });
  const r2 = await actuators.browserAction({ sessionId: 'test-session', action: 'read_page' });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.title, 'Cached Reflex Page');
  assert.equal(r2.title, 'Cached Reflex Page');
  assert.equal(summaryExpressions.length, 2);
  assert.ok(summaryExpressions[0].length > 5_000, 'first read_page installs helper');
  assert.ok(summaryExpressions[1].length < 200, 'second read_page reuses cached helper');
});

test('READ_PAGE_SUMMARY_EXPR output JSON matches baseline across portal, search, and sparse SPA fixtures', () => {
  // Baseline extractor using pre-change check ordering (!isVisible(el) || isChromeNoise(el))
  const BASELINE_EXPR = READ_PAGE_SUMMARY_EXPR
    .replace(
      'if (isChromeNoise(el)) continue;\n    if (!hasMinText(el, 2)) continue;\n    if (!isVisible(el)) continue;',
      'if (!isVisible(el) || isChromeNoise(el)) continue;',
    )
    .replace(
      'if (isChromeNoise(el)) continue;\n      if (!hasMinText(el, minLen)) continue;\n      if (!isVisible(el)) continue;',
      'if (!isVisible(el) || isChromeNoise(el)) continue;',
    );

  const mkEl = (opts: {
    tagName?: string;
    text: string;
    href?: string;
    chromeNoise?: boolean;
    visible?: boolean;
    snippet?: string;
  }) => ({
    tagName: opts.tagName ?? 'A',
    textContent: opts.text,
    innerText: opts.text,
    href: opts.href ?? '',
    closest: () => (opts.chromeNoise ? {} : null),
    getBoundingClientRect: () =>
      opts.visible === false ? { width: 0, height: 0 } : { width: 140, height: 22 },
    getAttribute: (k: string) => (k === 'href' ? (opts.href ?? null) : null),
    querySelector: (sel: string) => {
      if (sel.includes('a[') && opts.href) {
        return {
          textContent: opts.text,
          innerText: opts.text,
          href: opts.href,
          getAttribute: (k: string) => (k === 'href' ? opts.href! : null),
        };
      }
      if (sel.includes('snippet') && opts.snippet) {
        return { textContent: opts.snippet, innerText: opts.snippet };
      }
      return null;
    },
  });

  const window = {
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  };

  // 1. Portal fixture
  const portalDoc = {
    readyState: 'complete',
    title: 'Global News Portal',
    body: null,
    querySelectorAll: (sel: string) => {
      if (sel.includes('h1, h2, h3')) {
        return [
          mkEl({ tagName: 'H1', text: 'Site Nav Brand', chromeNoise: true }),
          mkEl({ tagName: 'H1', text: 'Top Stories Today' }),
          mkEl({ tagName: 'H2', text: 'Hidden Promo', visible: false }),
          mkEl({ tagName: 'H2', text: 'Markets & Tech' }),
        ];
      }
      if (sel.includes('.titleline')) {
        return [
          mkEl({ text: 'Sign in', chromeNoise: true }),
          mkEl({ text: 'More' }),
          mkEl({ text: 'Open-Source Browser Engine Cuts Latency in Half' }),
          mkEl({ text: 'Cloud Infrastructure Benchmarks Reach New Peak' }),
          mkEl({ text: 'Hidden Draft Story', visible: false }),
        ];
      }
      return [];
    },
  };
  const portalLoc = { href: 'https://portal.example.com/', hostname: 'portal.example.com' };
  const portalNew = JSON.stringify(
    runInNewContext(READ_PAGE_SUMMARY_EXPR, { document: portalDoc, location: portalLoc, window, URL }),
  );
  const portalBase = JSON.stringify(
    runInNewContext(BASELINE_EXPR, { document: portalDoc, location: portalLoc, window, URL }),
  );
  assert.equal(portalNew, portalBase);

  // 2. Search fixture
  const searchDoc = {
    readyState: 'complete',
    title: 'wayland hdr - DuckDuckGo',
    body: null,
    querySelectorAll: (sel: string) => {
      if (sel.includes('article[data-testid="result"]')) {
        return [
          mkEl({
            tagName: 'ARTICLE',
            text: 'Wayland Color Management Protocol',
            href: 'https://wayland.freedesktop.org/docs/color-management',
            snippet: 'Official Wayland HDR and wide color gamut specification.',
          }),
          mkEl({
            tagName: 'ARTICLE',
            text: 'Linux HDR Compositor Guide',
            href: 'https://wiki.archlinux.org/title/HDR_monitor_support',
            snippet: 'How to configure HDR output on modern Wayland compositors.',
          }),
        ];
      }
      return [];
    },
  };
  const searchLoc = { href: 'https://duckduckgo.com/?q=wayland+hdr', hostname: 'duckduckgo.com' };
  const searchNew = JSON.stringify(
    runInNewContext(READ_PAGE_SUMMARY_EXPR, { document: searchDoc, location: searchLoc, window, URL }),
  );
  const searchBase = JSON.stringify(
    runInNewContext(BASELINE_EXPR, { document: searchDoc, location: searchLoc, window, URL }),
  );
  assert.equal(searchNew, searchBase);

  // 3. Sparse SPA fixture (triggers bounded textPreview walk)
  const textNode = { nodeType: 3, nodeValue: 'Sparse SPA dashboard body with live telemetry metrics.', nextSibling: null, parentNode: null as unknown };
  const pNode = { nodeType: 1, tagName: 'P', getAttribute: () => null, firstChild: textNode, nextSibling: null, parentNode: null as unknown };
  const bodyNode = { nodeType: 1, tagName: 'BODY', getAttribute: () => null, firstChild: pNode, nextSibling: null, parentNode: null, innerText: '' };
  textNode.parentNode = pNode;
  pNode.parentNode = bodyNode;
  const sparseDoc = {
    readyState: 'complete',
    title: 'Sparse SPA',
    body: bodyNode,
    querySelectorAll: () => [],
  };
  const sparseLoc = { href: 'https://spa.example.com/app', hostname: 'spa.example.com' };
  const sparseNew = JSON.stringify(
    runInNewContext(READ_PAGE_SUMMARY_EXPR, { document: sparseDoc, location: sparseLoc, window, URL }),
  );
  const sparseBase = JSON.stringify(
    runInNewContext(BASELINE_EXPR, { document: sparseDoc, location: sparseLoc, window, URL }),
  );
  assert.equal(sparseNew, sparseBase);
});
