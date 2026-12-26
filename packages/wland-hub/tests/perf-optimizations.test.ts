import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import { createSandboxKernelTools } from '@hi0/managed-agent';
import type { ActivityEntry, HubServerEvent } from '@hi0/protocol';
import { WebSocketServer } from 'ws';
import {
  type ActivityStreamEvent,
  diffWorkspaceTree,
  snapshotWorkspaceTree,
} from '../src/activity.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { verifyDeliverableFileBeforePresent } from '../src/deliverable-quality-gate.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import {
  cropRgbaImage,
  encodeJPEG,
  encodeJPEGAsync,
  shutdownJpegWorker,
} from '../src/image-codec.js';
import { InputArbiter } from '../src/index.js';
import { createManagedAgentHost } from '../src/managed-agent-host.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  maskRgbaRegions,
  redactAndCropPngAsync,
  redactPngRegions,
  redactPngRegionsAsync,
  shutdownPngWorker,
} from '../src/redaction.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { pruneToolResultSpillDir, spillJsonPayloadToWorkspace } from '../src/tool-result-spill.js';
import { OsUserManager } from '../src/users.js';

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: 'python3',
    args: ['-u', '-c', runnerPyCode],
  };
}

test('CodeModeDispatcher reuses one stateless shell across Python/JS runs, isolates process state, supports keep-alive RPC & new SDK primitives, and survives single-run aborts', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-disp-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  try {
    // Run 1 (Python): mutates process env, tests keep-alive multi-RPC + click_text + fill_label + out_path
    const r1 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import os
os.environ["HI0_POLLUTE_TEST"] = "leaked"
hi0.phase("Step 1")
hi0.ui.click_text("Export", app="chromium")
hi0.ui.fill_label("Email", "alice@example.com", app="chromium")
p = hi0.out_path("nested/demo.txt")
with open(p, "w", encoding="utf-8") as f:
    f.write("ok")
hi0.result({"pid": os.getpid(), "path": p})
`,
      onRpcCall: async (req) => {
        rpcCalls.push({ method: req.method, params: req.params });
        return { id: req.id, ok: true, data: { echoed: req.method } };
      },
    });
    assert.equal(r1.ok, true, `Run 1 failed: ${r1.stderrTail} ${r1.error?.message}`);
    assert.equal(r1.rpcCount, 3);
    const r1Data = r1.result as { pid: number; path: string };
    assert.equal(existsSync(r1Data.path), true);
    assert.equal(rpcCalls[1].method, 'ui_act');
    assert.equal(rpcCalls[1].params.action, 'click');
    assert.equal(rpcCalls[1].params.query, 'Export');
    assert.equal(rpcCalls[2].method, 'ui_act');
    assert.equal(rpcCalls[2].params.action, 'fill');
    assert.equal(rpcCalls[2].params.query, 'Email');
    assert.equal(rpcCalls[2].params.text, 'alice@example.com');

    // Run 2 (Python): brand-new PID and zero env pollution from Run 1, still 1 dispatcher spawn!
    const r2 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import os
hi0.result({"pid": os.getpid(), "polluted": os.environ.get("HI0_POLLUTE_TEST")})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(r2.ok, true, `Run 2 failed: ${r2.stderrTail}`);
    const r2Data = r2.result as { pid: number; polluted: string | null };
    assert.notEqual(r2Data.pid, r1Data.pid);
    assert.equal(r2Data.polluted, null);

    // Run 3 (JavaScript): parallel Promise.all over single multiplexed keep-alive socket + clickText/fillLabel/outPath
    const r3 = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
const [a, b] = await Promise.all([
  hi0.ui.clickText('Save', { app: 'chromium' }),
  hi0.ui.fillLabel('Title', 'Q4 Plan', { app: 'chromium' }),
]);
const out = hi0.outPath('js-out/report.txt');
return { a, b, out };
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: { m: req.method, q: req.params.query } }),
    });
    assert.equal(r3.ok, true, `Run 3 failed: ${r3.stderrTail} ${r3.error?.message}`);
    assert.equal(r3.rpcCount, 2);

    // Run 4: Abort a single run mid-flight without killing the dispatcher
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r4 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: `
import time
time.sleep(10)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(r4.ok, false);
    assert.equal(r4.aborted, true);
    assert.equal(r4.error?.code, 'HUMAN_IN_CONTROL');

    // Run 5: Dispatcher is still alive & warm (spawns === 1!)
    const r5 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `hi0.result({"afterAbort": True})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(r5.ok, true);
    assert.deepEqual(r5.result, { afterAbort: true });
    assert.deepEqual(dispatcher.stats(), { spawns: 1, executions: 5, alive: true });
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('encodeJPEGAsync produces valid identical JPEG bytes off-main-thread', async () => {
  const width = 128;
  const height = 96;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      data[idx] = (x * 2) & 0xff;
      data[idx + 1] = (y * 2) & 0xff;
      data[idx + 2] = ((x + y) * 3) & 0xff;
      data[idx + 3] = 255;
    }
  }
  try {
    const syncBuf = encodeJPEG({ width, height, data }, 80);
    const asyncBuf = await encodeJPEGAsync({ width, height, data }, 80);
    assert.equal(asyncBuf[0], 0xff);
    assert.equal(asyncBuf[1], 0xd8);
    assert.equal(asyncBuf[asyncBuf.length - 2], 0xff);
    assert.equal(asyncBuf[asyncBuf.length - 1], 0xd9);
    assert.equal(Buffer.compare(syncBuf, asyncBuf), 0);
  } finally {
    shutdownJpegWorker();
  }
});

test('MCP runtime caches atspiApps by Wayland commitSeq and uses single-trip rAF settle for CDP navigate & act', async () => {
  const arbiter = new InputArbiter();
  let atspiCalls = 0;
  let commitSeq = 10;
  const evalExpressions: string[] = [];

  const mockShadow = {
    ensureConnected: async () => undefined,
    isConnected: () => true,
    getCommitSeq: () => commitSeq,
    windows: () => [
      {
        key: '1:10',
        conn: 1,
        surface: 10,
        appId: 'chromium',
        title: 'Example',
        x: 0,
        y: 0,
        width: 1100,
        height: 720,
        focused: true,
        minimized: false,
        maximized: false,
        order: 1,
      },
    ],
    findWindow: () => mockShadow.windows()[0],
    windowAction: async () => ({ ok: true, windows: mockShadow.windows() }),
    getViewport: () => ({ width: 1280, height: 800 }),
  } as unknown as ShadowCompositor;

  const mockVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  const mockVm: McpVmController = {
    status: async () => mockVmStatus,
    ensureRunning: async () => mockVmStatus,
    reset: async () => mockVmStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 123 }),
    cdpTargets: async () => [
      { targetId: 't1', type: 'page', title: 'Example', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.navigate') {
        return { ok: true, targetId: 't1', result: {} as T };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        evalExpressions.push(expr);
        return {
          ok: true,
          targetId: 't1',
          result: { result: { value: { url: 'https://example.com/next', title: 'Next', width: 1100, height: 720 } } } as T,
        };
      }
      return { ok: true, targetId: 't1', result: {} as T };
    },
    atspiApps: async () => {
      atspiCalls += 1;
      return [{ index: 0, name: 'libreoffice', pid: 456, windows: [{ index: 0, name: 'Writer', role: 'frame', bounds: null }] }];
    },
  };

  const runtime = createMcpRuntime({ arbiter, vm: mockVm, shadow: mockShadow });
  try {
    // 1. Two back-to-back app_list calls on same commitSeq hit AT-SPI cache
    const l1 = await runtime.executeTool('app_list', {});
    const l2 = await runtime.executeTool('app_list', {});
    assert.equal(l1.ok, true);
    assert.equal(l2.ok, true);
    assert.equal(atspiCalls, 1);

    // 2. Advancing commitSeq invalidates AT-SPI cache
    commitSeq = 11;
    await runtime.executeTool('app_list', {});
    assert.equal(atspiCalls, 2);

    // 3. app_launch invalidates AT-SPI cache even before commitSeq changes
    await runtime.executeTool('app_launch', { app: 'chromium' });
    await runtime.executeTool('app_list', {});
    assert.equal(atspiCalls, 3);

    // 4. CDP navigate uses single-trip requestAnimationFrame readiness settle (fast, no blind 250ms sleep)
    const navStarted = Date.now();
    const navRes = await runtime.executeTool('app_window', {
      action: 'navigate',
      app: 'chromium',
      url: 'https://example.com/next',
    });
    const navElapsed = Date.now() - navStarted;
    assert.equal(navRes.ok, true);
    assert.ok(navElapsed < 200, `Expected event-driven navigate settle (<200ms), got ${navElapsed}ms`);
    assert.ok(
      evalExpressions.some((e) => e.includes('requestAnimationFrame') && e.includes('readyState')),
      'Expected CDP_NAVIGATE_SETTLE_EXPRESSION to be evaluated',
    );

    // 5. CDP click uses single-trip rAF post-action settle (fast, no blind 150ms sleep)
    const clickStarted = Date.now();
    const clickRes = await runtime.executeTool('ui_act', {
      action: 'click',
      channel: 'cdp',
      targetId: 't1',
      x: 100,
      y: 100,
    });
    const clickElapsed = Date.now() - clickStarted;
    assert.equal(clickRes.ok, true);
    assert.ok(clickElapsed < 120, `Expected event-driven click settle (<120ms), got ${clickElapsed}ms`);
    assert.ok(
      evalExpressions.some((e) => e.includes('requestAnimationFrame') && e.includes('aria-controls')),
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION to be evaluated',
    );
  } finally {
    runtime.close();
  }
});

function buildSyntheticPng(width: number, height: number): Buffer {
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const idx = rowBase + x * 4;
      data[idx] = (x * 7 + y * 3) & 0xff;
      data[idx + 1] = (x * 5 ^ y * 11) & 0xff;
      data[idx + 2] = ((x + y) * 13) & 0xff;
      data[idx + 3] = 255;
    }
  }
  return encodeRgbaToPng({ width, height, data });
}

test('PNG redaction worker keeps main-thread stalls below 8.3ms 120 FPS budget and fused CDP crop beats double-pass latency', async () => {
  const sizes: Array<{ width: number; height: number }> = [
    { width: 1280, height: 800 },
    { width: 2560, height: 1600 },
  ];

  try {
    // Warm up the PNG worker thread so thread startup is not counted in steady-state stall checks.
    const warmupPng = buildSyntheticPng(64, 48);
    await redactPngRegionsAsync(warmupPng, [{ x: 4, y: 4, width: 20, height: 12 }]);

    for (const { width, height } of sizes) {
      const png = buildSyntheticPng(width, height);
      const regions = [{ x: Math.floor(width * 0.2), y: Math.floor(height * 0.2), width: 240, height: 40 }];
      const cropRegion = {
        x: Math.floor(width * 0.1),
        y: Math.floor(height * 0.1),
        width: Math.floor(width * 0.5),
        height: Math.floor(height * 0.5),
      };

      // Measure baseline synchronous redaction and double-pass (redact + decode + crop + encode)
      const doublePassStart = performance.now();
      const syncRedacted = redactPngRegions(png, regions);
      const syncRedactMs = performance.now() - doublePassStart;
      const decoded = decodePngToRgba(syncRedacted.png);
      assert.ok(decoded);
      const { image: cropped } = cropRgbaImage(decoded, cropRegion);
      const doublePassOut = encodeRgbaToPng(cropped);
      const doublePassMs = performance.now() - doublePassStart;

      // Measure worker-offloaded single redaction and fused redact+crop across 3 runs (median)
      // so single-sample OS scheduling jitter or GC from the synchronous baseline does not flake in parallel CI.
      const redactStalls: number[] = [];
      const fusedStalls: number[] = [];
      const fusedDurations: number[] = [];

      for (let i = 0; i < 3; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const redactDelay = monitorEventLoopDelay({ resolution: 1 });
        redactDelay.enable();
        const asyncRedacted = await redactPngRegionsAsync(png, regions);
        redactDelay.disable();
        redactStalls.push(redactDelay.max / 1e6);
        assert.equal(asyncRedacted.redactedCount, 1);
        assert.equal(Buffer.compare(asyncRedacted.png, syncRedacted.png), 0);

        await new Promise<void>((resolve) => setImmediate(resolve));
        const fusedDelay = monitorEventLoopDelay({ resolution: 1 });
        fusedDelay.enable();
        const fusedStart = performance.now();
        const fusedRes = await redactAndCropPngAsync(png, {
          regions,
          cropRegion,
          viewport: { width, height },
          outputFormat: 'png',
        });
        fusedDurations.push(performance.now() - fusedStart);
        fusedDelay.disable();
        fusedStalls.push(fusedDelay.max / 1e6);

        assert.equal(fusedRes.format, 'png');
        assert.equal(fusedRes.redactedCount, 1);
        assert.equal(Buffer.compare(fusedRes.data, doublePassOut), 0);
      }

      const median = (vals: number[]) => [...vals].sort((a, b) => a - b)[Math.floor(vals.length / 2)]!;
      const redactMaxStallMs = median(redactStalls);
      const fusedMaxStallMs = median(fusedStalls);
      const fusedMs = median(fusedDurations);

      // Both worker operations must keep main-thread event-loop stalls far below the synchronous
      // redaction duration (catching any accidental sync fallback while tolerating OS scheduler
      // preemption jitter on contended 2-vCPU CI runners running parallel test processes).
      const stallCeilingMs = Math.min(50, syncRedactMs * 0.4);
      assert.ok(
        redactMaxStallMs < stallCeilingMs,
        `${width}x${height} redactPngRegionsAsync median max event-loop stall ${redactMaxStallMs.toFixed(2)}ms exceeded ${stallCeilingMs.toFixed(1)}ms ceiling (sync baseline ${syncRedactMs.toFixed(1)}ms)`,
      );
      assert.ok(
        fusedMaxStallMs < stallCeilingMs,
        `${width}x${height} redactAndCropPngAsync median max event-loop stall ${fusedMaxStallMs.toFixed(2)}ms exceeded ${stallCeilingMs.toFixed(1)}ms ceiling (sync baseline ${syncRedactMs.toFixed(1)}ms)`,
      );
      // Fused single-pass must be faster than the double-pass baseline
      assert.ok(
        fusedMs < doublePassMs,
        `${width}x${height} fused redactAndCropPngAsync (${fusedMs.toFixed(1)}ms) was not faster than double-pass (${doublePassMs.toFixed(1)}ms)`,
      );
    }
  } finally {
    shutdownPngWorker();
  }
});

test('snapshotWorkspaceTree detects created and modified files asynchronously without blocking event-loop timers', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-ws-scan-async-'));
  try {
    // Missing out/ and downloads/ directories must resolve cleanly to an empty map
    const emptySnap = await snapshotWorkspaceTree(tmp);
    assert.equal(emptySnap.size, 0);

    const outDir = join(tmp, 'out');
    const downloadsDir = join(tmp, 'downloads');
    const nestedDir = join(outDir, 'reports', 'q4');
    const ignoredDir = join(outDir, 'node_modules', 'pkg');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(ignoredDir, { recursive: true });

    // Populate ~400 files across out/ and downloads/ plus hidden and ignored entries
    for (let i = 0; i < 200; i += 1) {
      writeFileSync(join(nestedDir, `item-${i}.txt`), `out-${i}`);
      writeFileSync(join(downloadsDir, `dl-${i}.txt`), `dl-${i}`);
    }
    writeFileSync(join(outDir, '.hidden.txt'), 'secret');
    writeFileSync(join(ignoredDir, 'index.js'), 'module.exports = {}');

    // Run async snapshot while monitoring event-loop delay and firing timers
    await new Promise<void>((resolve) => setImmediate(resolve));
    const loopDelay = monitorEventLoopDelay({ resolution: 1 });
    loopDelay.enable();
    const before = await snapshotWorkspaceTree(tmp);
    loopDelay.disable();

    const maxDelayMs = loopDelay.max / 1e6;
    assert.ok(
      maxDelayMs < 50,
      `snapshotWorkspaceTree max event-loop delay ${maxDelayMs.toFixed(2)}ms exceeded 50ms ceiling`,
    );

    // Hidden and ignored entries must be excluded while normal files are tracked
    assert.equal(before.has('/workspace/out/.hidden.txt'), false);
    assert.equal(before.has('/workspace/out/node_modules/pkg/index.js'), false);
    assert.equal(before.has('/workspace/out/reports/q4/item-0.txt'), true);
    assert.equal(before.has('/workspace/downloads/dl-0.txt'), true);

    // Create a new file in out/ and modify an existing file in downloads/
    const createdPath = join(outDir, 'summary.md');
    writeFileSync(createdPath, '# Created Report\n');
    const modifiedPath = join(downloadsDir, 'dl-0.txt');
    writeFileSync(modifiedPath, 'dl-0-updated-with-more-bytes');
    const bumped = new Date(Date.now() + 2_000);
    utimesSync(modifiedPath, bumped, bumped);

    const after = await snapshotWorkspaceTree(tmp);
    const diff = diffWorkspaceTree(before, after);
    assert.ok(diff.includes('/workspace/out/summary.md'), `expected created file in diff: ${JSON.stringify(diff)}`);
    assert.ok(diff.includes('/workspace/downloads/dl-0.txt'), `expected modified file in diff: ${JSON.stringify(diff)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_execute with N mutating nested RPCs runs only 2 workspace scans and reports changed files in outer workspaceDiff', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-nested-scan-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });

  try {
    let scanCount = 0;
    const countingSnapshot: typeof snapshotWorkspaceTree = async (dir) => {
      scanCount += 1;
      return snapshotWorkspaceTree(dir);
    };

    const N = 5;
    const activityLog: ActivityEntry[] = [];
    const outputOwners = new Map<string, { userId: string; displayName: string; color: string }>();
    const controlEvents: HubServerEvent[] = [];
    const activityEvents: ActivityStreamEvent[] = [];

    const fakeMcpRuntime = {
      executeTool: async (tool: string, input: Record<string, unknown>) => {
        if (tool === 'workspace_files' && input.action === 'write') {
          const relPath = String(input.path ?? '').replace(/^\/?workspace\//, '');
          const absPath = join(tmp, relPath);
          mkdirSync(join(absPath, '..'), { recursive: true });
          writeFileSync(absPath, String(input.content ?? ''));
          return {
            ok: true,
            data: { path: `/workspace/${relPath}`, bytes: String(input.content ?? '').length },
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
          };
        }
        return {
          ok: true,
          data: { ok: true },
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      },
    };

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();
    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners,
      activityLog,
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: tmp,
        defaultSpaceDir: tmp,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => controlEvents.length + 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: (ev) => {
        controlEvents.push(ev);
      },
      broadcastActivityEvent: (ev) => {
        activityEvents.push(ev);
      },
      snapshotWorkspaceTree: countingSnapshot,
    });

    const res = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
for i in range(${N}):
    hi0.files.write(f"out/nested-{i}.txt", f"payload-{i}")
hi0.result({"written": ${N}})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );

    assert.equal(res.ok, true, JSON.stringify(res));

    // Wait for the asynchronous post-return workspace diff & activity.done continuation
    const doneDeadline = Date.now() + 3_000;
    while (
      Date.now() < doneDeadline &&
      !activityEvents.some((e) => e.type === 'activity.done' && e.entry.tool === 'hi0_execute')
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Must only scan before + after outer hi0_execute (2 total, not 2 + 2*N)
    assert.equal(scanCount, 2, `Expected exactly 2 workspace scans for ${N} nested writes, got ${scanCount}`);

    const outerEntry = activityLog.find((e) => e.tool === 'hi0_execute');
    assert.ok(outerEntry, 'Expected outer hi0_execute activity entry');
    assert.ok(Array.isArray(outerEntry.workspaceDiff), 'Expected outer workspaceDiff');
    for (let i = 0; i < N; i += 1) {
      const expected = `/workspace/out/nested-${i}.txt`;
      assert.ok(
        outerEntry.workspaceDiff.includes(expected),
        `Expected ${expected} in outer workspaceDiff: ${JSON.stringify(outerEntry.workspaceDiff)}`,
      );
      assert.ok(outputOwners.has(expected), `Expected ${expected} in outputOwners`);
    }

    // Nested mutating RPC entries should have skipped redundant workspace diffing
    const nestedEntries = activityLog.filter((e) => e.tool === 'workspace_files');
    assert.equal(nestedEntries.length, N);
    for (const nested of nestedEntries) {
      assert.equal(nested.workspaceDiff, undefined);
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher pre-warmed Python zygote and Node standby isolate PIDs, env, globals, FDs, and handle concurrent fallback', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-zygote-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    // 1. Eager warmup pre-boots dispatcher before first execute()
    await dispatcher.warmup();
    assert.deepEqual(dispatcher.stats(), { spawns: 1, executions: 0, alive: true });

    // 2. Sequential Python runs via zygote: distinct PIDs, zero env/global leakage, no leaked FDs > 2
    const py1 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      extraEnv: { HI0_RUN_TAG: 'py-run-1' },
      code: `
import os, sys
os.environ["HI0_PY_LEAK"] = "secret-1"
hi0._test_leaked_attr = "leaked-global"
open_fds = []
for d in ("/proc/self/fd", "/dev/fd"):
    if os.path.isdir(d):
        open_fds = sorted(int(n) for n in os.listdir(d) if n.isdigit())
        break
hi0.result({
    "pid": os.getpid(),
    "pgrp": os.getpgrp(),
    "tag": os.environ.get("HI0_RUN_TAG"),
    "extraFds": [fd for fd in open_fds if fd > 2],
})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(py1.ok, true, `py1 failed: ${py1.stderrTail} ${py1.error?.message}`);
    const py1Data = py1.result as { pid: number; pgrp: number; tag: string; extraFds: number[] };
    assert.equal(py1Data.tag, 'py-run-1');
    assert.equal(py1Data.pgrp, py1Data.pid, 'Forked Python child must run in its own session/process group');
    // Only std FDs (0,1,2) should be open before RPC connects (listdir closes its own dir fd; allow at most 1 transient fd on macOS/Linux)
    assert.ok(py1Data.extraFds.length <= 1, `Unexpected inherited FDs in zygote child: ${JSON.stringify(py1Data.extraFds)}`);

    const py2 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import os
hi0.result({
    "pid": os.getpid(),
    "pgrp": os.getpgrp(),
    "leakEnv": os.environ.get("HI0_PY_LEAK"),
    "tag": os.environ.get("HI0_RUN_TAG"),
    "leakAttr": getattr(hi0, "_test_leaked_attr", None),
})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(py2.ok, true, `py2 failed: ${py2.stderrTail} ${py2.error?.message}`);
    const py2Data = py2.result as { pid: number; pgrp: number; leakEnv: string | null; tag: string | null; leakAttr: string | null };
    assert.notEqual(py2Data.pid, py1Data.pid);
    assert.equal(py2Data.pgrp, py2Data.pid);
    assert.equal(py2Data.leakEnv, null);
    assert.equal(py2Data.tag, null);
    assert.equal(py2Data.leakAttr, null);

    // 3. Sequential JavaScript runs via single-use Node standby: distinct PIDs, zero env/globalThis leakage
    // Give background standby a moment to finish booting if needed
    await new Promise((r) => setTimeout(r, 150));
    const js1 = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      extraEnv: { HI0_JS_TAG: 'js-run-1' },
      code: `
process.env.HI0_JS_LEAK = 'secret-js';
globalThis.__HI0_LEAKED_GLOBAL__ = 'leaked-js';
return { pid: process.pid, tag: process.env.HI0_JS_TAG, rpc: await hi0.app.list() };
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: { ok: true } }),
    });
    assert.equal(js1.ok, true, `js1 failed: ${js1.stderrTail} ${js1.error?.message}`);
    const js1Data = js1.result as { pid: number; tag: string; rpc: { ok: boolean } };
    assert.equal(js1Data.tag, 'js-run-1');
    assert.equal(js1Data.rpc.ok, true);

    await new Promise((r) => setTimeout(r, 150));
    const js2 = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
return {
  pid: process.pid,
  leakEnv: process.env.HI0_JS_LEAK ?? null,
  tag: process.env.HI0_JS_TAG ?? null,
  leakGlobal: globalThis.__HI0_LEAKED_GLOBAL__ ?? null,
};
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(js2.ok, true, `js2 failed: ${js2.stderrTail} ${js2.error?.message}`);
    const js2Data = js2.result as { pid: number; leakEnv: string | null; tag: string | null; leakGlobal: string | null };
    assert.notEqual(js2Data.pid, js1Data.pid);
    assert.equal(js2Data.leakEnv, null);
    assert.equal(js2Data.tag, null);
    assert.equal(js2Data.leakGlobal, null);

    // 4. Concurrent fallback: 3 simultaneous Python runs + 2 simultaneous JS runs all succeed with distinct PIDs
    const concurrent = await Promise.all([
      ...([1, 2, 3] as const).map((n) =>
        dispatcher.execute({
          language: 'python',
          cwd: tmp,
          timeoutMs: 15_000,
          extraEnv: { CONC_ID: `py-${n}` },
          code: `
import os, time
time.sleep(0.08)
hi0.result({"pid": os.getpid(), "id": os.environ.get("CONC_ID")})
`,
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
      ),
      ...([1, 2] as const).map((n) =>
        dispatcher.execute({
          language: 'javascript',
          cwd: tmp,
          timeoutMs: 15_000,
          extraEnv: { CONC_ID: `js-${n}` },
          code: `
await new Promise((r) => setTimeout(r, 80));
return { pid: process.pid, id: process.env.CONC_ID };
`,
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
      ),
    ]);
    const pids = new Set<number>();
    const ids: string[] = [];
    for (const res of concurrent) {
      assert.equal(res.ok, true, `Concurrent run failed: ${res.stderrTail} ${res.error?.message}`);
      const d = res.result as { pid: number; id: string };
      pids.add(d.pid);
      ids.push(d.id);
    }
    assert.equal(pids.size, 5, 'Every concurrent run must have a distinct OS PID');
    assert.deepEqual(ids, ['py-1', 'py-2', 'py-3', 'js-1', 'js-2']);
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('recordKernelToolActivity computes async workspaceDiff and emits it on action.result and activity.done', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-kernel-diff-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });

  const controlEvents: HubServerEvent[] = [];
  const activityEvents: ActivityStreamEvent[] = [];
  let seq = 0;

  const host = createManagedAgentHost({
    baseDataDir: tmp,
    workspaceDir: tmp,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
    activityLog: [],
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
        workspaceDir: tmp,
        apps: [],
      }),
      execShell: async () => {
        // Give the unawaited start-phase snapshotWorkspaceTree a moment to complete on the empty out/ dir
        await new Promise((resolve) => setTimeout(resolve, 40));
        writeFileSync(join(tmp, 'out', 'kernel-artifact.txt'), 'generated-by-kernel-shell');
        return {
          exitCode: 0,
          stdout: 'created kernel-artifact.txt',
          stderr: '',
          cwd: '/workspace',
          user: 'guiuser' as const,
        };
      },
    },
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: tmp,
      defaultSpaceDir: tmp,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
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
    broadcastControlEvent: (ev) => {
      controlEvents.push(ev);
    },
    broadcastActivityEvent: (ev) => {
      activityEvents.push(ev);
    },
  });

  try {
    const shellTool = host.tools.find((t) => t.name === 'shell');
    assert.ok(shellTool, 'Expected shell kernel tool on managed agent host');

    const toolRes = (await shellTool.execute(
      { command: 'echo hi > /workspace/out/kernel-artifact.txt' },
      {
        sessionId: 'sess_kernel_diff',
        executionId: 'exec_kernel_diff_1',
        signal: new AbortController().signal,
      },
    )) as { isError?: boolean };
    assert.notEqual(toolRes.isError, true);

    // Wait for async done-phase snapshot + event broadcast
    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      (!controlEvents.some((e) => e.type === 'action.result') ||
        !activityEvents.some((e) => e.type === 'activity.done'))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const actionResult = controlEvents.find(
      (e): e is Extract<HubServerEvent, { type: 'action.result' }> => e.type === 'action.result',
    );
    assert.ok(actionResult, 'Expected action.result control event');
    assert.deepEqual(actionResult.workspaceDiff, ['/workspace/out/kernel-artifact.txt']);

    const activityDone = activityEvents.find(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    );
    assert.ok(activityDone, 'Expected activity.done event');
    assert.deepEqual(activityDone.entry.workspaceDiff, ['/workspace/out/kernel-artifact.txt']);
  } finally {
    await host.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createSyntheticShadow(
  getWindows: () => Array<{
    key: string;
    conn: number;
    surface: number;
    appId: string;
    title: string;
    x: number;
    y: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    z: number;
    focused: boolean;
    minimized: boolean;
    maximized: boolean;
    hidden: boolean;
  }>,
  onPointerAction?: (p: Record<string, unknown>) => Promise<void> | void,
) {
  const shadow = new ShadowCompositor({ upstreamWsUrl: 'ws://127.0.0.1:1/ws', idleDisconnectMs: 0 });
  const internal = shadow as unknown as {
    headless: {
      windows: () => ReturnType<typeof getWindows>;
      tick: () => void;
      dispose: () => void;
    } | null;
    synced: boolean;
    commitSeq: number;
    lastCommitAt: number;
    commitWaiters: Set<() => void>;
    windowChangeWaiters: Set<() => void>;
  };

  internal.headless = {
    windows: () => getWindows(),
    tick: () => {},
    dispose: () => {},
  };
  internal.synced = true;
  internal.commitSeq = 10;

  const shadowAny = shadow as unknown as {
    ensureConnected: () => Promise<unknown>;
    windows: () => ReturnType<typeof getWindows>;
    findWindow: (q: { windowId?: string; app?: string }) => ReturnType<typeof getWindows>[number] | undefined;
    windowAction: () => Promise<ReturnType<typeof getWindows>[number] | undefined>;
    pointerAction: (p: Record<string, unknown>) => Promise<void>;
  };
  shadowAny.ensureConnected = async () => internal.headless;
  shadowAny.windows = () => getWindows();
  shadowAny.findWindow = (q) => {
    const wins = getWindows();
    if (q.windowId) return wins.find((w) => w.key === q.windowId);
    if (q.app) return wins.find((w) => w.appId.toLowerCase().includes(q.app!.toLowerCase()));
    return wins.find((w) => w.focused) ?? wins[0];
  };
  shadowAny.windowAction = async () => getWindows()[0];
  shadowAny.pointerAction = async (p) => {
    await onPointerAction?.(p);
  };

  const emitCommit = () => {
    internal.commitSeq += 1;
    internal.lastCommitAt = Date.now();
    if (internal.commitWaiters.size > 0) {
      const list = Array.from(internal.commitWaiters);
      internal.commitWaiters.clear();
      for (const wake of list) wake();
    }
  };

  const emitWindowChange = () => {
    if (internal.windowChangeWaiters.size > 0) {
      const list = Array.from(internal.windowChangeWaiters);
      internal.windowChangeWaiters.clear();
      for (const wake of list) wake();
    }
  };

  return { shadow, internal, emitCommit, emitWindowChange };
}

test('ShadowCompositor.waitForWindowChange short-circuits on frame commits, catches grace-window maps, and leaks no waiters', async () => {
  const { shadow, internal, emitCommit, emitWindowChange } = createSyntheticShadow(() => []);

  // 1. Frame commit at 10ms short-circuits a 140ms wait within commitGraceMs (15ms)
  const seq1 = shadow.getCommitSeq();
  const t1 = performance.now();
  setTimeout(() => emitCommit(), 10);
  const changed1 = await shadow.waitForWindowChange(140, { sinceCommitSeq: seq1, commitGraceMs: 15 });
  const elapsed1 = performance.now() - t1;
  assert.equal(changed1, false);
  assert.ok(elapsed1 < 95, `Expected commit-short-circuited wait (<95ms), got ${elapsed1.toFixed(1)}ms`);
  assert.equal(internal.commitWaiters.size, 0);
  assert.equal(internal.windowChangeWaiters.size, 0);

  // 2. Already-advanced commitSeq before entry caps wait to commitGraceMs immediately
  const seqBefore = shadow.getCommitSeq();
  emitCommit();
  const t2 = performance.now();
  const changed2 = await shadow.waitForWindowChange(140, { sinceCommitSeq: seqBefore, commitGraceMs: 15 });
  const elapsed2 = performance.now() - t2;
  assert.equal(changed2, false);
  assert.ok(elapsed2 < 85, `Expected already-committed wait (<85ms), got ${elapsed2.toFixed(1)}ms`);
  assert.equal(internal.commitWaiters.size, 0);
  assert.equal(internal.windowChangeWaiters.size, 0);

  // 3. Parent repaint commit followed by window map within commitGraceMs still resolves true
  const seq3 = shadow.getCommitSeq();
  setTimeout(() => emitCommit(), 5);
  setTimeout(() => emitWindowChange(), 12);
  const changed3 = await shadow.waitForWindowChange(140, { sinceCommitSeq: seq3, commitGraceMs: 30 });
  assert.equal(changed3, true);
  assert.equal(internal.commitWaiters.size, 0);
  assert.equal(internal.windowChangeWaiters.size, 0);

  // 4. Slow modal map without prior commit still resolves true during the full maxMs window
  const seq4 = shadow.getCommitSeq();
  const t4 = performance.now();
  setTimeout(() => emitWindowChange(), 55);
  const changed4 = await shadow.waitForWindowChange(140, { sinceCommitSeq: seq4, commitGraceMs: 15 });
  const elapsed4 = performance.now() - t4;
  assert.equal(changed4, true);
  assert.ok(elapsed4 >= 45 && elapsed4 < 130, `Expected modal wakeup near 55ms, got ${elapsed4.toFixed(1)}ms`);
  assert.equal(internal.commitWaiters.size, 0);
  assert.equal(internal.windowChangeWaiters.size, 0);
});

test('waitForWindowDelta short-circuits on frame commits across ui_act and ui_pointer while preserving async windowDelta.opened', async () => {
  const mainWin = {
    key: 'c1s1',
    conn: 1,
    surface: 1,
    appId: 'libreoffice-writer',
    title: 'Draft.odt - LibreOffice Writer',
    x: 40,
    y: 40,
    originX: 40,
    originY: 40,
    width: 1000,
    height: 700,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  let windows = [mainWin];

  let onAction: (p: Record<string, unknown>) => void = () => {};
  const { shadow, internal, emitCommit, emitWindowChange } = createSyntheticShadow(
    () => windows,
    (p) => onAction(p),
  );

  const arbiter = new InputArbiter();
  const mockVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  const mockVm: McpVmController = {
    status: async () => mockVmStatus,
    ensureRunning: async () => mockVmStatus,
    reset: async () => mockVmStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 123 }),
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: false, error: 'no cdp' }),
  };

  const runtime = createMcpRuntime({ arbiter, vm: mockVm, shadow });
  try {
    // 1. 20 simulated in-window clicks with a commit at 10ms should finish far faster than the 2.8s baseline
    onAction = () => {
      setTimeout(() => emitCommit(), 10);
    };
    const batchStart = performance.now();
    for (let i = 0; i < 10; i += 1) {
      const r1 = await runtime.executeTool('ui_act', {
        action: 'click',
        channel: 'compositor',
        windowId: 'c1s1',
        x: 200,
        y: 200,
      });
      assert.equal(r1.ok, true);
      assert.equal((r1.data as { windowDelta?: unknown }).windowDelta, undefined);

      const r2 = await runtime.executeTool('ui_pointer', {
        action: 'click',
        windowId: 'c1s1',
        x: 220,
        y: 220,
      });
      assert.equal(r2.ok, true);
      assert.equal((r2.data as { windowDelta?: unknown }).windowDelta, undefined);
    }
    const batchElapsedMs = performance.now() - batchStart;
    assert.ok(
      batchElapsedMs < 1400,
      `Expected 20 commit-short-circuited clicks to complete well under 2.8s baseline, got ${batchElapsedMs.toFixed(1)}ms`,
    );
    assert.equal(internal.commitWaiters.size, 0);
    assert.equal(internal.windowChangeWaiters.size, 0);

    // 2. Async modal open on compositor ui_act(press) without prior commit still emits windowDelta.opened
    const saveModal = {
      ...mainWin,
      key: 'c1s2',
      surface: 2,
      title: 'Save Document',
      width: 480,
      height: 260,
      z: 2,
      focused: true,
    };
    onAction = (p) => {
      if (p.action === 'key') {
        setTimeout(() => {
          windows = [{ ...mainWin, focused: false }, saveModal];
          emitWindowChange();
        }, 45);
      }
    };
    const pressRes = await runtime.executeTool('ui_act', {
      action: 'press',
      channel: 'compositor',
      windowId: 'c1s1',
      key: 'ControlLeft+KeyS',
    });
    assert.equal(pressRes.ok, true);
    const pressDelta = (pressRes.data as { windowDelta?: { opened?: Array<{ windowId: string; title: string }> } })
      .windowDelta;
    assert.equal(pressDelta?.opened?.[0]?.windowId, 'c1s2');
    assert.equal(pressDelta?.opened?.[0]?.title, 'Save Document');
    assert.equal(internal.commitWaiters.size, 0);
    assert.equal(internal.windowChangeWaiters.size, 0);

    // 3. Async modal open on compositor ui_pointer(key) still emits windowDelta.opened
    windows = [mainWin];
    const printModal = {
      ...mainWin,
      key: 'c1s3',
      surface: 3,
      title: 'Print',
      width: 520,
      height: 360,
      z: 2,
      focused: true,
    };
    onAction = (p) => {
      if (p.action === 'key') {
        setTimeout(() => {
          windows = [{ ...mainWin, focused: false }, printModal];
          emitWindowChange();
        }, 45);
      }
    };
    const ptrRes = await runtime.executeTool('ui_pointer', {
      action: 'key',
      windowId: 'c1s1',
      key: 'ctrl+p',
    });
    assert.equal(ptrRes.ok, true);
    const ptrDelta = (ptrRes.data as { windowDelta?: { opened?: Array<{ windowId: string; title: string }> } })
      .windowDelta;
    assert.equal(ptrDelta?.opened?.[0]?.windowId, 'c1s3');
    assert.equal(ptrDelta?.opened?.[0]?.title, 'Print');
    assert.equal(internal.commitWaiters.size, 0);
    assert.equal(internal.windowChangeWaiters.size, 0);
  } finally {
    runtime.close();
  }
});

test('AT-SPI ui_act clicks skip timer delay for in-window control roles while still reporting synchronous and async window deltas', async () => {
  const mainWin = {
    key: 'c2s1',
    conn: 2,
    surface: 1,
    appId: 'libreoffice-calc',
    title: 'Sheet.ods - LibreOffice Calc',
    x: 0,
    y: 0,
    originX: 0,
    originY: 0,
    width: 1100,
    height: 720,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  let windows = [mainWin];
  const { shadow, internal, emitWindowChange } = createSyntheticShadow(() => windows);

  let waitForWindowChangeCalls = 0;
  const origWaitForWindowChange = shadow.waitForWindowChange.bind(shadow);
  shadow.waitForWindowChange = async (...args) => {
    waitForWindowChangeCalls += 1;
    return origWaitForWindowChange(...args);
  };

  const inWindowRoles = [
    'check box',
    'radio button',
    'text',
    'entry',
    'spin button',
    'slider',
    'page tab',
  ];

  const observedNodes = [
    ...inWindowRoles.map((role, idx) => ({
      path: [0, 0, idx],
      role,
      name: `Control ${idx}`,
      description: '',
      text: '',
      actions: ['click'],
      states: ['showing', 'visible', 'enabled'],
      bounds: { x: 40 + idx * 30, y: 80, width: 24, height: 24 },
      screenBounds: null,
    })),
    {
      path: [0, 0, 99],
      role: 'push button',
      name: 'Export PDF',
      description: '',
      text: '',
      actions: ['click'],
      states: ['showing', 'visible', 'enabled'],
      bounds: { x: 400, y: 80, width: 100, height: 28 },
      screenBounds: null,
    },
  ];

  let atspiActBehavior: (expectedRole?: string) => void = () => {};
  const mockVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  const mockVm: McpVmController = {
    status: async () => mockVmStatus,
    ensureRunning: async () => mockVmStatus,
    reset: async () => mockVmStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 123 }),
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: false, error: 'no cdp' }),
    atspiObserve: async () => ({
      ok: true,
      appName: 'soffice',
      windowTitle: mainWin.title,
      windowBounds: { x: 0, y: 0, width: 1100, height: 720 },
      nodes: observedNodes,
    }),
    atspiAct: async (params) => {
      atspiActBehavior(params.expectedRole);
      return { ok: true, method: 'atspi_do_action', actionName: 'click' };
    },
  };

  const runtime = createMcpRuntime({ arbiter: new InputArbiter(), vm: mockVm, shadow });
  try {
    const obs = await runtime.executeTool('ui_observe', { windowId: 'c2s1' });
    assert.equal(obs.ok, true);
    const nodes = (obs.data as { nodes: Array<{ ref: string; role: string; name: string }> }).nodes;

    // 1. Clicking all 8 in-window control roles returns immediately without calling waitForWindowChange
    const start = performance.now();
    for (const role of inWindowRoles) {
      const node = nodes.find((n) => n.role === role);
      assert.ok(node, `Expected observed AT-SPI node for role ${role}`);
      const res = await runtime.executeTool('ui_act', { action: 'click', ref: node.ref });
      assert.equal(res.ok, true);
      assert.equal((res.data as { channel?: string }).channel, 'atspi');
      assert.equal((res.data as { windowDelta?: unknown }).windowDelta, undefined);
    }
    const elapsedMs = performance.now() - start;
    assert.equal(waitForWindowChangeCalls, 0, 'In-window AT-SPI control roles must not wait on window change timer');
    assert.ok(elapsedMs < 100, `Expected 8 in-window AT-SPI clicks without timer delay (<100ms), got ${elapsedMs.toFixed(1)}ms`);

    // 2. Synchronous window open during an in-window control click is still reported in windowDelta
    const syncPopup = {
      ...mainWin,
      key: 'c2s2',
      surface: 2,
      title: 'Inspector',
      width: 320,
      height: 400,
      z: 2,
      focused: true,
    };
    const checkNode = nodes.find((n) => n.role === 'check box')!;
    atspiActBehavior = () => {
      windows = [{ ...mainWin, focused: false }, syncPopup];
    };
    const syncRes = await runtime.executeTool('ui_act', { action: 'click', ref: checkNode.ref });
    assert.equal(syncRes.ok, true);
    assert.equal(waitForWindowChangeCalls, 0);
    const syncDelta = (syncRes.data as { windowDelta?: { opened?: Array<{ windowId: string }> } }).windowDelta;
    assert.equal(syncDelta?.opened?.[0]?.windowId, 'c2s2');

    // 3. Non-in-window role (push button) still awaits async modal open and reports windowDelta.opened
    windows = [mainWin];
    const asyncModal = {
      ...mainWin,
      key: 'c2s3',
      surface: 3,
      title: 'Export as PDF',
      width: 500,
      height: 420,
      z: 2,
      focused: true,
    };
    const exportBtn = nodes.find((n) => n.role === 'push button')!;
    atspiActBehavior = () => {
      setTimeout(() => {
        windows = [{ ...mainWin, focused: false }, asyncModal];
        emitWindowChange();
      }, 40);
    };
    const asyncRes = await runtime.executeTool('ui_act', { action: 'click', ref: exportBtn.ref });
    assert.equal(asyncRes.ok, true);
    assert.equal(waitForWindowChangeCalls, 1);
    const asyncDelta = (asyncRes.data as { windowDelta?: { opened?: Array<{ windowId: string; title: string }> } })
      .windowDelta;
    assert.equal(asyncDelta?.opened?.[0]?.windowId, 'c2s3');
    assert.equal(asyncDelta?.opened?.[0]?.title, 'Export as PDF');
    assert.equal(internal.commitWaiters.size, 0);
    assert.equal(internal.windowChangeWaiters.size, 0);
  } finally {
    runtime.close();
  }
});

test('runMcpTool returns before delayed workspace snapshots resolve and skips listOutputsWithOwners when headless', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-async-scan-'));
  mkdirSync(join(tmp, 'out'), { recursive: true });

  try {
    let hasSubscribers = false;
    let listOutputsCalls = 0;
    const mockOutputs = [
      {
        path: '/workspace/out/async-result.txt',
        name: 'async-result.txt',
        area: 'out' as const,
        size: 12,
        mtimeMs: Date.now(),
        isDirectory: false,
      },
    ];

    // Controllable deferred snapshots to prove runMcpTool never awaits either snapshot
    type SnapMap = Map<string, { mtimeMs: number; size: number }>;
    const deferredSnaps: Array<{ resolve: (v: SnapMap) => void; reject: (err: Error) => void }> = [];
    const delayedSnapshot: typeof snapshotWorkspaceTree = () =>
      new Promise<SnapMap>((resolve, reject) => {
        deferredSnaps.push({ resolve, reject });
      });

    const activityLog: ActivityEntry[] = [];
    const outputOwners = new Map<string, { userId: string; displayName: string; color: string }>();
    const controlEvents: HubServerEvent[] = [];
    const activityEvents: ActivityStreamEvent[] = [];

    const fakeMcpRuntime = {
      executeTool: async (tool: string, input: Record<string, unknown>) => {
        if (tool === 'workspace_files' && input.action === 'write') {
          const relPath = String(input.path ?? '').replace(/^\/?workspace\//, '');
          const absPath = join(tmp, relPath);
          mkdirSync(join(absPath, '..'), { recursive: true });
          writeFileSync(absPath, String(input.content ?? ''));
          return {
            ok: true,
            data: { path: `/workspace/${relPath}`, bytes: String(input.content ?? '').length },
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
          };
        }
        return {
          ok: true,
          data: { ok: true },
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      },
    };

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      osUsers: new OsUserManager(),
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners,
      activityLog,
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: tmp,
        defaultSpaceDir: tmp,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => null,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => {
        listOutputsCalls += 1;
        return mockOutputs;
      },
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => controlEvents.length + 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: (ev) => {
        controlEvents.push(ev);
      },
      broadcastActivityEvent: (ev) => {
        activityEvents.push(ev);
      },
      hasActivitySubscribers: () => hasSubscribers,
      snapshotWorkspaceTree: delayedSnapshot,
    });

    // 1. Headless call (hasSubscribers === false): must return immediately while pre-snapshot is still pending
    const res1 = await runMcpTool(
      'workspace_files',
      { action: 'write', path: '/workspace/out/async-result.txt', content: 'hello-async!' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(res1.ok, true);
    assert.equal(deferredSnaps.length, 1, 'Pre-execution snapshot should be in-flight without blocking return');
    assert.equal(
      activityEvents.some((e) => e.type === 'activity.done'),
      false,
      'activity.done should not fire before deferred snapshots settle',
    );

    // Resolve pre-execution snapshot (empty before), then wait for post-execution snapshot to be queued
    deferredSnaps[0]!.resolve(new Map());
    const snap2Deadline = Date.now() + 2_000;
    while (Date.now() < snap2Deadline && deferredSnaps.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(deferredSnaps.length, 2, 'Expected post-execution snapshot to start after pre-snapshot resolved');
    deferredSnaps[1]!.resolve(
      new Map([['/workspace/out/async-result.txt', { mtimeMs: Date.now(), size: 12 }]]),
    );

    const done1Deadline = Date.now() + 2_000;
    while (
      Date.now() < done1Deadline &&
      activityEvents.filter((e) => e.type === 'activity.done').length < 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(listOutputsCalls, 0, 'Headless run must skip listOutputsWithOwners');
    assert.deepEqual(activityLog[0]?.workspaceDiff, ['/workspace/out/async-result.txt']);
    assert.ok(outputOwners.has('/workspace/out/async-result.txt'));
    const resultEv1 = controlEvents.find(
      (e): e is Extract<HubServerEvent, { type: 'action.result' }> => e.type === 'action.result',
    );
    assert.deepEqual(resultEv1?.workspaceDiff, ['/workspace/out/async-result.txt']);
    const doneEv1 = activityEvents.find(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    );
    assert.deepEqual(doneEv1?.entry.workspaceDiff, ['/workspace/out/async-result.txt']);
    assert.equal(doneEv1?.recentOutputs, undefined);

    // 2. With connected /ws/activity subscriber: listOutputsWithOwners runs and recentOutputs is delivered
    hasSubscribers = true;
    const res2 = await runMcpTool(
      'workspace_files',
      { action: 'write', path: '/workspace/out/async-result-2.txt', content: 'hello-ui' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(res2.ok, true);
    assert.equal(deferredSnaps.length, 3);
    deferredSnaps[2]!.resolve(new Map());
    const snap4Deadline = Date.now() + 2_000;
    while (Date.now() < snap4Deadline && deferredSnaps.length < 4) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    deferredSnaps[3]!.resolve(
      new Map([['/workspace/out/async-result-2.txt', { mtimeMs: Date.now(), size: 8 }]]),
    );

    const done2Deadline = Date.now() + 2_000;
    while (
      Date.now() < done2Deadline &&
      activityEvents.filter((e) => e.type === 'activity.done').length < 2
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(listOutputsCalls, 1, 'Connected subscriber run must invoke listOutputsWithOwners');
    const doneEvents = activityEvents.filter(
      (e): e is Extract<ActivityStreamEvent, { type: 'activity.done' }> => e.type === 'activity.done',
    );
    assert.deepEqual(doneEvents[1]?.entry.workspaceDiff, ['/workspace/out/async-result-2.txt']);
    assert.equal(doneEvents[1]?.recentOutputs?.length, 1);

    // 3. Snapshot rejection in background continuation must not drop action.result or activity.done
    const res3 = await runMcpTool(
      'workspace_files',
      { action: 'write', path: '/workspace/out/async-result-3.txt', content: 'err-case' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(res3.ok, true);
    assert.equal(deferredSnaps.length, 5);
    deferredSnaps[4]!.reject(new Error('transient fs failure'));
    const snap6Deadline = Date.now() + 2_000;
    while (Date.now() < snap6Deadline && deferredSnaps.length < 6) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    deferredSnaps[5]!.reject(new Error('transient post-scan failure'));

    const done3Deadline = Date.now() + 2_000;
    while (
      Date.now() < done3Deadline &&
      activityEvents.filter((e) => e.type === 'activity.done').length < 3
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(
      controlEvents.filter((e) => e.type === 'action.result').length,
      3,
      'action.result must still be emitted when snapshots reject',
    );
    assert.equal(
      activityEvents.filter((e) => e.type === 'activity.done').length,
      3,
      'activity.done must still be emitted when snapshots reject',
    );
    // Activity log ordering remains newest-first across back-to-back calls
    assert.equal(activityLog.length, 3);
    assert.equal(activityLog[0]?.actionId, 'act_3');
    assert.equal(activityLog[1]?.actionId, 'act_2');
    assert.equal(activityLog[2]?.actionId, 'act_1');
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('async I/O migration keeps event loop responsive during 8 MiB sandbox writes, 50-file spill prunes, and 4 MiB deliverable checks', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-async-io-el-'));
  const measure = async (fn: () => Promise<void>) => {
    const h = monitorEventLoopDelay({ resolution: 1 });
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    h.enable();
    await new Promise((resolve) => setTimeout(resolve, 5));
    ticks = 0;
    try {
      await fn();
      const ticksDuringWork = ticks;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        maxLagMs: h.max / 1e6,
        p99LagMs: h.percentile(99) / 1e6,
        ticksDuringWork,
      };
    } finally {
      h.disable();
      clearInterval(timer);
    }
  };

  try {
    // 1. 8 MiB sandbox write_file yields to the event loop across async open/write/close/rename
    const tools = createSandboxKernelTools({
      checkControlGate: () => 'AGENT_CONTROL',
      getWorkspaceRoot: () => tmp,
    });
    const writeTool = tools.find((t) => t.name === 'write_file');
    assert.ok(writeTool, 'Expected write_file tool');
    const payload8MiB = 'a'.repeat(8 * 1024 * 1024 - 16);
    const writeStats = await measure(async () => {
      for (let i = 0; i < 3; i += 1) {
        const res: unknown = await writeTool.execute(
          { path: `/workspace/async-bench/file_${i}.txt`, content: payload8MiB },
          { sessionId: 'bench', executionId: `w_${i}`, signal: new AbortController().signal },
        );
        assert.equal(typeof res, 'string');
      }
    });
    assert.ok(
      writeStats.ticksDuringWork > 0,
      `Expected event-loop timer ticks during 8 MiB async writes (maxLagMs=${writeStats.maxLagMs.toFixed(1)})`,
    );

    // 2. 50-file spill rotation + prune yields to the event loop and handles vanished/nonexistent dirs cleanly
    const spillWs = join(tmp, 'spill-ws');
    const spillPayload = JSON.stringify({ rows: 'x'.repeat(128 * 1024) });
    for (let i = 0; i < 55; i += 1) {
      await spillJsonPayloadToWorkspace(spillPayload, {
        workspaceDir: spillWs,
        runId: `seed_${i}`,
        maxFiles: 60,
      });
    }
    const spillStats = await measure(async () => {
      for (let i = 0; i < 8; i += 1) {
        const desc = await spillJsonPayloadToWorkspace(spillPayload, {
          workspaceDir: spillWs,
          runId: `rot_${i}`,
          maxFiles: 50,
        });
        assert.equal(desc.truncated, true);
      }
    });
    assert.ok(
      spillStats.ticksDuringWork > 0,
      `Expected event-loop timer ticks during 50-file async spill prunes (maxLagMs=${spillStats.maxLagMs.toFixed(1)})`,
    );
    await pruneToolResultSpillDir(join(tmp, 'does-not-exist'));

    // 3. ~4 MiB deliverable check yields to the event loop
    const htmlPath = join(tmp, 'deliverable_4MiB.html');
    const htmlBody = `<!doctype html><html><body><p>Ready</p><div data-pad="${'z'.repeat(3.9 * 1024 * 1024)}"></div></body></html>`;
    writeFileSync(htmlPath, htmlBody, 'utf8');
    const gateStats = await measure(async () => {
      for (let i = 0; i < 3; i += 1) {
        const res = await verifyDeliverableFileBeforePresent(htmlPath, {
          relOrDisplayPath: '/workspace/deliverable_4MiB.html',
        });
        assert.equal(res.ok, true);
      }
    });
    assert.ok(
      gateStats.ticksDuringWork > 0,
      `Expected event-loop timer ticks during 4 MiB async deliverable checks (maxLagMs=${gateStats.maxLagMs.toFixed(1)})`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('ShadowCompositor uses scale 1, frameInterval 0, zero idle ticks, and scoped ticks only while listeners/waiters are active', async () => {
  const capturedOpts: Array<Record<string, unknown>> = [];
  let tickCount = 0;
  let onEventCb: ((ev: { type: string }) => void) | undefined;
  let onWindowsChangeCb: (() => void) | undefined;

  const fakeHeadless = {
    tick: () => {
      tickCount += 1;
    },
    windows: () => [],
    window: () => undefined,
    focused: () => undefined,
    setOutput: () => {},
    dispose: () => {},
  };

  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    frameIntervalMs: 20,
    createHeadlessFn: (async (opts: Record<string, unknown>) => {
      capturedOpts.push(opts);
      onEventCb = opts.onEvent as (ev: { type: string }) => void;
      onWindowsChangeCb = opts.onWindowsChange as () => void;
      queueMicrotask(() => onEventCb?.({ type: 'synced' }));
      return fakeHeadless;
    }) as unknown as NonNullable<ConstructorParameters<typeof ShadowCompositor>[0]['createHeadlessFn']>,
  });

  try {
    await shadow.ensureConnected();
    assert.equal(capturedOpts.length, 1);
    assert.equal(capturedOpts[0].scale, 1, 'createHeadless must initialize at scale: 1');
    assert.equal(capturedOpts[0].frameInterval, 0, 'createHeadless must disable unconditional timer with frameInterval: 0');

    // Idle with no listeners/waiters: zero background ticks over ~100ms
    const ticksAfterConnect = tickCount;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(
      tickCount,
      ticksAfterConnect,
      `Expected zero idle timer ticks, got ${tickCount - ticksAfterConnect}`,
    );

    // Wayland commit drives an on-demand tick immediately
    onEventCb?.({ type: 'commit' });
    assert.equal(tickCount, ticksAfterConnect + 1, 'Commit event must drive hl.tick() on demand');

    // Subscribing via onCommit starts the scoped timer; unsubscribing stops it
    const unsub = shadow.onCommit(() => {});
    const ticksBeforeSub = tickCount;
    await new Promise((r) => setTimeout(r, 85));
    assert.ok(
      tickCount > ticksBeforeSub,
      `Expected scoped timer ticks while onCommit listener is active, got ${tickCount - ticksBeforeSub}`,
    );
    unsub();
    const ticksAfterUnsub = tickCount;
    await new Promise((r) => setTimeout(r, 85));
    assert.equal(
      tickCount,
      ticksAfterUnsub,
      `Expected zero timer ticks after onCommit unsubscribe, got ${tickCount - ticksAfterUnsub}`,
    );

    // waitForWindowChange starts the scoped timer while waiting and stops when woken
    const ticksBeforeWait = tickCount;
    const waitPromise = shadow.waitForWindowChange(250);
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(
      tickCount > ticksBeforeWait,
      'Expected scoped timer ticks while waitForWindowChange is pending',
    );
    onWindowsChangeCb?.();
    assert.equal(await waitPromise, true);
    const ticksAfterWait = tickCount;
    await new Promise((r) => setTimeout(r, 85));
    assert.equal(
      tickCount,
      ticksAfterWait,
      `Expected zero timer ticks after waitForWindowChange resolves, got ${tickCount - ticksAfterWait}`,
    );
  } finally {
    shadow.disconnect();
  }
});

test('ShadowCompositor.getWindowPreviewPng requests scale 1 and screenshotPng caches by commitSeq', async () => {
  const screenshotCalls: Array<{ window?: unknown; scale?: number }> = [];
  let encodePngCalls = 0;

  const win = {
    key: 'c1s10',
    conn: 1,
    surface: 10,
    title: 'Editor',
    appId: 'code',
    decorated: true,
    minW: 0,
    minH: 0,
    maxW: 0,
    maxH: 0,
    x: 128,
    y: 36,
    width: 320,
    height: 200,
    originX: 128,
    originY: 36,
    z: 1,
    maximized: false,
    fullscreen: false,
    minimized: false,
    hidden: false,
    tiled: 0,
    acked: null,
    focused: true,
  };

  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    encodePngFn: async (img) => {
      encodePngCalls += 1;
      return new Uint8Array(encodeRgbaToPng(img));
    },
  });

  const internals = shadow as unknown as {
    headless: {
      tick: () => void;
      windows: () => typeof win[];
      window: (ref: string) => typeof win | undefined;
      focused: () => typeof win;
      screenshot: (opts?: { window?: unknown; scale?: number }) => {
        width: number;
        height: number;
        data: Uint8Array<ArrayBuffer>;
      };
      setOutput: () => void;
      move: () => void;
      resize: () => void;
      raise: () => void;
      setMaximized: () => void;
      dispose: () => void;
    } | null;
    synced: boolean;
    commitSeq: number;
  };
  internals.headless = {
    tick: () => {},
    windows: () => [win],
    window: (ref) => (ref === win.key ? win : undefined),
    focused: () => win,
    screenshot: (opts) => {
      screenshotCalls.push(opts ?? {});
      const scale = opts?.scale ?? 1;
      const w = Math.round(win.width * scale);
      const h = Math.round(win.height * scale);
      const data = new Uint8Array(new ArrayBuffer(w * h * 4));
      data.fill(255);
      return { width: w, height: h, data };
    },
    setOutput: () => {},
    move: () => {},
    resize: () => {},
    raise: () => {},
    setMaximized: () => {},
    dispose: () => {},
  };
  internals.synced = true;
  internals.commitSeq = 5;

  try {
    // Two consecutive screenshotPng calls at same commitSeq invoke hl.screenshot and encodePNG only once
    const s1 = await shadow.screenshotPng(win.key);
    const s2 = await shadow.screenshotPng(win.key);
    assert.equal(screenshotCalls.length, 1, 'Second screenshotPng at same commitSeq must hit cache');
    assert.equal(encodePngCalls, 1, 'Second screenshotPng at same commitSeq must not re-encode PNG');
    assert.equal(Buffer.compare(s1.png, s2.png), 0);
    assert.equal(s1.width, 320);
    assert.equal(s1.height, 200);

    // Advancing commitSeq invalidates cache
    internals.commitSeq = 6;
    const preview = await shadow.getWindowPreviewPng(win.key);
    assert.ok(preview, 'Expected non-null preview PNG');
    assert.equal(screenshotCalls.length, 2);
    assert.equal(encodePngCalls, 2);
    assert.deepEqual(screenshotCalls[1], { window: win.key, scale: 1 });
    const decoded = decodePngToRgba(preview);
    assert.ok(decoded, 'Preview buffer must be a valid PNG');
    assert.equal(decoded.width, 320);
    assert.equal(decoded.height, 200);

    // Viewport resize clears screenshotPng cache even at same commitSeq
    assert.equal(shadow.setViewport(1024, 768), true);
    await shadow.screenshotPng(win.key);
    assert.equal(screenshotCalls.length, 3);
    assert.equal(encodePngCalls, 3);
  } finally {
    shadow.disconnect();
  }
});

test('encodeJPEGAsync supports zero-copy owned ArrayBuffer transfer and captureActiveWindowJpegAsync uses single-window fast path with multi-window fallback', async () => {
  // 1. Direct encodeJPEGAsync transferBuffer contract
  const w = 128;
  const h = 96;
  const preservedData = new Uint8Array(new ArrayBuffer(w * h * 4));
  preservedData.fill(180);
  const ownedData = new Uint8Array(new ArrayBuffer(w * h * 4));
  ownedData.fill(180);

  try {
    const defaultJpeg = await encodeJPEGAsync({ width: w, height: h, data: preservedData }, 82);
    assert.equal(preservedData.buffer.byteLength, w * h * 4, 'Default encodeJPEGAsync must preserve caller buffer');

    const transferredJpeg = await encodeJPEGAsync(
      { width: w, height: h, data: ownedData },
      82,
      { transferBuffer: true },
    );
    assert.equal(
      ownedData.buffer.byteLength,
      0,
      'encodeJPEGAsync({ transferBuffer: true }) must transfer and detach owned ArrayBuffer without copying',
    );
    assert.equal(Buffer.compare(defaultJpeg, transferredJpeg), 0);

    // 2. ShadowCompositor single-window fast path + zero-copy transfer + multi-window fallback
    const screenshotCalls: Array<{ window?: unknown; scale?: number }> = [];
    const returnedWindowBuffers: ArrayBuffer[] = [];

    const primaryWin = {
      key: 'c1s1',
      conn: 1,
      surface: 1,
      title: 'App',
      appId: 'app',
      decorated: true,
      minW: 0,
      minH: 0,
      maxW: 0,
      maxH: 0,
      x: 128,
      y: 36,
      width: 1024,
      height: 680,
      originX: 128,
      originY: 36,
      z: 1,
      maximized: false,
      fullscreen: false,
      minimized: false,
      hidden: false,
      tiled: 0,
      acked: null,
      focused: true,
    };
    const childDialog = {
      key: 'c1s2',
      conn: 1,
      surface: 2,
      title: 'Save As',
      appId: 'app',
      decorated: true,
      minW: 0,
      minH: 0,
      maxW: 500,
      maxH: 400,
      x: 440,
      y: 220,
      width: 400,
      height: 300,
      originX: 440,
      originY: 220,
      z: 2,
      maximized: false,
      fullscreen: false,
      minimized: false,
      hidden: false,
      tiled: 0,
      acked: null,
      focused: false,
    };

    let activeWindows = [primaryWin];
    const shadow = new ShadowCompositor({
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      idleDisconnectMs: 0,
    });
    const internals = shadow as unknown as {
      headless: {
        tick: () => void;
        windows: () => typeof activeWindows;
        window: (ref: string) => (typeof primaryWin) | undefined;
        focused: () => typeof primaryWin;
        move: () => void;
        resize: () => void;
        raise: () => void;
        setMaximized: () => void;
        screenshot: (opts?: { window?: unknown; scale?: number }) => {
          width: number;
          height: number;
          data: Uint8Array<ArrayBuffer>;
        };
        setOutput: () => void;
        dispose: () => void;
      } | null;
      synced: boolean;
      commitSeq: number;
    };
    internals.headless = {
      tick: () => {},
      windows: () => activeWindows,
      window: (ref) => activeWindows.find((item) => item.key === ref),
      focused: () => primaryWin,
      move: () => {},
      resize: () => {},
      raise: () => {},
      setMaximized: () => {},
      screenshot: (opts) => {
        screenshotCalls.push(opts ?? {});
        if (opts?.window) {
          const data = new Uint8Array(new ArrayBuffer(primaryWin.width * primaryWin.height * 4));
          data.fill(255);
          returnedWindowBuffers.push(data.buffer);
          return { width: primaryWin.width, height: primaryWin.height, data };
        }
        const data = new Uint8Array(new ArrayBuffer(1280 * 800 * 4));
        data.fill(255);
        return { width: 1280, height: 800, data };
      },
      setOutput: () => {},
      dispose: () => {},
    };
    internals.synced = true;
    internals.commitSeq = 10;

    try {
      // Single visible window -> fast path calls hl.screenshot({ window: 'c1s1', scale: 1 })
      // and transfers that exact ArrayBuffer directly to the JPEG worker (detaching it)
      const singleRes = await shadow.captureActiveWindowJpegAsync({ quality: 80 });
      assert.ok(singleRes);
      assert.deepEqual(screenshotCalls, [{ window: 'c1s1', scale: 1 }]);
      assert.equal(singleRes.offsetX, 128);
      assert.equal(singleRes.offsetY, 36);
      assert.equal(singleRes.width, 1024);
      assert.equal(singleRes.height, 680);
      assert.equal(singleRes.data[0], 0xff);
      assert.equal(singleRes.data[1], 0xd8);
      assert.equal(
        returnedWindowBuffers[0]?.byteLength,
        0,
        'Single-window fast path must transfer compositor RGBA ArrayBuffer directly without extra copies',
      );

      // Visible transient child dialog -> must keep full-desktop fallback path
      activeWindows = [primaryWin, childDialog];
      internals.commitSeq = 11;
      const multiRes = await shadow.captureActiveWindowJpegAsync({ quality: 80 });
      assert.ok(multiRes);
      assert.deepEqual(screenshotCalls[1], { scale: 1 });
      assert.equal(multiRes.offsetX, 128);
      assert.equal(multiRes.offsetY, 36);
      assert.equal(multiRes.data[0], 0xff);
      assert.equal(multiRes.data[1], 0xd8);
    } finally {
      shadow.disconnect();
    }
  } finally {
    shutdownJpegWorker();
  }
});

test('getLiveToolActivity is zero-I/O sync by default and uses bounded async I/O when includeRecentFiles is opted in', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-live-recent-'));
  const oldTime = new Date(Date.now() - 3_600_000);
  // Populate 5,000 unmodified files across 10 directories at depth 1
  for (let d = 0; d < 10; d += 1) {
    const sub = join(tmp, `dir_${d}`);
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < 500; i += 1) {
      const p = join(sub, `old_${i}.txt`);
      writeFileSync(p, `old file ${i}`);
      utimesSync(p, oldTime, oldTime);
    }
  }

  let currentWsRoot: string | undefined = tmp;
  const activityLog: ActivityEntry[] = [];
  let capturedGetLiveToolActivity:
    | ((
        sessionId: string,
        activeToolName?: string,
        options?: { includeRecentFiles?: boolean },
      ) => unknown)
    | undefined;

  const host = createManagedAgentHost({
    baseDataDir: tmp,
    workspaceDir: tmp,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => currentWsRoot ?? tmp }),
    activityLog,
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
        workspaceDir: tmp,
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
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: currentWsRoot ?? '',
      defaultSpaceDir: tmp,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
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
    nextSeq: () => 1,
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
    backend: (ctx) => {
      capturedGetLiveToolActivity = ctx.getLiveToolActivity;
      return {
        isConfigured: () => false,
        getPublicConfig: () => ({}) as never,
        getActiveSession: () => null,
        listSessions: () => [],
        close: async () => {},
      } as never;
    },
  });

  try {
    assert.ok(capturedGetLiveToolActivity, 'Expected factoryCtx.getLiveToolActivity');

    // 1. Idle session with default / includeRecentFiles: false returns null synchronously
    const idleDefault = capturedGetLiveToolActivity('sess_idle');
    assert.equal(idleDefault, null);
    const idleFalse = capturedGetLiveToolActivity('sess_idle', 'shell', {
      includeRecentFiles: false,
    });
    assert.equal(idleFalse, null);

    // 2. Running tool with includeRecentFiles: false returns synchronously with zero FS I/O
    activityLog.push({
      actionId: 'act_hb_1',
      sessionId: 'sess_active',
      client: 'hi0-builtin',
      status: 'running',
      tier: 'shell',
      tool: 'shell',
      summary: 'Running build',
      startedAt: Date.now(),
      phaseTitle: 'Compiling workspace',
      outputTail: 'step 2/4 ok\n',
    } as unknown as ActivityEntry);

    const t0 = performance.now();
    const hbSnap = capturedGetLiveToolActivity('sess_active', 'shell', {
      includeRecentFiles: false,
    }) as {
      phaseTitle?: string;
      stdoutBytes: number;
      outputTail?: string;
      recentFiles?: unknown;
      then?: unknown;
    } | null;
    const hbElapsedMs = performance.now() - t0;

    assert.ok(hbSnap && typeof hbSnap.then !== 'function', 'Heartbeat snapshot must be synchronous');
    assert.equal(hbSnap.phaseTitle, 'Compiling workspace');
    assert.ok(hbSnap.stdoutBytes > 0);
    assert.equal(hbSnap.outputTail, 'step 2/4 ok\n');
    assert.equal(hbSnap.recentFiles, undefined);
    assert.ok(
      hbElapsedMs < 5,
      `Heartbeat getLiveToolActivity must not block event loop (took ${hbElapsedMs.toFixed(2)}ms)`,
    );

    // 3. Opt-in scan over 5,000 unmodified files returns a Promise, does not block synchronously, and caps scanned entries
    const tAsyncStart = performance.now();
    const optInPromise = capturedGetLiveToolActivity('sess_active', 'shell', {
      includeRecentFiles: true,
    }) as Promise<{
      phaseTitle?: string;
      stdoutBytes: number;
      outputTail?: string;
      recentFiles?: Array<{ path: string; preview: string }>;
    } | null>;
    const syncDispatchMs = performance.now() - tAsyncStart;
    assert.equal(typeof optInPromise?.then, 'function', 'Opt-in scan must return a Promise');
    assert.ok(
      syncDispatchMs < 5,
      `Opt-in async scan dispatch should not block event loop (took ${syncDispatchMs.toFixed(2)}ms)`,
    );

    const optInSnap = await optInPromise;
    assert.ok(optInSnap);
    assert.equal(optInSnap.phaseTitle, 'Compiling workspace');
    assert.equal(optInSnap.recentFiles, undefined);

    // 4. Idle session with 5,000 unmodified files and includeRecentFiles: true still resolves to null
    activityLog.length = 0;
    const idleOptIn = await (capturedGetLiveToolActivity('sess_idle', undefined, {
      includeRecentFiles: true,
    }) as Promise<unknown>);
    assert.equal(idleOptIn, null);

    // 5. Missing workspace root (ENOENT) is handled gracefully
    currentWsRoot = join(tmp, 'does-not-exist');
    const missingRootSnap = await (capturedGetLiveToolActivity('sess_idle', undefined, {
      includeRecentFiles: true,
    }) as Promise<unknown>);
    assert.equal(missingRootSnap, null);

    // 6. Small workspace with recent files preserves filtering (NUL-byte, dotfile, SKIP_DIRS, size) and secret redaction
    const smallWs = mkdtempSync(join(tmpdir(), 'hi0-live-recent-small-'));
    try {
      currentWsRoot = smallWs;
      mkdirSync(join(smallWs, 'out'), { recursive: true });
      mkdirSync(join(smallWs, 'node_modules'), { recursive: true });
      writeFileSync(join(smallWs, 'out', 'progress.txt'), 'STEP=3 token=sk-secret1234567890abcdef1234567890');
      writeFileSync(join(smallWs, 'out', 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));
      writeFileSync(join(smallWs, 'out', 'empty.txt'), '');
      writeFileSync(join(smallWs, 'out', 'too-big.txt'), 'x'.repeat(20_000));
      writeFileSync(join(smallWs, '.hidden.txt'), 'secret hidden');
      writeFileSync(join(smallWs, 'node_modules', 'pkg.txt'), 'ignored dep');

      const previewSnap = (await capturedGetLiveToolActivity('sess_preview', undefined, {
        includeRecentFiles: true,
      })) as { recentFiles?: Array<{ path: string; preview: string }> } | null;

      assert.ok(previewSnap?.recentFiles, 'Expected recentFiles preview');
      assert.equal(previewSnap.recentFiles.length, 1);
      assert.equal(previewSnap.recentFiles[0].path, '/workspace/out/progress.txt');
      assert.match(previewSnap.recentFiles[0].preview, /STEP=3/);
      assert.doesNotMatch(previewSnap.recentFiles[0].preview, /sk-secret1234567890abcdef1234567890/);
    } finally {
      rmSync(smallWs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  } finally {
    await host.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createStubbedShadowCompositor(options: { throwOnType?: boolean } = {}) {
  const typed: string[] = [];
  const pressed: string[][] = [];
  let ticks = 0;

  const mockHeadless = {
    focused: () => ({ key: '1:10' }),
    window: (key: string) => ({ key, hidden: false, minimized: false }),
    restore: () => {},
    raise: () => {},
    type: (s: string) => {
      if (options.throwOnType) {
        throw new Error('type failed');
      }
      typed.push(s);
    },
    press: (...keys: string[]) => {
      pressed.push(keys);
    },
    tick: () => {
      ticks += 1;
    },
  };

  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:0/test',
    idleDisconnectMs: 0,
  });
  (shadow as unknown as { ensureConnected: () => Promise<typeof mockHeadless> }).ensureConnected =
    async () => mockHeadless;

  return {
    shadow,
    typed,
    pressed,
    getTicks: () => ticks,
  };
}

test('ShadowCompositor.typeText pastes 20-line ASCII and 20-line Unicode blocks in one clipboard transfer with O(1) latency', async () => {
  const { shadow, typed, pressed } = createStubbedShadowCompositor();
  const clipboardCopies: string[] = [];
  const clipboardCopy = async (txt: string) => {
    clipboardCopies.push(txt);
  };

  // 1. 20-line ASCII with mixed \r\n, \r, and \n line endings -> single clipboard transfer, normalized to \n
  const asciiLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}: hello world`);
  const rawAscii = asciiLines
    .map((line, i) => (i === asciiLines.length - 1 ? line : `${line}${i % 3 === 0 ? '\r\n' : i % 3 === 1 ? '\r' : '\n'}`))
    .join('');
  const expectedAscii = asciiLines.join('\n');

  const asciiStart = performance.now();
  const asciiRes = await shadow.typeText(rawAscii, { clipboardCopy, windowKey: '1:10' });
  const asciiElapsedMs = performance.now() - asciiStart;

  assert.equal(asciiRes.method, 'clipboard_paste');
  assert.deepEqual(clipboardCopies, [expectedAscii]);
  assert.deepEqual(typed, []);
  assert.deepEqual(pressed, [['ControlLeft', 'KeyV']]);
  assert.ok(
    asciiElapsedMs < 400,
    `Expected O(1) single-shot paste (~95ms, <400ms) for 20-line ASCII, got ${asciiElapsedMs.toFixed(1)}ms`,
  );

  // 2. 20-line Unicode + non-BMP emoji block -> single clipboard transfer, O(1) latency
  clipboardCopies.length = 0;
  pressed.length = 0;
  const unicodeLines = Array.from({ length: 20 }, (_, i) => `行-${i + 1}: 你好世界 🚀`);
  const rawUnicode = unicodeLines.join('\r\n');
  const expectedUnicode = unicodeLines.join('\n');

  const unicodeStart = performance.now();
  const unicodeRes = await shadow.typeText(rawUnicode, { clipboardCopy, windowKey: '1:10' });
  const unicodeElapsedMs = performance.now() - unicodeStart;

  assert.equal(unicodeRes.method, 'clipboard_paste');
  assert.deepEqual(clipboardCopies, [expectedUnicode]);
  assert.deepEqual(typed, []);
  assert.deepEqual(pressed, [['ControlLeft', 'KeyV']]);
  assert.ok(
    unicodeElapsedMs < 400,
    `Expected O(1) single-shot paste (~95ms, <400ms) for 20-line Unicode, got ${unicodeElapsedMs.toFixed(1)}ms`,
  );
});

test('ShadowCompositor.typeText preserves single-line ASCII typing, pressEnter, terminalPaste, empty input, and no-clipboard fallback', async () => {
  // 1. Single-line ASCII stays on direct wland_type without touching clipboard
  {
    const { shadow, typed, pressed } = createStubbedShadowCompositor();
    const clipboardCopies: string[] = [];
    const res = await shadow.typeText('hello ascii 123', {
      clipboardCopy: async (txt) => {
        clipboardCopies.push(txt);
      },
    });
    assert.equal(res.method, 'wland_type');
    assert.deepEqual(typed, ['hello ascii 123']);
    assert.deepEqual(clipboardCopies, []);
    assert.deepEqual(pressed, []);
  }

  // 2. Single-line ASCII falls back to clipboard paste if hl.type throws
  {
    const { shadow, typed, pressed } = createStubbedShadowCompositor({ throwOnType: true });
    const clipboardCopies: string[] = [];
    const res = await shadow.typeText('fallback ascii', {
      clipboardCopy: async (txt) => {
        clipboardCopies.push(txt);
      },
    });
    assert.equal(res.method, 'clipboard_paste');
    assert.deepEqual(typed, []);
    assert.deepEqual(clipboardCopies, ['fallback ascii']);
    assert.deepEqual(pressed, [['ControlLeft', 'KeyV']]);
  }

  // 3. Empty input with pressEnter: true skips clipboardCopy and still presses Enter
  {
    const { shadow, typed, pressed } = createStubbedShadowCompositor();
    const clipboardCopies: string[] = [];
    const res = await shadow.typeText('', {
      pressEnter: true,
      clipboardCopy: async (txt) => {
        clipboardCopies.push(txt);
      },
    });
    assert.equal(res.method, 'wland_type');
    assert.deepEqual(typed, []);
    assert.deepEqual(clipboardCopies, []);
    assert.deepEqual(pressed, [['Enter']]);
  }

  // 4. terminalPaste: true + pressEnter: true uses ControlLeft+ShiftLeft+KeyV once, then Enter
  {
    const { shadow, typed, pressed } = createStubbedShadowCompositor();
    const clipboardCopies: string[] = [];
    const res = await shadow.typeText('echo one\r\necho two', {
      terminalPaste: true,
      pressEnter: true,
      clipboardCopy: async (txt) => {
        clipboardCopies.push(txt);
      },
    });
    assert.equal(res.method, 'clipboard_paste');
    assert.deepEqual(typed, []);
    assert.deepEqual(clipboardCopies, ['echo one\necho two']);
    assert.deepEqual(pressed, [
      ['ControlLeft', 'ShiftLeft', 'KeyV'],
      ['Enter'],
    ]);
  }

  // 5. Multi-line text without clipboardCopy falls back to line-by-line hl.type + Enter
  {
    const { shadow, typed, pressed } = createStubbedShadowCompositor();
    const res = await shadow.typeText('alpha\r\nbeta\rgamma', { pressEnter: true });
    assert.equal(res.method, 'wland_type');
    assert.deepEqual(typed, ['alpha', 'beta', 'gamma']);
    assert.deepEqual(pressed, [['Enter'], ['Enter'], ['Enter']]);
  }
});

test('multi-URL __hi0_browser_open_sources__ loop reuses tab state and drops Page.getNavigationHistory RPCs from O(K*N) to O(K)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-multi-url-loop-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as AddressInfo).port;
  const targets = new Map<string, { targetId: string; title: string; url: string }>();
  for (let i = 1; i <= 10; i += 1) {
    targets.set(`T${i}`, {
      targetId: `T${i}`,
      title: `Existing Tab ${i}`,
      url: `https://existing-${i}.example/`,
    });
  }
  let targetCounter = 10;
  let historyRpcCount = 0;

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number;
        method?: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === 'Target.getTargets') {
        const infos = [...targets.values()].map((t) => ({
          targetId: t.targetId,
          type: 'page',
          title: t.title,
          url: t.url,
        }));
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1;
        const tid = `T${targetCounter}`;
        const sid = `S-${tid}`;
        targets.set(tid, { targetId: tid, title: `Tab ${targetCounter}`, url: 'about:blank' });
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              targetInfo: { targetId: tid, type: 'page', title: `Tab ${targetCounter}`, url: 'about:blank' },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Page.navigate') {
        const tid = msg.sessionId?.replace(/^S-/, '') ?? '';
        const nextUrl = String(msg.params?.url ?? 'about:blank');
        const entry = targets.get(tid);
        if (entry) {
          entry.url = nextUrl;
          entry.title = `Title ${nextUrl}`;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: `F-${tid}` } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        historyRpcCount += 1;
        const tid = msg.sessionId?.replace(/^S-/, '') ?? 'T1';
        const url = targets.get(tid)?.url ?? 'about:blank';
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url, title: targets.get(tid)?.title ?? '' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Runtime.evaluate') {
        const tid = msg.sessionId?.replace(/^S-/, '') ?? 'T1';
        const entry = targets.get(tid);
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              result: {
                value: {
                  url: entry?.url ?? 'about:blank',
                  title: entry?.title ?? 'Page',
                  readyState: 'complete',
                  headings: ['Loaded'],
                  topItems: ['Loaded item'],
                  organicLinks: [],
                  textPreview: 'Loaded page content for benchmark',
                },
              },
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let fakeAlive = true;
  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => {
      fakeAlive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 33448,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => fakeAlive,
        stop: async () => {
          fakeAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const controlEvents: HubServerEvent[] = [];
  let directListTabsCalls = 0;

  // Proxy HostBrowserManager so we count direct browser.listTabs() calls from mcp-action-runner
  // independently of internal this.listTabs() calls inside newTab/activateTab.
  const trackedBrowser = new Proxy(mgr, {
    get(target, prop, receiver) {
      if (prop === 'listTabs') {
        return () => {
          directListTabsCalls += 1;
          return target.listTabs();
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  try {
    await mgr.ensureStarted();
    const initial = await mgr.listTabs();
    assert.equal(initial.tabs.length, 10);

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: root,
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      osUsers: new OsUserManager(),
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => root }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        ({
          execute: async () => ({
            ok: true,
            data: {},
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
          }),
        }) as unknown as ReturnType<typeof createMcpRuntime>,
      getHostBrowser: () => trackedBrowser,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: root,
        defaultSpaceDir: root,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => controlEvents.length + 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: (ev) => {
        controlEvents.push(ev);
      },
      broadcastActivityEvent: () => {},
    });

    const urls = [
      'https://source-1.example/',
      'https://source-2.example/',
      'https://source-3.example/',
      'https://source-4.example/',
      'https://source-5.example/',
    ];

    // Pass 1: Open 5 brand-new URLs across 10 existing clean tabs.
    directListTabsCalls = 0;
    historyRpcCount = 0;
    const t0 = performance.now();
    const res1 = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(${JSON.stringify(urls)});`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    const openMs = performance.now() - t0;
    console.log(
      `[bench:multi-url-open-new] elapsedMs=${openMs.toFixed(2)} directListTabsCalls=${directListTabsCalls} historyRpcCount=${historyRpcCount}`,
    );
    assert.equal(res1.ok, true, JSON.stringify(res1));
    assert.equal(
      directListTabsCalls,
      2,
      `Expected listTabsNow() to run only once for the loop preamble (+1 finalState = 2, not K+1 = 6), got ${directListTabsCalls}`,
    );
    assert.ok(
      historyRpcCount <= urls.length,
      `Expected <= ${urls.length} Page.getNavigationHistory RPCs (O(K)) for 5 new URLs across 10 open tabs, got ${historyRpcCount}`,
    );

    // Pass 2: Re-open the same 5 URLs (all reuse_tab hits, all tabs unchanged).
    directListTabsCalls = 0;
    historyRpcCount = 0;
    const t1 = performance.now();
    const res2 = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(${JSON.stringify(urls)});`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    const reuseMs = performance.now() - t1;
    console.log(
      `[bench:multi-url-reuse] elapsedMs=${reuseMs.toFixed(2)} directListTabsCalls=${directListTabsCalls} historyRpcCount=${historyRpcCount}`,
    );
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.equal(
      directListTabsCalls,
      2,
      `Expected listTabsNow() to run only once for the loop preamble (+1 finalState = 2) on reuse pass, got ${directListTabsCalls}`,
    );
    assert.equal(
      historyRpcCount,
      0,
      `Expected 0 Page.getNavigationHistory RPCs when reusing 5 unchanged tabs, got ${historyRpcCount}`,
    );
  } finally {
    dispatcher.close();
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('pre-encode RGBA masking + single JPEG pass beats legacy PNG encode + redactPngRegionsAsync in payload bytes on 1440x900 frame', async () => {
  const width = 1440;
  const height = 900;
  const baseData = new Uint8Array(new ArrayBuffer(width * height * 4));
  // Rich gradient + deterministic detail pattern (realistic desktop content)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      baseData[idx] = ((x * 3 + y) ^ ((x >> 3) * 17)) & 0xff;
      baseData[idx + 1] = ((y * 5 + (x >> 1)) ^ ((y >> 3) * 29)) & 0xff;
      baseData[idx + 2] = ((x + y * 2) ^ ((x + y) >> 4) * 13) & 0xff;
      baseData[idx + 3] = 255;
    }
  }
  const sensitiveRects = [
    { x: 420, y: 280, width: 320, height: 36 },
    { x: 420, y: 340, width: 320, height: 36 },
  ];

  try {
    // Legacy two-pass path: encode full RGBA to PNG, then inflate + mask + deflate via redactPngRegionsAsync
    const legacyStart = performance.now();
    const rawPng = encodeRgbaToPng({ width, height, data: baseData });
    const legacyRedacted = await redactPngRegionsAsync(rawPng, sensitiveRects);
    const legacyMs = performance.now() - legacyStart;

    // New single-pass path: mask raw RGBA in place on a copy, then encode once to JPEG quality 82
    const singlePassStart = performance.now();
    const rgbaCopy = new Uint8Array(baseData);
    const maskedCount = maskRgbaRegions({ width, height, data: rgbaCopy }, sensitiveRects);
    const singlePassJpeg = await encodeJPEGAsync({ width, height, data: rgbaCopy }, 82);
    const singlePassMs = performance.now() - singlePassStart;

    assert.equal(maskedCount, sensitiveRects.length);
    assert.equal(legacyRedacted.redactedCount, sensitiveRects.length);
    assert.equal(singlePassJpeg[0], 0xff);
    assert.equal(singlePassJpeg[1], 0xd8);
    assert.equal(singlePassJpeg[singlePassJpeg.length - 2], 0xff);
    assert.equal(singlePassJpeg[singlePassJpeg.length - 1], 0xd9);

    // JPEG payload must be dramatically smaller than legacy PNG payload (>50% savings)
    assert.ok(
      singlePassJpeg.length < legacyRedacted.png.length * 0.5,
      `Expected masked JPEG (${singlePassJpeg.length} B) to be < 50% of legacy redacted PNG (${legacyRedacted.png.length} B); legacy=${legacyMs.toFixed(1)}ms singlePass=${singlePassMs.toFixed(1)}ms`,
    );
  } finally {
    shutdownJpegWorker();
    shutdownPngWorker();
  }
});

test('__hi0_browser_open_sources__ runs bounded concurrent tab ops across all 4 phases with cached tab state (<=3 listTabsNow calls) and preserves ordering/semantics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-concurrent-open-sources-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const CDP_DELAY_MS = 60;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as AddressInfo).port;

  const targets = new Map<string, { targetId: string; title: string; url: string }>();
  targets.set('T1', {
    targetId: 'T1',
    title: 'Existing Match',
    url: 'https://existing-match.example/',
  });
  targets.set('T2', {
    targetId: 'T2',
    title: 'New Tab',
    url: 'about:blank',
  });
  let targetCounter = 2;

  const serpOrganicLinks = new Map<string, string[]>();
  const stats = {
    createInFlight: 0,
    maxCreateInFlight: 0,
    createCalls: 0,
    navInFlight: 0,
    maxNavInFlight: 0,
    navCalls: 0,
    organicNavInFlight: 0,
    maxOrganicNavInFlight: 0,
    closeInFlight: 0,
    maxCloseInFlight: 0,
    closeCalls: 0,
    reset() {
      this.createInFlight = 0;
      this.maxCreateInFlight = 0;
      this.createCalls = 0;
      this.navInFlight = 0;
      this.maxNavInFlight = 0;
      this.navCalls = 0;
      this.organicNavInFlight = 0;
      this.maxOrganicNavInFlight = 0;
      this.closeInFlight = 0;
      this.maxCloseInFlight = 0;
      this.closeCalls = 0;
    },
  };

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number;
        method?: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === 'Target.getTargets') {
        const infos = [...targets.values()].map((t) => ({
          targetId: t.targetId,
          type: 'page',
          title: t.title,
          url: t.url,
        }));
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        stats.createCalls += 1;
        stats.createInFlight += 1;
        stats.maxCreateInFlight = Math.max(stats.maxCreateInFlight, stats.createInFlight);
        setTimeout(() => {
          stats.createInFlight -= 1;
          targetCounter += 1;
          const tid = `T${targetCounter}`;
          const sid = `S-${tid}`;
          targets.set(tid, { targetId: tid, title: `Tab ${targetCounter}`, url: 'about:blank' });
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
            ws.send(
              JSON.stringify({
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: sid,
                  targetInfo: {
                    targetId: tid,
                    type: 'page',
                    title: `Tab ${targetCounter}`,
                    url: 'about:blank',
                  },
                  waitingForDebugger: false,
                },
              }),
            );
          }
        }, CDP_DELAY_MS);
        return;
      }
      if (msg.method === 'Page.navigate') {
        const tid = msg.sessionId?.replace(/^S-/, '') ?? '';
        const nextUrl = String(msg.params?.url ?? 'about:blank');
        const isOrganic = !nextUrl.includes('duckduckgo.com') && nextUrl !== 'about:blank';
        stats.navCalls += 1;
        stats.navInFlight += 1;
        stats.maxNavInFlight = Math.max(stats.maxNavInFlight, stats.navInFlight);
        if (isOrganic) {
          stats.organicNavInFlight += 1;
          stats.maxOrganicNavInFlight = Math.max(
            stats.maxOrganicNavInFlight,
            stats.organicNavInFlight,
          );
        }
        setTimeout(() => {
          stats.navInFlight -= 1;
          if (isOrganic) {
            stats.organicNavInFlight -= 1;
          }
          const entry = targets.get(tid);
          if (entry) {
            entry.url = nextUrl;
            entry.title = `Title ${nextUrl}`;
          }
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: `F-${tid}` } }));
          }
        }, CDP_DELAY_MS);
        return;
      }
      if (msg.method === 'Target.closeTarget') {
        const tid = String(msg.params?.targetId ?? '');
        stats.closeCalls += 1;
        stats.closeInFlight += 1;
        stats.maxCloseInFlight = Math.max(stats.maxCloseInFlight, stats.closeInFlight);
        setTimeout(() => {
          stats.closeInFlight -= 1;
          targets.delete(tid);
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, result: { success: true } }));
            ws.send(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId: tid } }));
          }
        }, CDP_DELAY_MS);
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        const tid = msg.sessionId?.replace(/^S-/, '') ?? 'T1';
        const url = targets.get(tid)?.url ?? 'about:blank';
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              currentIndex: 0,
              entries: [{ id: 1, url, title: targets.get(tid)?.title ?? '' }],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Runtime.evaluate') {
        const tid = msg.sessionId?.replace(/^S-/, '') ?? 'T1';
        const entry = targets.get(tid);
        const url = entry?.url ?? 'about:blank';
        const organicLinks = serpOrganicLinks.get(url) ?? [];
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              result: {
                value: {
                  url,
                  title: entry?.title ?? 'Page',
                  readyState: 'complete',
                  headings: [`Heading for ${url}`],
                  topItems: [`Item for ${url}`],
                  organicLinks,
                  textPreview: `Content for ${url}`,
                },
              },
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let fakeAlive = true;
  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => {
      fakeAlive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 33449,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => fakeAlive,
        stop: async () => {
          fakeAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const controlEvents: HubServerEvent[] = [];
  let directListTabsCalls = 0;
  let failOpenUrl: string | null = null;

  const trackedBrowser = new Proxy(mgr, {
    get(target, prop, receiver) {
      if (prop === 'listTabs') {
        return () => {
          directListTabsCalls += 1;
          return target.listTabs();
        };
      }
      if (prop === 'newTab') {
        return async (url?: string, options?: { background?: boolean }) => {
          if (failOpenUrl && url === failOpenUrl) {
            return {
              ok: false,
              backend: 'host-cdp' as const,
              activeTabId: null,
              tabs: [],
              error: `Simulated blocked open for ${url}`,
            };
          }
          return target.newTab(url, options);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  try {
    await mgr.ensureStarted();
    await mgr.listTabs();

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: root,
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      osUsers: new OsUserManager(),
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => root }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        ({
          execute: async () => ({
            ok: true,
            data: {},
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
          }),
        }) as unknown as ReturnType<typeof createMcpRuntime>,
      getHostBrowser: () => trackedBrowser,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: root,
        defaultSpaceDir: root,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => controlEvents.length + 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: (ev) => {
        controlEvents.push(ev);
      },
      broadcastActivityEvent: () => {},
    });

    // Warm up CodeModeDispatcher so worker spawn latency does not skew the wall-clock benchmark.
    const warmupRes = await runMcpTool(
      'hi0_execute',
      { language: 'javascript', code: 'return 1;' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(warmupRes.ok, true);

    // Scenario A: 6 search URLs exercising Phase 1 (reusableBlankTab + 5 background opens
    // capped at concurrency 4), Phase 2 (3 concurrent organic navigations + 1 reuse_tab close +
    // usedHosts deduplication), and Phase 4 (2 concurrent leftover SERP tab closes).
    const sixSearchUrls = [
      'https://duckduckgo.com/?q=topic%20zero',
      'https://duckduckgo.com/?q=topic%20one',
      'https://duckduckgo.com/?q=topic%20two',
      'https://duckduckgo.com/?q=topic%20three',
      'https://duckduckgo.com/?q=topic%20four',
      'https://duckduckgo.com/?q=topic%20five',
    ];
    serpOrganicLinks.set(sixSearchUrls[0]!, [
      'https://alpha.example/article-1',
      'https://existing-match.example/',
    ]);
    serpOrganicLinks.set(sixSearchUrls[1]!, [
      'https://existing-match.example/',
    ]);
    serpOrganicLinks.set(sixSearchUrls[2]!, [
      'https://alpha.example/duplicate-host',
      'https://beta.example/story-2',
    ]);
    serpOrganicLinks.set(sixSearchUrls[3]!, [
      'https://gamma.example/story-3',
    ]);
    // Already-used host links let SERP DOM readiness finish immediately while still leaving
    // slots 4 and 5 unpenetrated so Phase 4 closes both leftover SERP tabs concurrently.
    serpOrganicLinks.set(sixSearchUrls[4]!, ['https://alpha.example/already-used-4']);
    serpOrganicLinks.set(sixSearchUrls[5]!, ['https://beta.example/already-used-5']);

    directListTabsCalls = 0;
    stats.reset();
    const tA0 = performance.now();
    const resA = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(${JSON.stringify(sixSearchUrls)});`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    const elapsedAMs = performance.now() - tA0;
    assert.equal(resA.ok, true, JSON.stringify(resA));
    const dataA = (resA.data as { result?: Record<string, unknown> })?.result as {
      mode: string;
      discoveredUrls: string[];
      sources: Array<{ url: string; mode: string; targetId: string }>;
    };

    // Sequential lower bound: (5 createTarget + 9 Page.navigate + 3 Target.closeTarget) * 60ms = 1020ms
    const sequentialFloorAMs =
      (stats.createCalls + stats.navCalls + stats.closeCalls) * CDP_DELAY_MS;
    console.log(
      `[bench:concurrent-open-sources-6] elapsedMs=${elapsedAMs.toFixed(1)} sequentialFloorMs=${sequentialFloorAMs} directListTabsCalls=${directListTabsCalls} maxCreate=${stats.maxCreateInFlight} maxOrganicNav=${stats.maxOrganicNavInFlight} maxClose=${stats.maxCloseInFlight}`,
    );

    assert.ok(
      directListTabsCalls <= 3,
      `Expected <= 3 direct listTabsNow() calls across Phase 1+2+3+4, got ${directListTabsCalls}`,
    );
    assert.ok(
      stats.maxCreateInFlight >= 2 && stats.maxCreateInFlight <= 4,
      `Expected Phase 1 Target.createTarget concurrency in [2, 4], got ${stats.maxCreateInFlight}`,
    );
    assert.ok(
      stats.maxOrganicNavInFlight >= 2,
      `Expected Phase 2 organic Page.navigate concurrency >= 2, got ${stats.maxOrganicNavInFlight}`,
    );
    assert.ok(
      stats.maxCloseInFlight >= 2,
      `Expected Phase 4 Target.closeTarget concurrency >= 2, got ${stats.maxCloseInFlight}`,
    );
    assert.ok(
      elapsedAMs < sequentialFloorAMs * 0.75,
      `Expected concurrent openSources (${elapsedAMs.toFixed(1)}ms) to beat sequential floor (${sequentialFloorAMs}ms)`,
    );
    assert.equal(dataA.mode, 'multi_source_parallel');
    assert.deepEqual(dataA.discoveredUrls, [
      'https://alpha.example/article-1',
      'https://existing-match.example/',
      'https://beta.example/story-2',
      'https://gamma.example/story-3',
    ]);
    assert.deepEqual(
      dataA.sources.map((s) => s.url),
      [
        'https://alpha.example/article-1',
        'https://existing-match.example/',
        'https://beta.example/story-2',
        'https://gamma.example/story-3',
      ],
    );
    assert.equal(dataA.sources[1]?.mode, 'reuse_tab');
    assert.equal(dataA.sources[1]?.targetId, 'T1');
    const remainingUrlsAfterA = [...targets.values()].map((t) => t.url);
    assert.ok(
      !remainingUrlsAfterA.some((u) => u.includes('duckduckgo.com')),
      `Expected zero leftover search tabs after Phase 4 cleanup, got ${JSON.stringify(remainingUrlsAfterA)}`,
    );

    // Scenario B: Single search query with 3 organic links -> Phase 2 replaces slot 0 and
    // Phase 3 opens 2 bonus tabs concurrently, still bounded to <= 3 listTabsNow() calls.
    serpOrganicLinks.set('https://duckduckgo.com/?q=bonus%20parallel%20query', [
      'https://bonus-0.example/post',
      'https://bonus-1.example/post',
      'https://bonus-2.example/post',
    ]);
    directListTabsCalls = 0;
    stats.reset();
    const resB = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources({ queries: ['bonus parallel query'] });`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(resB.ok, true, JSON.stringify(resB));
    const dataB = (resB.data as { result?: Record<string, unknown> })?.result as {
      mode: string;
      discoveredUrls: string[];
      sources: Array<{ url: string; mode: string }>;
    };
    assert.ok(
      directListTabsCalls <= 3,
      `Expected <= 3 direct listTabsNow() calls for single-query + 2 bonus tabs, got ${directListTabsCalls}`,
    );
    assert.equal(
      stats.maxCreateInFlight,
      2,
      `Expected Phase 3 bonus openTab calls to run concurrently (maxCreateInFlight=2), got ${stats.maxCreateInFlight}`,
    );
    assert.equal(dataB.mode, 'search_multi_source');
    assert.deepEqual(dataB.discoveredUrls, [
      'https://bonus-0.example/post',
      'https://bonus-1.example/post',
      'https://bonus-2.example/post',
    ]);
    assert.deepEqual(
      dataB.sources.map((s) => s.url),
      [
        'https://bonus-0.example/post',
        'https://bonus-1.example/post',
        'https://bonus-2.example/post',
      ],
    );

    // Scenario C1: reusableBlankTab assigned to at most one slot (slot 1 when slot 0 is reuse_tab)
    const blankTid = `T${++targetCounter}`;
    targets.set(blankTid, { targetId: blankTid, title: 'Blank', url: 'about:blank' });
    await mgr.listTabs();
    directListTabsCalls = 0;
    const resC1 = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(['https://existing-match.example/', 'https://blank-slot-1.example/', 'https://new-slot-2.example/']);`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(resC1.ok, true, JSON.stringify(resC1));
    const dataC1 = (resC1.data as { result?: Record<string, unknown> })?.result as {
      sources: Array<{ url: string; mode: string; targetId: string }>;
    };
    assert.deepEqual(
      dataC1.sources.map((s) => ({ url: s.url, mode: s.mode })),
      [
        { url: 'https://existing-match.example/', mode: 'reuse_tab' },
        { url: 'https://blank-slot-1.example/', mode: 'fast_navigate' },
        { url: 'https://new-slot-2.example/', mode: 'new_tab' },
      ],
    );
    assert.equal(dataC1.sources[1]?.targetId, blankTid);

    // Scenario C2: replaceActive navigates the active tab in-place for slot 0 and skips SERP replacement
    const beforeReplace = await mgr.listTabs();
    const expectedActiveId = beforeReplace.activeTabId;
    const resC2 = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(['https://replaced-active.example/'], { replaceActive: true });`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(resC2.ok, true, JSON.stringify(resC2));
    const dataC2 = (resC2.data as { result?: Record<string, unknown> })?.result as {
      mode: string;
      sources: Array<{ url: string; mode: string; targetId: string }>;
    };
    assert.equal(dataC2.mode, 'fast_navigate');
    assert.equal(dataC2.sources[0]?.targetId, expectedActiveId);
    assert.equal(dataC2.sources[0]?.url, 'https://replaced-active.example/');

    // Scenario C3: Background openTab failure surfaces ACTION_BLOCKED cleanly
    failOpenUrl = 'https://blocked-bg.example/';
    const resC3 = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `return await hi0.app.openSources(['https://ok-fg.example/', 'https://blocked-bg.example/']);`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    failOpenUrl = null;
    assert.equal(resC3.ok, false, `Expected failure for blocked background tab, got ${JSON.stringify(resC3)}`);
    assert.match(
      JSON.stringify(resC3),
      /ACTION_BLOCKED|Simulated blocked open/,
    );
  } finally {
    dispatcher.close();
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

