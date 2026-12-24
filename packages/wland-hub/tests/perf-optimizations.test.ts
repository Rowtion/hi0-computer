import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { encodeJPEG, encodeJPEGAsync, shutdownJpegWorker } from '../src/image-codec.js';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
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
      onRpcCall: async (req) => ({
        id: req.id,
        ok: true,
        data: { m: req.method, q: req.params.query },
      }),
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

  const mockVm: McpVmController = {
    status: async () => ({
      engine: 'mock',
      name: 'hi0-space',
      image: 'hi0-runtime:v1',
      running: true,
      waylandReady: true,
      firewallActive: true,
      blockedCidrs: [],
      displayPort: 48080,
      launcherPort: 48081,
      apps: [],
    }),
    launchApp: async (app) => ({ ok: true, app, pid: 123 }),
    cdpTargets: async () => [
      {
        targetId: 't1',
        type: 'page',
        title: 'Example',
        url: 'https://example.com',
        attached: true,
      },
    ],
    cdpCommand: async (method, params) => {
      if (method === 'Page.navigate') {
        return { ok: true, targetId: 't1', result: {} };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        evalExpressions.push(expr);
        return {
          ok: true,
          targetId: 't1',
          result: {
            result: {
              value: { url: 'https://example.com/next', title: 'Next', width: 1100, height: 720 },
            },
          },
        };
      }
      return { ok: true, targetId: 't1', result: {} };
    },
    atspiApps: async () => {
      atspiCalls += 1;
      return [{ name: 'libreoffice', pid: 456, windowCount: 1 }];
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
    assert.ok(
      navElapsed < 200,
      `Expected event-driven navigate settle (<200ms), got ${navElapsed}ms`,
    );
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
    assert.ok(
      clickElapsed < 120,
      `Expected event-driven click settle (<120ms), got ${clickElapsed}ms`,
    );
    assert.ok(
      evalExpressions.some(
        (e) => e.includes('requestAnimationFrame') && e.includes('aria-controls'),
      ),
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION to be evaluated',
    );
  } finally {
    runtime.close();
  }
});
