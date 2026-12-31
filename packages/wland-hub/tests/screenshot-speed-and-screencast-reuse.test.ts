import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { InputArbiter } from '../src/arbiter.js';
import {
  DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY,
  HostBrowserManager,
} from '../src/host-browser-manager.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { shutdownPngWorker } from '../src/redaction.js';
import { SENSITIVE_RECTS_PROBE_HELPER_KEY } from '../src/runtime/cdp-dom-engine.js';
import { decodeScreencastFrameBuffer } from '../src/screencast-frame.js';
import {
  canReuseScreencastJpeg,
  isMutatingCdpCommand,
  shouldOptimizePngForSpeed,
  type ScreencastJpegSnapshot,
} from '../src/screenshot-policy.js';

function makeMinimalJpeg(width: number, height: number): Buffer {
  const wHi = (width >> 8) & 0xff;
  const wLo = width & 0xff;
  const hHi = (height >> 8) & 0xff;
  const hLo = height & 0xff;
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    hHi, hLo,
    wHi, wLo,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeSolidRgbaPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height, 0xff);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0; // filter none
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('shouldOptimizePngForSpeed applies size-aware PNG speed policy', () => {
  assert.equal(shouldOptimizePngForSpeed({ isIntermediate: true, fullPage: true, saveAs: true }), true);
  assert.equal(shouldOptimizePngForSpeed({ isIntermediate: true, optimizeForSpeed: false }), true);
  assert.equal(shouldOptimizePngForSpeed({}), true);
  assert.equal(shouldOptimizePngForSpeed({ fullPage: true }), false);
  assert.equal(shouldOptimizePngForSpeed({ saveAs: true }), false);
  assert.equal(shouldOptimizePngForSpeed({ fullPage: true, optimizeForSpeed: true }), true);
  assert.equal(shouldOptimizePngForSpeed({ saveAs: true, optimizeForSpeed: true }), true);
  assert.equal(shouldOptimizePngForSpeed({ optimizeForSpeed: false }), false);
});

test('isMutatingCdpCommand classifies mutating commands while exempting read-only sensitive probes', () => {
  assert.equal(isMutatingCdpCommand('Input.dispatchMouseEvent'), true);
  assert.equal(isMutatingCdpCommand('Input.dispatchKeyEvent'), true);
  assert.equal(isMutatingCdpCommand('Page.navigate'), true);
  assert.equal(isMutatingCdpCommand('DOM.focus'), true);
  assert.equal(isMutatingCdpCommand('Emulation.setDeviceMetricsOverride'), true);
  assert.equal(isMutatingCdpCommand('Runtime.evaluate', { expression: 'window.scrollBy(0, 200)' }), true);
  assert.equal(
    isMutatingCdpCommand('Runtime.evaluate', {
      expression: `(f=>f(false))(globalThis.${SENSITIVE_RECTS_PROBE_HELPER_KEY})`,
    }),
    false,
  );
  assert.equal(isMutatingCdpCommand('Page.captureScreenshot'), false);
  assert.equal(isMutatingCdpCommand('DOM.getDocument'), false);
});

test('canReuseScreencastJpeg enforces all liveness, target, freshness, DPR, and quality guardrails', () => {
  const base: ScreencastJpegSnapshot = {
    buffer: makeMinimalJpeg(2560, 1600),
    updatedAt: 2_000,
    live: true,
    capturedAt: 2_000,
    targetId: 'T1',
    seq: 5,
    hash: 'abc',
    width: 2560,
    height: 1600,
    quality: 95,
    lastMutatedAt: 1_000,
    lastViewportResizeAt: 1_000,
  };
  const vp2x = { width: 1280, height: 800, dpr: 2 };

  assert.equal(
    canReuseScreencastJpeg({ cached: base, targetId: 'T1', viewport: vp2x, cdpQuality: 82, explicitQuality: false }),
    true,
  );
  // Explicit quality within overshoot tolerance (95 - 85 = 10 <= 15)
  assert.equal(
    canReuseScreencastJpeg({ cached: base, targetId: 'T1', viewport: vp2x, cdpQuality: 85, explicitQuality: true }),
    true,
  );
  // Explicit much lower quality for strict bandwidth limits (95 - 50 = 45 > 15)
  assert.equal(
    canReuseScreencastJpeg({ cached: base, targetId: 'T1', viewport: vp2x, cdpQuality: 50, explicitQuality: true }),
    false,
  );
  // Requested higher quality than stream
  assert.equal(
    canReuseScreencastJpeg({
      cached: { ...base, quality: 80 },
      targetId: 'T1',
      viewport: vp2x,
      cdpQuality: 90,
      explicitQuality: true,
    }),
    false,
  );
  // Downscaled 2x DPR frame (1280x800 instead of 2560x1600)
  assert.equal(
    canReuseScreencastJpeg({
      cached: { ...base, width: 1280, height: 800 },
      targetId: 'T1',
      viewport: vp2x,
      cdpQuality: 82,
      explicitQuality: false,
    }),
    false,
  );
  // Not live
  assert.equal(
    canReuseScreencastJpeg({
      cached: { ...base, live: false },
      targetId: 'T1',
      viewport: vp2x,
      cdpQuality: 82,
      explicitQuality: false,
    }),
    false,
  );
  // Target mismatch
  assert.equal(
    canReuseScreencastJpeg({ cached: base, targetId: 'T2', viewport: vp2x, cdpQuality: 82, explicitQuality: false }),
    false,
  );
  // Stale vs mutation watermark
  assert.equal(
    canReuseScreencastJpeg({
      cached: { ...base, lastMutatedAt: 2_000 },
      targetId: 'T1',
      viewport: vp2x,
      cdpQuality: 82,
      explicitQuality: false,
    }),
    false,
  );
  // Stale vs viewport resize watermark
  assert.equal(
    canReuseScreencastJpeg({
      cached: { ...base, lastViewportResizeAt: 2_500 },
      targetId: 'T1',
      viewport: vp2x,
      cdpQuality: 82,
      explicitQuality: false,
    }),
    false,
  );
});

test('ui_screenshot passes optimizeForSpeed selectively for cropped, redacted, viewport, fullPage, and saveAs PNGs', async () => {
  const pngBuf = makeSolidRgbaPng(80, 60);
  const pngB64 = pngBuf.toString('base64');
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-png-speed-'));
  const captureParams: Array<Record<string, unknown>> = [];
  let sensitiveRects: Array<{ x: number; y: number; width: number; height: number }> = [];

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    workspaceDir: wsDir,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: { width: 80, height: 60, dpr: 1, sensitiveRects },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          captureParams.push({ ...(params ?? {}) });
          return { ok: true, targetId: 'T1', result: { data: pngB64 } };
        }
        return { ok: true, targetId: 'T1', result: {} };
      },
    } as never,
  });

  try {
    // 1. Direct viewport PNG -> optimizeForSpeed: true
    captureParams.length = 0;
    const vpPng = await runtime.executeTool('ui_screenshot', { scope: 'cdp', format: 'png' });
    assert.equal(vpPng.ok, true);
    assert.equal(captureParams.length, 1);
    assert.equal(captureParams[0]!.format, 'png');
    assert.equal(captureParams[0]!.optimizeForSpeed, true);

    // 2. Full-page captureBeyondViewport PNG -> omit optimizeForSpeed by default
    captureParams.length = 0;
    const fullPng = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      fullPage: true,
    });
    assert.equal(fullPng.ok, true);
    assert.equal(captureParams.length, 1);
    assert.equal(captureParams[0]!.captureBeyondViewport, true);
    assert.equal(captureParams[0]!.optimizeForSpeed, undefined);

    // 3. Full-page PNG with explicit opt-in -> optimizeForSpeed: true
    captureParams.length = 0;
    const fullPngFast = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      fullPage: true,
      optimizeForSpeed: true,
    });
    assert.equal(fullPngFast.ok, true);
    assert.equal(captureParams[0]!.optimizeForSpeed, true);

    // 4. Explicit disk saveAs PNG -> omit optimizeForSpeed by default
    captureParams.length = 0;
    const savePng = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'saved.png',
    });
    assert.equal(savePng.ok, true);
    assert.equal(captureParams[0]!.optimizeForSpeed, undefined);

    // 5. Viewport-local region crop (intermediate PNG) -> optimizeForSpeed: true, no clip
    captureParams.length = 0;
    const cropShot = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      region: { x: 4, y: 4, width: 32, height: 24 },
    });
    assert.equal(cropShot.ok, true);
    assert.equal(captureParams.length, 1);
    assert.equal(captureParams[0]!.format, 'png');
    assert.equal(captureParams[0]!.optimizeForSpeed, true);
    assert.equal(captureParams[0]!.clip, undefined);

    // 6. Redacted PNG (JPEG request on page with sensitive rects) -> intermediate PNG with optimizeForSpeed: true
    sensitiveRects = [{ x: 10, y: 10, width: 20, height: 12 }];
    captureParams.length = 0;
    const redactedShot = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
    assert.equal(redactedShot.ok, true);
    assert.equal(captureParams.length, 1);
    assert.equal(captureParams[0]!.format, 'png');
    assert.equal(captureParams[0]!.optimizeForSpeed, true);
  } finally {
    runtime.close();
    shutdownPngWorker();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('HostBrowserManager.captureScreenshot and inspectOffscreenPageUrl pass optimizeForSpeed: true for PNG captures', async () => {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-png-speed-mgr-profile',
    downloadsDir: '/tmp/hi0-png-speed-mgr-downloads',
    isAllowedLoopbackUrl: () => true,
    viewport: { width: 1280, height: 800, dpr: 1 },
  });
  const internal = manager as unknown as {
    ensureStarted: () => Promise<void>;
    resolveActiveOrTargetSession: (targetId?: string) => Promise<{ targetId: string; sessionId: string }>;
    syncTabViewportIfStale: () => Promise<void>;
    waitForTargetSession: (targetId: string) => Promise<string>;
    sendRaw: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
    handleCdpEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
    sessionToTarget: Map<string, string>;
    targetToSession: Map<string, string>;
    tabViewportSig: Map<string, string>;
    targetColorScheme: Map<string, 'light' | 'dark'>;
  };
  internal.ensureStarted = async () => {};
  internal.resolveActiveOrTargetSession = async () => ({ targetId: 'T1', sessionId: 'S1' });
  internal.syncTabViewportIfStale = async () => {};
  internal.waitForTargetSession = async (tid: string) => {
    const sid = `sid-${tid}`;
    internal.sessionToTarget.set(sid, tid);
    internal.targetToSession.set(tid, sid);
    internal.tabViewportSig.set(tid, '1280x800@1');
    internal.targetColorScheme.set(tid, 'light');
    return sid;
  };

  const captureCalls: Array<Record<string, unknown>> = [];
  const fakePngB64 = makeSolidRgbaPng(16, 16).toString('base64');
  internal.sendRaw = async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === 'Page.captureScreenshot') {
      captureCalls.push({ ...(params ?? {}) });
      return { data: fakePngB64 };
    }
    if (method === 'Target.createTarget') return { targetId: 'offscreen-1' };
    if (method === 'Page.navigate') {
      setTimeout(() => internal.handleCdpEvent('Page.loadEventFired', { timestamp: 1 }, sessionId), 5);
      return { frameId: 'f1' };
    }
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            readyState: 'complete',
            visibleTextLength: 42,
            visualElementCount: 2,
            bodyHeight: 400,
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

  const defaultPng = await manager.captureScreenshot('T1');
  assert.equal(defaultPng.ok, true);
  assert.equal(captureCalls[0]!.format, 'png');
  assert.equal(captureCalls[0]!.optimizeForSpeed, true);

  const optOutPng = await manager.captureScreenshot('T1', { format: 'png', optimizeForSpeed: false });
  assert.equal(optOutPng.ok, true);
  assert.equal(captureCalls[1]!.format, 'png');
  assert.equal(captureCalls[1]!.optimizeForSpeed, undefined);

  const offscreen = await manager.inspectOffscreenPageUrl('http://127.0.0.1:19999/test.html', {
    captureScreenshot: true,
    screenshotFormat: 'png',
    theme: 'light',
  });
  assert.equal(offscreen.ok, true);
  assert.equal(captureCalls[2]!.format, 'png');
  assert.equal(captureCalls[2]!.optimizeForSpeed, true);
});

test('HostBrowserManager records decoded screencast dimensions/quality and tracks per-tab mutation watermarks', async () => {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-screencast-meta-profile',
    downloadsDir: '/tmp/hi0-screencast-meta-downloads',
    isAllowedLoopbackUrl: () => true,
    viewport: { width: 1280, height: 800, dpr: 2 },
  });
  const internal = manager as unknown as {
    isRunning: () => boolean;
    ensureStarted: () => Promise<void>;
    resolveActiveOrTargetSession: (targetId?: string) => Promise<{ targetId: string; sessionId: string }>;
    sendRaw: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
    tabs: Map<string, { targetId: string; url: string; title: string; snapshotSeq: number }>;
    activeTabId: string | null;
    screencastSessionId: string | null;
    screencastTargetId: string | null;
    frameSubscribers: Map<unknown, unknown>;
    deliverDecodedScreencastPacket: (decoded: unknown, targetId: string) => void;
  };
  internal.isRunning = () => true;
  internal.ensureStarted = async () => {};
  internal.resolveActiveOrTargetSession = async (tid?: string) => ({
    targetId: tid ?? 'T1',
    sessionId: 'S1',
  });
  internal.sendRaw = async () => ({});
  internal.tabs.set('T1', { targetId: 'T1', url: 'https://example.com/', title: 'Example', snapshotSeq: 0 });
  internal.activeTabId = 'T1';
  internal.screencastSessionId = 'S1';
  internal.screencastTargetId = 'T1';
  internal.frameSubscribers.set(() => {}, {});

  const jpeg2x = makeMinimalJpeg(2560, 1600);
  const rawFrame = Buffer.from(
    JSON.stringify({
      method: 'Page.screencastFrame',
      sessionId: 'S1',
      params: {
        data: jpeg2x.toString('base64'),
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
        sessionId: 1,
      },
    }),
    'utf8',
  );
  const decoded = decodeScreencastFrameBuffer(rawFrame, {
    viewportWidth: 1280,
    viewportHeight: 800,
    viewportDpr: 2,
    seq: 1,
  });
  assert.ok(decoded);
  assert.equal(decoded.jpegWidth, 2560);
  assert.equal(decoded.jpegHeight, 1600);

  internal.deliverDecodedScreencastPacket(decoded, 'T1');
  const snap1 = manager.getLatestScreencastJpeg('T1');
  assert.ok(snap1);
  assert.equal(snap1.live, true);
  assert.equal(snap1.width, 2560);
  assert.equal(snap1.height, 1600);
  assert.equal(snap1.quality, DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY);
  assert.equal(snap1.lastMutatedAt, 0);
  assert.equal(snap1.lastViewportResizeAt, 0);

  // Read-only sensitive probe must NOT bump lastMutatedAt
  await manager.cdpCommand(
    'Runtime.evaluate',
    { expression: `(f=>f(false))(globalThis.${SENSITIVE_RECTS_PROBE_HELPER_KEY})` },
    'T1',
  );
  assert.equal(manager.getLatestScreencastJpeg('T1')?.lastMutatedAt, 0);

  // Scroll/wheel input bumps lastMutatedAt
  await manager.dispatchInput({ type: 'mouseWheel', x: 100, y: 100, deltaX: 0, deltaY: 120 }, 'T1');
  const afterScroll = manager.getLatestScreencastJpeg('T1');
  assert.ok(afterScroll && (afterScroll.lastMutatedAt ?? 0) > 0);

  // Viewport resize bumps lastViewportResizeAt
  await manager.resizeViewport(1440, 900, 2);
  const afterResize = manager.getLatestScreencastJpeg('T1');
  assert.ok(afterResize && (afterResize.lastViewportResizeAt ?? 0) > 0);
});

test('ui_screenshot reuses guarded live screencast JPEG and falls back to Page.captureScreenshot when any guardrail fails', async () => {
  const cachedJpeg2x = makeMinimalJpeg(2560, 1600);
  const freshJpeg = makeMinimalJpeg(2560, 1600);
  freshJpeg[freshJpeg.length - 3] = 0x01; // distinct bytes from cachedJpeg2x
  const freshJpegB64 = freshJpeg.toString('base64');
  const freshPngB64 = makeSolidRgbaPng(80, 60).toString('base64');

  let cachedSnapshot: ScreencastJpegSnapshot | null = {
    buffer: cachedJpeg2x,
    updatedAt: 5_000,
    live: true,
    capturedAt: 5_000,
    targetId: 'T1',
    seq: 10,
    hash: 'h10',
    width: 2560,
    height: 1600,
    quality: 95,
    lastMutatedAt: 4_000,
    lastViewportResizeAt: 4_000,
  };
  let probedViewport = { width: 1280, height: 800, dpr: 2 };
  let probedSensitiveRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  const captureCalls: Array<Record<string, unknown>> = [];

  const hostBrowser: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => false,
    shouldRouteDefaultCdp: () => true,
    launchApp: async () => null,
    cdpTargets: async () => [],
    cdpBatch: async () => ({ ok: true, targetId: 'T1', results: [] }),
    getLatestScreencastJpeg: () => cachedSnapshot,
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: 'T1',
          result: {
            result: {
              value: { ...probedViewport, sensitiveRects: probedSensitiveRects },
            },
          } as T,
        };
      }
      if (method === 'Page.captureScreenshot') {
        captureCalls.push({ ...(params ?? {}) });
        const data = params?.format === 'png' ? freshPngB64 : freshJpegB64;
        return { ok: true, targetId: 'T1', result: { data } as T };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  };

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    hostBrowser,
  });

  try {
    // 1. All guardrails pass -> reuses cached screencast JPEG with ZERO Page.captureScreenshot calls
    captureCalls.length = 0;
    const hit = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(hit.ok, true);
    assert.equal(captureCalls.length, 0);
    const hitData = hit.data as { mimeType: string; dataBase64: string; bytes: number };
    assert.equal(hitData.mimeType, 'image/jpeg');
    assert.equal(hitData.dataBase64, cachedJpeg2x.toString('base64'));
    assert.equal(hitData.bytes, cachedJpeg2x.length);

    // 2. After tab mutation (lastMutatedAt >= capturedAt) -> falls back to fresh Page.captureScreenshot
    cachedSnapshot = { ...cachedSnapshot, lastMutatedAt: 5_000 };
    captureCalls.length = 0;
    const afterMut = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(afterMut.ok, true);
    assert.equal(captureCalls.length, 1);
    assert.equal((afterMut.data as { dataBase64: string }).dataBase64, freshJpegB64);

    // 3. After viewport resize (lastViewportResizeAt >= capturedAt) -> falls back
    cachedSnapshot = { ...cachedSnapshot, lastMutatedAt: 4_000, lastViewportResizeAt: 5_100 };
    captureCalls.length = 0;
    const afterResize = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(afterResize.ok, true);
    assert.equal(captureCalls.length, 1);

    // 4. Downscaled 2x DPR screencast frame (1280x800 vs 2560x1600) -> falls back
    cachedSnapshot = {
      ...cachedSnapshot,
      lastViewportResizeAt: 4_000,
      width: 1280,
      height: 800,
    };
    captureCalls.length = 0;
    const downscaled = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(downscaled.ok, true);
    assert.equal(captureCalls.length, 1);

    // 5. live === false -> falls back
    cachedSnapshot = { ...cachedSnapshot, width: 2560, height: 1600, live: false };
    captureCalls.length = 0;
    const notLive = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(notLive.ok, true);
    assert.equal(captureCalls.length, 1);

    // 6. Explicit low quality (50 vs stream 95) -> falls back
    cachedSnapshot = { ...cachedSnapshot, live: true, quality: 95 };
    captureCalls.length = 0;
    const lowQ = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      targetId: 'T1',
      quality: 50,
    });
    assert.equal(lowQ.ok, true);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.quality, 50);

    // 7. Non-empty sensitiveRects -> never reuses screencast, captures intermediate PNG with optimizeForSpeed: true
    probedViewport = { width: 80, height: 60, dpr: 1 };
    cachedSnapshot = { ...cachedSnapshot, width: 80, height: 60 };
    probedSensitiveRects = [{ x: 4, y: 4, width: 20, height: 10 }];
    captureCalls.length = 0;
    const redacted = await runtime.executeTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(redacted.ok, true);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.format, 'png');
    assert.equal(captureCalls[0]!.optimizeForSpeed, true);
    assert.equal((redacted.data as { redactedRegions?: number }).redactedRegions, 1);
  } finally {
    runtime.close();
    shutdownPngWorker();
  }
});
