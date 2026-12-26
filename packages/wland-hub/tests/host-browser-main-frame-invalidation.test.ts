import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import {
  HostBrowserManager,
  type HostBrowserNavigationEvent,
} from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  type HostBrowserRuntimeBridge,
} from '../src/host-browser-routes.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';

interface MockCdpEnv {
  wss: WebSocketServer;
  manager: HostBrowserManager;
  root: string;
  sendEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  recordedCommands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }>;
  close: () => Promise<void>;
}

async function createMockHostBrowserEnv(options?: {
  initialTargets?: Array<{ targetId: string; url: string; title?: string }>;
  onCommand?: (
    msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string },
    sock: WebSocket,
  ) => boolean;
}): Promise<MockCdpEnv> {
  const root = mkdtempSync(join(tmpdir(), 'hi0-main-frame-nav-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  const wsUrl = `ws://127.0.0.1:${addr.port}/devtools/browser/mock`;

  const targets = options?.initialTargets ?? [
    { targetId: 'tab-1', url: 'https://example.com', title: 'Example' },
  ];
  const recordedCommands: Array<{
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }> = [];
  let clientSock: WebSocket | null = null;
  let nextContextId = 100;

  wss.on('connection', (sock) => {
    clientSock = sock;
    sock.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      recordedCommands.push({
        method: msg.method,
        params: msg.params,
        sessionId: msg.sessionId,
      });

      if (options?.onCommand?.(msg, sock)) {
        return;
      }

      if (msg.method === 'Target.getTargets') {
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: targets.map((t) => ({
                targetId: t.targetId,
                type: 'page',
                title: t.title ?? 'Page',
                url: t.url,
                attached: false,
              })),
            },
          }),
        );
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? '');
        const sessionId = `sess-${tid}`;
        const info = targets.find((t) => t.targetId === tid) ?? {
          targetId: tid,
          url: 'about:blank',
          title: 'Page',
        };
        sock.send(JSON.stringify({ id: msg.id, result: { sessionId } }));
        sock.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId,
              targetInfo: {
                targetId: info.targetId,
                type: 'page',
                title: info.title ?? 'Page',
                url: info.url,
                attached: true,
              },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }

      if (msg.method === 'Page.navigate') {
        const tid = msg.sessionId?.replace(/^sess-/, '') ?? 'tab-1';
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: { frameId: `frame-nav-${tid}` },
          }),
        );
        return;
      }

      if (msg.method === 'Page.getNavigationHistory') {
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com' }] },
          }),
        );
        return;
      }

      if (msg.method === 'Page.getFrameTree') {
        const tid = msg.sessionId?.replace(/^sess-/, '') ?? 'tab-1';
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: { frameTree: { frame: { id: `frame-tree-${tid}` } } },
          }),
        );
        return;
      }

      if (msg.method === 'Page.createIsolatedWorld') {
        nextContextId += 1;
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: { executionContextId: nextContextId },
          }),
        );
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        sock.send(
          JSON.stringify({
            id: msg.id,
            result: {
              result: {
                value: {
                  url: 'https://example.com',
                  title: 'Example',
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Next',
                      text: 'Next',
                      inViewport: true,
                      x: 100,
                      y: 100,
                      left: 60,
                      top: 84,
                      width: 80,
                      height: 32,
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      sock.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const manager = new HostBrowserManager({
    profileDir: join(root, 'profile'),
    downloadsDir: join(root, 'downloads'),
    spaceDir: root,
    egressBrowserPort: 45123,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async () => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 999999,
      wsUrl,
      debugPort: addr.port,
      profileDir: join(root, 'profile'),
      process: {} as never,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  const sendEvent = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    assert.ok(clientSock, 'Expected mock CDP client socket to be connected');
    clientSock.send(
      JSON.stringify({
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }),
    );
  };

  const close = async () => {
    await manager.stop().catch(() => undefined);
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  };

  return { wss, manager, root, sendEvent, recordedCommands, close };
}

function waitTick(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('HostBrowserManager exposes getMainFrameId and emits subscribeNavigation on lifecycle events', async () => {
  const env = await createMockHostBrowserEnv({
    initialTargets: [
      { targetId: 'tab-1', url: 'https://example.com/1', title: 'Tab 1' },
      { targetId: 'tab-2', url: 'https://example.com/2', title: 'Tab 2' },
    ],
  });

  try {
    // Before start, getMainFrameId returns null
    assert.equal(env.manager.getMainFrameId(), null);
    assert.equal(env.manager.getMainFrameId('tab-1'), null);

    const events: HostBrowserNavigationEvent[] = [];
    const unsubscribe = env.manager.subscribeNavigation((ev) => {
      events.push(ev);
    });

    await env.manager.ensureStarted();

    // Newly attached tabs with no frame events yet return null
    assert.equal(env.manager.getMainFrameId(), null);
    assert.equal(env.manager.getMainFrameId('tab-1'), null);

    // Top-level Page.frameNavigated sets mainFrameId and emits navigation invalidation
    env.sendEvent(
      'Page.frameNavigated',
      { frame: { id: 'main-frame-1', url: 'https://example.com/a' } },
      'sess-tab-1',
    );
    await waitTick();

    assert.equal(env.manager.getMainFrameId('tab-1'), 'main-frame-1');
    assert.equal(env.manager.getMainFrameId(), 'main-frame-1'); // active tab fallback
    assert.equal(env.manager.getMainFrameId('tab-2'), null);
    assert.equal(env.manager.getMainFrameId('unknown-tab'), null);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      type: 'navigation',
      targetId: 'tab-1',
      reason: 'frame-navigated',
      frameId: 'main-frame-1',
      url: 'https://example.com/a',
    });

    // Child iframe Page.frameNavigated MUST NOT overwrite mainFrameId or emit invalidation
    env.sendEvent(
      'Page.frameNavigated',
      { frame: { id: 'child-iframe-99', parentId: 'main-frame-1', url: 'https://cdn.example.com/embed' } },
      'sess-tab-1',
    );
    await waitTick();

    assert.equal(env.manager.getMainFrameId('tab-1'), 'main-frame-1');
    assert.equal(events.length, 1);

    // Runtime.executionContextsCleared emits invalidation for the tab
    env.sendEvent('Runtime.executionContextsCleared', {}, 'sess-tab-1');
    await waitTick();

    assert.equal(events.length, 2);
    assert.deepEqual(events[1], {
      type: 'navigation',
      targetId: 'tab-1',
      reason: 'execution-contexts-cleared',
    });

    // navigate() updates mainFrameId and emits invalidation
    const navRes = await env.manager.navigate('tab-2', 'https://example.com/nav2');
    assert.equal(navRes.ok, true);
    assert.equal(env.manager.getMainFrameId('tab-2'), 'frame-nav-tab-2');
    assert.equal(events.length, 3);
    assert.deepEqual(events[2], {
      type: 'navigation',
      targetId: 'tab-2',
      reason: 'navigate',
      frameId: 'frame-nav-tab-2',
      url: 'https://example.com/nav2',
    });

    // Target.targetDestroyed emits invalidation and clears getMainFrameId
    env.sendEvent('Target.targetDestroyed', { targetId: 'tab-2' });
    await waitTick();

    assert.equal(env.manager.getMainFrameId('tab-2'), null);
    assert.equal(events.length, 4);
    assert.deepEqual(events[3], {
      type: 'navigation',
      targetId: 'tab-2',
      reason: 'target-destroyed',
    });

    // stop() emits browser-stopped invalidation with omitted targetId (all targets)
    await env.manager.stop();
    assert.equal(env.manager.getMainFrameId(), null);
    assert.equal(events.length, 5);
    assert.deepEqual(events[4], {
      type: 'navigation',
      reason: 'browser-stopped',
    });

    // Unsubscribing prevents further notifications
    unsubscribe();
    await env.manager.ensureStarted();
    env.sendEvent(
      'Page.frameNavigated',
      { frame: { id: 'main-frame-after-unsub', url: 'https://example.com/after' } },
      'sess-tab-1',
    );
    await waitTick();
    assert.equal(events.length, 5);
  } finally {
    await env.close();
  }
});

test('ensureIsolatedWorld skips Page.getFrameTree when mainFrameId is tracked and invalidates on top-frame navigation/context clear', async () => {
  const validContexts = new Set<number>();
  let staleEvalErrors = 0;

  const env = await createMockHostBrowserEnv({
    initialTargets: [{ targetId: 'tab-1', url: 'https://example.com/start', title: 'Start' }],
    onCommand: (msg, sock) => {
      if (msg.method === 'Page.createIsolatedWorld') {
        const ctxId = 500 + validContexts.size + 1;
        validContexts.add(ctxId);
        sock.send(JSON.stringify({ id: msg.id, result: { executionContextId: ctxId } }));
        return true;
      }
      if (msg.method === 'Runtime.evaluate') {
        const ctxId = typeof msg.params?.contextId === 'number' ? msg.params.contextId : undefined;
        if (ctxId !== undefined && !validContexts.has(ctxId)) {
          staleEvalErrors += 1;
          sock.send(
            JSON.stringify({
              id: msg.id,
              error: { code: -32000, message: 'Cannot find context with specified id' },
            }),
          );
          return true;
        }
      }
      return false;
    },
  });

  const controller = createHostBrowserRouteController({
    hostBrowser: env.manager,
    canForwardInput: () => true,
    shadowClientId: 'test',
    isValidShadowAuthToken: () => true,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    hostBrowser: controller.getRuntimeBridge(),
  });

  try {
    await env.manager.ensureStarted();

    // Establish mainFrameId via Page.frameNavigated
    env.sendEvent(
      'Page.frameNavigated',
      { frame: { id: 'tracked-main-frame-1', url: 'https://example.com/page1' } },
      'sess-tab-1',
    );
    await waitTick();

    env.recordedCommands.length = 0;

    // 1. Cold ui_observe (evalPageHelper) with known mainFrameId -> ZERO Page.getFrameTree calls
    const obs1 = await runtime.executeTool('ui_observe', { channel: 'cdp', targetId: 'tab-1' });
    assert.equal(obs1.ok, true);

    const frameTreeCalls1 = env.recordedCommands.filter((c) => c.method === 'Page.getFrameTree');
    const createWorldCalls1 = env.recordedCommands.filter((c) => c.method === 'Page.createIsolatedWorld');
    assert.equal(frameTreeCalls1.length, 0, 'Must not call Page.getFrameTree when mainFrameId is tracked');
    assert.equal(createWorldCalls1.length, 1);
    assert.equal(createWorldCalls1[0]?.params?.frameId, 'tracked-main-frame-1');

    // 2. Simulate click-triggered top-frame navigation: old context dies + Page.frameNavigated fires
    validContexts.clear();
    env.sendEvent(
      'Page.frameNavigated',
      { frame: { id: 'tracked-main-frame-2', url: 'https://example.com/page2' } },
      'sess-tab-1',
    );
    await waitTick();

    env.recordedCommands.length = 0;

    // Next ui_observe creates a fresh world immediately without hitting stale-context Runtime.evaluate error
    const obs2 = await runtime.executeTool('ui_observe', { channel: 'cdp', targetId: 'tab-1' });
    assert.equal(obs2.ok, true);
    assert.equal(staleEvalErrors, 0, 'Must not hit stale context error after top-frame navigation');
    assert.equal(
      env.recordedCommands.filter((c) => c.method === 'Page.getFrameTree').length,
      0,
      'Still zero Page.getFrameTree calls on post-navigation world creation',
    );
    const createWorldCalls2 = env.recordedCommands.filter((c) => c.method === 'Page.createIsolatedWorld');
    assert.equal(createWorldCalls2.length, 1);
    assert.equal(createWorldCalls2[0]?.params?.frameId, 'tracked-main-frame-2');

    // 3. Simulate Runtime.executionContextsCleared (e.g. redirect / reload)
    validContexts.clear();
    env.sendEvent('Runtime.executionContextsCleared', {}, 'sess-tab-1');
    await waitTick();

    env.recordedCommands.length = 0;
    const obs3 = await runtime.executeTool('ui_observe', { channel: 'cdp', targetId: 'tab-1' });
    assert.equal(obs3.ok, true);
    assert.equal(staleEvalErrors, 0, 'Must not hit stale context error after executionContextsCleared');
    assert.equal(env.recordedCommands.filter((c) => c.method === 'Page.getFrameTree').length, 0);
    assert.equal(env.recordedCommands.filter((c) => c.method === 'Page.createIsolatedWorld').length, 1);
  } finally {
    runtime.close();
    await controller.close().catch(() => undefined);
    await env.close();
  }
});

test('ensureIsolatedWorld falls back to Page.getFrameTree when getMainFrameId returns null, on stale frameId, or for VM CDP', async () => {
  // Case A: Host browser tab with null mainFrameId falls back to Page.getFrameTree
  const env = await createMockHostBrowserEnv({
    initialTargets: [{ targetId: 'tab-1', url: 'about:blank', title: 'New Tab' }],
  });
  const controller = createHostBrowserRouteController({
    hostBrowser: env.manager,
    canForwardInput: () => true,
    shadowClientId: 'test',
    isValidShadowAuthToken: () => true,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  const vmCommands: string[] = [];
  const baseVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'test-vm',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  const vm: McpVmController = {
    status: async () => baseVmStatus,
    ensureRunning: async () => baseVmStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 100 }),
    reset: async () => baseVmStatus,
    cdpTargets: async () => [
      { targetId: 'vm-tab-1', type: 'page', title: 'VM Page', url: 'https://vm.example', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      vmCommands.push(method);
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: targetId ?? 'vm-tab-1',
          result: { frameTree: { frame: { id: 'vm-frame-1' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        assert.equal(params?.frameId, 'vm-frame-1');
        return {
          ok: true,
          targetId: targetId ?? 'vm-tab-1',
          result: { executionContextId: 77 } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: targetId ?? 'vm-tab-1',
          result: {
            result: {
              value: {
                url: 'https://vm.example',
                title: 'VM Page',
                viewport: { width: 1280, height: 800 },
                nodes: [],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'vm-tab-1', result: {} as T };
    },
  };

  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm,
    hostBrowser: controller.getRuntimeBridge(),
  });

  try {
    await env.manager.ensureStarted();
    assert.equal(env.manager.getMainFrameId('tab-1'), null);

    env.recordedCommands.length = 0;
    const hostFallbackRes = await runtime.executeTool('ui_observe', {
      channel: 'cdp',
      targetId: 'tab-1',
    });
    assert.equal(hostFallbackRes.ok, true);
    assert.equal(
      env.recordedCommands.filter((c) => c.method === 'Page.getFrameTree').length,
      1,
      'Must fall back to Page.getFrameTree when mainFrameId is null',
    );
    assert.equal(
      env.recordedCommands.filter((c) => c.method === 'Page.createIsolatedWorld').length,
      1,
    );

    // Case B: Routing to VM CDP via explicit cdpPort uses Page.getFrameTree on VM
    vmCommands.length = 0;
    const vmRes = await runtime.executeTool('ui_observe', {
      channel: 'cdp',
      cdpPort: 9222,
      targetId: 'vm-tab-1',
    });
    assert.equal(vmRes.ok, true);
    assert.equal(vmCommands.filter((m) => m === 'Page.getFrameTree').length, 1);
    assert.equal(vmCommands.filter((m) => m === 'Page.createIsolatedWorld').length, 1);
  } finally {
    runtime.close();
    await controller.close().catch(() => undefined);
    await env.close();
  }
});

test('ensureIsolatedWorld falls back to Page.getFrameTree if Page.createIsolatedWorld rejects a stale tracked frameId', async () => {
  const cdpMethods: string[] = [];
  const mockBridge: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    getActiveTabId: () => 'tab-1',
    launchApp: async () => null,
    markWaylandActive: () => undefined,
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => true,
    hasTrackedTarget: () => true,
    getMainFrameId: () => 'stale-frame-id',
    subscribeNavigation: () => () => undefined,
    cdpTargets: async () => [
      { targetId: 'tab-1', type: 'page', title: 'Page', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      cdpMethods.push(method);
      if (method === 'Page.createIsolatedWorld') {
        if (params?.frameId === 'stale-frame-id') {
          return { ok: false, targetId: targetId ?? 'tab-1', error: 'No frame for given id found' };
        }
        assert.equal(params?.frameId, 'fresh-frame-id');
        return { ok: true, targetId: targetId ?? 'tab-1', result: { executionContextId: 88 } as T };
      }
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-1',
          result: { frameTree: { frame: { id: 'fresh-frame-id' } } } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        assert.equal(params?.contextId, 88);
        return {
          ok: true,
          targetId: targetId ?? 'tab-1',
          result: {
            result: {
              value: {
                url: 'https://example.com',
                title: 'Page',
                viewport: { width: 1280, height: 800 },
                nodes: [],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-1', result: {} as T };
    },
    cdpBatch: async () => ({ ok: true, results: [] }),
  };

  const runtime = createMcpRuntime({ arbiter: new InputArbiter(), hostBrowser: mockBridge });
  try {
    const res = await runtime.executeTool('ui_observe', { channel: 'cdp', targetId: 'tab-1' });
    assert.equal(res.ok, true);
    assert.deepEqual(cdpMethods, [
      'Page.createIsolatedWorld',
      'Page.getFrameTree',
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
  } finally {
    runtime.close();
  }
});

test('recreating mcpRuntime and closing previous instance unsubscribes navigation listeners without leaks', () => {
  const subscribers = new Set<(event: HostBrowserNavigationEvent) => void>();
  const mockBridge: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    getActiveTabId: () => 'tab-1',
    launchApp: async () => null,
    markWaylandActive: () => undefined,
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => true,
    hasTrackedTarget: () => true,
    getMainFrameId: () => 'frame-1',
    subscribeNavigation: (cb) => {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    cdpTargets: async () => [],
    cdpCommand: async <T = unknown>() => ({ ok: true, result: {} as T }),
    cdpBatch: async () => ({ ok: true, results: [] }),
  };

  const arbiter = new InputArbiter();
  let runtime = createMcpRuntime({ arbiter, hostBrowser: mockBridge });
  assert.equal(subscribers.size, 1);

  // Simulate repeated space switches (server.ts calls mcpRuntime.close() before buildMcpRuntime)
  for (let i = 0; i < 5; i += 1) {
    runtime.close();
    assert.equal(subscribers.size, 0, `Expected 0 subscribers after close #${i + 1}`);
    runtime = createMcpRuntime({ arbiter, hostBrowser: mockBridge });
    assert.equal(subscribers.size, 1, `Expected 1 subscriber after recreate #${i + 1}`);
  }

  // Calling close() multiple times is idempotent
  runtime.close();
  runtime.close();
  assert.equal(subscribers.size, 0);
});
