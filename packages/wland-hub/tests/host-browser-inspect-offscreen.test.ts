import test from 'node:test';
import assert from 'node:assert/strict';
import { HostBrowserManager } from '../src/host-browser-manager.js';

interface HostBrowserInspectInternal {
  ensureStarted: () => Promise<void>;
  sendRaw: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
  waitForTargetSession: (targetId: string, timeoutMs?: number) => Promise<string>;
  handleCdpEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  cleanupDisconnectedState: () => void;
  tabViewportSig: Map<string, string>;
  targetColorScheme: Map<string, 'light' | 'dark'>;
  graphicsCapabilitiesCache: { webglAvailable: boolean; webgpuAvailable: boolean } | null;
  sessionToTarget: Map<string, string>;
  targetToSession: Map<string, string>;
  offscreenProbeTargets: Set<string>;
  offscreenLoadWaiters: Map<string, unknown>;
  offscreenLoadedTargets: Set<string>;
  offscreenProbeMainFrames: Map<string, string>;
  activeOffscreenProbes: number;
  offscreenProbeQueue: Array<() => void>;
}

function createMockedManager(opts?: {
  viewport?: { width: number; height: number; dpr?: number };
  initialColorScheme?: 'light' | 'dark';
}) {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-inspect-offscreen-test-profile',
    downloadsDir: '/tmp/hi0-inspect-offscreen-test-downloads',
    isAllowedLoopbackUrl: () => true,
    viewport: opts?.viewport ?? { width: 1280, height: 800, dpr: 1 },
    initialColorScheme: opts?.initialColorScheme,
  });
  const internal = manager as unknown as HostBrowserInspectInternal;
  internal.ensureStarted = async () => {};
  return { manager, internal };
}

function assertCleanState(internal: HostBrowserInspectInternal) {
  assert.equal(internal.offscreenProbeTargets.size, 0, 'offscreenProbeTargets must be empty');
  assert.equal(internal.offscreenLoadWaiters.size, 0, 'offscreenLoadWaiters must be empty');
  assert.equal(internal.offscreenLoadedTargets.size, 0, 'offscreenLoadedTargets must be empty');
  assert.equal(internal.offscreenProbeMainFrames.size, 0, 'offscreenProbeMainFrames must be empty');
  assert.equal(internal.tabViewportSig.size, 0, 'tabViewportSig must be empty');
  assert.equal(internal.targetColorScheme.size, 0, 'targetColorScheme must be empty');
  assert.equal(internal.activeOffscreenProbes, 0, 'activeOffscreenProbes must be 0');
  assert.equal(internal.offscreenProbeQueue.length, 0, 'offscreenProbeQueue must be empty');
}

test('inspectOffscreenPageUrl clears stale about:blank load flag, skips redundant emulation, uses event-driven load without 80ms sleep or 90ms polling, and stays <= 4 CDP calls', async () => {
  const { manager, internal } = createMockedManager({
    viewport: { width: 1280, height: 800, dpr: 1 },
    initialColorScheme: 'dark',
  });

  const cdpMethods: string[] = [];
  const evalExpressions: string[] = [];
  let sawStaleFlagClearedBeforeNavigate = false;
  let sawLoadWaiterArmedBeforeNavigate = false;

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    // Simulate installTargetSecurityFence having already applied matching viewport & color scheme
    // AND about:blank having already fired a stale load event.
    internal.tabViewportSig.set(targetId, '1280x800@1');
    internal.targetColorScheme.set(targetId, 'dark');
    internal.offscreenLoadedTargets.add(targetId);
    return sid;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    cdpMethods.push(method);
    if (method === 'Target.createTarget') {
      return { targetId: 'tid-fast-inspect' };
    }
    if (method === 'Page.navigate') {
      sawStaleFlagClearedBeforeNavigate = !internal.offscreenLoadedTargets.has('tid-fast-inspect');
      sawLoadWaiterArmedBeforeNavigate = internal.offscreenLoadWaiters.has('tid-fast-inspect');
      setTimeout(() => {
        internal.handleCdpEvent('Page.loadEventFired', { timestamp: 100 }, sessionId);
      }, 5);
      return { frameId: 'frame-main-1' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      evalExpressions.push(expr);
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 88,
            visualElementCount: 3,
            bodyHeight: 540,
            brokenImages: [],
            horizontalOverflow: false,
            zeroSizeVisuals: 0,
            canvasCount: 0,
            nonBlankCanvasCount: 0,
            webgpuAvailable: false,
            webglAvailable: true,
          },
        },
      };
    }
    if (method === 'Target.closeTarget') {
      return { success: true };
    }
    return {};
  };

  const startedAt = Date.now();
  const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/fast.html', {
    width: 1280,
    height: 800,
    theme: 'dark',
    timeoutMs: 1_500,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, true);
  assert.equal(res.visibleTextLength, 88);
  assert.equal(res.visualElementCount, 3);
  assert.equal(res.theme, 'dark');
  assert.equal(res.webglAvailable, true);
  assert.equal(res.webgpuAvailable, false);
  assert.equal(sawStaleFlagClearedBeforeNavigate, true, 'Stale about:blank load flag must be deleted before Page.navigate');
  assert.equal(sawLoadWaiterArmedBeforeNavigate, true, 'waitForOffscreenTargetLoad must be armed before Page.navigate');

  // Regression guard: fails if 90ms polling or unconditional 80ms sleep returns
  assert.ok(
    elapsedMs < 65,
    `Action-free event-driven inspection must skip 80ms sleep and 90ms polling (took ${elapsedMs}ms)`,
  );

  // Total CDP calls <= 4: Target.createTarget, Page.navigate, 1 combined Runtime.evaluate, Target.closeTarget
  assert.deepEqual(cdpMethods, [
    'Target.createTarget',
    'Page.navigate',
    'Runtime.evaluate',
    'Target.closeTarget',
  ]);
  assert.equal(evalExpressions.length, 1, 'Expected single combined post-load Runtime.evaluate');
  assert.match(evalExpressions[0]!, /dataset\.theme/, 'Combined eval must apply dataset.theme');
  assert.match(evalExpressions[0]!, /brokenImages/, 'Combined eval must collect DOM metrics');
  assert.match(evalExpressions[0]!, /webgl2/, 'First inspection must probe WebGL capability');
  assertCleanState(internal);
});

test('inspectOffscreenPageUrl pipelines required emulation overrides with Page.navigate in one batch', async () => {
  const { manager, internal } = createMockedManager({
    viewport: { width: 1280, height: 800, dpr: 2 },
    initialColorScheme: 'light',
  });

  const inFlightBatch = new Set<string>();
  let maxConcurrentSetupCalls = 0;
  const callOrder: string[] = [];

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    internal.tabViewportSig.set(targetId, '1280x800@2');
    internal.targetColorScheme.set(targetId, 'light');
    return sid;
  };

  internal.sendRaw = async (method: string, _params?: Record<string, unknown>, sessionId?: string) => {
    callOrder.push(method);
    if (method === 'Target.createTarget') return { targetId: 'tid-pipe' };
    if (
      method === 'Emulation.setDeviceMetricsOverride' ||
      method === 'Emulation.setEmulatedMedia' ||
      method === 'Page.navigate'
    ) {
      inFlightBatch.add(method);
      maxConcurrentSetupCalls = Math.max(maxConcurrentSetupCalls, inFlightBatch.size);
      await new Promise((r) => setTimeout(r, 10));
      inFlightBatch.delete(method);
      if (method === 'Page.navigate') {
        internal.handleCdpEvent('Page.loadEventFired', { timestamp: 101 }, sessionId);
        return { frameId: 'main-pipe' };
      }
      return {};
    }
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 32,
            visualElementCount: 1,
            bodyHeight: 300,
            brokenImages: [],
            horizontalOverflow: false,
            zeroSizeVisuals: 0,
            canvasCount: 0,
            nonBlankCanvasCount: 0,
            webgpuAvailable: false,
            webglAvailable: true,
          },
        },
      };
    }
    return { success: true };
  };

  const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/mobile.html', {
    width: 390,
    height: 840,
    theme: 'dark',
    timeoutMs: 1_000,
  });

  assert.equal(res.ok, true);
  assert.equal(
    maxConcurrentSetupCalls,
    3,
    `Expected setDeviceMetricsOverride, setEmulatedMedia, and Page.navigate pipelined together (max concurrent: ${maxConcurrentSetupCalls})`,
  );
  assert.ok(
    callOrder.indexOf('Emulation.setDeviceMetricsOverride') < callOrder.indexOf('Page.navigate') &&
      callOrder.indexOf('Emulation.setEmulatedMedia') < callOrder.indexOf('Page.navigate'),
    `Emulation commands must be dispatched before Page.navigate, got: ${callOrder.join(' -> ')}`,
  );
  assertCleanState(internal);
});

test('inspectOffscreenPageUrl caches graphics capabilities per browser instance and resets cache on browser disconnect/restart', async () => {
  const { manager, internal } = createMockedManager();
  let seq = 0;
  const evalExpressions: string[] = [];

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    internal.tabViewportSig.set(targetId, '1280x800@1');
    return sid;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Target.createTarget') {
      seq += 1;
      return { targetId: `tid-cap-${seq}` };
    }
    if (method === 'Page.navigate') {
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: seq }, sessionId);
      return { frameId: `frame-${seq}` };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      evalExpressions.push(expr);
      const isProbing = expr.includes('if (true) {\n                webgpuAvailable');
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 40,
            visualElementCount: 1,
            bodyHeight: 200,
            brokenImages: [],
            horizontalOverflow: false,
            zeroSizeVisuals: 0,
            canvasCount: 0,
            nonBlankCanvasCount: 0,
            ...(isProbing ? { webgpuAvailable: false, webglAvailable: true } : {}),
          },
        },
      };
    }
    return { success: true };
  };

  // Call 1: probes and populates browser-instance cache
  const r1 = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/c1.html');
  assert.equal(r1.webglAvailable, true);
  assert.equal(r1.webgpuAvailable, false);
  assert.deepEqual(internal.graphicsCapabilitiesCache, {
    webglAvailable: true,
    webgpuAvailable: false,
  });

  // Call 2: uses cached capabilities without allocating a throwaway WebGL probe canvas
  const r2 = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/c2.html');
  assert.equal(r2.webglAvailable, true);
  assert.equal(r2.webgpuAvailable, false);
  assert.ok(
    evalExpressions[1]!.includes('if (false) {'),
    'Second non-canvas inspection must skip throwaway WebGL probe canvas via capability cache',
  );

  // Browser disconnect/restart resets cache
  internal.cleanupDisconnectedState();
  assert.equal(internal.graphicsCapabilitiesCache, null, 'Cache must reset on browser disconnect/restart');

  // Call 3: probes again after restart
  const r3 = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/c3.html');
  assert.equal(r3.webglAvailable, true);
  assert.equal(r3.webgpuAvailable, false);
  assert.ok(
    evalExpressions[2]!.includes('if (true) {'),
    'First inspection after restart must re-probe graphics capabilities',
  );
  assertCleanState(internal);
});

test('inspectOffscreenPageUrl runs interactive actions in order, applies theme before actions, settles, and runs one combined post-action evaluation', async () => {
  const { manager, internal } = createMockedManager();
  const evalLog: string[] = [];

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    internal.tabViewportSig.set(targetId, '1280x800@1');
    internal.targetColorScheme.set(targetId, 'light');
    return sid;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-act' };
    if (method === 'Page.navigate') {
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: 200 }, sessionId);
      return { frameId: 'frame-act' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      evalLog.push(expr);
      if (expr.includes('document.querySelector("#input")')) {
        return { result: { value: { ok: true } } };
      }
      if (expr.includes('document.querySelector("#submit")')) {
        return { result: { value: { ok: true } } };
      }
      if (expr === 'window.__state') {
        return { result: { value: 'submitted' } };
      }
      if (expr.includes('brokenImages')) {
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 50,
              visualElementCount: 2,
              bodyHeight: 340,
              brokenImages: [],
              horizontalOverflow: false,
              zeroSizeVisuals: 0,
              canvasCount: 1,
              nonBlankCanvasCount: 1,
              webgpuAvailable: false,
              webglAvailable: true,
              measuredFps: 60,
            },
          },
        };
      }
      return { result: { value: undefined } };
    }
    return { success: true };
  };

  const startedAt = Date.now();
  const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/form.html', {
    width: 1280,
    height: 800,
    theme: 'light',
    actions: [
      { type: 'type', selector: '#input', text: 'hello' },
      { type: 'click', selector: '#submit' },
      { type: 'wait', ms: 15 },
      { type: 'eval', expression: 'window.__state' },
    ],
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, true);
  assert.deepEqual(res.actionResults, [
    { action: 'type(#input)', ok: true },
    { action: 'click(#submit)', ok: true },
    { action: 'wait(15ms)', ok: true },
    { action: 'eval', ok: true, value: 'submitted' },
  ]);
  assert.equal(res.canvasCount, 1);
  assert.equal(res.nonBlankCanvasCount, 1);
  assert.equal(res.measuredFps, 60);
  // First action should apply dataset.theme before interacting, and final eval is the single combined post-action probe
  assert.equal(evalLog.length, 4, `Expected 3 action evals + 1 combined post-action eval, got ${evalLog.length}`);
  assert.match(evalLog[0]!, /dataset\.theme = "light"/, 'Theme must be applied before first action');
  assert.match(evalLog[3]!, /brokenImages/, 'Final eval must be combined post-action metrics + graphics probe');
  // Post-action settle delay (80ms) + wait(15ms) must run when actions execute
  assert.ok(elapsedMs >= 85, `Expected post-action settle delay to run (elapsed ${elapsedMs}ms)`);
  assertCleanState(internal);
});

test('inspectOffscreenPageUrl cleans up offscreenLoadWaiters on targetDestroyed and browser disconnect', async () => {
  for (const failureMode of ['destroyed', 'disconnected'] as const) {
    const { manager, internal } = createMockedManager();

    internal.waitForTargetSession = async (targetId: string) => {
      const sid = `sid-${targetId}`;
      internal.sessionToTarget.set(sid, targetId);
      internal.targetToSession.set(targetId, sid);
      return sid;
    };

    internal.sendRaw = async (method: string) => {
      if (method === 'Target.createTarget') return { targetId: `tid-${failureMode}` };
      if (method === 'Page.navigate') {
        setTimeout(() => {
          if (failureMode === 'destroyed') {
            internal.handleCdpEvent('Target.targetDestroyed', { targetId: `tid-${failureMode}` });
          } else {
            internal.cleanupDisconnectedState();
          }
        }, 10);
        return { frameId: `frame-${failureMode}` };
      }
      if (method === 'Runtime.evaluate') {
        assert.fail(`Runtime.evaluate should not run after ${failureMode}`);
      }
      return { success: true };
    };

    const t0 = Date.now();
    const res = await manager.inspectOffscreenPageUrl(
      `http://127.0.0.1:19999/artifacts/${failureMode}.html`,
      { timeoutMs: 2_000 },
    );
    const elapsed = Date.now() - t0;

    assert.equal(res.ok, true);
    assert.ok(elapsed < 200, `Expected immediate wakeup on ${failureMode} (took ${elapsed}ms)`);
    assertCleanState(internal);
  }
});
