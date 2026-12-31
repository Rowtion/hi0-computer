import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { checkArtifactWithBrowser } from '../src/artifacts/artifact-check.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { OFFSCREEN_PROBE_BLANK_URL } from '../src/host-browser-offscreen-pool.js';

interface HostBrowserInspectInternal {
  ensureStarted: () => Promise<void>;
  isRunning: () => boolean;
  sendRaw: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
  waitForTargetSession: (targetId: string, timeoutMs?: number) => Promise<string>;
  installTargetSecurityFence: (
    sessionId: string,
    info: Record<string, unknown>,
    waitingForDebugger: boolean,
  ) => Promise<void>;
  handleCdpEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  cleanupDisconnectedState: () => void;
  tabViewportSig: Map<string, string>;
  targetColorScheme: Map<string, 'light' | 'dark'>;
  graphicsCapabilitiesCache: { webglAvailable: boolean; webgpuAvailable: boolean } | null;
  sessionToTarget: Map<string, string>;
  targetToSession: Map<string, string>;
  sessionReady: Map<string, Promise<void>>;
  offscreenProbeTargets: Set<string>;
  offscreenTargetPool: { size: number; has: (targetId: string) => boolean };
  offscreenPoolIdleTtlMs: number;
  offscreenLoadWaiters: Map<string, unknown>;
  offscreenLoadedTargets: Set<string>;
  offscreenProbeMainFrames: Map<string, string>;
  targetSessionWaiters: Map<string, Set<unknown>>;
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
  assert.equal(internal.offscreenTargetPool.size, 0, 'offscreenTargetPool must be empty');
  assert.equal(internal.offscreenLoadWaiters.size, 0, 'offscreenLoadWaiters must be empty');
  assert.equal(internal.offscreenLoadedTargets.size, 0, 'offscreenLoadedTargets must be empty');
  assert.equal(internal.offscreenProbeMainFrames.size, 0, 'offscreenProbeMainFrames must be empty');
  assert.equal(internal.targetSessionWaiters.size, 0, 'targetSessionWaiters must be empty');
  assert.equal(internal.tabViewportSig.size, 0, 'tabViewportSig must be empty');
  assert.equal(internal.targetColorScheme.size, 0, 'targetColorScheme must be empty');
  assert.equal(internal.activeOffscreenProbes, 0, 'activeOffscreenProbes must be 0');
  assert.equal(internal.offscreenProbeQueue.length, 0, 'offscreenProbeQueue must be empty');
}

test('inspectOffscreenPageUrl clears stale about:blank load flag, skips redundant emulation, uses event-driven load without 80ms sleep or 90ms polling, and pools target cleanly', async () => {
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
      if (String(params?.url ?? '') === OFFSCREEN_PROBE_BLANK_URL) {
        return { frameId: 'frame-blank-reset' };
      }
      sawStaleFlagClearedBeforeNavigate = !internal.offscreenLoadedTargets.has('tid-fast-inspect');
      sawLoadWaiterArmedBeforeNavigate = internal.offscreenLoadWaiters.has('tid-fast-inspect');
      setTimeout(() => {
        internal.handleCdpEvent('Page.loadEventFired', { timestamp: 100 }, sessionId);
      }, 5);
      return { frameId: 'frame-main-1' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('sessionStorage')) {
        return { result: { value: undefined } };
      }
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

  // Target was retained in warm pool (no Target.closeTarget yet, no redundant Emulation.setDeviceMetricsOverride)
  assert.equal(cdpMethods.includes('Emulation.setDeviceMetricsOverride'), false);
  assert.equal(cdpMethods.includes('Target.closeTarget'), false);
  assert.equal(internal.offscreenTargetPool.size, 1, 'Healthy target should be returned to warm pool');
  assert.equal(evalExpressions.length, 1, 'Expected single combined post-load Runtime.evaluate');
  assert.match(evalExpressions[0]!, /dataset\.theme/, 'Combined eval must apply dataset.theme');
  assert.match(evalExpressions[0]!, /brokenImages/, 'Combined eval must collect DOM metrics');
  assert.match(evalExpressions[0]!, /webgl2/, 'First inspection must probe WebGL capability');

  await manager.stop();
  assert.equal(cdpMethods.includes('Target.closeTarget'), true, 'stop() must close pooled target');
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
  await manager.stop();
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
      if (String(params?.url ?? '') === OFFSCREEN_PROBE_BLANK_URL) {
        return { frameId: `frame-blank-${seq}` };
      }
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: seq }, sessionId);
      return { frameId: `frame-${seq}` };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('sessionStorage')) {
        return { result: { value: undefined } };
      }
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

  // Browser disconnect/restart resets cache and drains warm pool
  internal.cleanupDisconnectedState();
  assert.equal(internal.graphicsCapabilitiesCache, null, 'Cache must reset on browser disconnect/restart');
  assert.equal(internal.offscreenTargetPool.size, 0, 'Warm pool must drain on disconnect');

  // Call 3: probes again after restart
  const r3 = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/c3.html');
  assert.equal(r3.webglAvailable, true);
  assert.equal(r3.webgpuAvailable, false);
  assert.ok(
    evalExpressions[2]!.includes('if (true) {'),
    'First inspection after restart must re-probe graphics capabilities',
  );
  await manager.stop();
  assertCleanState(internal);
});

test('inspectOffscreenPageUrl batches consecutive eval/click/type actions, splits only at wait, skips 80ms sleep, and runs one combined post-action evaluation', async () => {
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
      if (String(params?.url ?? '') === OFFSCREEN_PROBE_BLANK_URL) {
        return { frameId: 'frame-blank' };
      }
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: 200 }, sessionId);
      return { frameId: 'frame-act' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('sessionStorage')) {
        return { result: { value: undefined } };
      }
      evalLog.push(expr);
      if (expr.includes('const __steps =') && expr.includes('#input') && expr.includes('#submit')) {
        return {
          result: {
            value: [
              { action: 'type(#input)', ok: true },
              { action: 'click(#submit)', ok: true },
            ],
          },
        };
      }
      if (expr.includes('const __steps =') && expr.includes('window.__state')) {
        return {
          result: {
            value: [
              { action: 'eval', ok: true, value: 'submitted' },
              { action: 'click(#missing)', ok: false, error: 'Element not found' },
            ],
          },
        };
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
      { type: 'click', selector: '#missing' },
    ],
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, true);
  assert.deepEqual(res.actionResults, [
    { action: 'type(#input)', ok: true },
    { action: 'click(#submit)', ok: true },
    { action: 'wait(15ms)', ok: true },
    { action: 'eval', ok: true, value: 'submitted' },
    { action: 'click(#missing)', ok: false, error: 'Element not found' },
  ]);
  assert.equal(res.canvasCount, 1);
  assert.equal(res.nonBlankCanvasCount, 1);
  assert.equal(res.measuredFps, 60);
  // Batched: 1 eval for [type, click] + 1 eval for [eval, click] + 1 combined post-action eval = 3 total
  assert.equal(evalLog.length, 3, `Expected 2 batched action evals + 1 combined post-action eval, got ${evalLog.length}`);
  assert.match(evalLog[0]!, /dataset\.theme = "light"/, 'Theme must be applied before first action batch');
  assert.match(evalLog[1]!, /requestAnimationFrame/, 'Final action batch must settle via requestAnimationFrame');
  assert.match(evalLog[2]!, /brokenImages/, 'Final eval must be combined post-action metrics + graphics probe');
  // Must respect explicit wait(15ms) while skipping the old unconditional 80ms sleep
  assert.ok(elapsedMs >= 12 && elapsedMs < 75, `Expected explicit wait(15ms) without 80ms sleep (elapsed ${elapsedMs}ms)`);
  await manager.stop();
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

test('warm offscreen target pool reuses idle target across back-to-back verifyOffscreenPageUrl and inspectOffscreenPageUrl calls and resets storage/cookies/emulation/about:blank', async () => {
  const { manager, internal } = createMockedManager();
  let createTargetCalls = 0;
  let waitForSessionCalls = 0;
  const resetMethods: string[] = [];
  const clearedOrigins: string[] = [];
  const blankNavigations: string[] = [];

  internal.waitForTargetSession = async (targetId: string) => {
    waitForSessionCalls += 1;
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Target.createBrowserContext') {
      return { browserContextId: 'ctx-offscreen-1' };
    }
    if (method === 'Target.createTarget') {
      createTargetCalls += 1;
      assert.equal(params?.url, OFFSCREEN_PROBE_BLANK_URL);
      assert.equal(params?.browserContextId, 'ctx-offscreen-1');
      return { targetId: `tid-warm-${createTargetCalls}` };
    }
    if (method === 'Storage.clearDataForOrigin') {
      resetMethods.push(method);
      clearedOrigins.push(String(params?.origin ?? ''));
      return {};
    }
    if (
      method === 'Storage.clearCookies' ||
      method === 'Emulation.clearDeviceMetricsOverride' ||
      method === 'Emulation.setEmulatedMedia'
    ) {
      resetMethods.push(method);
      return {};
    }
    if (method === 'Page.navigate') {
      const url = String(params?.url ?? '');
      if (url === OFFSCREEN_PROBE_BLANK_URL) {
        blankNavigations.push(url);
        return { frameId: 'frame-blank' };
      }
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: Date.now() / 1000 }, sessionId);
      return { frameId: 'frame-main' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('sessionStorage')) {
        resetMethods.push('Runtime.evaluate:clearStorage');
        return { result: { value: undefined } };
      }
      if (expr.includes('brokenImages')) {
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 44,
              visualElementCount: 2,
              bodyHeight: 360,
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
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 30,
            visualElementCount: 1,
            bodyHeight: 200,
          },
        },
      };
    }
    return { success: true };
  };

  const r1 = await manager.verifyOffscreenPageUrl('http://127.0.0.1:19999/preview/one.html');
  assert.equal(r1.ok, true);
  assert.equal(createTargetCalls, 1);
  assert.equal(waitForSessionCalls, 1);
  assert.equal(internal.offscreenTargetPool.size, 1);

  const r2 = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/two.html', {
    width: 768,
    height: 800,
    theme: 'dark',
  });
  assert.equal(r2.ok, true);
  assert.equal(createTargetCalls, 1, 'Second probe must reuse idle warm target without Target.createTarget');
  assert.equal(waitForSessionCalls, 1, 'Second probe must reuse pre-fenced session without waitForTargetSession');
  assert.equal(internal.offscreenTargetPool.size, 1);

  assert.deepEqual(clearedOrigins, ['http://127.0.0.1:19999', 'http://127.0.0.1:19999']);
  assert.equal(blankNavigations.length, 2, 'Each release must reset target back to about:blank#__hi0_offscreen_probe=1');
  assert.ok(resetMethods.includes('Storage.clearDataForOrigin'));
  assert.ok(resetMethods.includes('Storage.clearCookies'));
  assert.ok(resetMethods.includes('Emulation.clearDeviceMetricsOverride'));
  assert.ok(resetMethods.includes('Emulation.setEmulatedMedia'));
  assert.ok(resetMethods.includes('Runtime.evaluate:clearStorage'));

  await manager.stop();
  assertCleanState(internal);
});

test('3-viewport checkArtifactWithBrowser sweeps one loaded target via Emulation.setDeviceMetricsOverride and preserves order', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-sweep-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const assets = new ArtifactAssetManager({
      getArtifactDir: (artId) => store.getArtifactDir(artId),
      listArtifactIds: () => store.listAllIds(),
    });
    const pub = await store.publishAsync({
      title: 'Sweep Test',
      html: '<!doctype html><html><body><h1>Responsive</h1><canvas width="200" height="100"></canvas></body></html>',
    });

    const { manager, internal } = createMockedManager();
    let createTargetCalls = 0;
    const navigatedArtifactUrls: string[] = [];
    const deviceWidths: number[] = [];
    const fpsFlags: boolean[] = [];
    let actionBatchCalls = 0;

    internal.waitForTargetSession = async (targetId: string) => {
      const sid = `sid-${targetId}`;
      internal.sessionToTarget.set(sid, targetId);
      internal.targetToSession.set(targetId, sid);
      return sid;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
      if (method === 'Target.createTarget') {
        createTargetCalls += 1;
        return { targetId: `tid-sweep-${createTargetCalls}` };
      }
      if (method === 'Emulation.setDeviceMetricsOverride') {
        deviceWidths.push(Number(params?.width ?? 0));
        return {};
      }
      if (method === 'Page.navigate') {
        const url = String(params?.url ?? '');
        if (url === OFFSCREEN_PROBE_BLANK_URL) return { frameId: 'frame-blank' };
        navigatedArtifactUrls.push(url);
        internal.handleCdpEvent('Page.loadEventFired', { timestamp: 1 }, sessionId);
        return { frameId: 'frame-main' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('sessionStorage')) return { result: { value: undefined } };
        if (expr.includes('const __steps =')) {
          actionBatchCalls += 1;
          return { result: { value: [{ action: 'click(#go)', ok: true }] } };
        }
        if (expr.includes('brokenImages')) {
          fpsFlags.push(expr.includes('if (!true)'));
          const w = deviceWidths[deviceWidths.length - 1] ?? 1280;
          return {
            result: {
              value: {
                readyState: 'complete',
                visibleTextLength: 10,
                visualElementCount: 2,
                bodyHeight: w <= 480 ? 900 : 500,
                brokenImages: [],
                horizontalOverflow: w === 390,
                zeroSizeVisuals: 0,
                canvasCount: 1,
                nonBlankCanvasCount: 1,
                webgpuAvailable: false,
                webglAvailable: true,
                ...(fpsFlags[fpsFlags.length - 1] ? { measuredFps: 60 } : {}),
              },
            },
          };
        }
        return { result: { value: undefined } };
      }
      return { success: true };
    };

    const report = await checkArtifactWithBrowser(
      {
        store,
        assets,
        getArtifactPreviewUrl: (artId, ver) => `http://127.0.0.1:19999/artifacts/${artId}/v${ver ?? 1}/`,
        inspectOffscreenPageViewports: (url, opts) => manager.inspectOffscreenPageViewports(url, opts),
      },
      {
        id: pub.artifact.id,
        widths: [1280, 768, 390],
        actions: [{ type: 'click', selector: '#go' }],
      },
    );

    assert.equal(report.ok, true);
    assert.equal(createTargetCalls, 1, '3-viewport sweep must use a single target');
    assert.equal(navigatedArtifactUrls.length, 1, '3-viewport sweep must navigate to artifact URL only once');
    assert.deepEqual(deviceWidths, [1280, 768, 390], 'Must apply Emulation.setDeviceMetricsOverride for each width in order');
    assert.deepEqual(fpsFlags, [true, false, false], 'FPS measurement must run only on pass 0');
    assert.equal(actionBatchCalls, 1, 'Interactive actions must execute only on pass 0');
    assert.deepEqual(
      report.previews?.map((p) => ({
        width: p.width,
        horizontalOverflow: p.horizontalOverflow,
        hasActions: Boolean(p.actionResults?.length),
        measuredFps: p.measuredFps,
      })),
      [
        { width: 1280, horizontalOverflow: false, hasActions: true, measuredFps: 60 },
        { width: 768, horizontalOverflow: false, hasActions: false, measuredFps: undefined },
        { width: 390, horizontalOverflow: true, hasActions: false, measuredFps: undefined },
      ],
    );

    await manager.stop();
    assertCleanState(internal);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('unhealthy probes (timeout, CDP error, or failed about:blank reset) evict and destroy target without returning to pool', async () => {
  for (const mode of ['timeout', 'cdp-error', 'reset-failed'] as const) {
    const { manager, internal } = createMockedManager();
    let closeCalls = 0;

    internal.waitForTargetSession = async (targetId: string) => {
      const sid = `sid-${targetId}`;
      internal.sessionToTarget.set(sid, targetId);
      internal.targetToSession.set(targetId, sid);
      return sid;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
      if (method === 'Target.createTarget') return { targetId: `tid-bad-${mode}` };
      if (method === 'Target.closeTarget') {
        closeCalls += 1;
        return { success: true };
      }
      if (method === 'Page.navigate') {
        const url = String(params?.url ?? '');
        if (url === OFFSCREEN_PROBE_BLANK_URL) {
          if (mode === 'reset-failed') {
            return { errorText: 'net::ERR_ABORTED' };
          }
          return { frameId: 'frame-blank' };
        }
        if (mode === 'cdp-error') {
          throw new Error('Target crashed during Page.navigate');
        }
        if (mode !== 'timeout') {
          internal.handleCdpEvent('Page.loadEventFired', { timestamp: 1 }, sessionId);
        }
        return { frameId: 'frame-main' };
      }
      if (method === 'Runtime.evaluate') {
        if (String(params?.expression ?? '').includes('sessionStorage')) {
          return { result: { value: undefined } };
        }
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 10,
              visualElementCount: 1,
              bodyHeight: 100,
              brokenImages: [],
              horizontalOverflow: false,
              zeroSizeVisuals: 0,
            },
          },
        };
      }
      return {};
    };

    if (mode === 'cdp-error') {
      await assert.rejects(
        () => manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/crash.html'),
        /Target crashed/,
      );
    } else {
      await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/test.html', {
        timeoutMs: 400,
      });
    }

    assert.equal(closeCalls, 1, `Unhealthy target (${mode}) must be closed via teardownOffscreenProbeTarget`);
    assert.equal(internal.offscreenTargetPool.size, 0, `Unhealthy target (${mode}) must never return to pool`);
    assertCleanState(internal);
  }
});

test('idle pooled offscreen targets are evicted and closed after TTL expires', async () => {
  const { manager, internal } = createMockedManager();
  internal.offscreenPoolIdleTtlMs = 35;
  let closedTargetId = '';

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-ttl-1' };
    if (method === 'Page.navigate') {
      if (String(params?.url ?? '') === OFFSCREEN_PROBE_BLANK_URL) return { frameId: 'frame-blank' };
      internal.handleCdpEvent('Page.loadEventFired', { timestamp: 1 }, sessionId);
      return { frameId: 'frame-main' };
    }
    if (method === 'Runtime.evaluate') {
      if (String(params?.expression ?? '').includes('sessionStorage')) return { result: { value: undefined } };
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 20,
            visualElementCount: 1,
            bodyHeight: 200,
            brokenImages: [],
            horizontalOverflow: false,
            zeroSizeVisuals: 0,
          },
        },
      };
    }
    if (method === 'Target.closeTarget') {
      closedTargetId = String(params?.targetId ?? '');
      return { success: true };
    }
    return {};
  };

  const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/ttl.html');
  assert.equal(res.ok, true);
  assert.equal(internal.offscreenTargetPool.size, 1);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(closedTargetId, 'tid-ttl-1', 'Idle TTL must evict and close pooled target');
  assertCleanState(internal);
});

test('waitForTargetSession resolves immediately when Target.attachedToTarget finishes installTargetSecurityFence without 20ms polling', async () => {
  const { internal } = createMockedManager();
  internal.isRunning = () => true;
  internal.installTargetSecurityFence = async () => {
    await new Promise((r) => setTimeout(r, 4));
  };

  const t0 = Date.now();
  const waitPromise = internal.waitForTargetSession('tid-event-session', 1_000);
  setTimeout(() => {
    internal.handleCdpEvent('Target.attachedToTarget', {
      sessionId: 'sid-event-session',
      targetInfo: {
        targetId: 'tid-event-session',
        type: 'page',
        url: OFFSCREEN_PROBE_BLANK_URL,
        title: '',
      },
      waitingForDebugger: false,
    });
  }, 3);

  const sessionId = await waitPromise;
  const elapsedMs = Date.now() - t0;

  assert.equal(sessionId, 'sid-event-session');
  assert.ok(
    elapsedMs < 20,
    `Event-driven waitForTargetSession must resolve immediately without 20ms polling (took ${elapsedMs}ms)`,
  );
  assert.equal(internal.targetSessionWaiters.size, 0);
});
