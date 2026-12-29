import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { getActiveManagedPromptOverlay } from '@hi0/managed-agent';
import { promptHasBrowserIntent } from '../src/managed-agent-host.js';
import type { HostBrowserLike } from '../src/host-browser-routes.js';
import type { HostBrowserStatus } from '../src/host-browser-manager.js';
import { createHubServer } from '../src/server.js';

function createMockHostBrowser(initialUrl: string | null): {
  browser: HostBrowserLike;
  setActiveUrl: (url: string | null) => void;
  setRunning: (running: boolean) => void;
  inspectCalls: number[];
  setInspectDelayMs: (ms: number) => void;
} {
  let running = true;
  let activeUrl = initialUrl;
  let inspectDelayMs = 0;
  const inspectCalls: number[] = [];

  const browser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => running,
    getStatus: (): HostBrowserStatus => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running,
      activeTabId: running && activeUrl !== null ? 'tab_1' : null,
      tabCount: running && activeUrl !== null ? 1 : 0,
      viewport: { width: 1280, height: 800, dpr: 1 },
      binary: null,
      pid: running ? 12345 : null,
      debugPort: running ? 9222 : null,
    }),
    getActiveTabUrl: () => (running ? activeUrl : null),
    ensureStarted: async () => {
      running = true;
    },
    stop: async () => {
      running = false;
    },
    setDownloadsDir: async () => {},
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: running && activeUrl !== null ? 'tab_1' : null,
      tabs:
        running && activeUrl !== null
          ? [
              {
                id: 'tab_1',
                appId: 'browser:tab_1',
                targetId: 'tab_1',
                title: 'Mock Tab',
                url: activeUrl,
                canGoBack: false,
                canGoForward: false,
                loading: false,
              },
            ]
          : [],
    }),
    newTab: async (url) => {
      activeUrl = url ?? 'about:blank';
      return await browser.listTabs();
    },
    activateTab: async () => await browser.listTabs(),
    closeTab: async () => {
      activeUrl = null;
      return await browser.listTabs();
    },
    navigate: async (_tid, url) => {
      activeUrl = url;
      return { ok: true, backend: 'host-cdp', tabId: 'tab_1', url };
    },
    history: async () => ({ ok: true, backend: 'host-cdp', tabId: 'tab_1', action: 'reload' }),
    resizeViewport: async (width, height, dpr = 1) => ({ width, height, dpr }),
    closeAll: async () => {
      activeUrl = null;
      return await browser.listTabs();
    },
    captureScreenshot: async () => ({
      ok: true,
      backend: 'host-cdp',
      targetId: 'tab_1',
      format: 'png',
      mimeType: 'image/png',
      dataBase64: '',
      width: 1280,
      height: 800,
    }),
    inspectActivePageSnapshot: async () => {
      inspectCalls.push(Date.now());
      if (inspectDelayMs > 0) {
        await new Promise((r) => setTimeout(r, inspectDelayMs));
      }
      return {
        ok: true,
        targetId: 'tab_1',
        url: activeUrl ?? 'about:blank',
        title: 'Mock Dashboard',
        viewport: { width: 1280, height: 800 },
        hasPasswordField: false,
        visibleButtons: [{ label: 'Submit', tag: 'button', x: 100, y: 200 }],
        canvases: [],
        domSummary: {
          topClasses: ['dashboard'],
          elementCounts: { div: 12 },
          dataAttributes: ['data-testid'],
          repeatingGroups: [],
        },
        textSample: 'Dashboard Ready',
        localStorage: { theme: 'dark' },
      };
    },
    runBrowserScript: async () => ({
      ok: true,
      targetId: 'tab_1',
      result: null,
      logs: [],
      inputCount: 0,
      elapsedMs: 1,
    }),
    subscribeFrames: () => () => {},
    subscribeState: () => () => {},
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: true, backend: 'host-cdp', targetId: 'tab_1', method: '' }),
    cdpBatch: async () => ({ ok: true, backend: 'host-cdp', targetId: 'tab_1', results: [] }),
  };

  return {
    browser,
    setActiveUrl: (url) => {
      activeUrl = url;
    },
    setRunning: (r) => {
      running = r;
    },
    inspectCalls,
    setInspectDelayMs: (ms) => {
      inspectDelayMs = ms;
    },
  };
}

describe('Browser inspection intent gating, live HTTP tab checks, and non-blocking overlay startup', () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), `hi0-intent-gate-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  };

  after(async () => {
    for (const close of closers.reverse()) {
      await close().catch(() => {});
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('promptHasBrowserIntent matches browser/page/URL/UI prompts and skips non-browser chat or coding prompts', () => {
    const nonBrowserPrompts = [
      '',
      '   ',
      'hi',
      'What is the capital of France?',
      'How do I reverse a linked list in TypeScript?',
      'Explain how Raft consensus works in distributed systems',
      'Write a Python script to merge two CSV files in /workspace',
      'Fix the TypeScript compilation error in src/utils.ts',
      'Run git status and summarize recent commits',
      '写个脚本帮我把当前目录的 csv 合并一下',
      '帮我解释一下这段 SQL 查询为什么慢',
      '谢谢你，辛苦了',
    ];
    for (const prompt of nonBrowserPrompts) {
      assert.equal(
        promptHasBrowserIntent(prompt),
        false,
        `Expected non-browser prompt to skip CDP inspection: "${prompt}"`,
      );
    }

    const browserPrompts = [
      'Check https://example.com and summarize the pricing',
      'Open http://localhost:3000/dashboard and check the status',
      'Look at the current browser tab and click the Submit button',
      'Scroll down on this page and extract the table',
      "What's on my screen right now?",
      'Play 2048 and get the highest score',
      'Fill out the checkout form on this website',
      'Automate the active tab',
      'Inspect the DOM and localStorage of this webpage',
      '开个新桌面写脚本把这个页面分数刷到最高',
      '帮我点一下浏览器里的确认按钮',
      '看看当前网页的画布内容',
    ];
    for (const prompt of browserPrompts) {
      assert.equal(
        promptHasBrowserIntent(prompt),
        true,
        `Expected browser-intent prompt to enable CDP inspection: "${prompt}"`,
      );
    }
  });

  it('skips CDP inspect for non-browser prompts and blank/internal tabs, and runs non-blocking inspect on browser-intent prompts with live HTTP/HTTPS tabs', async () => {
    const baseDataDir = makeTempDir('data');
    const workspaceDir = makeTempDir('ws');
    const mock = createMockHostBrowser('https://app.example.com/dashboard');
    const capturedOverlays: string[] = [];

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      workspaceDir,
      initialControlState: 'AGENT_CONTROL',
      hostBrowser: mock.browser,
      managedAgentHooks: {
        turnExecutor: async () => {
          capturedOverlays.push(getActiveManagedPromptOverlay() ?? '');
          return { text: 'ok' };
        },
      },
    });
    closers.push(() => hub.close());

    const mainSession = hub.managedAgentHost.getOrCreateMainSession();

    // 1. Non-browser prompt while live HTTPS tab is open -> 0 CDP inspect calls, no <untrusted_active_browser_page>
    await hub.managedAgentHost.submitInput(mainSession.id, 'What is the capital of France?');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mock.inspectCalls.length, 0, 'Non-browser prompt must not trigger browser_script inspect');
    assert.equal(capturedOverlays.length, 1);
    assert.doesNotMatch(capturedOverlays[0]!, /<untrusted_active_browser_page>/);

    // 2. Browser-intent prompt while active tab is about:blank -> 0 CDP inspect calls
    mock.setActiveUrl('about:blank');
    await hub.managedAgentHost.submitInput(mainSession.id, 'Click the Submit button on this page');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mock.inspectCalls.length, 0, 'about:blank tab must skip CDP inspect');
    assert.equal(capturedOverlays.length, 2);
    assert.doesNotMatch(capturedOverlays[1]!, /<untrusted_active_browser_page>/);

    // 3. Browser-intent prompt while active tab is internal chrome://newtab -> 0 CDP inspect calls
    mock.setActiveUrl('chrome://newtab');
    await hub.managedAgentHost.submitInput(mainSession.id, 'Inspect the current browser tab');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mock.inspectCalls.length, 0, 'Internal chrome:// tab must skip CDP inspect');
    assert.equal(capturedOverlays.length, 3);
    assert.doesNotMatch(capturedOverlays[2]!, /<untrusted_active_browser_page>/);

    // 4. Browser-intent prompt while active tab is Hi0 internal /new-tab -> 0 CDP inspect calls
    const statusRes = await fetch(`${hub.url}/api/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const statusJson = (await statusRes.json()) as { browserNewTabUrl?: string | null };
    if (statusJson.browserNewTabUrl) {
      mock.setActiveUrl(statusJson.browserNewTabUrl);
      await hub.managedAgentHost.submitInput(mainSession.id, 'Look at this browser page');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(mock.inspectCalls.length, 0, 'Hi0 internal /new-tab page must skip CDP inspect');
      assert.doesNotMatch(
        capturedOverlays[capturedOverlays.length - 1]!,
        /<untrusted_active_browser_page>/,
      );
    }

    // 5. Browser-intent prompt while live HTTPS tab is open -> inspect runs, <untrusted_active_browser_page> injected,
    //    AND submitInput returns immediately without blocking on a slow (120ms) CDP inspect!
    mock.setActiveUrl('https://app.example.com/dashboard');
    mock.setInspectDelayMs(120);
    const submitStart = Date.now();
    await hub.managedAgentHost.submitInput(mainSession.id, 'Click the Submit button on this page');
    const submitElapsedMs = Date.now() - submitStart;
    assert.ok(
      submitElapsedMs < 80,
      `submitInput must start overlay without blocking turn entry (took ${submitElapsedMs}ms)`,
    );

    // Wait for the async turn + 120ms inspect to complete
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(mock.inspectCalls.length, 1, 'Browser-intent prompt on live HTTPS tab must run inspect once');
    const lastOverlay = capturedOverlays[capturedOverlays.length - 1]!;
    assert.match(
      lastOverlay,
      /<untrusted_active_browser_page>[\s\S]*Mock Dashboard[\s\S]*<\/untrusted_active_browser_page>/,
      'Browser-intent prompt on live HTTPS tab must inject <untrusted_active_browser_page>',
    );
  });
});
