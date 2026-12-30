import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { shutdownJpegWorker } from '../src/image-codec.js';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { decodePngToRgba, shutdownPngWorker } from '../src/redaction.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';

function makeSolidRgbaBuffer(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return data;
}

function makeFakeShadow(
  width: number,
  height: number,
  wins: Array<{
    key: string;
    conn: number;
    surface: number;
    appId: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    focused: boolean;
    minimized: boolean;
    maximized: boolean;
    order: number;
  }>,
): ShadowCompositor {
  const rawRgba = makeSolidRgbaBuffer(width, height, 255, 255, 255, 255);
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:0',
    idleDisconnectMs: 0,
  });
  const fakeHeadless = {
    tick() {},
    screenshot() {
      return { width, height, data: rawRgba };
    },
  };
  const internals = shadow as unknown as {
    headless: unknown;
    commitSeq: number;
    ensureConnected: () => Promise<unknown>;
    windows: () => typeof wins;
    findWindow: (q: { windowId?: string }) => (typeof wins)[number] | undefined;
    waitForFrameSettle: () => Promise<void>;
  };
  internals.headless = fakeHeadless;
  internals.commitSeq = 1;
  internals.ensureConnected = async () => fakeHeadless;
  internals.windows = () => wins;
  internals.findWindow = (q) => wins.find((w) => w.key === q.windowId) ?? wins[0];
  internals.waitForFrameSettle = async () => {};
  return shadow;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('desktop ui_screenshot probes 4 visible CDP windows in parallel, shares target lookup, and isolates/retries failed probes', async () => {
  const desktopW = 200;
  const desktopH = 200;
  const wins = [
    {
      key: '1:1',
      conn: 1,
      surface: 1,
      appId: 'chromium',
      title: 'Vault Tab 1 - Chromium',
      x: 0,
      y: 0,
      width: 80,
      height: 80,
      focused: true,
      minimized: false,
      maximized: false,
      order: 1,
    },
    {
      key: '1:2',
      conn: 1,
      surface: 2,
      appId: 'chromium',
      title: 'Vault Tab 2 - Chromium',
      x: 100,
      y: 0,
      width: 80,
      height: 80,
      focused: false,
      minimized: false,
      maximized: false,
      order: 2,
    },
    {
      key: '1:3',
      conn: 1,
      surface: 3,
      appId: 'chromium',
      title: 'Vault Tab 3 - Chromium',
      x: 0,
      y: 100,
      width: 80,
      height: 80,
      focused: false,
      minimized: false,
      maximized: false,
      order: 3,
    },
    {
      key: '1:4',
      conn: 1,
      surface: 4,
      appId: 'chromium',
      title: 'Vault Tab 4 - Chromium',
      x: 100,
      y: 100,
      width: 80,
      height: 80,
      focused: false,
      minimized: false,
      maximized: false,
      order: 4,
    },
    {
      key: '1:5',
      conn: 1,
      surface: 5,
      appId: 'foot',
      title: 'Terminal',
      x: 180,
      y: 180,
      width: 20,
      height: 20,
      focused: false,
      minimized: false,
      maximized: false,
      order: 5,
    },
  ];

  const shadow = makeFakeShadow(desktopW, desktopH, wins);
  let cdpTargetsCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let firstEvalStartMs = 0;
  let lastEvalEndMs = 0;
  let failTab3 = true;
  const evaluatedTargets: string[] = [];

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    shadow,
    vm: {
      cdpTargets: async () => {
        cdpTargetsCalls += 1;
        return [
          { targetId: 't-1', type: 'page', title: 'Vault Tab 1', url: 'https://example.com/1' },
          { targetId: 't-2', type: 'page', title: 'Vault Tab 2', url: 'https://example.com/2' },
          { targetId: 't-3', type: 'page', title: 'Vault Tab 3', url: 'https://example.com/3' },
          { targetId: 't-4', type: 'page', title: 'Vault Tab 4', url: 'https://example.com/4' },
        ];
      },
      cdpCommand: async (method: string, _params?: Record<string, unknown>, targetId?: string) => {
        if (method === 'Runtime.evaluate') {
          const tid = targetId ?? 'unknown';
          evaluatedTargets.push(tid);
          if (firstEvalStartMs === 0) firstEvalStartMs = performance.now();
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await delay(50);
            if (tid === 't-3' && failTab3) {
              return { ok: false, targetId: tid, error: 'Target closed' };
            }
            return {
              ok: true,
              targetId: tid,
              result: {
                result: {
                  value: {
                    width: 80,
                    height: 80,
                    dpr: 1,
                    sensitiveRects: [{ x: 10, y: 10, width: 20, height: 12 }],
                  },
                },
              },
            };
          } finally {
            lastEvalEndMs = performance.now();
            inFlight -= 1;
          }
        }
        return { ok: true, targetId, result: {} };
      },
    } as never,
  });

  try {
    const res = await runtime.executeTool('ui_screenshot', { scope: 'desktop', format: 'png' });
    const probeWallMs = lastEvalEndMs - firstEvalStartMs;

    assert.equal(res.ok, true, `ui_screenshot failed: ${JSON.stringify(res.error)}`);
    const data = res.data as { mimeType: string; dataBase64: string; redactedRegions?: number };
    assert.equal(data.mimeType, 'image/png');
    assert.equal(data.redactedRegions, 3);
    assert.equal(cdpTargetsCalls, 1, 'sibling windows on same port should share one target lookup');
    assert.ok(maxInFlight >= 2, `expected concurrent probes, got maxInFlight=${maxInFlight}`);
    assert.ok(
      probeWallMs < 150,
      `expected parallel 4x50ms probes to finish faster than serial (~200ms), got ${probeWallMs.toFixed(1)}ms`,
    );

    const decoded = decodePngToRgba(Buffer.from(data.dataBase64, 'base64'));
    assert.ok(decoded);
    const px = (x: number, y: number) => {
      const idx = (y * desktopW + x) * 4;
      return [decoded.data[idx], decoded.data[idx + 1], decoded.data[idx + 2]];
    };
    // Healthy windows (1, 2, 4) are masked with shield fill (#111827); failed window 3 is unmasked white
    assert.deepEqual(px(12, 12), [17, 24, 39]);
    assert.deepEqual(px(112, 12), [17, 24, 39]);
    assert.deepEqual(px(12, 112), [255, 255, 255]);
    assert.deepEqual(px(112, 112), [17, 24, 39]);

    // Subsequent capture retries only the previously failed window (healthy windows stay cached)
    failTab3 = false;
    evaluatedTargets.length = 0;
    const retryRes = await runtime.executeTool('ui_screenshot', { scope: 'desktop', format: 'png' });
    assert.equal(retryRes.ok, true);
    assert.deepEqual(evaluatedTargets, ['t-3']);
    const retryData = retryRes.data as { dataBase64: string; redactedRegions?: number };
    assert.equal(retryData.redactedRegions, 4);
    const decodedRetry = decodePngToRgba(Buffer.from(retryData.dataBase64, 'base64'));
    assert.ok(decodedRetry);
    const retryIdx = (112 * desktopW + 12) * 4;
    assert.deepEqual(
      [decodedRetry.data[retryIdx], decodedRetry.data[retryIdx + 1], decodedRetry.data[retryIdx + 2]],
      [17, 24, 39],
    );
  } finally {
    runtime.close();
    shutdownJpegWorker();
    shutdownPngWorker();
  }
});

test('desktop sensitive-rect CDP probes cap concurrency at 4 across 6 visible windows', async () => {
  const wins = Array.from({ length: 6 }, (_, i) => ({
    key: `1:${i + 1}`,
    conn: 1,
    surface: i + 1,
    appId: 'chromium',
    title: `Window ${i + 1} - Chromium`,
    x: (i % 3) * 60,
    y: Math.floor(i / 3) * 60,
    width: 50,
    height: 50,
    focused: i === 0,
    minimized: false,
    maximized: false,
    order: i + 1,
  }));

  const shadow = makeFakeShadow(200, 140, wins);
  let cdpTargetsCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    shadow,
    vm: {
      cdpTargets: async () => {
        cdpTargetsCalls += 1;
        return wins.map((_, i) => ({
          targetId: `t-${i + 1}`,
          type: 'page',
          title: `Window ${i + 1}`,
          url: `https://example.com/${i + 1}`,
        }));
      },
      cdpCommand: async (method: string, _params?: Record<string, unknown>, targetId?: string) => {
        if (method === 'Runtime.evaluate') {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await delay(30);
            return {
              ok: true,
              targetId,
              result: {
                result: {
                  value: {
                    width: 50,
                    height: 50,
                    dpr: 1,
                    sensitiveRects: [{ x: 5, y: 5, width: 15, height: 10 }],
                  },
                },
              },
            };
          } finally {
            inFlight -= 1;
          }
        }
        return { ok: true, targetId, result: {} };
      },
    } as never,
  });

  try {
    const res = await runtime.executeTool('ui_screenshot', { scope: 'desktop' });
    assert.equal(res.ok, true);
    const data = res.data as { redactedRegions?: number };
    assert.equal(data.redactedRegions, 6);
    assert.equal(cdpTargetsCalls, 1);
    assert.ok(maxInFlight >= 2, `expected concurrent probes, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= 4, `expected concurrency capped at 4, got maxInFlight=${maxInFlight}`);
  } finally {
    runtime.close();
    shutdownJpegWorker();
    shutdownPngWorker();
  }
});
