import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostBrowserBinary, LaunchedHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';

interface MockTargetState {
  targetId: string;
  sessionId: string;
  title: string;
  url: string;
  history: {
    currentIndex: number;
    entries: Array<{ id: number; url: string; title: string }>;
  };
}

interface MockCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface DeferredHistoryRequest {
  respond: (result?: Record<string, unknown>, error?: { code: number; message: string }) => void;
}

async function createMultiTabMockCdpServer(initialTabCount: number) {
  const targets = new Map<string, MockTargetState>();
  const sessionToTarget = new Map<string, string>();
  const commands: MockCommand[] = [];
  let nextTabNum = 1;
  let nextEntryId = 100;
  let activeSocket: WebSocket | null = null;

  for (let i = 0; i < initialTabCount; i += 1) {
    const id = `tab-${nextTabNum}`;
    const sid = `sess-${nextTabNum}`;
    const url = `https://example.test/page-${nextTabNum}`;
    const title = `Page ${nextTabNum}`;
    targets.set(id, {
      targetId: id,
      sessionId: sid,
      title,
      url,
      history: {
        currentIndex: i === 0 ? 1 : 0,
        entries:
          i === 0
            ? [
                { id: nextEntryId++, url: 'https://example.test/home', title: 'Home' },
                { id: nextEntryId++, url, title },
              ]
            : [{ id: nextEntryId++, url, title }],
      },
    });
    sessionToTarget.set(sid, id);
    nextTabNum += 1;
  }

  let failHistoryOnceForSession: Set<string> = new Set();
  let holdNextHistoryForSession: string | null = null;
  let heldHistoryResolve: ((req: DeferredHistoryRequest) => void) | null = null;
  let heldHistoryPromise: Promise<DeferredHistoryRequest> | null = null;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as MockCommand;
      commands.push(msg);

      const sendOk = (result: Record<string, unknown> = {}) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id: msg.id, result }));
        }
      };
      const sendErr = (code: number, message: string) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id: msg.id, error: { code, message } }));
        }
      };

      if (msg.method === 'Browser.getVersion') {
        sendOk({ userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36' });
        return;
      }

      if (msg.method === 'Target.getTargets') {
        sendOk({
          targetInfos: [...targets.values()].map((t) => ({
            targetId: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
          })),
        });
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? '');
        const t = targets.get(tid);
        if (!t) {
          sendErr(-32000, `Target ${tid} not found`);
          return;
        }
        sendOk({ sessionId: t.sessionId });
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: t.sessionId,
              waitingForDebugger: false,
              targetInfo: {
                targetId: t.targetId,
                type: 'page',
                title: t.title,
                url: t.url,
              },
            },
          }),
        );
        return;
      }

      if (msg.method === 'Target.createTarget') {
        const id = `tab-${nextTabNum}`;
        const sid = `sess-${nextTabNum}`;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        nextTabNum += 1;
        const created: MockTargetState = {
          targetId: id,
          sessionId: sid,
          title: '',
          url,
          history: {
            currentIndex: 0,
            entries: [{ id: nextEntryId++, url, title: '' }],
          },
        };
        targets.set(id, created);
        sessionToTarget.set(sid, id);
        sendOk({ targetId: id });
        ws.send(
          JSON.stringify({
            method: 'Target.targetCreated',
            params: {
              targetInfo: { targetId: id, type: 'page', title: '', url },
            },
          }),
        );
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              waitingForDebugger: false,
              targetInfo: { targetId: id, type: 'page', title: '', url },
            },
          }),
        );
        return;
      }

      if (msg.method === 'Target.closeTarget') {
        const tid = String(msg.params?.targetId ?? '');
        const removed = targets.get(tid);
        if (removed) {
          targets.delete(tid);
          sessionToTarget.delete(removed.sessionId);
        }
        sendOk({ success: true });
        ws.send(
          JSON.stringify({
            method: 'Target.targetDestroyed',
            params: { targetId: tid },
          }),
        );
        return;
      }

      if (msg.method === 'Page.navigate') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        const t = tid ? targets.get(tid) : undefined;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        if (t) {
          t.url = url;
          t.title = `Title for ${url}`;
          t.history.entries = t.history.entries.slice(0, t.history.currentIndex + 1);
          t.history.entries.push({ id: nextEntryId++, url, title: t.title });
          t.history.currentIndex = t.history.entries.length - 1;
        }
        sendOk({ frameId: `frame-${tid ?? 'unknown'}` });
        return;
      }

      if (msg.method === 'Page.navigateToHistoryEntry') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        const t = tid ? targets.get(tid) : undefined;
        const entryId = Number(msg.params?.entryId);
        if (t) {
          const idx = t.history.entries.findIndex((e) => e.id === entryId);
          if (idx >= 0) {
            t.history.currentIndex = idx;
            t.url = t.history.entries[idx]!.url;
            t.title = t.history.entries[idx]!.title;
          }
        }
        sendOk({});
        return;
      }

      if (msg.method === 'Page.getNavigationHistory') {
        const sid = msg.sessionId ?? '';
        const tid = sessionToTarget.get(sid);
        const t = tid ? targets.get(tid) : undefined;
        if (holdNextHistoryForSession && holdNextHistoryForSession === sid) {
          holdNextHistoryForSession = null;
          const resolver = heldHistoryResolve;
          heldHistoryResolve = null;
          resolver?.({
            respond: (result, error) => {
              if (error) {
                sendErr(error.code, error.message);
              } else {
                sendOk(
                  result ?? {
                    currentIndex: t?.history.currentIndex ?? 0,
                    entries: t?.history.entries ?? [],
                  },
                );
              }
            },
          });
          return;
        }
        if (failHistoryOnceForSession.has(sid)) {
          failHistoryOnceForSession.delete(sid);
          sendErr(-32000, 'Transient navigation history error');
          return;
        }
        sendOk({
          currentIndex: t?.history.currentIndex ?? 0,
          entries: t?.history.entries ?? [],
        });
        return;
      }

      sendOk({});
    });
  });

  const binary: HostBrowserBinary = {
    kind: 'chrome',
    name: 'Mock Chrome',
    path: '/mock/chrome',
    source: 'env',
  };

  const launchImpl = async (): Promise<LaunchedHostBrowser> => {
    let alive = true;
    return {
      binary,
      pid: 42424,
      wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
      debugPort: port,
      profileDir: '/tmp/mock-profile',
      process: {} as LaunchedHostBrowser['process'],
      isAlive: () => alive,
      stop: async () => {
        alive = false;
      },
      onExit: () => () => undefined,
    };
  };

  return {
    targets,
    commands,
    binary,
    launchImpl,
    clearCommands: () => {
      commands.length = 0;
    },
    historyCommands: () => commands.filter((c) => c.method === 'Page.getNavigationHistory'),
    getTargetsCommands: () => commands.filter((c) => c.method === 'Target.getTargets'),
    failNextHistoryForTarget: (targetId: string) => {
      const t = targets.get(targetId);
      if (t) failHistoryOnceForSession.add(t.sessionId);
    },
    holdNextHistoryForTarget: (targetId: string): Promise<DeferredHistoryRequest> => {
      const t = targets.get(targetId);
      assert.ok(t, `Expected target ${targetId}`);
      holdNextHistoryForSession = t.sessionId;
      heldHistoryPromise = new Promise<DeferredHistoryRequest>((resolve) => {
        heldHistoryResolve = resolve;
      });
      return heldHistoryPromise;
    },
    pushEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => {
      if (activeSocket && activeSocket.readyState === activeSocket.OPEN) {
        activeSocket.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
      }
    },
    pushHistoryEntry: (targetId: string, url: string, title = `Title ${url}`) => {
      const t = targets.get(targetId);
      assert.ok(t, `Expected target ${targetId}`);
      t.url = url;
      t.title = title;
      t.history.entries = t.history.entries.slice(0, t.history.currentIndex + 1);
      t.history.entries.push({ id: nextEntryId++, url, title });
      t.history.currentIndex = t.history.entries.length - 1;
    },
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

test('listTabs refreshes history only for dirty tabs and lifecycle actions skip untouched tabs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-tab-history-dirty-'));
  const mock = await createMultiTabMockCdpServer(10);
  const manager = new HostBrowserManager({
    profileDir: join(root, 'profile'),
    downloadsDir: join(root, 'downloads'),
    spaceDir: root,
    egressBrowserPort: 18999,
    binary: mock.binary,
    launchImpl: mock.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    // Guardrail: lazy-start behavior remains intact when idle
    const idleList = await manager.listTabs();
    assert.equal(idleList.ok, true);
    assert.equal(idleList.activeTabId, null);
    assert.deepEqual(idleList.tabs, []);
    assert.equal(manager.isRunning(), false);

    // Start browser so all 10 initial tabs are discovered and attached
    await manager.ensureStarted();
    mock.clearCommands();

    // 1. First listTabs refreshes all 10 initially dirty tabs
    const firstList = await manager.listTabs();
    assert.equal(firstList.ok, true);
    assert.equal(firstList.tabs.length, 10);
    assert.equal(mock.historyCommands().length, 10);
    assert.equal(firstList.tabs.find((t) => t.targetId === 'tab-1')?.canGoBack, true);
    assert.equal(firstList.tabs.find((t) => t.targetId === 'tab-2')?.canGoBack, false);

    // 2. Second listTabs with 10 unchanged tabs triggers ZERO Page.getNavigationHistory requests
    mock.clearCommands();
    const secondList = await manager.listTabs();
    assert.equal(secondList.ok, true);
    assert.equal(secondList.tabs.length, 10);
    assert.equal(
      mock.historyCommands().length,
      0,
      'Steady-state listTabs must not issue Page.getNavigationHistory for unchanged tabs',
    );
    assert.equal(secondList.tabs.find((t) => t.targetId === 'tab-1')?.canGoBack, true);

    // 3. activateTab with 10 unchanged tabs triggers ZERO Page.getNavigationHistory requests
    mock.clearCommands();
    const activated = await manager.activateTab('tab-5');
    assert.equal(activated.ok, true);
    assert.equal(activated.activeTabId, 'tab-5');
    assert.equal(
      mock.historyCommands().length,
      0,
      'activateTab must not invoke Page.getNavigationHistory on untouched tabs',
    );

    // 4. newTab with 10 open tabs returns an in-memory snapshot (zero trailing Target.getTargets /
    //    Page.getNavigationHistory), and the next listTabs refreshes history ONLY for the new tab.
    mock.clearCommands();
    const opened = await manager.newTab('https://example.test/brand-new');
    assert.equal(opened.ok, true);
    assert.equal(opened.tabs.length, 11);
    const newTabId = opened.tab?.targetId;
    assert.ok(newTabId);
    const newTabSession = mock.targets.get(newTabId)!.sessionId;
    assert.equal(
      mock.getTargetsCommands().length,
      0,
      'newTab must not issue a trailing Target.getTargets call',
    );
    assert.equal(
      mock.historyCommands().length,
      0,
      'newTab must not issue trailing Page.getNavigationHistory calls',
    );

    mock.clearCommands();
    const afterNewTabList = await manager.listTabs();
    assert.equal(afterNewTabList.ok, true);
    assert.equal(afterNewTabList.tabs.length, 11);
    const historyAfterNewTab = mock.historyCommands();
    assert.equal(historyAfterNewTab.length, 1);
    assert.equal(
      historyAfterNewTab[0]?.sessionId,
      newTabSession,
      'listTabs after newTab must only refresh history for the newly created tab',
    );

    // 5. closeTab with 11 open tabs invokes ZERO Page.getNavigationHistory calls and ZERO
    //    Target.getTargets polling calls when Target.targetDestroyed arrives.
    mock.clearCommands();
    const closed = await manager.closeTab(newTabId);
    assert.equal(closed.ok, true);
    assert.equal(closed.tabs.length, 10);
    assert.equal(
      mock.historyCommands().length,
      0,
      'closeTab must not invoke Page.getNavigationHistory on untouched tabs',
    );
    assert.equal(
      mock.getTargetsCommands().length,
      0,
      'closeTab must resolve via Target.targetDestroyed without Target.getTargets polling',
    );
  } finally {
    await manager.stop().catch(() => undefined);
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('single-tab navigation, history actions, targetInfoChanged, transient errors, and concurrent refresh deduplication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-tab-history-events-'));
  const mock = await createMultiTabMockCdpServer(5);
  const manager = new HostBrowserManager({
    profileDir: join(root, 'profile'),
    downloadsDir: join(root, 'downloads'),
    spaceDir: root,
    egressBrowserPort: 18999,
    binary: mock.binary,
    launchImpl: mock.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    await manager.ensureStarted();
    await manager.listTabs();
    mock.clearCommands();

    // 1. Navigating a single tab marks only that tab dirty and updates canGoBack accurately
    const navRes = await manager.navigate('tab-2', 'https://example.test/page-2/next');
    assert.equal(navRes.ok, true);
    assert.deepEqual(
      mock.historyCommands().map((c) => c.sessionId),
      ['sess-2'],
    );
    mock.clearCommands();
    const afterNavList = await manager.listTabs();
    assert.equal(mock.historyCommands().length, 0);
    assert.equal(afterNavList.tabs.find((t) => t.targetId === 'tab-2')?.canGoBack, true);
    assert.equal(afterNavList.tabs.find((t) => t.targetId === 'tab-2')?.canGoForward, false);

    // 2. history back/forward updates canGoBack/canGoForward accurately without touching other tabs
    const backRes = await manager.history('tab-2', 'back');
    assert.equal(backRes.ok, true);
    mock.clearCommands();
    const afterBackList = await manager.listTabs();
    assert.equal(mock.historyCommands().length, 0);
    assert.equal(afterBackList.tabs.find((t) => t.targetId === 'tab-2')?.canGoBack, false);
    assert.equal(afterBackList.tabs.find((t) => t.targetId === 'tab-2')?.canGoForward, true);

    // 3. Target.targetInfoChanged title-only change does NOT dirty history; URL change DOES dirty only that tab
    mock.clearCommands();
    mock.pushEvent('Target.targetInfoChanged', {
      targetInfo: {
        targetId: 'tab-3',
        type: 'page',
        title: 'Updated Title Only',
        url: mock.targets.get('tab-3')!.url,
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    await manager.listTabs();
    assert.equal(
      mock.historyCommands().length,
      0,
      'Title-only Target.targetInfoChanged must not trigger Page.getNavigationHistory',
    );

    mock.pushHistoryEntry('tab-3', 'https://example.test/page-3/changed', 'Changed');
    mock.pushEvent('Target.targetInfoChanged', {
      targetInfo: {
        targetId: 'tab-3',
        type: 'page',
        title: 'Changed',
        url: 'https://example.test/page-3/changed',
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    mock.clearCommands();
    const afterUrlChange = await manager.listTabs();
    assert.deepEqual(
      mock.historyCommands().map((c) => c.sessionId),
      ['sess-3'],
    );
    assert.equal(afterUrlChange.tabs.find((t) => t.targetId === 'tab-3')?.canGoBack, true);

    // 4. Transient CDP error during refreshTabHistoryFlags keeps ONLY that tab dirty and retries on next listTabs
    mock.pushHistoryEntry('tab-4', 'https://example.test/page-4/step-2', 'Step 2');
    mock.failNextHistoryForTarget('tab-4');
    mock.clearCommands();
    mock.pushEvent(
      'Page.navigatedWithinDocument',
      { url: 'https://example.test/page-4/step-2' },
      'sess-4',
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      mock.historyCommands().map((c) => c.sessionId),
      ['sess-4'],
    );

    // Next listTabs retries tab-4 only and succeeds
    mock.clearCommands();
    const afterRetry = await manager.listTabs();
    assert.deepEqual(
      mock.historyCommands().map((c) => c.sessionId),
      ['sess-4'],
    );
    assert.equal(afterRetry.tabs.find((t) => t.targetId === 'tab-4')?.canGoBack, true);

    // Subsequent listTabs issues zero history calls because tab-4 is now clean
    mock.clearCommands();
    await manager.listTabs();
    assert.equal(mock.historyCommands().length, 0);

    // 5. Concurrent refreshTabHistoryFlags calls deduplicate: listTabs awaits in-flight Page.frameNavigated refresh
    mock.pushHistoryEntry('tab-5', 'https://example.test/page-5/in-flight', 'In Flight');
    const heldReqPromise = mock.holdNextHistoryForTarget('tab-5');
    mock.clearCommands();
    mock.pushEvent(
      'Page.frameNavigated',
      { frame: { id: 'frame-5', url: 'https://example.test/page-5/in-flight' } },
      'sess-5',
    );
    const heldReq = await heldReqPromise;

    // While Page.getNavigationHistory for tab-5 is in flight, invoke listTabs()
    const concurrentListPromise = manager.listTabs();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      mock.historyCommands().length,
      1,
      'Concurrent listTabs must await in-flight refreshTabHistoryFlags instead of issuing a duplicate CDP call',
    );

    heldReq.respond();
    const concurrentList = await concurrentListPromise;
    assert.equal(concurrentList.tabs.find((t) => t.targetId === 'tab-5')?.canGoBack, true);
    assert.equal(mock.historyCommands().length, 1);

    // Clean after concurrent refresh completes
    mock.clearCommands();
    await manager.listTabs();
    assert.equal(mock.historyCommands().length, 0);
  } finally {
    await manager.stop().catch(() => undefined);
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});
