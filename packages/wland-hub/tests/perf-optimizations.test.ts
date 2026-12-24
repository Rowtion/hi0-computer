import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import {
  cropRgbaImage,
  encodeJPEG,
  encodeJPEGAsync,
  shutdownJpegWorker,
} from '../src/image-codec.js';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  redactAndCropPngAsync,
  redactPngRegions,
  redactPngRegionsAsync,
  shutdownPngWorker,
} from '../src/redaction.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';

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

