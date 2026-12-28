import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostBrowserBinary, LaunchedHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
import type { CdpTarget } from '../src/vm-driver.js';

interface MockTarget {
  targetId: string;
  sessionId: string;
  type: string;
  title: string;
  url: string;
}

interface MockCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

async function createMockCdpServer(initialTargets: MockTarget[]) {
  const targets = new Map<string, MockTarget>(initialTargets.map((t) => [t.targetId, { ...t }]));
  const sessionToTarget = new Map<string, string>(
    initialTargets.map((t) => [t.sessionId, t.targetId]),
  );
  const commands: MockCommand[] = [];
  let activeSocket: WebSocket | null = null;
  let failNextCommandWith: { method: string; message: string } | null = null;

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

      if (failNextCommandWith && msg.method === failNextCommandWith.method) {
        const errMsg = failNextCommandWith.message;
        failNextCommandWith = null;
        sendErr(-32000, errMsg);
        return;
      }

      if (msg.method === 'Browser.getVersion') {
        sendOk({ userAgent: 'Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36' });
        return;
      }

      if (msg.method === 'Target.getTargets') {
        sendOk({
          targetInfos: [...targets.values()].map((t) => ({
            targetId: t.targetId,
            type: t.type,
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
          sendErr(-32000, `No target with given id found: ${tid}`);
          return;
        }
        sendOk({ sessionId: t.sessionId });
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: t.sessionId,
              targetInfo: {
                targetId: t.targetId,
                type: t.type,
                title: t.title,
                url: t.url,
              },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }

      if (msg.method === 'Page.getFrameTree') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined;
        sendOk({
          frameTree: {
            frame: {
              id: `frame-${tid ?? 'unknown'}`,
              url: tid ? (targets.get(tid)?.url ?? 'about:blank') : 'about:blank',
            },
          },
        });
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        sendOk({ result: { type: 'number', value: 42 } });
        return;
      }

      sendOk({});
    });
  });

  const emitEvent = (method: string, params: Record<string, unknown>) => {
    assert.ok(activeSocket && activeSocket.readyState === activeSocket.OPEN, 'socket must be open');
    activeSocket.send(JSON.stringify({ method, params }));
  };

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/test`,
    targets,
    sessionToTarget,
    commands,
    countMethod: (method: string) => commands.filter((c) => c.method === method).length,
    clearCommands: () => {
      commands.length = 0;
    },
    setFailNextCommand: (method: string, message: string) => {
      failNextCommandWith = { method, message };
    },
    emitEvent,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function makeFakeBinary(): HostBrowserBinary {
  return {
    kind: 'chrome',
    name: 'Google Chrome',
    path: '/usr/bin/google-chrome',
    source: 'platform',
  };
}

function makeManager(
  wsUrl: string,
  port: number,
  onLaunch?: () => void,
): { mgr: HostBrowserManager; cleanup: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-cdp-cache-test-'));
  const mgr = new HostBrowserManager({
    profileDir: join(dir, 'profile'),
    downloadsDir: join(dir, 'downloads'),
    egressBrowserPort: 3128,
    launchImpl: async (): Promise<LaunchedHostBrowser> => {
      onLaunch?.();
      let alive = true;
      return {
        binary: makeFakeBinary(),
        pid: 99999,
        debugPort: port,
        wsUrl,
        profileDir: join(dir, 'profile'),
        process: {} as LaunchedHostBrowser['process'],
        isAlive: () => alive,
        stop: async () => {
          alive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });
  return {
    mgr,
    cleanup: async () => {
      await mgr.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  return {
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    ensureRunning: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    launchApp: async (app: string) => ({ ok: true, app, pid: 1001 }),
    reset: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    ...overrides,
  };
}

function makeDisabledHostBrowser(): HostBrowserRuntimeBridge {
  return {
    isEnabled: () => false,
    isRunning: () => false,
    getActiveSurface: () => 'wayland',
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => false,
    hasTrackedTarget: () => false,
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: false, error: 'disabled' }),
    cdpBatch: async () => ({ ok: false, error: 'disabled' }),
  };
}

function makeMockShadow(initialCommitSeq = 1) {
  let commitSeq = initialCommitSeq;
  const win = {
    key: '1:1',
    conn: 1,
    surface: 1,
    appId: 'chromium',
    title: 'Guest Tab',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    z: 1,
    focused: true,
    maximized: false,
    minimized: false,
  };
  const shadow = {
    ensureConnected: async () => true,
    windows: () => [win],
    findWindow: (query: { windowId?: string; app?: string }) => {
      if (query.windowId && query.windowId !== win.key) return undefined;
      return win;
    },
    windowAction: async () => win,
    arrangeStrip: () => undefined,
    getCommitSeq: () => commitSeq,
  } as unknown as ShadowCompositor;

  return {
    shadow,
    bumpCommitSeq: () => {
      commitSeq += 1;
    },
  };
}

test('HostBrowserManager.cdpTargets serves steady-state targets from synced registry with zero Target.getTargets RPCs', async () => {
  const cdp = await createMockCdpServer([
    {
      targetId: 'tab-1',
      sessionId: 'sess-1',
      type: 'page',
      title: 'First Page',
      url: 'https://example.test/one',
    },
    {
      targetId: 'tab-2',
      sessionId: 'sess-2',
      type: 'page',
      title: 'Second Page',
      url: 'https://example.test/two',
    },
    {
      targetId: 'devtools-1',
      sessionId: 'sess-dt',
      type: 'page',
      title: 'DevTools',
      url: 'devtools://devtools/bundled/inspector.html',
    },
    {
      targetId: 'probe-1',
      sessionId: 'sess-probe',
      type: 'page',
      title: 'Probe',
      url: 'https://example.test/?__hi0_offscreen_probe=1',
    },
  ]);

  const { mgr, cleanup } = makeManager(cdp.wsUrl, cdp.port);
  try {
    await mgr.ensureStarted();
    cdp.clearCommands();

    // Steady-state calls must never invoke Target.getTargets
    const first = await mgr.cdpTargets();
    const second = await mgr.cdpTargets();
    const third = await mgr.cdpTargets();
    assert.equal(
      cdp.countMethod('Target.getTargets'),
      0,
      'steady-state cdpTargets() must send zero Target.getTargets RPCs',
    );

    assert.equal(first.length, 2);
    assert.deepEqual(first, second);
    assert.deepEqual(second, third);

    // Must match live Target.getTargets shape and ordering exactly
    const live = await mgr.cdpTargets({ forceRefresh: true });
    assert.equal(cdp.countMethod('Target.getTargets'), 1);
    assert.deepEqual(first, live);
    assert.deepEqual(
      first.map((t) => ({
        targetId: t.targetId,
        type: t.type,
        title: t.title,
        url: t.url,
        attached: t.attached,
        tabId: t.tabId,
        appId: t.appId,
      })),
      [
        {
          targetId: 'tab-1',
          type: 'page',
          title: 'First Page',
          url: 'https://example.test/one',
          attached: true,
          tabId: 'tab-1',
          appId: 'host-browser:tab-1',
        },
        {
          targetId: 'tab-2',
          type: 'page',
          title: 'Second Page',
          url: 'https://example.test/two',
          attached: true,
          tabId: 'tab-2',
          appId: 'host-browser:tab-2',
        },
      ],
    );
  } finally {
    await cleanup();
    await cdp.close();
  }
});

test('HostBrowserManager.cdpTargets preserves 0 MB idle guarantee and does not lazy-start Chrome', async () => {
  let launches = 0;
  const cdp = await createMockCdpServer([]);
  const { mgr, cleanup } = makeManager(cdp.wsUrl, cdp.port, () => {
    launches += 1;
  });
  try {
    const targets = await mgr.cdpTargets();
    assert.deepEqual(targets, []);
    assert.equal(launches, 0);
    assert.equal(mgr.isRunning(), false);
  } finally {
    await cleanup();
    await cdp.close();
  }
});

test('HostBrowserManager.cdpTargets reflects targetCreated, targetInfoChanged, and targetDestroyed immediately without Target.getTargets', async () => {
  const cdp = await createMockCdpServer([
    {
      targetId: 'tab-1',
      sessionId: 'sess-1',
      type: 'page',
      title: 'Initial',
      url: 'https://example.test/init',
    },
  ]);

  const { mgr, cleanup } = makeManager(cdp.wsUrl, cdp.port);
  try {
    await mgr.ensureStarted();
    cdp.clearCommands();

    // Create new tab via CDP event
    cdp.emitEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 'tab-2',
        type: 'page',
        title: 'Created Tab',
        url: 'https://example.test/created',
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    let targets = await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 0);
    assert.deepEqual(
      targets.map((t) => ({ id: t.targetId, title: t.title, url: t.url })),
      [
        { id: 'tab-1', title: 'Initial', url: 'https://example.test/init' },
        { id: 'tab-2', title: 'Created Tab', url: 'https://example.test/created' },
      ],
    );

    // Update title + URL via CDP event
    cdp.emitEvent('Target.targetInfoChanged', {
      targetInfo: {
        targetId: 'tab-2',
        type: 'page',
        title: 'Updated Title',
        url: 'https://example.test/updated',
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    targets = await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 0);
    assert.equal(targets[1]?.title, 'Updated Title');
    assert.equal(targets[1]?.url, 'https://example.test/updated');

    // Destroy tab via CDP event
    cdp.emitEvent('Target.targetDestroyed', { targetId: 'tab-2' });
    await new Promise((r) => setTimeout(r, 15));
    targets = await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 0);
    assert.deepEqual(
      targets.map((t) => t.targetId),
      ['tab-1'],
    );
  } finally {
    await cleanup();
    await cdp.close();
  }
});

test('HostBrowserManager.cdpTargets forceRefresh, cold-start empty registry, and stale-target error recovery refresh this.tabs', async () => {
  const cdp = await createMockCdpServer([
    {
      targetId: 'tab-1',
      sessionId: 'sess-1',
      type: 'page',
      title: 'Tab 1',
      url: 'https://example.test/1',
    },
  ]);

  const { mgr, cleanup } = makeManager(cdp.wsUrl, cdp.port);
  try {
    await mgr.ensureStarted();
    cdp.clearCommands();

    // 1. Server adds tab-2 without emitting targetCreated; forceRefresh discovers it and updates this.tabs
    cdp.targets.set('tab-2', {
      targetId: 'tab-2',
      sessionId: 'sess-2',
      type: 'page',
      title: 'Tab 2',
      url: 'https://example.test/2',
    });
    const refreshed = await mgr.cdpTargets({ forceRefresh: true });
    assert.equal(cdp.countMethod('Target.getTargets'), 1);
    assert.deepEqual(
      refreshed.map((t) => t.targetId),
      ['tab-1', 'tab-2'],
    );

    // Subsequent steady-state call reads refreshed this.tabs with zero RPCs
    const afterRefresh = await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 1);
    assert.deepEqual(
      afterRefresh.map((t) => t.targetId),
      ['tab-1', 'tab-2'],
    );

    // 2. Cold-start / empty registry fallback triggers live Target.getTargets and repopulates this.tabs
    cdp.emitEvent('Target.targetDestroyed', { targetId: 'tab-1' });
    cdp.emitEvent('Target.targetDestroyed', { targetId: 'tab-2' });
    await new Promise((r) => setTimeout(r, 15));

    const cold = await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 2);
    assert.deepEqual(
      cold.map((t) => t.targetId),
      ['tab-1', 'tab-2'],
    );
    // Repopulated -> next call sends zero RPCs
    await mgr.cdpTargets();
    assert.equal(cdp.countMethod('Target.getTargets'), 2);

    // 3. Stale-target error on cdpCommand triggers forceRefresh sync
    cdp.targets.delete('tab-2');
    cdp.setFailNextCommand('Runtime.evaluate', 'No target with given id found');
    const cmdRes = await mgr.cdpCommand('Runtime.evaluate', { expression: '1+1' }, 'tab-1');
    assert.equal(cmdRes.ok, false);
    assert.equal(cdp.countMethod('Target.getTargets'), 3);
    const synced = await mgr.cdpTargets();
    assert.deepEqual(
      synced.map((t) => t.targetId),
      ['tab-1'],
    );
  } finally {
    await cleanup();
    await cdp.close();
  }
});

test('mcp-runtime caches VM cdpTargets across resolveCdpTargetId + focusWindowForCdpTarget and deduplicates concurrent probes', async () => {
  let vmTargetsCalls = 0;
  let releasePending: (() => void) | null = null;
  let holdNext = false;

  const vmTargetsByPort = new Map<number | 'default', CdpTarget[]>([
    [
      'default',
      [
        {
          targetId: 'vm-tab-1',
          type: 'page',
          title: 'Guest Tab',
          url: 'https://guest.test/page',
          tabId: 'vm-tab-1',
          appId: 'chromium',
        },
      ],
    ],
    [
      9230,
      [
        {
          targetId: 'electron-1',
          type: 'page',
          title: 'Electron App',
          url: 'https://electron.test/',
        },
      ],
    ],
  ]);

  const vm = makeBaseVm({
    cdpTargets: async (cdpPort?: number) => {
      vmTargetsCalls += 1;
      if (holdNext) {
        holdNext = false;
        await new Promise<void>((resolve) => {
          releasePending = resolve;
        });
      }
      return vmTargetsByPort.get(cdpPort ?? 'default') ?? [];
    },
    cdpCommand: async <T = unknown>(method: string, _params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Page.navigate') {
        return { ok: true, targetId: targetId ?? 'vm-tab-1', result: {} as T };
      }
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: targetId ?? 'vm-tab-1',
          result: { result: { value: { url: 'https://guest.test/nav', title: 'Navigated' } } } as T,
        };
      }
      if (method === 'Target.closeTarget') {
        return { ok: true, targetId: targetId ?? 'vm-tab-1', result: { success: true } as T };
      }
      return { ok: true, targetId: targetId ?? 'vm-tab-1', result: {} as T };
    },
  });

  const { shadow, bumpCommitSeq } = makeMockShadow(1);
  const runtime = createMcpRuntime({
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    vm,
    shadow,
    hostBrowser: makeDisabledHostBrowser(),
  });

  // 1. Concurrent list calls for the same port coalesce into a single vm.cdpTargets() call
  holdNext = true;
  const p1 = runtime.executeTool('app_window', { action: 'list' });
  const p2 = runtime.executeTool('app_window', { action: 'list' });
  const p3 = runtime.executeTool('app_window', { action: 'list' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vmTargetsCalls, 1, 'concurrent probes must share one in-flight promise');
  assert.ok(releasePending);
  (releasePending as () => void)();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(vmTargetsCalls, 1);

  // 2. Subsequent call within 500ms TTL hits cache (0 extra calls)
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, 1);

  // 3. Different cdpPort is cached under its own key
  const portList = await runtime.executeTool('app_window', { action: 'list', cdpPort: 9230 });
  assert.equal(portList.ok, true);
  assert.equal(vmTargetsCalls, 2);
  await runtime.executeTool('app_window', { action: 'list', cdpPort: 9230 });
  assert.equal(vmTargetsCalls, 2);

  // 4. Shadow commitSeq change invalidates cache within TTL
  bumpCommitSeq();
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, 3);

  // 5. Single tool call running resolveCdpTargetId + focusWindowForCdpTarget probes vm.cdpTargets at most once
  bumpCommitSeq(); // start fresh cache state
  const callsBeforeNav = vmTargetsCalls;
  const navRes = await runtime.executeTool('app_window', {
    action: 'navigate',
    app: 'chromium',
    url: 'https://guest.test/nav',
  });
  assert.equal(navRes.ok, true);
  assert.equal(
    vmTargetsCalls - callsBeforeNav,
    1,
    'resolveCdpTargetId + focusWindowForCdpTarget in one tool call must probe vm.cdpTargets at most once',
  );

  // 6. Navigate invalidated the VM target cache, so next list re-probes
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, callsBeforeNav + 2);

  // 7. Closing a VM target invalidates cache
  const callsBeforeClose = vmTargetsCalls;
  const closeRes = await runtime.executeTool('app_window', {
    action: 'close',
    targetId: 'vm-tab-1',
  });
  assert.equal(closeRes.ok, true);
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, callsBeforeClose + 1);

  // 8. app_launch invalidates cache
  const callsBeforeLaunch = vmTargetsCalls;
  await runtime.executeTool('app_launch', { app: 'chromium' });
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, callsBeforeLaunch + 1);

  // 9. Cache expires after 500ms TTL window
  const callsBeforeTtl = vmTargetsCalls;
  await new Promise((r) => setTimeout(r, 550));
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, callsBeforeTtl + 1);
});

test('mcp-runtime does not cache failed VM cdpTargets responses and invalidates cache on target-not-found errors', async () => {
  let vmTargetsCalls = 0;
  let shouldFailTargets = true;
  let failCommandNotFound = false;

  const vm = makeBaseVm({
    cdpTargets: async () => {
      vmTargetsCalls += 1;
      if (shouldFailTargets) {
        throw new Error('launcher timeout');
      }
      return [
        {
          targetId: 'vm-tab-1',
          type: 'page',
          title: 'Recovered Tab',
          url: 'https://guest.test/recovered',
        },
      ];
    },
    cdpCommand: async <T = unknown>() => {
      if (failCommandNotFound) {
        return { ok: false, targetId: 'vm-tab-1', error: 'No target with given id found' };
      }
      return { ok: true, targetId: 'vm-tab-1', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    vm,
    hostBrowser: makeDisabledHostBrowser(),
  });

  // 1. Transient failure must not be cached
  const failedList = await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(failedList.ok, true);
  assert.deepEqual((failedList.data as { targets?: CdpTarget[] }).targets, []);
  assert.equal(vmTargetsCalls, 1);

  shouldFailTargets = false;
  const recoveredList = await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(recoveredList.ok, true);
  assert.equal((recoveredList.data as { targets?: CdpTarget[] }).targets?.length, 1);
  assert.equal(vmTargetsCalls, 2);

  // Cached now
  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, 2);

  // 2. Target-not-found error invalidates VM cache
  failCommandNotFound = true;
  const closeErr = await runtime.executeTool('app_window', {
    action: 'close',
    targetId: 'vm-tab-1',
  });
  assert.equal(closeErr.ok, false);

  await runtime.executeTool('app_window', { action: 'list' });
  assert.equal(vmTargetsCalls, 3);
});

test('resolveUseHostBrowserForCdp serves cached VM target hits without extra probes and force-refreshes when an explicit targetId misses warm cache', async () => {
  let vmTargetsCalls = 0;
  let vmTargets: CdpTarget[] = [
    {
      targetId: 'vm-tab-1',
      type: 'page',
      title: 'Guest Tab 1',
      url: 'https://guest.test/1',
    },
  ];
  const hostBatchTargets: string[] = [];
  const vmBatchTargets: string[] = [];

  const hostBrowser: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => true,
    hasTrackedTarget: (id: string) => id === 'host-tab-1',
    cdpTargets: async () => [
      {
        targetId: 'host-tab-1',
        type: 'page',
        title: 'Host Tab 1',
        url: 'https://host.test/1',
      },
    ],
    cdpCommand: async <T = unknown>(_method: string, _params?: Record<string, unknown>, targetId?: string) => ({
      ok: true,
      targetId: targetId ?? 'host-tab-1',
      result: {} as T,
    }),
    cdpBatch: async (commands, targetId) => {
      hostBatchTargets.push(targetId ?? '');
      return { ok: true, targetId: targetId ?? 'host-tab-1', results: commands.map(() => ({})) };
    },
  };

  const vm = makeBaseVm({
    cdpTargets: async () => {
      vmTargetsCalls += 1;
      return vmTargets;
    },
    cdpCommand: async <T = unknown>(_method: string, _params?: Record<string, unknown>, targetId?: string) => ({
      ok: true,
      targetId: targetId ?? 'vm-tab-1',
      result: {} as T,
    }),
    cdpBatch: async (commands, targetId) => {
      vmBatchTargets.push(targetId ?? '');
      return { ok: true, targetId: targetId ?? 'vm-tab-1', results: commands.map(() => ({})) };
    },
  });

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    vm,
    hostBrowser,
  });

  // 1. First click on vm-tab-1 warms VM target cache (1 probe)
  const firstClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'vm-tab-1',
    x: 40,
    y: 40,
  });
  assert.equal(firstClick.ok, true);
  assert.equal(vmTargetsCalls, 1);
  assert.deepEqual(vmBatchTargets, ['vm-tab-1']);

  // 2. Second click on vm-tab-1 hits warm cache (0 extra probes)
  const secondClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'vm-tab-1',
    x: 50,
    y: 50,
  });
  assert.equal(secondClick.ok, true);
  assert.equal(vmTargetsCalls, 1);
  assert.deepEqual(vmBatchTargets, ['vm-tab-1', 'vm-tab-1']);

  // 3. Newly opened VM popup within TTL misses warm cache -> force-refreshes once and routes to VM
  vmTargets = [
    ...vmTargets,
    {
      targetId: 'vm-popup-2',
      type: 'page',
      title: 'Guest Popup',
      url: 'https://guest.test/popup',
    },
  ];
  const popupClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'vm-popup-2',
    x: 60,
    y: 60,
  });
  assert.equal(popupClick.ok, true);
  assert.equal(vmTargetsCalls, 2);
  assert.deepEqual(vmBatchTargets, ['vm-tab-1', 'vm-tab-1', 'vm-popup-2']);
  assert.deepEqual(hostBatchTargets, []);

  // 4. Subsequent click on vm-popup-2 hits refreshed cache (0 extra probes)
  const popupClick2 = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'vm-popup-2',
    x: 70,
    y: 70,
  });
  assert.equal(popupClick2.ok, true);
  assert.equal(vmTargetsCalls, 2);
  assert.deepEqual(vmBatchTargets, ['vm-tab-1', 'vm-tab-1', 'vm-popup-2', 'vm-popup-2']);
});
