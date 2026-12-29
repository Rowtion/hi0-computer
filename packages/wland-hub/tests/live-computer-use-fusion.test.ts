import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { InputArbiter } from '../src/arbiter.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import {
  createLiveReflexActuators,
  normalizeReflexUrl,
  type ReflexPointerActionEvent,
} from '../src/managed-live-reflex.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
import { DETECT_DOM_SECRET_FIELD_EXPRESSION } from '../src/ui-commitment-guard.js';

function makeMockShadow(windows: Array<{
  key: string;
  appId: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused?: boolean;
  minimized?: boolean;
  hidden?: boolean;
}>) {
  const pointerCalls: Array<Record<string, unknown>> = [];
  const typeCalls: string[] = [];
  const list = windows.map((w, idx) => ({
    conn: idx + 1,
    surface: idx + 1,
    z: idx + 1,
    maximized: false,
    minimized: false,
    hidden: false,
    focused: idx === 0,
    ...w,
  }));
  const shadow = {
    isConnected: () => true,
    ensureConnected: async () => ({}),
    windows: () => list,
    findWindow: (q?: { windowId?: string; app?: string }) => {
      if (q?.windowId) return list.find((w) => w.key === q.windowId);
      if (q?.app) return list.find((w) => w.appId.includes(q.app!));
      return list.find((w) => w.focused) ?? list[0];
    },
    getActiveFocusKey: () => list.find((w) => w.focused)?.key ?? null,
    getCommitSeq: () => 1,
    getDesktopFrameDigest: () => ({ commitSeq: 1, hash: 'wayland-digest-1' }),
    windowAction: async (q: { windowId?: string }) => list.find((w) => w.key === q.windowId) ?? list[0],
    pointerAction: async (act: Record<string, unknown>) => {
      pointerCalls.push(act);
    },
    typeText: async (text: string) => {
      typeCalls.push(text);
      return { method: 'wayland_type' };
    },
  } as unknown as ShadowCompositor;
  return { shadow, pointerCalls, typeCalls };
}

test('Stage 1: foreground Host Browser surface prevents ui_pointer, ui_act, and ui_type from misfiring into background Wayland', async () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const { shadow, pointerCalls, typeCalls } = makeMockShadow([
    { key: 'wl-bg-1', appId: 'foot', title: 'Terminal', x: 0, y: 0, width: 800, height: 600, focused: true },
  ]);
  const hostCdpBatches: Array<{ commands: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>; targetId?: string }> = [];
  const hostCdpCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const hostBrowser = {
    isEnabled: () => true,
    isRunning: () => true,
    shouldRouteDefaultCdp: () => true,
    shouldPreferForDesktopScreenshot: () => true,
    markWaylandActive: () => {},
    getActiveTabId: () => 'hb-tab-1',
    getStatus: () => ({ viewport: { width: 1280, height: 800, dpr: 1 }, screencastActive: true }),
    cdpTargets: async () => [
      { targetId: 'hb-tab-1', type: 'page', title: '2048', url: 'https://play2048.co/', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>) => {
      hostCdpCommands.push({ method, params });
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('innerWidth')) {
          return { ok: true, targetId: 'hb-tab-1', result: { result: { value: { url: 'https://play2048.co/', title: '2048', width: 1280, height: 800 } } } as T };
        }
        return { ok: true, targetId: 'hb-tab-1', result: { result: { value: { protected: false } } } as T };
      }
      return { ok: true, targetId: 'hb-tab-1', result: {} as T };
    },
    cdpBatch: async (commands: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>, targetId?: string) => {
      hostCdpBatches.push({ commands, targetId });
      return { ok: true, targetId: targetId ?? 'hb-tab-1', results: commands.map(() => ({})) };
    },
  } as unknown as HostBrowserRuntimeBridge;

  const runtime = createMcpRuntime({
    arbiter,
    shadow,
    hostBrowser,
    vm: {
      status: async () => ({ running: true }),
      ensureRunning: async () => ({ running: true }),
      launchApp: async () => ({ ok: true }),
      reset: async () => ({ running: true }),
    } as unknown as McpVmController,
  });

  // 1. ui_pointer without explicit channel='cdp' must hit Host Chrome CDP, NOT background Wayland
  const ptrRes = await runtime.executeTool('ui_pointer', { action: 'click', x: 320, y: 240 });
  assert.equal(ptrRes.ok, true);
  assert.equal((ptrRes.data as { channel?: string }).channel, 'cdp');
  assert.equal(pointerCalls.length, 0, 'Wayland compositor must not receive Host Chrome clicks');
  assert.equal(hostCdpBatches.length, 1);

  // 2. ui_act coordinate click without ref must hit Host Chrome CDP, NOT background Wayland
  const actRes = await runtime.executeTool('ui_act', { action: 'click', x: 400, y: 300, returnDelta: false });
  assert.equal(actRes.ok, true);
  assert.equal((actRes.data as { channel?: string }).channel, 'cdp');
  assert.equal(pointerCalls.length, 0);
  assert.equal(hostCdpBatches.length, 2);

  // 3. ui_type without explicit windowId/app must hit Host Chrome CDP, NOT background Wayland
  const typeHighlights: Array<Record<string, unknown>> = [];
  const typeRes = await runtime.executeTool(
    'ui_type',
    { text: 'hello' },
    { onHighlight: (h) => typeHighlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(typeRes.ok, true);
  assert.equal((typeRes.data as { channel?: string }).channel, 'cdp');
  assert.equal(typeCalls.length, 0);
  assert.equal(typeHighlights.length, 1);
  assert.equal(typeHighlights[0]?.kind, 'type');
  assert.equal(typeHighlights[0]?.windowKey, 'host-browser');
});

test('Stage 1 security: normalizeReflexUrl rejects path traversal/userinfo and DETECT_DOM_SECRET_FIELD_EXPRESSION pierces same-origin iframes', () => {
  assert.equal(normalizeReflexUrl('file:///workspace/app/index.html'), 'file:///workspace/app/index.html');
  assert.equal(normalizeReflexUrl('file:///workspace/../etc/passwd'), null);
  assert.equal(normalizeReflexUrl('file:///workspace/%2e%2e/etc/passwd'), null);
  assert.equal(normalizeReflexUrl('file:///workspace/test%00.html'), null);
  assert.equal(normalizeReflexUrl('https://github.com:secret@evil.test/login'), null);
  assert.equal(normalizeReflexUrl('https://play2048.co/'), 'https://play2048.co/');

  // Simulate same-origin iframe containing a focused password input
  const pwdInput = {
    tagName: 'INPUT',
    type: 'password',
    getAttribute: (name: string) => (name === 'type' ? 'password' : name === 'name' ? 'pwd' : null),
    closest: () => null,
  };
  const iframeDoc = {
    activeElement: pwdInput,
    elementFromPoint: (x: number, y: number) => (x === 15 && y === 25 ? pwdInput : null),
  };
  const iframeEl = {
    tagName: 'IFRAME',
    contentDocument: iframeDoc,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 300, height: 150 }),
    getAttribute: () => null,
  };
  const sandbox = {
    document: {
      activeElement: iframeEl,
      elementFromPoint: (x: number, y: number) => (x === 115 && y === 225 ? iframeEl : null),
    },
  };
  const fn = vm.runInNewContext(`(${DETECT_DOM_SECRET_FIELD_EXPRESSION})`, sandbox) as (
    pt: { x: number; y: number } | null,
  ) => { protected: boolean; kind?: string };

  assert.equal(fn(null).protected, true, 'Must detect password field focused inside same-origin iframe');
  assert.equal(fn({ x: 115, y: 225 }).protected, true, 'Must detect password field hit by coordinates inside same-origin iframe');
});

test('Stage 2: visual coordinate ui_act snaps to observed semantic control, emits refLabel, enforces irreversible guard, and leaves canvas untouched', async () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const dispatchedClicks: Array<{ x: number; y: number }> = [];
  const hostBrowser = {
    isEnabled: () => true,
    isRunning: () => true,
    shouldRouteDefaultCdp: () => true,
    shouldPreferForDesktopScreenshot: () => true,
    markWaylandActive: () => {},
    getActiveTabId: () => 'tab-snap',
    getStatus: () => ({ viewport: { width: 1280, height: 800, dpr: 1 }, screencastActive: false }),
    cdpTargets: async () => [
      { targetId: 'tab-snap', type: 'page', title: 'App', url: 'https://app.test/', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('__hi0Observe') || expr.includes('OBSERVE') || expr.includes('nodes')) {
          return {
            ok: true,
            targetId: 'tab-snap',
            result: {
              result: {
                value: {
                  url: 'https://app.test/',
                  title: 'App',
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'New Game',
                      text: 'New Game',
                      inViewport: true,
                      x: 500,
                      y: 200,
                      width: 100,
                      height: 36,
                    },
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Delete Account Permanently',
                      text: 'Delete Account Permanently',
                      inViewport: true,
                      x: 700,
                      y: 200,
                      width: 160,
                      height: 36,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: 'tab-snap',
          result: { result: { value: { url: 'https://app.test/', title: 'App', width: 1280, height: 800 } } } as T,
        };
      }
      return { ok: true, targetId: 'tab-snap', result: {} as T };
    },
    cdpBatch: async (commands: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>) => {
      for (const cmd of commands) {
        if (cmd.method === 'Input.dispatchMouseEvent' && cmd.params?.type === 'mousePressed') {
          dispatchedClicks.push({ x: Number(cmd.params.x), y: Number(cmd.params.y) });
        }
      }
      return { ok: true, targetId: 'tab-snap', results: commands.map(() => ({})) };
    },
  } as unknown as HostBrowserRuntimeBridge;

  const runtime = createMcpRuntime({ arbiter, hostBrowser });
  const obs = await runtime.executeTool('ui_observe', { maxNodes: 20 });
  assert.equal(obs.ok, true);

  // 1. Visual coordinate 8px off the right edge of "New Game" (right edge = 550 -> click 558, 200) snaps to center (500, 200)!
  const highlights: Array<Record<string, unknown>> = [];
  const snapRes = await runtime.executeTool(
    'ui_act',
    { action: 'click', x: 558, y: 200, returnDelta: false },
    { onHighlight: (h) => highlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(snapRes.ok, true);
  assert.deepEqual(dispatchedClicks[0], { x: 500, y: 200 });
  const grounded = (snapRes.data as { groundedTarget?: { source: string; snapped: boolean; name?: string; ref?: string } }).groundedTarget;
  assert.equal(grounded?.source, 'snapshot');
  assert.equal(grounded?.snapped, true);
  assert.equal(grounded?.name, 'New Game');
  assert.match(grounded?.ref ?? '', /^@e\d+:s\d+:n1$/);
  assert.equal(highlights[0]?.refLabel, grounded?.ref);
  assert.equal(highlights[0]?.windowKey, 'host-browser');

  // 2. Visual coordinate click landing on "Delete Account Permanently" without confirm is physically blocked!
  const blockedDelete = await runtime.executeTool('ui_act', {
    action: 'click',
    x: 702,
    y: 202,
    returnDelta: false,
  });
  assert.equal(blockedDelete.ok, false);
  assert.equal(blockedDelete.error?.code, 'ACTION_BLOCKED');

  // 3. Explicit confirm: true allows the click after confirmation
  const confirmedDelete = await runtime.executeTool('ui_act', {
    action: 'click',
    x: 702,
    y: 202,
    confirm: true,
    returnDelta: false,
  });
  assert.equal(confirmedDelete.ok, true);
  assert.deepEqual(dispatchedClicks[1], { x: 700, y: 200 });
});

test('Stage 3: reflex supports modifier chords (Ctrl+L), CDP mouseWheel scroll, and Wayland repeat + coord normalization + windowKey highlights', async () => {
  const cdpCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const cdpBatches: Array<ReadonlyArray<{ method: string; params?: Record<string, unknown> }>> = [];
  const pointerEvents: ReflexPointerActionEvent[] = [];

  const hostBrowser = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveTabId: () => 't-1',
    getStatus: () => ({ viewport: { width: 1280, height: 800, dpr: 1 } }),
    cdpTargets: async () => [{ targetId: 't-1', type: 'page', title: 'Docs', url: 'https://docs.test/', attached: true }],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>) => {
      cdpCommands.push({ method, params });
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('window.scrollBy')) {
          return {
            ok: true,
            targetId: 't-1',
            result: { result: { value: { url: 'https://docs.test/', title: 'Docs', prevScrollY: 0, scrollY: 420, maxScrollY: 1600 } } } as T,
          };
        }
        return {
          ok: true,
          targetId: 't-1',
          result: { result: { value: { winY: 0, innerTop: 0, hasInner: false } } } as T,
        };
      }
      return { ok: true, targetId: 't-1', result: {} as T };
    },
    cdpBatch: async (commands: ReadonlyArray<{ method: string; params?: Record<string, unknown> }>) => {
      cdpBatches.push(commands);
      return { ok: true, targetId: 't-1', results: commands.map(() => ({})) };
    },
    launchApp: async () => ({ ok: true }),
  };

  const reflexHost = createLiveReflexActuators({
    hostBrowser,
    postActionSettleMs: 0,
    onPointerAction: (ev) => pointerEvents.push(ev),
  });

  // 1. Ctrl+L dispatches modifiers: 2 + KeyL
  const chordRes = await reflexHost.desktopInput({
    sessionId: 'sess-chord',
    action: 'key',
    key: 'Ctrl+L',
  });
  assert.equal(chordRes.ok, true);
  const keyDown = cdpBatches[0]?.[0]?.params;
  assert.equal(keyDown?.type, 'keyDown');
  assert.equal(keyDown?.modifiers, 2);
  assert.equal(keyDown?.code, 'KeyL');

  // 2. browserAction('scroll') dispatches real CDP mouseWheel and emits kind='scroll' + deltaY + sessionId
  const scrollRes = await reflexHost.browserAction({
    sessionId: 'sess-scroll',
    action: 'scroll',
    direction: 'down',
    amount: 420,
  });
  assert.equal(scrollRes.ok, true);
  assert.ok(
    cdpCommands.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseWheel' && c.params?.deltaY === 420),
    'Expected real CDP mouseWheel dispatch',
  );
  assert.equal(pointerEvents[0]?.kind, 'scroll');
  assert.equal(pointerEvents[0]?.deltaY, 420);
  assert.equal(pointerEvents[0]?.sessionId, 'sess-scroll');

  // 3. Wayland branch: repeat=3 fires 3 keys, and normalized click (0.5, 0.5) -> (640, 400) with real Wayland windowKey
  const { shadow, pointerCalls } = makeMockShadow([
    { key: 'c9s4', appId: 'gimp', title: 'GIMP', x: 40, y: 20, width: 1000, height: 700, focused: true },
  ]);
  const wlPointers: ReflexPointerActionEvent[] = [];
  const reflexWayland = createLiveReflexActuators({
    getShadow: () => shadow,
    postActionSettleMs: 0,
    onPointerAction: (ev) => wlPointers.push(ev),
  });

  const wlKeyRes = await reflexWayland.desktopInput({
    sessionId: 'sess-wl',
    action: 'key',
    key: 'ArrowRight',
    repeat: 3,
    intervalMs: 15,
  });
  assert.equal(wlKeyRes.ok, true);
  assert.equal(pointerCalls.filter((c) => c.action === 'key').length, 3);

  const wlClickRes = await reflexWayland.desktopInput({
    sessionId: 'sess-wl',
    action: 'click',
    x: 0.5,
    y: 0.5,
  });
  assert.equal(wlClickRes.ok, true);
  assert.equal(wlClickRes.x, 640);
  assert.equal(wlClickRes.y, 400);
  assert.equal(wlPointers[0]?.windowKey, 'c9s4');
  assert.equal(wlPointers[0]?.sessionId, 'sess-wl');
});
