import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { checkArtifactWithBrowser } from '../src/artifacts/artifact-check.js';
import { executeArtifactMcpTool } from '../src/artifacts/artifact-mcp.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import {
  type OffscreenPageVerificationResult,
  verifyDeliverableFileBeforePresent,
} from '../src/deliverable-quality-gate.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { createManagedAgentHost } from '../src/managed-agent-host.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

function createTestManagedAgentHost(options: {
  baseDataDir: string;
  workspaceDir: string;
  verifyHtmlDeliverableOffscreen?: (
    wsRoot: string,
    relPath: string,
  ) => Promise<OffscreenPageVerificationResult | null>;
}) {
  let seq = 0;
  return createManagedAgentHost({
    workspaceDir: options.workspaceDir,
    baseDataDir: options.baseDataDir,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: options.workspaceDir,
      defaultSpaceDir: options.workspaceDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getSessionTracker: () => null,
    listOutputsWithOwners: async () => [],
    recordMcpClient: () => 'hi0-builtin',
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    settleExternalAgentIdle: () => false,
    runMcpTool: async () => ({
      ok: true,
      data: {},
      epoch: 0,
      controlState: 'AGENT_CONTROL',
      disposition: { delivery: 'confirmed', retry: 'safe' },
    }),
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: () => {},
    activityLog: [],
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => options.workspaceDir }),
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    verifyHtmlDeliverableOffscreen: options.verifyHtmlDeliverableOffscreen,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test-vm',
        image: 'hi0-runtime:v1',
        guestArch: 'arm64',
        vmRunning: true,
        waylandReady: false,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir: options.workspaceDir,
        apps: [],
      }),
      execShell: async () => ({
        exitCode: 0,
        stdout: '',
        stderr: '',
        cwd: '/workspace',
        user: 'guiuser' as const,
      }),
    },
  });
}

function getHi0PresentTool(host: ReturnType<typeof createManagedAgentHost>) {
  const tool = host.tools.find((t) => t.name === 'hi0_present');
  assert.ok(tool, 'hi0_present tool must be registered');
  return tool;
}

const TOOL_CTX = {
  sessionId: 'sess_test_verify',
  executionId: 'exec_test_verify',
  signal: new AbortController().signal,
};

test('verifyDeliverableFileBeforePresent skips stat when fileStat is supplied and calls stat when omitted', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stat-reuse-'));
  try {
    const htmlPath = join(tmp, 'report.html');
    writeFileSync(htmlPath, '<!doctype html><html><body><h1>Hello</h1></body></html>', 'utf8');
    const realStat = await stat(htmlPath);

    let statCalls = 0;
    const spyStat = async (p: string) => {
      statCalls += 1;
      return stat(p);
    };

    // With fileStat provided: zero stat calls
    const reusedRes = await verifyDeliverableFileBeforePresent(htmlPath, {
      relOrDisplayPath: '/workspace/report.html',
      fileStat: realStat,
      statFn: spyStat,
    });
    assert.equal(reusedRes.ok, true);
    assert.equal(statCalls, 0);

    // Without fileStat: falls back to stat(absPath)
    const fallbackRes = await verifyDeliverableFileBeforePresent(htmlPath, {
      relOrDisplayPath: '/workspace/report.html',
      statFn: spyStat,
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(statCalls, 1);

    // Non-existent non-text path with pre-fetched fileStat succeeds without touching stat
    const phantomTxt = join(tmp, 'does-not-exist.txt');
    const phantomRes = await verifyDeliverableFileBeforePresent(phantomTxt, {
      relOrDisplayPath: '/workspace/does-not-exist.txt',
      fileStat: { isDirectory: () => false, size: 128 },
    });
    assert.equal(phantomRes.ok, true);

    // Same phantom path without fileStat fails with Cannot stat
    const missingRes = await verifyDeliverableFileBeforePresent(phantomTxt, {
      relOrDisplayPath: '/workspace/does-not-exist.txt',
    });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.reason ?? '', /Cannot stat deliverable/);

    // Directory and 0-byte checks still trigger when using fileStat
    const dirRes = await verifyDeliverableFileBeforePresent(htmlPath, {
      relOrDisplayPath: '/workspace/dir',
      fileStat: { isDirectory: () => true, size: 0 },
      statFn: spyStat,
    });
    assert.equal(dirRes.ok, false);
    assert.match(dirRes.reason ?? '', /is a directory/);
    assert.equal(statCalls, 1);

    const zeroRes = await verifyDeliverableFileBeforePresent(htmlPath, {
      relOrDisplayPath: '/workspace/empty.html',
      fileStat: { isDirectory: () => false, size: 0 },
      statFn: spyStat,
    });
    assert.equal(zeroRes.ok, false);
    assert.match(zeroRes.reason ?? '', /empty \(0 bytes\)/);
    assert.equal(statCalls, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hi0_present verifies 4 HTML deliverables concurrently under bounded concurrency', async () => {
  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-present-parallel-'));
  const workspaceDir = join(baseDataDir, 'workspace');
  mkdirSync(join(workspaceDir, 'out'), { recursive: true });

  try {
    const files = ['a.html', 'b.html', 'c.html', 'd.html', 'e.html', 'f.html'];
    for (const name of files) {
      writeFileSync(
        join(workspaceDir, 'out', name),
        `<!doctype html><html><body><h1>${name}</h1></body></html>`,
        'utf8',
      );
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const perFileDelayMs = 60;

    const host = createTestManagedAgentHost({
      baseDataDir,
      workspaceDir,
      verifyHtmlDeliverableOffscreen: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, perFileDelayMs));
        inFlight -= 1;
        return {
          ok: true,
          exceptions: [],
          visibleTextLength: 10,
          visualElementCount: 1,
          bodyHeight: 120,
        };
      },
    });
    try {
      const present = getHi0PresentTool(host);

      // 4 HTML deliverables run concurrently (not serially)
      const startedAt = Date.now();
      const res4 = await present.execute(
        {
          outputs: files.slice(0, 4).map((f) => ({ path: `/workspace/out/${f}`, title: f })),
          openOnStage: false,
        },
        TOOL_CTX,
      );
      const elapsed4 = Date.now() - startedAt;
      assert.equal(typeof res4, 'string');
      assert.equal(maxInFlight, 4, `Expected 4 concurrent verifications, saw ${maxInFlight}`);
      assert.ok(
        elapsed4 < perFileDelayMs * 3,
        `Expected 4 concurrent verifications to complete much faster than serial (${elapsed4}ms vs ${perFileDelayMs * 4}ms)`,
      );

      // 6 HTML deliverables stay capped at concurrency 4
      inFlight = 0;
      maxInFlight = 0;
      const res6 = await present.execute(
        {
          outputs: files.map((f) => ({ path: `/workspace/out/${f}`, title: f })),
          openOnStage: false,
        },
        TOOL_CTX,
      );
      assert.equal(typeof res6, 'string');
      assert.equal(maxInFlight, 4, `Expected concurrency cap of 4 for 6 items, saw ${maxInFlight}`);
    } finally {
      await host.close();
    }
  } finally {
    rmSync(baseDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_present preserves deterministic first-index error ordering and upfront path confinement', async () => {
  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-present-order-'));
  const workspaceDir = join(baseDataDir, 'workspace');
  mkdirSync(join(workspaceDir, 'out'), { recursive: true });

  try {
    writeFileSync(
      join(workspaceDir, 'out', 'slow-fail.html'),
      '<!doctype html><html><body><h1>Slow</h1></body></html>',
      'utf8',
    );
    writeFileSync(
      join(workspaceDir, 'out', 'fast-fail.html'),
      '<!doctype html><html><body><h1>Fast</h1></body></html>',
      'utf8',
    );
    writeFileSync(
      join(workspaceDir, 'out', 'good.html'),
      '<!doctype html><html><body><h1>Good</h1></body></html>',
      'utf8',
    );

    const offscreenCalls: string[] = [];
    const host = createTestManagedAgentHost({
      baseDataDir,
      workspaceDir,
      verifyHtmlDeliverableOffscreen: async (_wsRoot, relPath) => {
        offscreenCalls.push(relPath);
        if (relPath.endsWith('slow-fail.html')) {
          await new Promise((r) => setTimeout(r, 70));
          return {
            ok: false,
            exceptions: ['ReferenceError: slowFail'],
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight: 0,
            reason: 'Uncaught JS exception: ReferenceError: slowFail',
          };
        }
        if (relPath.endsWith('fast-fail.html')) {
          await new Promise((r) => setTimeout(r, 5));
          return {
            ok: false,
            exceptions: ['TypeError: fastFail'],
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight: 0,
            reason: 'Uncaught JS exception: TypeError: fastFail',
          };
        }
        return {
          ok: true,
          exceptions: [],
          visibleTextLength: 10,
          visualElementCount: 1,
          bodyHeight: 100,
        };
      },
    });
    try {
      const present = getHi0PresentTool(host);

      // 1. Index 0 fails slowly (70ms), index 1 fails quickly (5ms) -> must report index 0
      const resOrder = (await present.execute(
        {
          outputs: [
            { path: '/workspace/out/slow-fail.html', title: 'Slow' },
            { path: '/workspace/out/fast-fail.html', title: 'Fast' },
          ],
          openOnStage: false,
        },
        TOOL_CTX,
      )) as { isError?: boolean; text?: string };
      assert.equal(resOrder.isError, true);
      assert.match(resOrder.text ?? '', /^\[DELIVERABLE_RENDER_ERROR\].*slow-fail\.html/);

      // 2. Index 0 is NOT_FOUND, index 1 is ACTION_BLOCKED -> must report index 0 [NOT_FOUND]
      const resNotFoundFirst = (await present.execute(
        {
          outputs: [
            { path: '/workspace/out/missing.html', title: 'Missing' },
            { path: '/workspace/../../etc/passwd', title: 'Escape' },
          ],
          openOnStage: false,
        },
        TOOL_CTX,
      )) as { isError?: boolean; text?: string };
      assert.equal(resNotFoundFirst.isError, true);
      assert.match(resNotFoundFirst.text ?? '', /^\[NOT_FOUND\].*missing\.html/);

      // 3. Index 0 is ACTION_BLOCKED, index 1 is valid HTML -> zero offscreen verification calls
      offscreenCalls.length = 0;
      const resBlockedFirst = (await present.execute(
        {
          outputs: [
            { path: '/workspace/../../etc/passwd', title: 'Escape' },
            { path: '/workspace/out/good.html', title: 'Good' },
          ],
          openOnStage: false,
        },
        TOOL_CTX,
      )) as { isError?: boolean; text?: string };
      assert.equal(resBlockedFirst.isError, true);
      assert.match(resBlockedFirst.text ?? '', /^\[ACTION_BLOCKED\]/);
      assert.deepEqual(
        offscreenCalls,
        [],
        'No offscreen preview verification should run when an earlier item fails path confinement',
      );
    } finally {
      await host.close();
    }
  } finally {
    rmSync(baseDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

interface HostBrowserInternal {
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
  installTargetSecurityFence: (
    sessionId: string,
    info: Record<string, unknown>,
    waitingForDebugger: boolean,
  ) => Promise<void>;
  syncScreencast: () => Promise<void>;
  isRunning: () => boolean;
  tabs: Map<string, { targetId: string; title: string; url: string; loadingTimer?: ReturnType<typeof setTimeout> }>;
  activeTabId: string | null;
  frameSubscribers: Map<unknown, unknown>;
  stateSubscribers: Set<(state: unknown) => void>;
  sessionToTarget: Map<string, string>;
  targetToSession: Map<string, string>;
  sessionReady: Map<string, Promise<void>>;
  closingTargets: Set<string>;
  offscreenProbeTargets: Set<string>;
  offscreenLoadWaiters: Map<string, unknown>;
  offscreenLoadedTargets: Set<string>;
  offscreenProbeMainFrames: Map<string, string>;
  activeOffscreenProbes: number;
  offscreenProbeQueue: Array<() => void>;
}

function createMockedHostBrowser() {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-offscreen-probe-test-profile',
    downloadsDir: '/tmp/hi0-offscreen-probe-test-downloads',
    isAllowedLoopbackUrl: () => true,
  });
  const internal = manager as unknown as HostBrowserInternal;
  internal.ensureStarted = async () => {};
  return { manager, internal };
}

function assertZeroOffscreenLeaks(internal: HostBrowserInternal) {
  assert.equal(internal.offscreenProbeTargets.size, 0, 'offscreenProbeTargets must be empty');
  assert.equal(internal.closingTargets.size, 0, 'closingTargets must be empty');
  assert.equal(internal.offscreenLoadWaiters.size, 0, 'offscreenLoadWaiters must be empty');
  assert.equal(internal.offscreenLoadedTargets.size, 0, 'offscreenLoadedTargets must be empty');
  assert.equal(
    internal.offscreenProbeMainFrames.size,
    0,
    'offscreenProbeMainFrames must be empty',
  );
  assert.equal(internal.activeOffscreenProbes, 0, 'activeOffscreenProbes must be 0');
  assert.equal(internal.offscreenProbeQueue.length, 0, 'offscreenProbeQueue must be empty');
}

test('HostBrowserManager.verifyOffscreenPageUrl fast-path resolves immediately when already complete', async () => {
  const { manager, internal } = createMockedHostBrowser();
  let evalCount = 0;
  let closeCount = 0;

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };
  internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-fast' };
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('sessionStorage')) {
        return { result: { value: undefined } };
      }
      evalCount += 1;
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 42,
            visualElementCount: 2,
            bodyHeight: 320,
          },
        },
      };
    }
    if (method === 'Target.closeTarget') {
      closeCount += 1;
      return { success: true };
    }
    return {};
  };

  const startedAt = Date.now();
  const res = await manager.verifyOffscreenPageUrl('http://127.0.0.1:19999/preview/fast.html', {
    timeoutMs: 950,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, true);
  assert.equal(res.visibleTextLength, 42);
  assert.equal(res.visualElementCount, 2);
  assert.equal(evalCount, 1, 'Fast-path should only run a single probe Runtime.evaluate');
  assert.equal(closeCount, 0, 'Healthy target should be retained in warm pool until stop');
  assert.ok(
    elapsedMs < 40,
    `Fast-path should resolve without 60ms poll or 45ms sleep (took ${elapsedMs}ms)`,
  );
  await manager.stop();
  assert.equal(closeCount, 1, 'stop() should close pooled warm target');
  assertZeroOffscreenLeaks(internal);
});

test('HostBrowserManager.verifyOffscreenPageUrl waits on CDP load events, catches exceptions and blank pages, and cleans up', async () => {
  const { manager, internal } = createMockedHostBrowser();
  let nextId = 0;
  const evalCallsBySession = new Map<string, number>();

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };

  // 1. Event-driven load via Page.loadEventFired (ignores child iframe frameStoppedLoading)
  internal.sendRaw = async (method: string, _params, sessionId) => {
    if (method === 'Target.createTarget') {
      nextId += 1;
      return { targetId: `tid-ev-${nextId}` };
    }
    if (method === 'Runtime.evaluate' && sessionId) {
      const n = (evalCallsBySession.get(sessionId) ?? 0) + 1;
      evalCallsBySession.set(sessionId, n);
      if (n === 1) {
        // Record main frame, emit child iframe stopped (must be ignored), then emit loadEventFired after 15ms
        internal.handleCdpEvent(
          'Page.frameNavigated',
          { frame: { id: 'main-frame-1', url: 'http://127.0.0.1:19999/preview/a.html' } },
          sessionId,
        );
        setTimeout(() => {
          internal.handleCdpEvent('Page.frameStoppedLoading', { frameId: 'child-iframe-9' }, sessionId);
        }, 5);
        setTimeout(() => {
          internal.handleCdpEvent('Page.loadEventFired', { timestamp: 123 }, sessionId);
        }, 15);
        return {
          result: {
            value: {
              readyState: 'loading',
              visibleTextLength: 0,
              visualElementCount: 0,
              bodyHeight: 0,
            },
          },
        };
      }
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 100,
            visualElementCount: 3,
            bodyHeight: 400,
          },
        },
      };
    }
    if (method === 'Target.closeTarget') return { success: true };
    return {};
  };

  const t0 = Date.now();
  const okRes = await manager.verifyOffscreenPageUrl('http://127.0.0.1:19999/preview/a.html', {
    timeoutMs: 950,
  });
  const elapsed = Date.now() - t0;
  assert.equal(okRes.ok, true);
  assert.equal(okRes.visibleTextLength, 100);
  assert.ok(elapsed >= 12 && elapsed < 55, `Expected immediate wakeup after 15ms load event (took ${elapsed}ms)`);
  await manager.stop();
  assertZeroOffscreenLeaks(internal);

  // 2. Uncaught JS exception caught via Runtime.exceptionThrown
  evalCallsBySession.clear();
  internal.sendRaw = async (method: string, params, sessionId) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-exc' };
    if (method === 'Runtime.evaluate' && sessionId) {
      if (String(params?.expression ?? '').includes('sessionStorage')) {
        return { result: { value: undefined } };
      }
      internal.handleCdpEvent(
        'Runtime.exceptionThrown',
        { exceptionDetails: { text: 'Uncaught ReferenceError: chartLib is not defined' } },
        sessionId,
      );
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 20,
            visualElementCount: 1,
            bodyHeight: 100,
          },
        },
      };
    }
    return { success: true };
  };
  const excRes = await manager.verifyOffscreenPageUrl('http://127.0.0.1:19999/preview/exc.html', {
    timeoutMs: 950,
  });
  assert.equal(excRes.ok, false);
  assert.match(excRes.reason ?? '', /Uncaught JS exception/);
  await manager.stop();
  assertZeroOffscreenLeaks(internal);

  // 3. Blank page caught after load
  internal.sendRaw = async (method: string) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-blank' };
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight: 0,
          },
        },
      };
    }
    return { success: true };
  };
  const blankRes = await manager.verifyOffscreenPageUrl(
    'http://127.0.0.1:19999/preview/blank.html',
    { timeoutMs: 950 },
  );
  assert.equal(blankRes.ok, false);
  assert.match(blankRes.reason ?? '', /completely blank/);
  await manager.stop();
  assertZeroOffscreenLeaks(internal);

  // 4. Timeout cleanup (never fires loadEventFired)
  internal.sendRaw = async (method: string) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-timeout' };
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            readyState: 'loading',
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight: 0,
          },
        },
      };
    }
    return { success: true };
  };
  const timeoutRes = await manager.verifyOffscreenPageUrl(
    'http://127.0.0.1:19999/preview/hang.html',
    { timeoutMs: 250 },
  );
  assert.equal(timeoutRes.ok, true);
  assertZeroOffscreenLeaks(internal);

  // 5. Browser disconnect cleanup while waiting for load
  internal.sendRaw = async (method: string) => {
    if (method === 'Target.createTarget') return { targetId: 'tid-disc' };
    if (method === 'Runtime.evaluate') {
      setTimeout(() => {
        internal.cleanupDisconnectedState();
      }, 15);
      return {
        result: {
          value: {
            readyState: 'loading',
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight: 0,
          },
        },
      };
    }
    return { success: true };
  };
  const discRes = await manager.verifyOffscreenPageUrl(
    'http://127.0.0.1:19999/preview/disconnect.html',
    { timeoutMs: 950 },
  );
  assert.equal(discRes.ok, true);
  assertZeroOffscreenLeaks(internal);
});

test('HostBrowserManager.verifyOffscreenPageUrl bounds concurrent probes to 3 and releases slots cleanly', async () => {
  const { manager, internal } = createMockedHostBrowser();
  let seq = 0;
  let activeTargets = 0;
  let maxActiveTargets = 0;

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };
  internal.sendRaw = async (method: string) => {
    if (method === 'Target.createTarget') {
      seq += 1;
      activeTargets += 1;
      maxActiveTargets = Math.max(maxActiveTargets, activeTargets);
      return { targetId: `tid-conc-${seq}` };
    }
    if (method === 'Runtime.evaluate') {
      await new Promise((r) => setTimeout(r, 35));
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 12,
            visualElementCount: 1,
            bodyHeight: 100,
          },
        },
      };
    }
    if (method === 'Target.closeTarget') {
      activeTargets -= 1;
      return { success: true };
    }
    return {};
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      manager.verifyOffscreenPageUrl(`http://127.0.0.1:19999/preview/p${i}.html`, {
        timeoutMs: 950,
      }),
    ),
  );

  assert.equal(results.length, 6);
  for (const r of results) {
    assert.equal(r.ok, true);
  }
  assert.equal(maxActiveTargets, 3, `Expected max 3 concurrent CDP targets, saw ${maxActiveTargets}`);
  await manager.stop();
  assertZeroOffscreenLeaks(internal);
});

test('HostBrowserManager.inspectOffscreenPageUrl excludes early targetCreated/attachedToTarget races and preserves emulation before navigate', async () => {
  for (const hasVisibleTab of [true, false]) {
    const { manager, internal } = createMockedHostBrowser();
    let syncScreencastCalls = 0;
    let stateEmitCalls = 0;
    const cdpCallOrder: string[] = [];
    let navigatedUrl = '';

    if (hasVisibleTab) {
      internal.tabs.set('tab-visible', {
        targetId: 'tab-visible',
        title: 'Visible Tab',
        url: 'https://example.com',
      });
      internal.activeTabId = 'tab-visible';
    } else {
      internal.activeTabId = null;
    }

    internal.isRunning = () => true;
    internal.frameSubscribers.set(() => {}, {});
    internal.stateSubscribers.add(() => {
      stateEmitCalls += 1;
    });
    internal.syncScreencast = async () => {
      syncScreencastCalls += 1;
    };
    internal.installTargetSecurityFence = async () => {};

    const probeTargetId = hasVisibleTab ? 'tid-inspect-race-1' : 'tid-inspect-race-2';
    const probeSessionId = `sid-${probeTargetId}`;

    internal.waitForTargetSession = async (targetId: string) => {
      const sid = internal.targetToSession.get(targetId);
      assert.ok(sid, 'Expected Target.attachedToTarget to register targetToSession');
      return sid;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
      cdpCallOrder.push(method);
      if (method === 'Target.createTarget') {
        assert.equal(params?.url, 'about:blank#__hi0_offscreen_probe=1');
        assert.equal(params?.background, true);

        // Simulate CDP emitting targetCreated and attachedToTarget BEFORE createTarget resolves
        internal.handleCdpEvent('Target.targetCreated', {
          targetInfo: {
            targetId: probeTargetId,
            type: 'page',
            url: params?.url,
            title: '',
          },
        });
        internal.handleCdpEvent('Target.attachedToTarget', {
          sessionId: probeSessionId,
          targetInfo: {
            targetId: probeTargetId,
            type: 'page',
            url: params?.url,
            title: '',
          },
          waitingForDebugger: false,
        });
        return { targetId: probeTargetId };
      }
      if (method === 'Page.navigate') {
        navigatedUrl = String(params?.url ?? '');
        internal.handleCdpEvent('Target.targetInfoChanged', {
          targetInfo: {
            targetId: probeTargetId,
            type: 'page',
            url: navigatedUrl,
            title: 'Artifact',
          },
        });
        return { frameId: 'main-frame-inspect' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('brokenImages')) {
          return {
            result: {
              value: {
                readyState: 'complete',
                visibleTextLength: 64,
                visualElementCount: 2,
                bodyHeight: 420,
                brokenImages: [],
                horizontalOverflow: false,
                zeroSizeVisuals: 0,
              },
            },
          };
        }
        if (expr.includes('webgpuAvailable')) {
          return {
            result: {
              value: {
                canvasCount: 0,
                nonBlankCanvasCount: 0,
                webgpuAvailable: false,
                webglAvailable: true,
              },
            },
          };
        }
        return { result: { value: undefined } };
      }
      return { success: true };
    };

    const artifactUrl = 'http://127.0.0.1:19999/artifacts/a1/index.html#section-2';
    const res = await manager.inspectOffscreenPageUrl(artifactUrl, {
      timeoutMs: 800,
      width: 640,
      height: 480,
      theme: 'dark',
    });

    // Flush microtasks from ready.then() inside handleAttachedToTarget
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(res.ok, true);
    assert.equal(navigatedUrl, artifactUrl, 'Page.navigate must receive unmodified artifact URL');

    const deviceMetricsIdx = cdpCallOrder.indexOf('Emulation.setDeviceMetricsOverride');
    const mediaIdx = cdpCallOrder.indexOf('Emulation.setEmulatedMedia');
    const navigateIdx = cdpCallOrder.indexOf('Page.navigate');
    assert.ok(
      deviceMetricsIdx > -1 && mediaIdx > -1 && deviceMetricsIdx < navigateIdx && mediaIdx < navigateIdx,
      `Expected emulation calls before Page.navigate, got order: ${cdpCallOrder.join(' -> ')}`,
    );

    assert.equal(internal.tabs.size, hasVisibleTab ? 1 : 0, 'this.tabs.size must remain unchanged');
    assert.equal(
      internal.activeTabId,
      hasVisibleTab ? 'tab-visible' : null,
      'activeTabId must remain unchanged',
    );
    assert.equal(syncScreencastCalls, 0, 'syncScreencast must not run for probe target');
    assert.equal(stateEmitCalls, 0, 'emitState must not run during normal probe lifecycle');
    assert.equal(internal.targetToSession.has(probeTargetId), false);
    assert.equal(internal.sessionToTarget.has(probeSessionId), false);
    assert.equal(internal.sessionReady.has(probeSessionId), false);
    assertZeroOffscreenLeaks(internal);
  }
});

test('HostBrowserManager.inspectOffscreenPageUrl and verifyOffscreenPageUrl share the max-3 concurrency pool', async () => {
  const runConcurrencyScenario = async (mode: 'inspect-only' | 'mixed') => {
    const { manager, internal } = createMockedHostBrowser();
    let seq = 0;
    let activeTargets = 0;
    let maxActiveTargets = 0;

    internal.waitForTargetSession = async (targetId: string) => {
      const sid = `sid-${targetId}`;
      internal.sessionToTarget.set(sid, targetId);
      internal.targetToSession.set(targetId, sid);
      return sid;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.createTarget') {
        seq += 1;
        activeTargets += 1;
        maxActiveTargets = Math.max(maxActiveTargets, activeTargets);
        return { targetId: `tid-${mode}-${seq}` };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        await new Promise((r) => setTimeout(r, 20));
        if (expr.includes('brokenImages')) {
          return {
            result: {
              value: {
                readyState: 'complete',
                visibleTextLength: 24,
                visualElementCount: 1,
                bodyHeight: 200,
                brokenImages: [],
                horizontalOverflow: false,
                zeroSizeVisuals: 0,
              },
            },
          };
        }
        if (expr.includes('webgpuAvailable')) {
          return {
            result: {
              value: {
                canvasCount: 0,
                nonBlankCanvasCount: 0,
                webgpuAvailable: false,
                webglAvailable: false,
              },
            },
          };
        }
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 24,
              visualElementCount: 1,
              bodyHeight: 200,
            },
          },
        };
      }
      if (method === 'Target.closeTarget') {
        activeTargets -= 1;
        return { success: true };
      }
      return {};
    };

    const promises = Array.from({ length: 6 }, (_, i) => {
      const url = `http://127.0.0.1:19999/artifacts/item-${i}.html`;
      if (mode === 'mixed' && i % 2 === 0) {
        return manager.verifyOffscreenPageUrl(url, { timeoutMs: 950 });
      }
      return manager.inspectOffscreenPageUrl(url, { timeoutMs: 950 });
    });

    const results = await Promise.all(promises);
    assert.equal(results.length, 6);
    for (const r of results) {
      assert.equal(r.ok, true);
    }
    assert.equal(
      maxActiveTargets,
      3,
      `Expected max 3 concurrent targets for ${mode}, saw ${maxActiveTargets}`,
    );
    assert.equal(internal.targetToSession.size, 0, 'targetToSession must have zero leaks');
    assert.equal(internal.sessionToTarget.size, 0, 'sessionToTarget must have zero leaks');
    assertZeroOffscreenLeaks(internal);
  };

  await runConcurrencyScenario('inspect-only');
  await runConcurrencyScenario('mixed');
});

test('HostBrowserManager defensive probe teardown cleans up leaked tabs, sessions, and restores activeTabId on Target.closeTarget timeout', async () => {
  // 1. inspectOffscreenPageUrl with Target.closeTarget rejection and another tracked tab to restore
  {
    const { manager, internal } = createMockedHostBrowser();
    let stateEmitCalls = 0;
    internal.tabs.set('tab-main', {
      targetId: 'tab-main',
      title: 'Main Tab',
      url: 'https://example.com',
    });
    internal.activeTabId = 'tab-main';
    internal.stateSubscribers.add(() => {
      stateEmitCalls += 1;
    });

    const probeTargetId = 'tid-inspect-close-timeout';
    const probeSessionId = `sid-${probeTargetId}`;

    internal.waitForTargetSession = async (targetId: string) => {
      internal.sessionToTarget.set(probeSessionId, targetId);
      internal.targetToSession.set(targetId, probeSessionId);
      internal.sessionReady.set(probeSessionId, Promise.resolve());
      // Simulate residual leaked tab + activeTabId + frame/load entries before close fails
      internal.tabs.set(targetId, {
        targetId,
        title: 'Leaked Probe',
        url: 'http://127.0.0.1:19999/artifacts/leak.html',
      });
      internal.activeTabId = targetId;
      internal.offscreenLoadedTargets.add(targetId);
      internal.offscreenProbeMainFrames.set(targetId, 'frame-leak');
      return probeSessionId;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.createTarget') return { targetId: probeTargetId };
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('brokenImages')) {
          return {
            result: {
              value: {
                readyState: 'complete',
                visibleTextLength: 10,
                visualElementCount: 1,
                bodyHeight: 120,
                brokenImages: [],
                horizontalOverflow: false,
                zeroSizeVisuals: 0,
              },
            },
          };
        }
        return {
          result: {
            value: {
              canvasCount: 0,
              nonBlankCanvasCount: 0,
              webgpuAvailable: false,
              webglAvailable: false,
            },
          },
        };
      }
      if (method === 'Target.closeTarget') {
        throw new Error('CDP timeout: Target.closeTarget exceeded 1500ms');
      }
      return {};
    };

    const res = await manager.inspectOffscreenPageUrl(
      'http://127.0.0.1:19999/artifacts/leak.html',
      { timeoutMs: 800 },
    );
    assert.equal(res.ok, true);
    assert.equal(internal.tabs.has(probeTargetId), false, 'Leaked probe tab must be removed');
    assert.equal(internal.tabs.has('tab-main'), true, 'Existing visible tab must be preserved');
    assert.equal(internal.activeTabId, 'tab-main', 'activeTabId must be restored to tracked tab');
    assert.equal(stateEmitCalls, 1, 'emitState must fire when defensive teardown updates tabs/activeTabId');
    assert.equal(internal.targetToSession.has(probeTargetId), false);
    assert.equal(internal.sessionToTarget.has(probeSessionId), false);
    assert.equal(internal.sessionReady.has(probeSessionId), false);
    assertZeroOffscreenLeaks(internal);
  }

  // 2. verifyOffscreenPageUrl with Target.closeTarget rejection and no remaining tracked tabs (restores activeTabId to null)
  {
    const { manager, internal } = createMockedHostBrowser();
    let stateEmitCalls = 0;
    internal.stateSubscribers.add(() => {
      stateEmitCalls += 1;
    });

    const probeTargetId = 'tid-verify-close-timeout';
    const probeSessionId = `sid-${probeTargetId}`;

    internal.waitForTargetSession = async (targetId: string) => {
      internal.sessionToTarget.set(probeSessionId, targetId);
      internal.targetToSession.set(targetId, probeSessionId);
      internal.sessionReady.set(probeSessionId, Promise.resolve());
      internal.tabs.set(targetId, {
        targetId,
        title: 'Leaked Verify Probe',
        url: 'http://127.0.0.1:19999/preview/leak.html',
      });
      internal.activeTabId = targetId;
      return probeSessionId;
    };

    internal.sendRaw = async (method: string) => {
      if (method === 'Target.createTarget') return { targetId: probeTargetId };
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 16,
              visualElementCount: 1,
              bodyHeight: 150,
            },
          },
        };
      }
      if (method === 'Target.closeTarget') {
        throw new Error('CDP timeout: Target.closeTarget exceeded 1500ms');
      }
      return {};
    };

    const res = await manager.verifyOffscreenPageUrl(
      'http://127.0.0.1:19999/preview/leak.html',
      { timeoutMs: 800 },
    );
    assert.equal(res.ok, true);
    assert.equal(internal.tabs.size, 0, 'Leaked probe tab must be removed');
    assert.equal(internal.activeTabId, null, 'activeTabId must be restored to null when no tabs remain');
    assert.equal(stateEmitCalls, 1, 'emitState must fire when defensive teardown clears activeTabId');
    assert.equal(internal.targetToSession.size, 0);
    assert.equal(internal.sessionToTarget.size, 0);
    assert.equal(internal.sessionReady.size, 0);
    assertZeroOffscreenLeaks(internal);
  }
});

test('checkArtifactWithBrowser executes multi-viewport probes concurrently, preserves order, restricts actions/frames/FPS to index 0, and writes thumbnail asynchronously', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-check-par-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const assets = new ArtifactAssetManager({
      getArtifactDir: (artId) => store.getArtifactDir(artId),
      listArtifactIds: () => store.listAllIds(),
    });
    const pub = await store.publishAsync({
      title: 'Parallel Check Test',
      html: '<!doctype html><html><body><h1>Hello</h1><canvas width="300" height="200"></canvas></body></html>',
    });
    const id = pub.artifact.id;

    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    const seenCalls: Array<{
      width?: number;
      height?: number;
      actions?: readonly unknown[];
      captureFrames?: number;
      measureFps?: boolean;
    }> = [];
    const delayByWidth = new Map<number, number>([
      [1280, 65],
      [768, 35],
      [390, 15],
    ]);
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

    const t0 = performance.now();
    const report = await checkArtifactWithBrowser(
      {
        store,
        assets,
        getArtifactPreviewUrl: (artId, ver) => `http://127.0.0.1:19999/artifacts/${artId}/v${ver ?? 1}/`,
        inspectOffscreenPageUrl: async (_url, opts) => {
          activeProbes += 1;
          maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
          seenCalls.push({
            width: opts?.width,
            height: opts?.height,
            actions: opts?.actions,
            captureFrames: opts?.captureFrames,
            measureFps: opts?.measureFps,
          });
          await new Promise((r) => setTimeout(r, delayByWidth.get(opts?.width ?? 1280) ?? 20));
          activeProbes -= 1;
          return {
            ok: true,
            exceptions: [],
            visibleTextLength: 5,
            visualElementCount: 1,
            bodyHeight: 200,
            width: opts?.width,
            screenshotBase64: opts?.width === 1280 ? fakeJpeg.toString('base64') : undefined,
            screenshotMimeType: opts?.width === 1280 ? 'image/jpeg' : undefined,
          };
        },
      },
      {
        id,
        widths: [1280, 768, 390],
        captureScreenshot: true,
        captureFrames: 2,
        actions: [{ type: 'click', selector: '#go' }],
      },
    );
    const elapsedMs = performance.now() - t0;

    assert.equal(report.ok, true);
    assert.equal(maxConcurrentProbes, 3, 'All 3 viewport probes must run concurrently');
    assert.ok(
      elapsedMs < 110,
      `Expected parallel 3-viewport run (<110ms vs sequential 115ms+), took ${Math.round(elapsedMs)}ms`,
    );
    assert.deepEqual(
      report.previews?.map((p) => p.width),
      [1280, 768, 390],
      'Previews must preserve input viewport order despite staggered completion',
    );

    const call1280 = seenCalls.find((c) => c.width === 1280);
    const call768 = seenCalls.find((c) => c.width === 768);
    const call390 = seenCalls.find((c) => c.width === 390);
    assert.ok(call1280 && call768 && call390);
    assert.equal(call1280.measureFps, true);
    assert.equal(call1280.captureFrames, 2);
    assert.equal(call1280.actions?.length, 1);
    assert.equal(call768.measureFps, false);
    assert.equal(call768.captureFrames, undefined);
    assert.equal(call768.actions, undefined);
    assert.equal(call390.measureFps, false);
    assert.equal(call390.captureFrames, undefined);
    assert.equal(call390.actions, undefined);

    const thumb = store.readThumbnail(id);
    assert.ok(thumb, 'Thumbnail should be written asynchronously via writeThumbnailAsync');
    assert.deepEqual(thumb.data, fakeJpeg);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('HostBrowserManager.inspectOffscreenPageUrl wakes on event-driven load, clears stale about:blank load state, and runs single combined SPA/graphics inspect', async () => {
  const { manager, internal } = createMockedHostBrowser();
  const probeTargetId = 'tid-inspect-event-load';
  const probeSessionId = `sid-${probeTargetId}`;
  let combinedEvalCount = 0;
  let lastExpr = '';
  let clearedBeforeNavigate = false;

  internal.waitForTargetSession = async (targetId: string) => {
    internal.sessionToTarget.set(probeSessionId, targetId);
    internal.targetToSession.set(targetId, probeSessionId);
    // Simulate initial about:blank#__hi0_offscreen_probe=1 having already fired load
    internal.offscreenLoadedTargets.add(targetId);
    return probeSessionId;
  };

  internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.createTarget') {
      return { targetId: probeTargetId };
    }
    if (method === 'Page.navigate') {
      if (String(params?.url ?? '').startsWith('about:blank')) {
        return { frameId: 'main-frame-blank' };
      }
      clearedBeforeNavigate = !internal.offscreenLoadedTargets.has(probeTargetId);
      setTimeout(() => {
        internal.handleCdpEvent(
          'Page.loadEventFired',
          { timestamp: Date.now() / 1000 },
          probeSessionId,
        );
      }, 25);
      return { frameId: 'main-frame-event' };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('brokenImages') && expr.includes('webgpuAvailable')) {
        combinedEvalCount += 1;
        lastExpr = expr;
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 42,
              visualElementCount: 3,
              bodyHeight: 480,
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
      return { result: { value: undefined } };
    }
    return { success: true };
  };

  const t0 = performance.now();
  const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/spa/index.html', {
    timeoutMs: 1_200,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(clearedBeforeNavigate, true, 'offscreenLoadedTargets must be cleared before Page.navigate');
  assert.equal(res.ok, true);
  assert.equal(res.visibleTextLength, 42);
  assert.equal(res.visualElementCount, 3);
  assert.equal(combinedEvalCount, 1, 'Expected single combined DOM + SPA MutationObserver + graphics evaluate');
  assert.ok(lastExpr.includes('MutationObserver'), 'Combined inspect must include bounded SPA hydration MutationObserver');
  assert.ok(elapsedMs < 600, `Expected fast event-driven load + single inspect, took ${Math.round(elapsedMs)}ms`);
  await manager.stop();
  assertZeroOffscreenLeaks(internal);
});

test('HostBrowserManager.inspectOffscreenPageUrl skips 80ms idle sleep when idle, settles on actions, and respects measureFps: false', async () => {
  const runCase = async (opts: {
    theme?: 'light' | 'dark';
    actions?: Array<{ type: 'eval'; expression: string }>;
    measureFps?: boolean;
  }) => {
    const { manager, internal } = createMockedHostBrowser();
    const probeTargetId = `tid-settle-${Math.random().toString(36).slice(2, 8)}`;
    const probeSessionId = `sid-${probeTargetId}`;
    let lastGfxExpr = '';

    internal.waitForTargetSession = async (targetId: string) => {
      internal.sessionToTarget.set(probeSessionId, targetId);
      internal.targetToSession.set(targetId, probeSessionId);
      return probeSessionId;
    };

    internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Target.createTarget') return { targetId: probeTargetId };
      if (method === 'Page.navigate') {
        queueMicrotask(() => {
          internal.handleCdpEvent(
            'Page.loadEventFired',
            { timestamp: Date.now() / 1000 },
            probeSessionId,
          );
        });
        return { frameId: 'main-frame-settle' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('brokenImages') && expr.includes('webgpuAvailable')) {
          lastGfxExpr = expr;
          return {
            result: {
              value: {
                readyState: 'complete',
                visibleTextLength: 32,
                visualElementCount: 2,
                bodyHeight: 300,
                brokenImages: [],
                horizontalOverflow: false,
                zeroSizeVisuals: 0,
                canvasCount: 1,
                nonBlankCanvasCount: 1,
                webgpuAvailable: false,
                webglAvailable: true,
                ...(opts.measureFps === false ? {} : { measuredFps: 60 }),
              },
            },
          };
        }
        return { result: { value: 2 } };
      }
      return { success: true };
    };

    const t0 = performance.now();
    const res = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/idle/index.html', {
      timeoutMs: 800,
      theme: opts.theme,
      actions: opts.actions,
      measureFps: opts.measureFps,
    });
    const elapsedMs = performance.now() - t0;
    await manager.stop();
    assertZeroOffscreenLeaks(internal);
    return { res, elapsedMs, lastGfxExpr };
  };

  // Idle (no actions, no theme) -> skips 80ms sleep and takes single-rAF branch when measureFps: false
  const idle = await runCase({ measureFps: false });
  assert.equal(idle.res.ok, true);
  assert.equal(idle.res.nonBlankCanvasCount, 1);
  assert.equal(idle.res.measuredFps, undefined);
  assert.ok(idle.lastGfxExpr.includes('if (!false)'), 'measureFps: false must take single-rAF branch');
  assert.ok(idle.elapsedMs < 60, `Expected idle probe to skip 80ms sleep, took ${Math.round(idle.elapsedMs)}ms`);

  // Theme applied inside combined inspect (with in-page rAF) -> skips Node-side 80ms sleep
  const withTheme = await runCase({ theme: 'dark', measureFps: true });
  assert.equal(withTheme.res.ok, true);
  assert.equal(withTheme.res.measuredFps, 60);
  assert.ok(withTheme.lastGfxExpr.includes('const themeVal = "dark"'));
  assert.ok(withTheme.lastGfxExpr.includes('if (!true)'), 'measureFps: true must enable FPS measurement branch');
  assert.ok(
    withTheme.elapsedMs < 60,
    `Expected theme-only probe to avoid Node-side 80ms sleep, took ${Math.round(withTheme.elapsedMs)}ms`,
  );

  // Actions executed -> uses batched rAF settle without unconditional 80ms sleep
  const withAction = await runCase({ actions: [{ type: 'eval', expression: '1 + 1' }] });
  assert.equal(withAction.res.ok, true);
  assert.equal(withAction.res.actionResults?.length, 1);
  assert.ok(
    withAction.elapsedMs < 60,
    `Expected post-action probe to skip unconditional 80ms sleep via rAF settle, took ${Math.round(withAction.elapsedMs)}ms`,
  );
});

test('HostBrowserManager.inspectOffscreenPageUrl defaults to JPEG quality 82, supports PNG override, and hi0_artifact_check propagates screenshotMimeType with smaller payloads', async () => {
  const { manager, internal } = createMockedHostBrowser();
  const capturedParams: Array<Record<string, unknown> | undefined> = [];
  const fakeJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');
  // Simulate a larger lossless PNG payload vs compressed JPEG payload
  const fakePngB64 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(2048, 0x5a),
  ]).toString('base64');

  internal.waitForTargetSession = async (targetId: string) => {
    const sid = `sid-${targetId}`;
    internal.sessionToTarget.set(sid, targetId);
    internal.targetToSession.set(targetId, sid);
    return sid;
  };

  let seq = 0;
  internal.sendRaw = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.createTarget') {
      seq += 1;
      return { targetId: `tid-shot-${seq}` };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('brokenImages')) {
        return {
          result: {
            value: {
              readyState: 'complete',
              visibleTextLength: 20,
              visualElementCount: 1,
              bodyHeight: 240,
              brokenImages: [],
              horizontalOverflow: false,
              zeroSizeVisuals: 0,
            },
          },
        };
      }
      return {
        result: {
          value: {
            canvasCount: 0,
            nonBlankCanvasCount: 0,
            webgpuAvailable: false,
            webglAvailable: true,
          },
        },
      };
    }
    if (method === 'Page.captureScreenshot') {
      capturedParams.push(params);
      return { data: params?.format === 'png' ? fakePngB64 : fakeJpegB64 };
    }
    return { success: true };
  };

  const jpegRes = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/shot/index.html', {
    captureScreenshot: true,
  });
  assert.equal(jpegRes.ok, true);
  assert.equal(jpegRes.screenshotMimeType, 'image/jpeg');
  assert.equal(jpegRes.screenshotBase64, fakeJpegB64);
  assert.deepEqual(capturedParams[0], { format: 'jpeg', quality: 82, fromSurface: true });

  const pngRes = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/artifacts/shot/index.html', {
    captureScreenshot: true,
    screenshotFormat: 'png',
  });
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.screenshotMimeType, 'image/png');
  assert.equal(pngRes.screenshotBase64, fakePngB64);
  assert.deepEqual(capturedParams[1], { format: 'png', fromSurface: true });
  assert.ok(
    (jpegRes.screenshotBase64?.length ?? 0) < (pngRes.screenshotBase64?.length ?? 0),
    'JPEG screenshot payload should be smaller than lossless PNG payload',
  );
  assertZeroOffscreenLeaks(internal);

  // Verify hi0_artifact_check propagates screenshotMimeType (image/jpeg) and falls back to image/png
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-mcp-mime-'));
  let service: ArtifactService | null = null;
  try {
    let callIdx = 0;
    service = new ArtifactService({
      getSpaceDir: () => spaceDir,
      getPreviewOrigin: () => 'http://127.0.0.1:19999',
      getTheme: () => 'dark',
      inspectOffscreenPageUrl: async (_url, opts) => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            ok: true,
            exceptions: [],
            visibleTextLength: 10,
            visualElementCount: 1,
            bodyHeight: 200,
            width: opts?.width,
            screenshotBase64: fakeJpegB64,
            screenshotMimeType: 'image/jpeg',
            extraScreenshotsBase64: [fakeJpegB64],
          };
        }
        return {
          ok: true,
          exceptions: [],
          visibleTextLength: 10,
          visualElementCount: 1,
          bodyHeight: 200,
          width: opts?.width,
          screenshotBase64: fakePngB64,
          // Deliberately omit screenshotMimeType to verify backward-compatible image/png fallback
        };
      },
    });
    const pub = await service.store.publishAsync({
      title: 'MIME Propagation Test',
      html: '<!doctype html><html><body><h1>MIME</h1></body></html>',
    });

    const mcpRes = await executeArtifactMcpTool(
      service,
      'hi0_artifact_check',
      {
        id: pub.artifact.id,
        widths: [1280, 390],
        captureScreenshot: true,
        captureFrames: 2,
      },
      { agentName: 'test-agent' },
    );
    assert.equal(mcpRes.ok, true);
    assert.deepEqual(
      mcpRes.images?.map((img) => img.mimeType),
      ['image/jpeg', 'image/jpeg', 'image/png'],
    );
  } finally {
    service?.db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});
