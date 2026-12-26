import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostBrowserBinary, LaunchedHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { createHostBrowserRouteController } from '../src/host-browser-routes.js';

interface RecordedCdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface MockTab {
  targetId: string;
  sessionId: string;
  title: string;
  url: string;
  history: {
    currentIndex: number;
    entries: Array<{ id: number; url: string; title: string }>;
  };
}

async function createMockCdpHarness(options?: {
  initialTabs?: Array<{ targetId: string; url: string; title?: string }>;
  autoAttachDelayMs?: number;
  suppressAutoAttach?: boolean;
  emitTargetDestroyedOnClose?: boolean;
  targetDestroyedDelayMs?: number;
}) {
  const targets = new Map<string, MockTab>();
  const sessionToTarget = new Map<string, string>();
  const commands: RecordedCdpCommand[] = [];
  let nextTabNum = 1;
  let nextEntryId = 100;
  let activeSocket: WebSocket | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const schedule = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  const initialTabs = options?.initialTabs ?? [
    { targetId: 'tab-1', url: 'about:blank', title: '' },
  ];
  for (const init of initialTabs) {
    const sid = `sess-${init.targetId}`;
    targets.set(init.targetId, {
      targetId: init.targetId,
      sessionId: sid,
      title: init.title ?? '',
      url: init.url,
      history: {
        currentIndex: 0,
        entries: [{ id: nextEntryId++, url: init.url, title: init.title ?? '' }],
      },
    });
    sessionToTarget.set(sid, init.targetId);
    nextTabNum += 1;
  }

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as RecordedCdpCommand;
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
        const sid = `sess-${id}`;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        nextTabNum += 1;
        const created: MockTab = {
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
        if (!options?.suppressAutoAttach) {
          const emitAttach = () => {
            if (ws.readyState === ws.OPEN) {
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
            }
          };
          const delay = options?.autoAttachDelayMs ?? 0;
          if (delay > 0) {
            schedule(emitAttach, delay);
          } else {
            emitAttach();
          }
        }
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
        if (options?.emitTargetDestroyedOnClose !== false) {
          const emitDestroyed = () => {
            if (ws.readyState === ws.OPEN) {
              ws.send(
                JSON.stringify({
                  method: 'Target.targetDestroyed',
                  params: { targetId: tid },
                }),
              );
            }
          };
          const delay = options?.targetDestroyedDelayMs ?? 0;
          if (delay > 0) {
            schedule(emitDestroyed, delay);
          } else {
            emitDestroyed();
          }
        }
        return;
      }

      if (msg.method === 'Page.navigate') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        const t = tid ? targets.get(tid) : undefined;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        if (t) {
          t.url = url;
          t.title = `Title ${url}`;
          t.history.entries = t.history.entries.slice(0, t.history.currentIndex + 1);
          t.history.entries.push({ id: nextEntryId++, url, title: t.title });
          t.history.currentIndex = t.history.entries.length - 1;
        }
        sendOk({ frameId: `frame-nav-${tid ?? 'unknown'}` });
        return;
      }

      if (msg.method === 'Page.getNavigationHistory') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        const t = tid ? targets.get(tid) : undefined;
        sendOk({
          currentIndex: t?.history.currentIndex ?? 0,
          entries: t?.history.entries ?? [],
        });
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
      pid: 42425,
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
    countMethod: (method: string) => commands.filter((c) => c.method === method).length,
    disconnectSocket: () => {
      activeSocket?.close();
    },
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

test('newTab and activateTab issue at most one Page.bringToFront, capture mainFrameId, and emit zero trailing Target.getTargets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-lifecycle-1-'));
  const mock = await createMockCdpHarness({
    initialTabs: [{ targetId: 'tab-1', url: 'about:blank', title: '' }],
  });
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
    // 1. Lazy start via newTab (onlyInitialTab branch): captures mainFrameId and avoids trailing Target.getTargets
    const unsubFrames = manager.subscribeFrames(() => undefined);
    const first = await manager.newTab('https://example.test/initial');
    assert.equal(first.ok, true);
    assert.equal(first.activeTabId, 'tab-1');
    assert.equal(first.tab?.url, 'https://example.test/initial');
    assert.equal(manager.getMainFrameId('tab-1'), 'frame-nav-tab-1');

    // Wait a tick for any async startup syncScreencast settle
    await new Promise((r) => setTimeout(r, 15));

    // 2. Second newTab with active frame subscribers: exactly 1 Page.bringToFront, 0 Target.getTargets, mainFrameId set
    mock.clearCommands();
    const second = await manager.newTab('https://example.test/second');
    assert.equal(second.ok, true);
    assert.ok(second.tab?.targetId);
    const tab2Id = second.tab.targetId;
    assert.equal(second.activeTabId, tab2Id);
    assert.equal(second.tabs.length, 2);
    assert.equal(manager.getMainFrameId(tab2Id), `frame-nav-${tab2Id}`);
    assert.equal(
      mock.countMethod('Page.bringToFront'),
      1,
      'newTab with active frame subscribers must issue exactly 1 Page.bringToFront',
    );
    assert.equal(
      mock.countMethod('Target.getTargets'),
      0,
      'newTab must issue 0 trailing Target.getTargets calls',
    );

    // 3. activateTab switching to tab-1 with active frame subscribers: exactly 1 Page.bringToFront, 0 Target.getTargets
    mock.clearCommands();
    const act1 = await manager.activateTab('tab-1');
    assert.equal(act1.ok, true);
    assert.equal(act1.activeTabId, 'tab-1');
    assert.equal(act1.tabs.length, 2);
    assert.equal(
      mock.countMethod('Page.bringToFront'),
      1,
      'activateTab with active frame subscribers must issue exactly 1 Page.bringToFront',
    );
    assert.equal(
      mock.countMethod('Target.getTargets'),
      0,
      'activateTab must issue 0 trailing Target.getTargets calls',
    );

    // 4. activateTab on an unknown targetId still runs Target.getTargets recovery path
    mock.clearCommands();
    const missing = await manager.activateTab('tab-does-not-exist');
    assert.equal(missing.ok, false);
    assert.equal(
      mock.countMethod('Target.getTargets'),
      1,
      'activateTab must retain Target.getTargets recovery when targetId is not tracked',
    );

    // 5. Without frame subscribers, newTab and activateTab still issue exactly 1 Page.bringToFront
    unsubFrames();
    await new Promise((r) => setTimeout(r, 15));
    mock.clearCommands();
    const third = await manager.newTab('https://example.test/third');
    assert.equal(third.ok, true);
    assert.equal(mock.countMethod('Page.bringToFront'), 1);
    assert.equal(mock.countMethod('Target.getTargets'), 0);

    mock.clearCommands();
    const act2 = await manager.activateTab(tab2Id);
    assert.equal(act2.ok, true);
    assert.equal(mock.countMethod('Page.bringToFront'), 1);
    assert.equal(mock.countMethod('Target.getTargets'), 0);
  } finally {
    await manager.stop().catch(() => undefined);
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('waitForTargetSession resolves immediately on Target.attachedToTarget and falls back to Target.attachToTarget on timeout', async () => {
  // Part A: event-driven resolution on delayed auto-attach (4ms delay, resolves well under 20ms)
  const rootA = mkdtempSync(join(tmpdir(), 'hi0-cdp-waiter-a-'));
  const mockA = await createMockCdpHarness({
    initialTabs: [{ targetId: 'tab-1', url: 'https://example.test/1' }],
    autoAttachDelayMs: 4,
  });
  const managerA = new HostBrowserManager({
    profileDir: join(rootA, 'profile'),
    downloadsDir: join(rootA, 'downloads'),
    spaceDir: rootA,
    egressBrowserPort: 18999,
    binary: mockA.binary,
    launchImpl: mockA.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    await managerA.ensureStarted();
    mockA.clearCommands();
    const t0 = performance.now();
    const created = await managerA.newTab('https://example.test/delayed-attach');
    const elapsed = performance.now() - t0;
    assert.equal(created.ok, true);
    assert.equal(
      mockA.countMethod('Target.attachToTarget'),
      0,
      'waitForTargetSession must resolve from Target.attachedToTarget without fallback attach',
    );
    assert.ok(
      elapsed < 100,
      `Expected fast event-driven attach resolution, got ${elapsed.toFixed(1)}ms`,
    );
  } finally {
    await managerA.stop().catch(() => undefined);
    await mockA.close();
    rmSync(rootA, { recursive: true, force: true });
  }

  // Part B: timeout fallback explicitly calls Target.attachToTarget when auto-attach never arrives
  const rootB = mkdtempSync(join(tmpdir(), 'hi0-cdp-waiter-b-'));
  const mockB = await createMockCdpHarness({
    initialTabs: [{ targetId: 'tab-1', url: 'https://example.test/1' }],
    suppressAutoAttach: true,
  });
  const managerB = new HostBrowserManager({
    profileDir: join(rootB, 'profile'),
    downloadsDir: join(rootB, 'downloads'),
    spaceDir: rootB,
    egressBrowserPort: 18999,
    binary: mockB.binary,
    launchImpl: mockB.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    await managerB.ensureStarted();
    // Register a target in the mock without auto-attaching
    mockB.targets.set('tab-manual', {
      targetId: 'tab-manual',
      sessionId: 'sess-tab-manual',
      title: 'Manual',
      url: 'https://example.test/manual',
      history: { currentIndex: 0, entries: [{ id: 999, url: 'https://example.test/manual', title: 'Manual' }] },
    });
    mockB.clearCommands();
    const sid = await (
      managerB as unknown as { waitForTargetSession(id: string, ms: number): Promise<string> }
    ).waitForTargetSession('tab-manual', 30);
    assert.equal(sid, 'sess-tab-manual');
    assert.equal(
      mockB.countMethod('Target.attachToTarget'),
      1,
      'waitForTargetSession must fall back to Target.attachToTarget when timeout expires',
    );
  } finally {
    await managerB.stop().catch(() => undefined);
    await mockB.close();
    rmSync(rootB, { recursive: true, force: true });
  }
});

test('closeTab resolves via Target.targetDestroyed with zero Target.getTargets calls and honors 600ms fallback when event is missed', async () => {
  // Part A: Target.targetDestroyed arrives after 5ms -> resolves immediately with 0 Target.getTargets
  const rootA = mkdtempSync(join(tmpdir(), 'hi0-cdp-close-a-'));
  const mockA = await createMockCdpHarness({
    initialTabs: [
      { targetId: 'tab-1', url: 'https://example.test/1' },
      { targetId: 'tab-2', url: 'https://example.test/2' },
    ],
    emitTargetDestroyedOnClose: true,
    targetDestroyedDelayMs: 5,
  });
  const managerA = new HostBrowserManager({
    profileDir: join(rootA, 'profile'),
    downloadsDir: join(rootA, 'downloads'),
    spaceDir: rootA,
    egressBrowserPort: 18999,
    binary: mockA.binary,
    launchImpl: mockA.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    await managerA.ensureStarted();
    mockA.clearCommands();
    const t0 = performance.now();
    const closed = await managerA.closeTab('tab-2');
    const elapsed = performance.now() - t0;
    assert.equal(closed.ok, true);
    assert.equal(closed.tabs.length, 1);
    assert.equal(closed.tabs[0]?.targetId, 'tab-1');
    assert.equal(mockA.countMethod('Target.getTargets'), 0);
    assert.ok(elapsed < 150, `Expected fast destroy resolution, got ${elapsed.toFixed(1)}ms`);
  } finally {
    await managerA.stop().catch(() => undefined);
    await mockA.close();
    rmSync(rootA, { recursive: true, force: true });
  }

  // Part B: Target.targetDestroyed never arrives -> resolves after ~600ms timeout with 0 Target.getTargets
  const rootB = mkdtempSync(join(tmpdir(), 'hi0-cdp-close-b-'));
  const mockB = await createMockCdpHarness({
    initialTabs: [
      { targetId: 'tab-1', url: 'https://example.test/1' },
      { targetId: 'tab-2', url: 'https://example.test/2' },
    ],
    emitTargetDestroyedOnClose: false,
  });
  const managerB = new HostBrowserManager({
    profileDir: join(rootB, 'profile'),
    downloadsDir: join(rootB, 'downloads'),
    spaceDir: rootB,
    egressBrowserPort: 18999,
    binary: mockB.binary,
    launchImpl: mockB.launchImpl,
    idleShutdownMs: 0,
  });

  try {
    await managerB.ensureStarted();
    mockB.clearCommands();
    const t0 = performance.now();
    const closed = await managerB.closeTab('tab-2');
    const elapsed = performance.now() - t0;
    assert.equal(closed.ok, true);
    assert.equal(closed.tabs.length, 1);
    assert.equal(mockB.countMethod('Target.getTargets'), 0);
    assert.ok(elapsed >= 550 && elapsed < 1500, `Expected ~600ms fallback, got ${elapsed.toFixed(1)}ms`);
  } finally {
    await managerB.stop().catch(() => undefined);
    await mockB.close();
    rmSync(rootB, { recursive: true, force: true });
  }
});

test('tryLaunchApp, /api/browser/tabs/navigate, and /api/browser/tabs/history issue zero trailing Target.getTargets calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-routes-'));
  const mock = await createMockCdpHarness({
    initialTabs: [{ targetId: 'tab-1', url: 'about:blank', title: '' }],
  });
  const manager = new HostBrowserManager({
    profileDir: join(root, 'profile'),
    downloadsDir: join(root, 'downloads'),
    spaceDir: root,
    egressBrowserPort: 18999,
    binary: mock.binary,
    launchImpl: mock.launchImpl,
    idleShutdownMs: 0,
  });

  const controller = createHostBrowserRouteController({
    hostBrowser: manager,
    canForwardInput: () => true,
    shadowClientId: 'test-shadow',
    isValidShadowAuthToken: () => true,
    readJsonBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    },
    sendJson: (res: ServerResponse, status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    },
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void controller.handleHttp(req, res, url).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    await manager.ensureStarted();

    // 1. tryLaunchApp reusing blank tab -> navigate + in-memory snapshot (0 Target.getTargets)
    mock.clearCommands();
    const launchRes = await controller.tryLaunchApp('chromium', ['https://example.test/app']);
    assert.equal(launchRes?.ok, true);
    assert.equal(launchRes?.openedUrl, 'https://example.test/app');
    assert.equal(
      mock.countMethod('Target.getTargets'),
      0,
      'tryLaunchApp must issue 0 Target.getTargets calls on the normal path',
    );

    // 2. POST /api/browser/tabs/navigate -> 0 Target.getTargets
    mock.clearCommands();
    const navHttp = await fetch(`${baseUrl}/api/browser/tabs/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'tab-1', url: 'https://example.test/page-2' }),
    });
    assert.equal(navHttp.status, 200);
    const navJson = (await navHttp.json()) as {
      ok: boolean;
      activeTabId: string;
      tabs: Array<{ id: string; url: string; canGoBack: boolean }>;
      tab?: { id: string; url: string };
    };
    assert.equal(navJson.ok, true);
    assert.equal(navJson.activeTabId, 'tab-1');
    assert.equal(navJson.tab?.url, 'https://example.test/page-2');
    assert.equal(navJson.tabs.length, 1);
    assert.equal(navJson.tabs[0]?.canGoBack, true);
    assert.equal(
      mock.countMethod('Target.getTargets'),
      0,
      '/api/browser/tabs/navigate must issue 0 Target.getTargets calls',
    );

    // 3. POST /api/browser/tabs/history -> 0 Target.getTargets
    mock.clearCommands();
    const histHttp = await fetch(`${baseUrl}/api/browser/tabs/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'tab-1', action: 'back' }),
    });
    assert.equal(histHttp.status, 200);
    const histJson = (await histHttp.json()) as {
      ok: boolean;
      activeTabId: string;
      tabs: Array<{ id: string; url: string; canGoForward: boolean }>;
    };
    assert.equal(histJson.ok, true);
    assert.equal(histJson.activeTabId, 'tab-1');
    assert.equal(histJson.tabs[0]?.url, 'https://example.test/app');
    assert.equal(histJson.tabs[0]?.canGoForward, true);
    assert.equal(
      mock.countMethod('Target.getTargets'),
      0,
      '/api/browser/tabs/history must issue 0 Target.getTargets calls',
    );

    // 4. Explicit GET /api/browser/tabs still performs live Target.getTargets reconciliation
    mock.clearCommands();
    const listHttp = await fetch(`${baseUrl}/api/browser/tabs`);
    assert.equal(listHttp.status, 200);
    assert.equal(
      mock.countMethod('Target.getTargets'),
      1,
      'Explicit GET /api/browser/tabs must keep live Target.getTargets reconciliation',
    );
  } finally {
    await controller.close();
    server.close();
    await manager.stop().catch(() => undefined);
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('stop cleans up pending session and destroy waiter timers cleanly without leaks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-cleanup-'));
  const mock = await createMockCdpHarness({
    initialTabs: [
      { targetId: 'tab-1', url: 'https://example.test/1' },
      { targetId: 'tab-2', url: 'https://example.test/2' },
    ],
    emitTargetDestroyedOnClose: false,
  });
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

    // Start a long session wait and a closeTab destroy wait, then stop() immediately
    const pendingSession = (
      manager as unknown as { waitForTargetSession(id: string, ms: number): Promise<string> }
    )
      .waitForTargetSession('tab-never-attaches', 60_000)
      .catch((err: unknown) => err);

    const pendingClose = manager.closeTab('tab-2');

    // Allow both waiters to register
    await new Promise((r) => setTimeout(r, 10));

    const t0 = performance.now();
    await manager.stop();
    const [sessionResult, closeResult] = await Promise.all([pendingSession, pendingClose]);
    const elapsed = performance.now() - t0;

    assert.ok(sessionResult instanceof Error, 'Pending session waiter should reject once stopped');
    assert.equal(closeResult.ok, true);
    assert.ok(
      elapsed < 300,
      `stop() must resolve pending waiters immediately instead of waiting for timers (${elapsed.toFixed(1)}ms)`,
    );

    const internals = manager as unknown as {
      targetSessionWaiters: Map<string, Set<unknown>>;
      targetDestroyWaiters: Map<string, Set<unknown>>;
    };
    assert.equal(internals.targetSessionWaiters.size, 0);
    assert.equal(internals.targetDestroyWaiters.size, 0);
  } finally {
    await manager.stop().catch(() => undefined);
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('regression guard: host-browser-manager.ts contains no 20ms session or 40ms destroy polling loops', () => {
  const src = readFileSync(
    join(import.meta.dirname, '..', 'src', 'host-browser-manager.ts'),
    'utf8',
  );
  const waitForSessionMatch = src.match(/private async waitForTargetSession[\s\S]*?\n  \}/);
  assert.ok(waitForSessionMatch, 'Expected waitForTargetSession method');
  assert.doesNotMatch(
    waitForSessionMatch[0],
    /setTimeout\s*\([^)]*,\s*20\s*\)/,
    'waitForTargetSession must not reintroduce a 20ms polling loop',
  );

  const closeTabMatch = src.match(/async closeTab[\s\S]*?\n  \}/);
  assert.ok(closeTabMatch, 'Expected closeTab method');
  assert.doesNotMatch(
    closeTabMatch[0],
    /fetchLiveCdpTargets/,
    'closeTab must not reintroduce fetchLiveCdpTargets polling',
  );
  assert.doesNotMatch(
    closeTabMatch[0],
    /setTimeout\s*\([^)]*,\s*40\s*\)/,
    'closeTab must not reintroduce a 40ms polling loop',
  );
});
