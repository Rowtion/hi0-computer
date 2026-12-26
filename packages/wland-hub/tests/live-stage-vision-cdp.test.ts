import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES } from '@hi0/managed-agent';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { detectHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  type HostBrowserLike,
} from '../src/host-browser-routes.js';
import {
  buildStageVisionCaptureParams,
  buildStageVisionViewportSignature,
  createManagedLiveWebSocketController,
  STAGE_VISION_CDP_LADDER,
  StageVisionRungCache,
} from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';
import type { CdpCommandResult } from '../src/vm-driver.js';

const DETECTED_HOST_BROWSER = detectHostBrowser();

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-stage-vision-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function makeFakeJpegBase64(byteLength: number): string {
  const buf = Buffer.alloc(byteLength, 0xaa);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[byteLength - 2] = 0xff;
  buf[byteLength - 1] = 0xd9;
  return buf.toString('base64');
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('DPR-aware stage vision CDP capture ladder', () => {
  it('computes DPR-normalized full-viewport clip.scale with optimizeForSpeed and fromSurface', () => {
    const [primary, fallback, safety] = STAGE_VISION_CDP_LADDER;
    assert.ok(primary && fallback && safety, 'expected 3 adaptive ladder rungs');

    // DPR 2 (Retina 1280x800 -> physical 2560x1600): scale divided by 2 -> 0.25, 0.18, 0.14
    const dpr2Primary = buildStageVisionCaptureParams(primary, { width: 1280, height: 800, dpr: 2 });
    assert.deepEqual(dpr2Primary, {
      format: 'jpeg',
      quality: primary.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.25 },
    });

    const dpr2Fallback = buildStageVisionCaptureParams(fallback, { width: 1280, height: 800, dpr: 2 });
    assert.deepEqual(dpr2Fallback.clip, { x: 0, y: 0, width: 1280, height: 800, scale: 0.18 });

    const dpr2Safety = buildStageVisionCaptureParams(safety, { width: 1280, height: 800, dpr: 2 });
    assert.deepEqual(dpr2Safety.clip, { x: 0, y: 0, width: 1280, height: 800, scale: 0.14 });

    // DPR 1 (1280x800): scale divided by 1 -> 0.5, 0.36, 0.28
    const dpr1Primary = buildStageVisionCaptureParams(primary, { width: 1280, height: 800, dpr: 1 });
    assert.deepEqual(dpr1Primary.clip, { x: 0, y: 0, width: 1280, height: 800, scale: 0.5 });

    // Fractional DPR (1.5): scale = 0.5 / 1.5 = 0.3333
    const dpr15Primary = buildStageVisionCaptureParams(primary, { width: 1440, height: 900, dpr: 1.5 });
    assert.deepEqual(dpr15Primary.clip, { x: 0, y: 0, width: 1440, height: 900, scale: 0.3333 });

    // Missing viewport omits clip while preserving optimizeForSpeed and fromSurface
    const noViewport = buildStageVisionCaptureParams(primary, null);
    assert.deepEqual(noViewport, {
      format: 'jpeg',
      quality: primary.quality,
      fromSurface: true,
      optimizeForSpeed: true,
    });
    assert.equal(buildStageVisionViewportSignature(null), 'unknown');
    assert.equal(
      buildStageVisionViewportSignature({ width: 1280, height: 800, dpr: 2 }),
      '1280x800@2',
    );
  });

  it('caches working rung per tab ID and promotes back to rung 0 on URL or viewport change', () => {
    const cache = new StageVisionRungCache();
    const vp2 = buildStageVisionViewportSignature({ width: 1280, height: 800, dpr: 2 });
    const vp1 = buildStageVisionViewportSignature({ width: 1280, height: 800, dpr: 1 });

    // Unseen tab starts at rung 0
    assert.equal(cache.getStartRungIndex('tab-a', vp2, 'https://dash.example/'), 0);

    // Record rung 1 for tab-a
    cache.recordWorkingRung('tab-a', vp2, 'https://dash.example/', 1);
    assert.equal(cache.getStartRungIndex('tab-a', vp2, 'https://dash.example/'), 1);

    // Independent tab-b still starts at rung 0
    assert.equal(cache.getStartRungIndex('tab-b', vp2, 'https://article.example/'), 0);
    cache.recordWorkingRung('tab-b', vp2, 'https://article.example/', 2);
    assert.equal(cache.getStartRungIndex('tab-b', vp2, 'https://article.example/'), 2);
    assert.equal(cache.getStartRungIndex('tab-a', vp2, 'https://dash.example/'), 1);

    // URL change on tab-a promotes back to rung 0
    assert.equal(cache.getStartRungIndex('tab-a', vp2, 'https://dash.example/settings'), 0);

    // Viewport/DPR change on tab-b promotes back to rung 0
    assert.equal(cache.getStartRungIndex('tab-b', vp1, 'https://article.example/'), 0);
  });

  it('HostBrowserRuntimeBridge exposes viewport and active tab URL from HostBrowserLike', () => {
    let activeUrl: string | null = 'https://dashboard.example/metrics';
    let currentViewport = { width: 1280, height: 800, dpr: 2 };

    const stubBrowser = {
      isAvailable: () => true,
      isRunning: () => true,
      getViewport: () => ({ ...currentViewport }),
      getActiveTabUrl: () => activeUrl,
      getStatus: () => ({
        ok: true as const,
        backend: 'host-cdp' as const,
        available: true,
        running: true,
        activeTabId: 'T1',
        tabCount: 1,
        viewport: { ...currentViewport },
        binary: null,
        pid: 1234,
        debugPort: 9222,
      }),
    } as unknown as HostBrowserLike;

    const ctrl = createHostBrowserRouteController({
      hostBrowser: stubBrowser,
      canForwardInput: () => true,
      shadowClientId: 'test',
      isValidShadowAuthToken: () => true,
      readJsonBody: async () => ({}),
      sendJson: () => undefined,
    });

    const bridge = ctrl.getRuntimeBridge();
    assert.deepEqual(bridge.getViewport?.(), { width: 1280, height: 800, dpr: 2 });
    assert.equal(bridge.getActiveTabUrl?.(), 'https://dashboard.example/metrics');

    currentViewport = { width: 1440, height: 900, dpr: 1 };
    activeUrl = 'https://article.example/post';
    assert.deepEqual(bridge.getViewport?.(), { width: 1440, height: 900, dpr: 1 });
    assert.equal(bridge.getActiveTabUrl?.(), 'https://article.example/post');
  });

  it('captureCompactStageJpeg adapts down on oversized primary frame, caches rung, and resets on URL/viewport change', async () => {
    const tmpDir = makeTempDir('adaptive-ws');

    const upstreamVideoFrames: Array<Record<string, unknown>> = [];
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_adapt_1' }));
        } else if (msg.event_type === 'input.video.append') {
          upstreamVideoFrames.push(msg);
        }
      });
    });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: join(tmpDir, 'data'),
      workspaceDir: join(tmpDir, 'workspace'),
      initialControlState: 'AGENT_CONTROL',
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyAdaptiveVisionTest0000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let activeTabId = 'tab-dense';
    let activeTabUrl = 'https://dense.example/dashboard';
    let currentViewport = { width: 1280, height: 800, dpr: 2 };
    let primaryOversized = true;

    const captureCalls: Array<Record<string, unknown>> = [];
    const oversizedJpeg = makeFakeJpegBase64(GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES + 2_048);
    const compactJpeg = makeFakeJpegBase64(24_000);

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;

    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      stageVisionIntervalMs: 120,
      stageVisionCdpTimeoutMs: 500,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => activeTabId,
        getActiveTabUrl: () => activeTabUrl,
        getViewport: () => ({ ...currentViewport }),
        shouldPreferForDesktopScreenshot: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: activeTabId, type: 'page', title: 'Dense', url: activeTabUrl },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<CdpCommandResult<T>> => {
          if (method === 'Page.captureScreenshot') {
            captureCalls.push({ ...(params ?? {}) });
            const quality = Number(params?.quality ?? 40);
            const data = primaryOversized && quality >= 40 ? oversizedJpeg : compactJpeg;
            return { ok: true, result: { data } as T };
          }
          return { ok: true, result: {} as T };
        },
      },
    });

    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      clientWs.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; error?: string };
        if (m.type === 'live.ready') resolveReady();
        if (m.type === 'live.error') rejectReady(new Error(m.error));
      });
      clientWs.once('error', rejectReady);
    });

    // Wait for 2 delivered frames:
    // Frame 1: tries rung 0 (oversized, scale=0.25, q=40) -> falls back to rung 1 (scale=0.18, q=28) -> 2 calls
    // Frame 2: starts directly at cached rung 1 (scale=0.18, q=28) -> 1 call (total 3 calls)
    await waitForCondition(
      () => upstreamVideoFrames.length >= 2,
      2_500,
      '2 adapted frames',
    );
    assert.equal(captureCalls.length, 3, `expected 2 calls on tick 1 + 1 cached call on tick 2, got ${captureCalls.length}`);
    assert.deepEqual(captureCalls[0], {
      format: 'jpeg',
      quality: STAGE_VISION_CDP_LADDER[0]!.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.25 },
    });
    assert.deepEqual(captureCalls[1], {
      format: 'jpeg',
      quality: STAGE_VISION_CDP_LADDER[1]!.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.18 },
    });
    assert.deepEqual(captureCalls[2], {
      format: 'jpeg',
      quality: STAGE_VISION_CDP_LADDER[1]!.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.18 },
    });

    // Navigate active tab to a lighter URL -> promotes back to rung 0
    primaryOversized = false;
    activeTabUrl = 'https://sparse.example/article';
    const framesBeforeUrlChange = upstreamVideoFrames.length;
    const callsBeforeUrlChange = captureCalls.length;
    await waitForCondition(
      () => upstreamVideoFrames.length >= framesBeforeUrlChange + 1,
      2_000,
      'frame after URL change',
    );
    const postNavCall = captureCalls[callsBeforeUrlChange];
    assert.deepEqual(postNavCall, {
      format: 'jpeg',
      quality: STAGE_VISION_CDP_LADDER[0]!.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.25 },
    });

    // Resize viewport to 1440x900 @ DPR 1 -> updates clip dimensions and scale to 0.5
    currentViewport = { width: 1440, height: 900, dpr: 1 };
    const framesBeforeResize = upstreamVideoFrames.length;
    const callsBeforeResize = captureCalls.length;
    await waitForCondition(
      () => upstreamVideoFrames.length >= framesBeforeResize + 1,
      2_000,
      'frame after viewport resize',
    );
    const postResizeCall = captureCalls[callsBeforeResize];
    assert.deepEqual(postResizeCall, {
      format: 'jpeg',
      quality: STAGE_VISION_CDP_LADDER[0]!.quality,
      fromSurface: true,
      optimizeForSpeed: true,
      clip: { x: 0, y: 0, width: 1440, height: 900, scale: 0.5 },
    });

    clientWs.close();
  });

  it(
    'Real headless Chrome: 10 consecutive DPR-aware vision captures with active Page.startScreencast trigger 0 self-heal restarts',
    {
      skip: DETECTED_HOST_BROWSER
        ? false
        : 'No supported Chromium-family host browser binary installed on this machine',
      timeout: 45_000,
    },
    async () => {
      const root = makeTempDir('real-screencast');
      const profileDir = join(root, 'profile');
      const downloadsDir = join(root, 'downloads');
      const spaceDir = join(root, 'space');
      mkdirSync(profileDir, { recursive: true });
      mkdirSync(downloadsDir, { recursive: true });
      mkdirSync(spaceDir, { recursive: true });

      const mgr = new HostBrowserManager({
        profileDir,
        downloadsDir,
        spaceDir,
        egressBrowserPort: 19999,
        extraLaunchArgs: process.platform === 'linux' ? ['--no-sandbox'] : undefined,
        viewport: { width: 1280, height: 800, dpr: 2 },
      });
      closers.push(() => mgr.stop());

      const opened = await mgr.newTab();
      assert.equal(opened.ok, true, `expected newTab to succeed: ${opened.error ?? ''}`);
      const tabId = opened.activeTabId;
      assert.ok(tabId, 'expected activeTabId');

      let screencastFrames = 0;
      const unsub = mgr.subscribeFrames(() => {
        screencastFrames += 1;
      });
      closers.push(async () => unsub());

      await mgr.cdpCommand(
        'Runtime.evaluate',
        {
          expression: `(() => {
            document.body.style.cssText = 'margin:0;font-family:sans-serif;background:#0f172a;color:#e2e8f0;';
            const grid = document.createElement('div');
            grid.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:16px;';
            for (let i = 0; i < 24; i++) {
              const card = document.createElement('div');
              card.style.cssText = 'background:#1e293b;border:1px solid #334155;border-radius:8px;padding:12px;';
              card.innerHTML = '<strong>Metric #' + (i + 1) + '</strong><div id="m' + i + '">$' + (1000 + i * 137) + '.42</div>';
              grid.appendChild(card);
            }
            document.body.innerHTML = '';
            document.body.appendChild(grid);
          })()`,
        },
        tabId,
      );

      await waitForCondition(() => screencastFrames >= 1, 8_000, 'initial screencast frame');
      // Reset self-heal timestamp baseline after initial startup settle
      const mgrInternal = mgr as unknown as { lastScreencastSelfHealAt: number };
      mgrInternal.lastScreencastSelfHealAt = 0;

      const cache = new StageVisionRungCache();
      const capturedBytes: number[] = [];

      for (let tick = 0; tick < 10; tick += 1) {
        // Trigger a live DOM repaint so Page.startScreencast emits concurrent frames
        await mgr.cdpCommand(
          'Runtime.evaluate',
          { expression: `document.getElementById('m0').textContent = 'Tick ' + ${tick};` },
          tabId,
        );
        const activeId = mgr.getStatus().activeTabId;
        const tabUrl = mgr.getActiveTabUrl();
        const viewport = mgr.getViewport();
        const viewportSig = buildStageVisionViewportSignature(viewport);
        const startRung = cache.getStartRungIndex(activeId, viewportSig, tabUrl);

        let deliveredBytes = 0;
        for (let r = startRung; r < STAGE_VISION_CDP_LADDER.length; r += 1) {
          const shot = await mgr.cdpCommand<{ data?: string }>(
            'Page.captureScreenshot',
            buildStageVisionCaptureParams(STAGE_VISION_CDP_LADDER[r]!, viewport),
            undefined,
            { timeoutMs: 2_000 },
          );
          assert.equal(shot.ok, true, `tick ${tick} rung ${r} failed: ${shot.error ?? ''}`);
          const b64 = shot.result?.data ?? '';
          const bytes = Buffer.byteLength(b64, 'base64');
          if (bytes > 0 && bytes <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES) {
            cache.recordWorkingRung(activeId, viewportSig, tabUrl, r);
            deliveredBytes = bytes;
            break;
          }
        }
        assert.ok(
          deliveredBytes > 0 && deliveredBytes <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
          `tick ${tick} expected frame <= ${GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES} bytes, got ${deliveredBytes}`,
        );
        capturedBytes.push(deliveredBytes);
      }

      assert.equal(capturedBytes.length, 10);
      assert.ok(screencastFrames >= 2, `expected active screencast frames during capture, got ${screencastFrames}`);
      assert.equal(
        mgrInternal.lastScreencastSelfHealAt,
        0,
        'full-viewport DPR-aware clip must not trigger screencast aspect-ratio self-heal',
      );
    },
  );
});
