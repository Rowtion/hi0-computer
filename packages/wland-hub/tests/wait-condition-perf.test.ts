import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostEgressProxy } from '../src/egress-proxy.js';
import { detectHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { CDP_WAIT_CONDITION_EXPRESSION } from '../src/runtime/cdp-dom-engine.js';

const LIVE_BROWSER = detectHostBrowser();

test(
  'Live headless Chromium E2E: CDP_WAIT_CONDITION_EXPRESSION coalesces mutations, caches nested roots, short-circuits predicates, and cleans up resources',
  { skip: !LIVE_BROWSER },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-wait-perf-'));
    const server = http.createServer((req, res) => {
      if (req.url === '/large.html') {
        // 3,268-node page with no shadow roots or iframes
        const items: string[] = [];
        for (let i = 0; i < 3260; i += 1) {
          items.push(`<span class="n" data-i="${i}">x</span>`);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Large Fixture</title></head><body>
          <div id="mut-target" data-tick="0">Ready</div>
          <div id="hidden-box" style="display:none">Secret Hidden Text</div>
          <div id="grid">${items.join('')}</div>
        </body></html>`);
        return;
      }
      if (req.url === '/nested-frame.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><div id="frame-root">Initial Frame</div></body></html>`);
        return;
      }
      if (req.url === '/nested.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Nested Fixture</title></head><body>
          <div id="shadow-host"></div>
          <iframe id="child-frame" src="/nested-frame.html"></iframe>
          <script>
            const host = document.getElementById('shadow-host');
            window.__sr = host.attachShadow({ mode: 'open' });
            window.__sr.innerHTML = '<div id="sr-init">Initial Shadow</div>';
          </script>
        </body></html>`);
        return;
      }
      if (req.url === '/large-shadow.html') {
        // 3,268-node page with #shadow-host open shadow root
        const items: string[] = [];
        for (let i = 0; i < 3260; i += 1) {
          items.push(`<span class="n" data-i="${i}">x</span>`);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Large Shadow Fixture</title></head><body>
          <div id="mut-target" data-tick="0">Ready</div>
          <div id="vis-hidden" style="visibility:hidden">Invisible Visibility Text</div>
          <div id="ws-box">Hello   \n   World</div>
          <div id="line-a">Line A</div><div id="line-b">Line B</div>
          <div id="shadow-host"></div>
          <div id="grid">${items.join('')}</div>
          <script>
            const host = document.getElementById('shadow-host');
            window.__sr = host.attachShadow({ mode: 'open' });
            window.__sr.innerHTML = '<div id="sr-init">Initial Shadow</div>';
          </script>
        </body></html>`);
        return;
      }
      if (req.url === '/dynamic-frame.html') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body><div id="dyn-frame-body">Loaded Dynamic Iframe</div></body></html>`);
        }, 30);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Blank</title></head><body><div id="ok">Hello</div></body></html>');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const egress = new HostEgressProxy({
      getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      allowLoopbackForTest: true,
    });
    await egress.startBrowserListener(0);

    const mgr = new HostBrowserManager({
      profileDir: join(dir, 'profile'),
      downloadsDir: join(dir, 'downloads'),
      spaceDir: dir,
      egressProxy: egress,
      startupTimeoutMs: process.platform === 'win32' ? 60_000 : 30_000,
      isAllowedLoopbackUrl: (u) => u.hostname === '127.0.0.1' && Number(u.port) === port,
    });

    const evalValue = async <T>(tabId: string, expression: string): Promise<T> => {
      const res = await mgr.cdpCommand<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(res.ok, true, `CDP eval failed: ${JSON.stringify(res)}`);
      assert.equal(
        res.result?.exceptionDetails,
        undefined,
        `Page exception: ${JSON.stringify(res.result?.exceptionDetails)}`,
      );
      return res.result?.result?.value as T;
    };

    const waitForPageReady = async (tabId: string, expectedPath: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ready = await evalValue<boolean>(
          tabId,
          `location.pathname === ${JSON.stringify(expectedPath)} && document.readyState === 'complete'`,
        );
        if (ready) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for ${expectedPath} to finish loading`);
    };

    try {
      await mgr.ensureStarted();
      const tabs = await mgr.listTabs();
      const tabId = tabs.activeTabId ?? tabs.tabs[0]!.targetId;

      // 1. Navigate to 3,268-node page
      const navLarge = await mgr.navigate(tabId, `${baseUrl}/large.html`);
      assert.equal(navLarge.ok, true);
      await waitForPageReady(tabId, '/large.html');

      // 1a. Immediate synchronous match attaches zero observers, timers, or window listeners
      const immediateRes = await evalValue<{
        result: { matched: boolean; url: string; title: string; hasSelector: boolean };
        observersCreated: number;
        timersCreated: number;
        intervalsCreated: number;
        rafsCreated: number;
        listenersAdded: number;
      }>(
        tabId,
        `(async () => {
          let observersCreated = 0;
          let timersCreated = 0;
          let intervalsCreated = 0;
          let rafsCreated = 0;
          let listenersAdded = 0;
          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout;
          const origSI = window.setInterval;
          const origRAF = window.requestAnimationFrame;
          const origAEL = window.addEventListener.bind(window);
          window.MutationObserver = class extends OrigMO {
            constructor(cb) { super(cb); observersCreated += 1; }
          };
          window.setTimeout = (...args) => { timersCreated += 1; return origST(...args); };
          window.setInterval = (...args) => { intervalsCreated += 1; return origSI(...args); };
          window.requestAnimationFrame = (...args) => { rafsCreated += 1; return origRAF(...args); };
          window.addEventListener = (...args) => { listenersAdded += 1; return origAEL(...args); };
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const result = await fn('Ready', '#mut-target', '/large.html', 1000);
            return { result, observersCreated, timersCreated, intervalsCreated, rafsCreated, listenersAdded };
          } finally {
            window.MutationObserver = OrigMO;
            window.setTimeout = origST;
            window.setInterval = origSI;
            window.requestAnimationFrame = origRAF;
            window.addEventListener = origAEL;
          }
        })()`,
      );
      assert.equal(immediateRes.result.matched, true);
      assert.equal(immediateRes.result.hasSelector, true);
      assert.equal(immediateRes.observersCreated, 0);
      assert.equal(immediateRes.timersCreated, 0);
      assert.equal(immediateRes.intervalsCreated, 0);
      assert.equal(immediateRes.rafsCreated, 0);
      assert.equal(immediateRes.listenersAdded, 0);

      // 1b. Invalid CSS selector returns invalidSelector immediately even when urlContains does not match
      const invalidSelRes = await evalValue<{
        matched: boolean;
        invalidSelector?: boolean;
        error?: string;
        url: string;
        title: string;
      }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Ready', '[[[invalid', '/does-not-match-url', 1000)`,
      );
      assert.equal(invalidSelRes.matched, false);
      assert.equal(invalidSelRes.invalidSelector, true);
      assert.ok(invalidSelRes.error && invalidSelRes.error.length > 0);
      assert.ok(invalidSelRes.url.includes('/large.html'));
      assert.equal(invalidSelRes.title, 'Large Fixture');

      // 1c. 35 rapid attribute mutations over 350ms on 3,268-node page:
      //     <= 15 coalesced checks, 0 repeated wildcard scans after initialization,
      //     innerText skipped when selector misses, and full cleanup on timeout
      const burstRes = await evalValue<{
        nodeCount: number;
        result: { matched: boolean };
        wildcardScans: number;
        selectorChecks: number;
        innerTextReads: number;
        activeObservers: number;
        activeTimers: number;
        activeIntervals: number;
        activeRafs: number;
        activeListeners: number;
      }>(
        tabId,
        `(async () => {
          const nodeCount = document.querySelectorAll('*').length;
          let wildcardScans = 0;
          let selectorChecks = 0;
          let innerTextReads = 0;
          let activeObservers = 0;
          const activeTimerSet = new Set();
          const activeIntervalSet = new Set();
          const activeRafSet = new Set();
          let activeListeners = 0;

          const origQSA = document.querySelectorAll.bind(document);
          const origQS = document.querySelector.bind(document);
          const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout.bind(window);
          const origCT = window.clearTimeout.bind(window);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const origRAF = window.requestAnimationFrame.bind(window);
          const origCAF = window.cancelAnimationFrame.bind(window);
          const origAEL = window.addEventListener.bind(window);
          const origREL = window.removeEventListener.bind(window);

          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          document.querySelector = (sel) => {
            if (sel === '#never-appears') selectorChecks += 1;
            return origQS(sel);
          };
          if (innerTextDesc && innerTextDesc.get) {
            Object.defineProperty(document.body, 'innerText', {
              configurable: true,
              get() {
                innerTextReads += 1;
                return innerTextDesc.get.call(this);
              },
            });
          }
          window.MutationObserver = class extends OrigMO {
            observe(...args) { activeObservers += 1; return super.observe(...args); }
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); return super.disconnect(); }
          };
          window.setTimeout = (cb, ms, ...args) => {
            const id = origST((...cbArgs) => {
              activeTimerSet.delete(id);
              cb(...cbArgs);
            }, ms, ...args);
            activeTimerSet.add(id);
            return id;
          };
          window.clearTimeout = (id) => { activeTimerSet.delete(id); return origCT(id); };
          window.setInterval = (cb, ms, ...args) => {
            const id = origSI(cb, ms, ...args);
            activeIntervalSet.add(id);
            return id;
          };
          window.clearInterval = (id) => { activeIntervalSet.delete(id); return origCI(id); };
          window.requestAnimationFrame = (cb) => {
            const id = origRAF((ts) => {
              activeRafSet.delete(id);
              cb(ts);
            });
            activeRafSet.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => { activeRafSet.delete(id); return origCAF(id); };
          window.addEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners += 1;
            return origAEL(type, fn, opts);
          };
          window.removeEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners = Math.max(0, activeListeners - 1);
            return origREL(type, fn, opts);
          };

          const target = document.getElementById('mut-target');
          let mutTimer = null;
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Never Present Text', '#never-appears', '', 370);
            let count = 0;
            mutTimer = origSI(() => {
              count += 1;
              target.setAttribute('data-tick', String(count));
              if (count >= 35) {
                origCI(mutTimer);
                mutTimer = null;
              }
            }, 10);
            const result = await waitPromise;
            return {
              nodeCount,
              result,
              wildcardScans,
              selectorChecks,
              innerTextReads,
              activeObservers,
              activeTimers: activeTimerSet.size,
              activeIntervals: activeIntervalSet.size,
              activeRafs: activeRafSet.size,
              activeListeners,
            };
          } finally {
            if (mutTimer !== null) origCI(mutTimer);
            document.querySelectorAll = origQSA;
            document.querySelector = origQS;
            delete document.body.innerText;
            window.MutationObserver = OrigMO;
            window.setTimeout = origST;
            window.clearTimeout = origCT;
            window.setInterval = origSI;
            window.clearInterval = origCI;
            window.requestAnimationFrame = origRAF;
            window.cancelAnimationFrame = origCAF;
            window.addEventListener = origAEL;
            window.removeEventListener = origREL;
          }
        })()`,
      );
      assert.ok(burstRes.nodeCount >= 3260, `Expected >= 3260 nodes, got ${burstRes.nodeCount}`);
      assert.equal(burstRes.result.matched, false);
      assert.equal(
        burstRes.wildcardScans,
        1,
        `Expected exactly 1 initial wildcard scan (0 repeated during attribute mutations), got ${burstRes.wildcardScans}`,
      );
      // Initial check + coalesced checks + final deadline check; coalesced checks <= 15
      assert.ok(
        burstRes.selectorChecks <= 17,
        `Expected <= 17 total checks (<= 15 coalesced), got ${burstRes.selectorChecks}`,
      );
      assert.equal(
        burstRes.innerTextReads,
        0,
        `Expected 0 innerText reads when selector is unmet, got ${burstRes.innerTextReads}`,
      );
      assert.equal(burstRes.activeObservers, 0, 'MutationObserver should be disconnected');
      assert.equal(burstRes.activeTimers, 0, 'All timeouts should be cleared');
      assert.equal(burstRes.activeIntervals, 0, 'All intervals should be cleared');
      assert.equal(burstRes.activeRafs, 0, 'All animation frames should be cancelled');
      assert.equal(burstRes.activeListeners, 0, 'All window listeners should be removed');

      // 1d. Hidden text does NOT match needleText (innerText visibility semantics preserved)
      const hiddenRes = await evalValue<{ matched: boolean }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Secret Hidden Text', '', '', 80)`,
      );
      assert.equal(hiddenRes.matched, false);

      // 1e. Unmet urlContains short-circuits selector (after initial validation) and innerText during mutations
      const urlShortCircuitRes = await evalValue<{
        result: { matched: boolean };
        selectorChecks: number;
        innerTextReads: number;
      }>(
        tabId,
        `(async () => {
          let selectorChecks = 0;
          let innerTextReads = 0;
          const origQS = document.querySelector.bind(document);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
          document.querySelector = (sel) => {
            if (sel === '#mut-target') selectorChecks += 1;
            return origQS(sel);
          };
          if (innerTextDesc && innerTextDesc.get) {
            Object.defineProperty(document.body, 'innerText', {
              configurable: true,
              get() {
                innerTextReads += 1;
                return innerTextDesc.get.call(this);
              },
            });
          }
          const target = document.getElementById('mut-target');
          let mutTimer = null;
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const p = fn('Ready', '#mut-target', '/never-matches-url', 150);
            let n = 0;
            mutTimer = origSI(() => {
              n += 1;
              target.setAttribute('data-url-tick', String(n));
              if (n >= 10) {
                origCI(mutTimer);
                mutTimer = null;
              }
            }, 10);
            const result = await p;
            return { result, selectorChecks, innerTextReads };
          } finally {
            if (mutTimer !== null) origCI(mutTimer);
            document.querySelector = origQS;
            delete document.body.innerText;
          }
        })()`,
      );
      assert.equal(urlShortCircuitRes.result.matched, false);
      assert.equal(
        urlShortCircuitRes.selectorChecks,
        1,
        `Expected selector to be validated once on initial check and skipped while urlContains is unmet, got ${urlShortCircuitRes.selectorChecks}`,
      );
      assert.equal(urlShortCircuitRes.innerTextReads, 0);

      // 1f. history.pushState URL change detected via fallback poll with zero DOM mutations, and resources cleaned up on match
      const pushStateRes = await evalValue<{
        result: { matched: boolean; url: string };
        activeObservers: number;
        activeTimers: number;
        activeIntervals: number;
        activeRafs: number;
        activeListeners: number;
      }>(
        tabId,
        `(async () => {
          let activeObservers = 0;
          const activeTimerSet = new Set();
          const activeIntervalSet = new Set();
          const activeRafSet = new Set();
          let activeListeners = 0;
          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout.bind(window);
          const origCT = window.clearTimeout.bind(window);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const origRAF = window.requestAnimationFrame.bind(window);
          const origCAF = window.cancelAnimationFrame.bind(window);
          const origAEL = window.addEventListener.bind(window);
          const origREL = window.removeEventListener.bind(window);

          window.MutationObserver = class extends OrigMO {
            observe(...args) { activeObservers += 1; return super.observe(...args); }
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); return super.disconnect(); }
          };
          window.setTimeout = (cb, ms, ...args) => {
            const id = origST((...cbArgs) => {
              activeTimerSet.delete(id);
              cb(...cbArgs);
            }, ms, ...args);
            activeTimerSet.add(id);
            return id;
          };
          window.clearTimeout = (id) => { activeTimerSet.delete(id); return origCT(id); };
          window.setInterval = (cb, ms, ...args) => {
            const id = origSI(cb, ms, ...args);
            activeIntervalSet.add(id);
            return id;
          };
          window.clearInterval = (id) => { activeIntervalSet.delete(id); return origCI(id); };
          window.requestAnimationFrame = (cb) => {
            const id = origRAF((ts) => {
              activeRafSet.delete(id);
              cb(ts);
            });
            activeRafSet.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => { activeRafSet.delete(id); return origCAF(id); };
          window.addEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners += 1;
            return origAEL(type, fn, opts);
          };
          window.removeEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners = Math.max(0, activeListeners - 1);
            return origREL(type, fn, opts);
          };
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const p = fn('Ready', '#mut-target', '/pushed-route', 500);
            origST(() => history.pushState({}, '', '/pushed-route'), 30);
            const result = await p;
            return {
              result,
              activeObservers,
              activeTimers: activeTimerSet.size,
              activeIntervals: activeIntervalSet.size,
              activeRafs: activeRafSet.size,
              activeListeners,
            };
          } finally {
            window.MutationObserver = OrigMO;
            window.setTimeout = origST;
            window.clearTimeout = origCT;
            window.setInterval = origSI;
            window.clearInterval = origCI;
            window.requestAnimationFrame = origRAF;
            window.cancelAnimationFrame = origCAF;
            window.addEventListener = origAEL;
            window.removeEventListener = origREL;
          }
        })()`,
      );
      assert.equal(pushStateRes.result.matched, true);
      assert.ok(pushStateRes.result.url.includes('/pushed-route'));
      assert.equal(pushStateRes.activeObservers, 0);
      assert.equal(pushStateRes.activeTimers, 0);
      assert.equal(pushStateRes.activeIntervals, 0);
      assert.equal(pushStateRes.activeRafs, 0);
      assert.equal(pushStateRes.activeListeners, 0);

      // 2. Navigate to nested Shadow DOM + same-origin iframe fixture
      const navNested = await mgr.navigate(tabId, `${baseUrl}/nested.html`);
      assert.equal(navNested.ok, true);

      // Wait for iframe to load its initial content first
      const iframeReady = await evalValue<{ matched: boolean }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Initial Frame', '', '', 1500)`,
      );
      assert.equal(iframeReady.matched, true);

      // 2a. Insert selector in open shadow root and text in same-origin iframe;
      //     verify matched=true and wake latency <= 60ms (with small timer jitter allowance)
      const nestedWake = await evalValue<{
        result: { matched: boolean; hasSelector: boolean };
        wakeLatencyMs: number;
      }>(
        tabId,
        `(async () => {
          const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
          const waitPromise = fn('Dynamic Iframe Text', '#dynamic-shadow-el', '', 2000);
          let insertedAt = 0;
          setTimeout(() => {
            const el = document.createElement('button');
            el.id = 'dynamic-shadow-el';
            el.textContent = 'Shadow Ready';
            window.__sr.appendChild(el);
            const frameDoc = document.getElementById('child-frame').contentDocument;
            const p = frameDoc.createElement('p');
            p.textContent = 'Dynamic Iframe Text';
            frameDoc.body.appendChild(p);
            insertedAt = performance.now();
          }, 90);
          const result = await waitPromise;
          const wakeLatencyMs = performance.now() - insertedAt;
          return { result, wakeLatencyMs };
        })()`,
      );
      assert.equal(nestedWake.result.matched, true);
      assert.equal(nestedWake.result.hasSelector, true);
      assert.ok(
        nestedWake.wakeLatencyMs <= 95,
        `Expected nested Shadow DOM + iframe wake latency near <=60ms, got ${nestedWake.wakeLatencyMs.toFixed(1)}ms`,
      );

      // 2b. Verify childList invalidation discovers a newly added shadow host on a page that started without any
      await mgr.navigate(tabId, `${baseUrl}/`);
      const dynamicHostRes = await evalValue<{
        result: { matched: boolean };
        wakeLatencyMs: number;
      }>(
        tabId,
        `(async () => {
          const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
          const waitPromise = fn('Brand New Shadow', '#new-shadow-btn', '', 1500);
          let insertedAt = 0;
          setTimeout(() => {
            const host = document.createElement('div');
            const sr = host.attachShadow({ mode: 'open' });
            sr.innerHTML = '<button id="new-shadow-btn">Brand New Shadow</button>';
            insertedAt = performance.now();
            document.body.appendChild(host);
          }, 60);
          const result = await waitPromise;
          const wakeLatencyMs = performance.now() - insertedAt;
          return { result, wakeLatencyMs };
        })()`,
      );
      assert.equal(dynamicHostRes.result.matched, true);
      assert.ok(
        dynamicHostRes.wakeLatencyMs <= 60,
        `Expected main-document childList wake latency <= 60ms, got ${dynamicHostRes.wakeLatencyMs.toFixed(1)}ms`,
      );

      // 3. Idle 3,268-node page with #shadow-host:
      //    at most 1 querySelectorAll('*') call, 0 body.innerText reads, < 25ms shadow wake latency, full cleanup
      const navLargeShadow = await mgr.navigate(tabId, `${baseUrl}/large-shadow.html`);
      assert.equal(navLargeShadow.ok, true);
      await waitForPageReady(tabId, '/large-shadow.html');

      const idleShadowRes = await evalValue<{
        nodeCount: number;
        result: { matched: boolean };
        wildcardScans: number;
        innerTextReads: number;
        wakeLatencyMs: number;
        activeObservers: number;
        activeTimers: number;
        activeIntervals: number;
        activeRafs: number;
        activeListeners: number;
      }>(
        tabId,
        `(async () => {
          const nodeCount = document.querySelectorAll('*').length;
          let wildcardScans = 0;
          let innerTextReads = 0;
          let activeObservers = 0;
          const activeTimerSet = new Set();
          const activeIntervalSet = new Set();
          const activeRafSet = new Set();
          let activeListeners = 0;

          const origQSA = document.querySelectorAll.bind(document);
          const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout.bind(window);
          const origCT = window.clearTimeout.bind(window);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const origRAF = window.requestAnimationFrame.bind(window);
          const origCAF = window.cancelAnimationFrame.bind(window);
          const origAEL = window.addEventListener.bind(window);
          const origREL = window.removeEventListener.bind(window);

          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          if (innerTextDesc && innerTextDesc.get) {
            Object.defineProperty(document.body, 'innerText', {
              configurable: true,
              get() {
                innerTextReads += 1;
                return innerTextDesc.get.call(this);
              },
            });
          }
          window.MutationObserver = class extends OrigMO {
            observe(...args) { activeObservers += 1; return super.observe(...args); }
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); return super.disconnect(); }
          };
          window.setTimeout = (cb, ms, ...args) => {
            const id = origST((...cbArgs) => { activeTimerSet.delete(id); cb(...cbArgs); }, ms, ...args);
            activeTimerSet.add(id);
            return id;
          };
          window.clearTimeout = (id) => { activeTimerSet.delete(id); return origCT(id); };
          window.setInterval = (cb, ms, ...args) => {
            const id = origSI(cb, ms, ...args);
            activeIntervalSet.add(id);
            return id;
          };
          window.clearInterval = (id) => { activeIntervalSet.delete(id); return origCI(id); };
          window.requestAnimationFrame = (cb) => {
            const id = origRAF((ts) => { activeRafSet.delete(id); cb(ts); });
            activeRafSet.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => { activeRafSet.delete(id); return origCAF(id); };
          window.addEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners += 1;
            return origAEL(type, fn, opts);
          };
          window.removeEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners = Math.max(0, activeListeners - 1);
            return origREL(type, fn, opts);
          };

          let insertedAt = 0;
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Shadow Ready Now', '', '', 1500);
            origST(() => {
              const p = document.createElement('p');
              p.textContent = 'Shadow Ready Now';
              insertedAt = performance.now();
              window.__sr.appendChild(p);
            }, 200);
            const result = await waitPromise;
            const wakeLatencyMs = performance.now() - insertedAt;
            return {
              nodeCount,
              result,
              wildcardScans,
              innerTextReads,
              wakeLatencyMs,
              activeObservers,
              activeTimers: activeTimerSet.size,
              activeIntervals: activeIntervalSet.size,
              activeRafs: activeRafSet.size,
              activeListeners,
            };
          } finally {
            document.querySelectorAll = origQSA;
            delete document.body.innerText;
            window.MutationObserver = OrigMO;
            window.setTimeout = origST;
            window.clearTimeout = origCT;
            window.setInterval = origSI;
            window.clearInterval = origCI;
            window.requestAnimationFrame = origRAF;
            window.cancelAnimationFrame = origCAF;
            window.addEventListener = origAEL;
            window.removeEventListener = origREL;
          }
        })()`,
      );
      assert.ok(idleShadowRes.nodeCount >= 3268, `Expected >= 3268 nodes, got ${idleShadowRes.nodeCount}`);
      assert.equal(idleShadowRes.result.matched, true);
      assert.ok(
        idleShadowRes.wildcardScans <= 1,
        `Expected <= 1 querySelectorAll('*') call on idle shadow page, got ${idleShadowRes.wildcardScans}`,
      );
      assert.equal(
        idleShadowRes.innerTextReads,
        0,
        `Expected 0 body.innerText reads when target text only appears in shadow root, got ${idleShadowRes.innerTextReads}`,
      );
      assert.ok(
        idleShadowRes.wakeLatencyMs < 25,
        `Expected shadow root mutation detection < 25ms, got ${idleShadowRes.wakeLatencyMs.toFixed(1)}ms`,
      );
      assert.equal(idleShadowRes.activeObservers, 0);
      assert.equal(idleShadowRes.activeTimers, 0);
      assert.equal(idleShadowRes.activeIntervals, 0);
      assert.equal(idleShadowRes.activeRafs, 0);
      assert.equal(idleShadowRes.activeListeners, 0);

      // 4. Mutating page (childList + characterData):
      //    at most 1 querySelectorAll('*') call and skips body.innerText reads until needleText appears in textContent
      const mutatingTextRes = await evalValue<{
        result: { matched: boolean };
        wildcardScans: number;
        innerTextReads: number;
        innerTextBeforeInsert: number;
      }>(
        tabId,
        `(async () => {
          let wildcardScans = 0;
          let innerTextReads = 0;
          let innerTextBeforeInsert = 0;
          const origQSA = document.querySelectorAll.bind(document);
          const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);

          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          if (innerTextDesc && innerTextDesc.get) {
            Object.defineProperty(document.body, 'innerText', {
              configurable: true,
              get() {
                innerTextReads += 1;
                return innerTextDesc.get.call(this);
              },
            });
          }

          const target = document.getElementById('mut-target');
          let mutTimer = null;
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Order Confirmed', '', '', 1500);
            let tick = 0;
            mutTimer = origSI(() => {
              tick += 1;
              const s = document.createElement('span');
              s.textContent = 'step ' + tick + ' ';
              target.appendChild(s);
              if (tick >= 15) {
                origCI(mutTimer);
                mutTimer = null;
                innerTextBeforeInsert = innerTextReads;
                const finalEl = document.createElement('div');
                finalEl.textContent = 'Order Confirmed';
                target.appendChild(finalEl);
              }
            }, 15);
            const result = await waitPromise;
            return { result, wildcardScans, innerTextReads, innerTextBeforeInsert };
          } finally {
            if (mutTimer !== null) origCI(mutTimer);
            document.querySelectorAll = origQSA;
            delete document.body.innerText;
          }
        })()`,
      );
      assert.equal(mutatingTextRes.result.matched, true);
      assert.ok(
        mutatingTextRes.wildcardScans <= 1,
        `Expected <= 1 querySelectorAll('*') call on mutating page, got ${mutatingTextRes.wildcardScans}`,
      );
      assert.equal(
        mutatingTextRes.innerTextBeforeInsert,
        0,
        `Expected 0 body.innerText reads before needleText appeared in textContent, got ${mutatingTextRes.innerTextBeforeInsert}`,
      );
      assert.equal(
        mutatingTextRes.innerTextReads,
        1,
        `Expected exactly 1 body.innerText read once needleText appeared in textContent, got ${mutatingTextRes.innerTextReads}`,
      );

      // 4b. Visibility & whitespace semantics with textContent pre-check
      const visHiddenRes = await evalValue<{ matched: boolean }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Invisible Visibility Text', '', '', 80)`,
      );
      assert.equal(visHiddenRes.matched, false, 'visibility:hidden text must not match');

      const wsCollapseRes = await evalValue<{ matched: boolean }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Hello World', '', '', 200)`,
      );
      assert.equal(wsCollapseRes.matched, true, 'Multi-word collapsed whitespace must match via innerText');

      const lineBreakRes = await evalValue<{ matched: boolean }>(
        tabId,
        `(${CDP_WAIT_CONDITION_EXPRESSION})('Line A\\nLine B', '', '', 200)`,
      );
      assert.equal(lineBreakRes.matched, true, 'Block-separated line-break needle must match via innerText');

      // 5. Dynamically inserted shadow host + dynamically loaded same-origin iframe:
      //    both are observed and cleaned up with zero leaked observers or load listeners
      await mgr.navigate(tabId, `${baseUrl}/`);
      const dynamicNestedRes = await evalValue<{
        result: { matched: boolean; hasSelector: boolean };
        observersCreated: number;
        activeObservers: number;
        frameLoadListenersAdded: number;
        activeFrameLoadListeners: number;
        activeTimers: number;
        activeIntervals: number;
        activeRafs: number;
        activeListeners: number;
      }>(
        tabId,
        `(async () => {
          let observersCreated = 0;
          let activeObservers = 0;
          let frameLoadListenersAdded = 0;
          let activeFrameLoadListeners = 0;
          const activeTimerSet = new Set();
          const activeIntervalSet = new Set();
          const activeRafSet = new Set();
          let activeListeners = 0;

          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout.bind(window);
          const origCT = window.clearTimeout.bind(window);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const origRAF = window.requestAnimationFrame.bind(window);
          const origCAF = window.cancelAnimationFrame.bind(window);
          const origAEL = window.addEventListener.bind(window);
          const origREL = window.removeEventListener.bind(window);
          const origFrameAEL = HTMLIFrameElement.prototype.addEventListener;
          const origFrameREL = HTMLIFrameElement.prototype.removeEventListener;

          window.MutationObserver = class extends OrigMO {
            observe(...args) { observersCreated += 1; activeObservers += 1; return super.observe(...args); }
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); return super.disconnect(); }
          };
          HTMLIFrameElement.prototype.addEventListener = function(type, fn, opts) {
            if (type === 'load') { frameLoadListenersAdded += 1; activeFrameLoadListeners += 1; }
            return origFrameAEL.call(this, type, fn, opts);
          };
          HTMLIFrameElement.prototype.removeEventListener = function(type, fn, opts) {
            if (type === 'load') { activeFrameLoadListeners = Math.max(0, activeFrameLoadListeners - 1); }
            return origFrameREL.call(this, type, fn, opts);
          };
          window.setTimeout = (cb, ms, ...args) => {
            const id = origST((...cbArgs) => { activeTimerSet.delete(id); cb(...cbArgs); }, ms, ...args);
            activeTimerSet.add(id);
            return id;
          };
          window.clearTimeout = (id) => { activeTimerSet.delete(id); return origCT(id); };
          window.setInterval = (cb, ms, ...args) => {
            const id = origSI(cb, ms, ...args);
            activeIntervalSet.add(id);
            return id;
          };
          window.clearInterval = (id) => { activeIntervalSet.delete(id); return origCI(id); };
          window.requestAnimationFrame = (cb) => {
            const id = origRAF((ts) => { activeRafSet.delete(id); cb(ts); });
            activeRafSet.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => { activeRafSet.delete(id); return origCAF(id); };
          window.addEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners += 1;
            return origAEL(type, fn, opts);
          };
          window.removeEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners = Math.max(0, activeListeners - 1);
            return origREL(type, fn, opts);
          };

          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Loaded Dynamic Iframe', '#late-shadow-el', '', 2000);
            let dynShadowRoot = null;
            origST(() => {
              const host = document.createElement('div');
              dynShadowRoot = host.attachShadow({ mode: 'open' });
              dynShadowRoot.innerHTML = '<span>Empty Initially</span>';
              document.body.appendChild(host);

              const iframe = document.createElement('iframe');
              iframe.id = 'dyn-frame';
              iframe.src = '/dynamic-frame.html';
              document.body.appendChild(iframe);
            }, 40);
            origST(() => {
              const btn = document.createElement('button');
              btn.id = 'late-shadow-el';
              btn.textContent = 'Ready';
              dynShadowRoot.appendChild(btn);
            }, 110);
            const result = await waitPromise;
            return {
              result,
              observersCreated,
              activeObservers,
              frameLoadListenersAdded,
              activeFrameLoadListeners,
              activeTimers: activeTimerSet.size,
              activeIntervals: activeIntervalSet.size,
              activeRafs: activeRafSet.size,
              activeListeners,
            };
          } finally {
            window.MutationObserver = OrigMO;
            HTMLIFrameElement.prototype.addEventListener = origFrameAEL;
            HTMLIFrameElement.prototype.removeEventListener = origFrameREL;
            window.setTimeout = origST;
            window.clearTimeout = origCT;
            window.setInterval = origSI;
            window.clearInterval = origCI;
            window.requestAnimationFrame = origRAF;
            window.cancelAnimationFrame = origCAF;
            window.addEventListener = origAEL;
            window.removeEventListener = origREL;
          }
        })()`,
      );
      assert.equal(dynamicNestedRes.result.matched, true);
      assert.equal(dynamicNestedRes.result.hasSelector, true);
      assert.ok(
        dynamicNestedRes.observersCreated >= 3,
        `Expected observers on document + dynamic shadow root + dynamic iframe, got ${dynamicNestedRes.observersCreated}`,
      );
      assert.ok(
        dynamicNestedRes.frameLoadListenersAdded >= 1,
        `Expected iframe load listener to be attached, got ${dynamicNestedRes.frameLoadListenersAdded}`,
      );
      assert.equal(dynamicNestedRes.activeObservers, 0, 'All nested MutationObservers must be disconnected');
      assert.equal(dynamicNestedRes.activeFrameLoadListeners, 0, 'All iframe load listeners must be removed');
      assert.equal(dynamicNestedRes.activeTimers, 0);
      assert.equal(dynamicNestedRes.activeIntervals, 0);
      assert.equal(dynamicNestedRes.activeRafs, 0);
      assert.equal(dynamicNestedRes.activeListeners, 0);

      // 6. Fallback poll catches attachShadow() called on an already-mounted host
      await mgr.navigate(tabId, `${baseUrl}/`);
      const attachShadowFallbackRes = await evalValue<{ matched: boolean; hasSelector: boolean }>(
        tabId,
        `(async () => {
          const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
          const waitPromise = fn('Late Attached Shadow', '#late-attached-btn', '', 1500);
          setTimeout(() => {
            const sr = document.getElementById('ok').attachShadow({ mode: 'open' });
            sr.innerHTML = '<button id="late-attached-btn">Late Attached Shadow</button>';
          }, 50);
          return await waitPromise;
        })()`,
      );
      assert.equal(attachShadowFallbackRes.matched, true);
      assert.equal(attachShadowFallbackRes.hasSelector, true);

      // 7. Rapid data-* and unrelated class mutations over 1,500ms while hidden matching text exists:
      //    at most 2 body.innerText reads, <= 1 wildcard scan (no fallback querySelectorAll('*')), and full cleanup
      await mgr.navigate(tabId, `${baseUrl}/large.html`);
      await waitForPageReady(tabId, '/large.html');
      const attrChurnRes = await evalValue<{
        result: { matched: boolean };
        wildcardScans: number;
        innerTextReads: number;
        activeObservers: number;
        activeTimers: number;
        activeIntervals: number;
        activeRafs: number;
        activeListeners: number;
      }>(
        tabId,
        `(async () => {
          let wildcardScans = 0;
          let innerTextReads = 0;
          let activeObservers = 0;
          const activeTimerSet = new Set();
          const activeIntervalSet = new Set();
          const activeRafSet = new Set();
          let activeListeners = 0;

          const origQSA = document.querySelectorAll.bind(document);
          const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
          const OrigMO = window.MutationObserver;
          const origST = window.setTimeout.bind(window);
          const origCT = window.clearTimeout.bind(window);
          const origSI = window.setInterval.bind(window);
          const origCI = window.clearInterval.bind(window);
          const origRAF = window.requestAnimationFrame.bind(window);
          const origCAF = window.cancelAnimationFrame.bind(window);
          const origAEL = window.addEventListener.bind(window);
          const origREL = window.removeEventListener.bind(window);

          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          if (innerTextDesc && innerTextDesc.get) {
            Object.defineProperty(document.body, 'innerText', {
              configurable: true,
              get() {
                innerTextReads += 1;
                return innerTextDesc.get.call(this);
              },
            });
          }
          window.MutationObserver = class extends OrigMO {
            observe(...args) { activeObservers += 1; return super.observe(...args); }
            disconnect() { activeObservers = Math.max(0, activeObservers - 1); return super.disconnect(); }
          };
          window.setTimeout = (cb, ms, ...args) => {
            const id = origST((...cbArgs) => { activeTimerSet.delete(id); cb(...cbArgs); }, ms, ...args);
            activeTimerSet.add(id);
            return id;
          };
          window.clearTimeout = (id) => { activeTimerSet.delete(id); return origCT(id); };
          window.setInterval = (cb, ms, ...args) => {
            const id = origSI(cb, ms, ...args);
            activeIntervalSet.add(id);
            return id;
          };
          window.clearInterval = (id) => { activeIntervalSet.delete(id); return origCI(id); };
          window.requestAnimationFrame = (cb) => {
            const id = origRAF((ts) => { activeRafSet.delete(id); cb(ts); });
            activeRafSet.add(id);
            return id;
          };
          window.cancelAnimationFrame = (id) => { activeRafSet.delete(id); return origCAF(id); };
          window.addEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners += 1;
            return origAEL(type, fn, opts);
          };
          window.removeEventListener = (type, fn, opts) => {
            if (type === 'popstate' || type === 'hashchange') activeListeners = Math.max(0, activeListeners - 1);
            return origREL(type, fn, opts);
          };

          const target = document.getElementById('mut-target');
          let mutTimer = null;
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Secret Hidden Text', '', '', 1500);
            let tick = 0;
            mutTimer = origSI(() => {
              tick += 1;
              target.setAttribute('data-tick', String(tick));
              target.setAttribute('class', 'spinner-frame-' + (tick % 8));
            }, 10);
            const result = await waitPromise;
            return {
              result,
              wildcardScans,
              innerTextReads,
              activeObservers,
              activeTimers: activeTimerSet.size,
              activeIntervals: activeIntervalSet.size,
              activeRafs: activeRafSet.size,
              activeListeners,
            };
          } finally {
            if (mutTimer !== null) origCI(mutTimer);
            document.querySelectorAll = origQSA;
            delete document.body.innerText;
            window.MutationObserver = OrigMO;
            window.setTimeout = origST;
            window.clearTimeout = origCT;
            window.setInterval = origSI;
            window.clearInterval = origCI;
            window.requestAnimationFrame = origRAF;
            window.cancelAnimationFrame = origCAF;
            window.addEventListener = origAEL;
            window.removeEventListener = origREL;
          }
        })()`,
      );
      assert.equal(attrChurnRes.result.matched, false);
      assert.ok(
        attrChurnRes.innerTextReads <= 3,
        `Expected <= 3 body.innerText reads (initial + fallback + deadline) during 1,500ms of unrelated data-* and class mutations, got ${attrChurnRes.innerTextReads}`,
      );
      assert.ok(
        attrChurnRes.wildcardScans <= 1,
        `Expected <= 1 querySelectorAll('*') call (0 fallback wildcard rescans), got ${attrChurnRes.wildcardScans}`,
      );
      assert.equal(attrChurnRes.activeObservers, 0);
      assert.equal(attrChurnRes.activeTimers, 0);
      assert.equal(attrChurnRes.activeIntervals, 0);
      assert.equal(attrChurnRes.activeRafs, 0);
      assert.equal(attrChurnRes.activeListeners, 0);

      // 8. Removing display:none or a hiding CSS class on the container of hidden text resolves within 60ms
      const revealRes = await evalValue<{
        styleResult: { matched: boolean };
        styleLatencyMs: number;
        classResult: { matched: boolean };
        classLatencyMs: number;
      }>(
        tabId,
        `(async () => {
          const fn = ${CDP_WAIT_CONDITION_EXPRESSION};

          const hiddenBox = document.getElementById('hidden-box');
          let styleRevealedAt = 0;
          const styleWait = fn('Secret Hidden Text', '', '', 1500);
          setTimeout(() => {
            styleRevealedAt = performance.now();
            hiddenBox.style.display = '';
          }, 80);
          const styleResult = await styleWait;
          const styleLatencyMs = performance.now() - styleRevealedAt;

          const styleEl = document.createElement('style');
          styleEl.textContent = '.hi0-hidden { display: none; }';
          document.head.appendChild(styleEl);
          const classBox = document.createElement('div');
          classBox.id = 'class-hidden-box';
          classBox.className = 'hi0-hidden';
          classBox.textContent = 'Class Revealed Text';
          document.body.appendChild(classBox);

          let classRevealedAt = 0;
          const classWait = fn('Class Revealed Text', '', '', 1500);
          setTimeout(() => {
            classRevealedAt = performance.now();
            classBox.classList.remove('hi0-hidden');
          }, 80);
          const classResult = await classWait;
          const classLatencyMs = performance.now() - classRevealedAt;

          return { styleResult, styleLatencyMs, classResult, classLatencyMs };
        })()`,
      );
      assert.equal(revealRes.styleResult.matched, true);
      assert.ok(
        revealRes.styleLatencyMs <= 60,
        `Expected display:none removal reveal <= 60ms, got ${revealRes.styleLatencyMs.toFixed(1)}ms`,
      );
      assert.equal(revealRes.classResult.matched, true);
      assert.ok(
        revealRes.classLatencyMs <= 60,
        `Expected hiding class removal reveal <= 60ms, got ${revealRes.classLatencyMs.toFixed(1)}ms`,
      );

      // 9. onFallbackPoll does not run unbounded querySelectorAll('*') on large pages while still catching
      //    late attachShadow() on an already-mounted host deep in the DOM
      await mgr.navigate(tabId, `${baseUrl}/large.html`);
      await waitForPageReady(tabId, '/large.html');
      const boundedFallbackShadowRes = await evalValue<{
        result: { matched: boolean; hasSelector: boolean };
        wildcardScans: number;
      }>(
        tabId,
        `(async () => {
          let wildcardScans = 0;
          const origQSA = document.querySelectorAll.bind(document);
          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const waitPromise = fn('Deep Late Shadow', '#deep-late-shadow-btn', '', 2000);
            setTimeout(() => {
              const host = origQSA('[data-i="2000"]')[0];
              const sr = host.attachShadow({ mode: 'open' });
              sr.innerHTML = '<button id="deep-late-shadow-btn">Deep Late Shadow</button>';
            }, 60);
            const result = await waitPromise;
            return { result, wildcardScans };
          } finally {
            document.querySelectorAll = origQSA;
          }
        })()`,
      );
      assert.equal(boundedFallbackShadowRes.result.matched, true);
      assert.equal(boundedFallbackShadowRes.result.hasSelector, true);
      assert.ok(
        boundedFallbackShadowRes.wildcardScans <= 1,
        `Expected <= 1 document.querySelectorAll('*') call (0 in onFallbackPoll), got ${boundedFallbackShadowRes.wildcardScans}`,
      );

      // 10. URL-only wait skips DOM MutationObserver attachment and resolves on pushState with full cleanup
      const urlOnlyRes = await evalValue<{
        result: { matched: boolean; url: string };
        observersCreated: number;
        wildcardScans: number;
      }>(
        tabId,
        `(async () => {
          let observersCreated = 0;
          let wildcardScans = 0;
          const OrigMO = window.MutationObserver;
          const origQSA = document.querySelectorAll.bind(document);
          window.MutationObserver = class extends OrigMO {
            constructor(cb) { super(cb); observersCreated += 1; }
          };
          document.querySelectorAll = (sel) => {
            if (sel === '*') wildcardScans += 1;
            return origQSA(sel);
          };
          try {
            const fn = ${CDP_WAIT_CONDITION_EXPRESSION};
            const p = fn('', '', '/url-only-route', 500);
            setTimeout(() => history.pushState({}, '', '/url-only-route'), 30);
            const result = await p;
            return { result, observersCreated, wildcardScans };
          } finally {
            window.MutationObserver = OrigMO;
            document.querySelectorAll = origQSA;
          }
        })()`,
      );
      assert.equal(urlOnlyRes.result.matched, true);
      assert.ok(urlOnlyRes.result.url.includes('/url-only-route'));
      assert.equal(urlOnlyRes.observersCreated, 0, 'URL-only wait must not attach DOM MutationObservers');
      assert.equal(urlOnlyRes.wildcardScans, 0, 'URL-only wait must not scan the DOM');
    } finally {
      await mgr.stop();
      await egress.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  },
);
