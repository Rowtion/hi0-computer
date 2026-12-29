import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import {
  computeLumaBlockGridChangeRatio,
  decodeJpegLumaBlockGrid,
  encodeJPEG,
  type RgbaBufferImage,
} from '../src/image-codec.js';
import {
  LiveVisionStreamer,
  type LiveVisionState,
} from '../src/live/live-vision-streamer.js';
import type { LiveReflexHostBrowserLike } from '../src/managed-live-reflex.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';

function makeUiCanvasRgba(
  width = 320,
  height = 200,
  baseR = 26,
  baseG = 30,
  baseB = 40,
): RgbaBufferImage {
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      // Rich non-uniform UI texture (header bar, sidebar, grid lines, subtle gradient)
      // so Huffman scan bytes shift downstream whenever an early pixel mutates!
      const header = y < 28 ? 18 : 0;
      const sidebar = x < 64 ? 10 : 0;
      const grid = (x % 24 === 0 || y % 20 === 0) ? 14 : 0;
      const gradX = Math.floor((x * 24) / width);
      const gradY = Math.floor((y * 20) / height);
      data[idx] = Math.min(255, baseR + header + sidebar + grid + gradX);
      data[idx + 1] = Math.min(255, baseG + header + grid + gradY);
      data[idx + 2] = Math.min(255, baseB + sidebar + grid + ((x ^ y) & 7));
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function paintRect(
  img: RgbaBufferImage,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  const xEnd = Math.min(img.width, rx + rw);
  const yEnd = Math.min(img.height, ry + rh);
  for (let y = Math.max(0, ry); y < yEnd; y += 1) {
    for (let x = Math.max(0, rx); x < xEnd; x += 1) {
      const idx = (y * img.width + x) * 4;
      img.data[idx] = r;
      img.data[idx + 1] = g;
      img.data[idx + 2] = b;
      img.data[idx + 3] = 255;
    }
  }
}

function cloneRgba(img: RgbaBufferImage): RgbaBufferImage {
  const copy = new Uint8Array(new ArrayBuffer(img.data.byteLength));
  copy.set(img.data);
  return { width: img.width, height: img.height, data: copy };
}

function makeRealJpeg(seed: number, width = 320, height = 200, quality = 62): Buffer {
  const img = makeUiCanvasRgba(
    width,
    height,
    (seed * 37) % 180 + 20,
    (seed * 53) % 180 + 20,
    (seed * 71) % 180 + 20,
  );
  return encodeJPEG(img, quality);
}

function makeMockShadow(params: {
  getFrameData: () => Buffer;
  onCommit?: (fn: (seq: number) => void) => () => void;
}): ShadowCompositor {
  return {
    windows: () => [{ id: 1, hidden: false, minimized: false, width: 800, height: 600 }],
    onCommit: params.onCommit ?? (() => () => undefined),
    screenshotEncoded: async () => ({
      data: params.getFrameData(),
      mimeType: 'image/jpeg',
    }),
  } as unknown as ShadowCompositor;
}

describe('LiveVisionStreamer — event-driven dirty gate, (targetId, seq) cache, standby, privacy fence', () => {
  it('downscales a static browser screencast ONCE across 10 ticks using (targetId, seq) cache and never re-sends identical frames', async () => {
    let nowMs = 1_000;
    const frameBuf = makeRealJpeg(1, 640, 400, 70);
    let downscaleCalls = 0;
    const sentFrames: string[] = [];
    const browserListeners = new Set<(info: { targetId: string; seq: number }) => void>();

    const hostBrowser: LiveReflexHostBrowserLike = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-static',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      getLatestScreencastJpeg: () => ({
        buffer: frameBuf,
        // Even if updatedAt changes every call (the old bug!), (targetId, seq) stays identical!
        updatedAt: nowMs,
        live: true,
        targetId: 'tab-static',
        seq: 42,
      }),
      onScreencastFrame: (listener) => {
        browserListeners.add(listener);
        return () => browserListeners.delete(listener);
      },
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [],
      cdpCommand: async <T = unknown>() => ({ ok: true, result: {} as T }),
    };

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_vision_1',
      isConnected: () => true,
      isCleanedUp: () => false,
      hostBrowser,
      now: () => nowMs,
      minIntervalMs: 50,
      idleStandbyMs: 30_000,
      downscaleJpeg: async (buf) => {
        downscaleCalls += 1;
        return buf.toString('base64');
      },
      sendVideoFrame: (frame) => {
        sentFrames.push(frame.data);
        return true;
      },
    });

    // Initial capture + 9 repeated ticks with identical (targetId='tab-static', seq=42)
    await streamer.pushImmediateFrame();
    for (let i = 0; i < 9; i += 1) {
      nowMs += 1_000;
      await streamer.tick(false);
    }

    assert.equal(downscaleCalls, 1, 'Static screencast must call downscaleJpeg exactly ONCE across 10 ticks');
    assert.equal(sentFrames.length, 1, 'Static screencast must send exactly 1 frame upstream');

    // Now advance seq to 43 with distinct pixel payload -> downscales once more & sends 2nd frame
    const updatedBuf = makeRealJpeg(4, 640, 400, 70);
    hostBrowser.getLatestScreencastJpeg = () => ({
      buffer: updatedBuf,
      updatedAt: nowMs,
      live: true,
      targetId: 'tab-static',
      seq: 43,
    });
    for (const listener of browserListeners) {
      listener({ targetId: 'tab-static', seq: 43 });
    }
    nowMs += 1_000;
    await streamer.tick(false);

    assert.equal(downscaleCalls, 2);
    assert.equal(sentFrames.length, 2);

    streamer.stop();
  });

  it('sends 0 extra frames when ShadowCompositor.commitSeq is unchanged and suppresses real-JPEG 1-pixel blinking cursor micro-flicker while idle', async () => {
    let nowMs = 10_000;
    let commitSeq = 1;
    const baseCanvas = makeUiCanvasRgba(320, 200, 24, 28, 36);
    const baseJpeg = encodeJPEG(baseCanvas, 62);
    let frameData = baseJpeg;
    const sentFrames: string[] = [];
    const commitListeners = new Set<(seq: number) => void>();

    const mockShadow = makeMockShadow({
      getFrameData: () => frameData,
      onCommit: (fn) => {
        commitListeners.add(fn);
        return () => commitListeners.delete(fn);
      },
    });

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_wayland_1',
      isConnected: () => true,
      isCleanedUp: () => false,
      getShadow: () => mockShadow,
      now: () => nowMs,
      minIntervalMs: 50,
      idleStandbyMs: 30_000,
      sendVideoFrame: (frame) => {
        sentFrames.push(frame.data);
        return true;
      },
    });

    streamer.start();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentFrames.length, 1);

    // 5 ticks with unchanged commitSeq -> 0 extra frames!
    for (let i = 0; i < 5; i += 1) {
      nowMs += 1_000;
      await streamer.tick(false);
    }
    assert.equal(sentFrames.length, 1, 'Unchanged ShadowCompositor.commitSeq must send 0 extra frames');

    // Simulate REAL-JPEG 1-pixel blinking cursor near top-left (3, 3):
    // Huffman bit-shifting perturbs >30% of downstream compressed scan bytes,
    // yet decoded 8x8 luma block diff is <= 1/1000 = 0.1% (< 1.5%) and MUST be suppressed!
    const cursor1pxCanvas = cloneRgba(baseCanvas);
    paintRect(cursor1pxCanvas, 3, 3, 1, 1, 255, 255, 255);
    const cursor1pxJpeg = encodeJPEG(cursor1pxCanvas, 62);

    // Verify the test exercises real Huffman scan perturbation (would defeat raw-byte sampling!)
    const minLen = Math.min(baseJpeg.length, cursor1pxJpeg.length);
    let rawDiffBytes = 0;
    for (let i = 0; i < minLen; i += 1) {
      if (baseJpeg[i] !== cursor1pxJpeg[i]) rawDiffBytes += 1;
    }
    assert.ok(
      rawDiffBytes / minLen > 0.25,
      `Expected real-JPEG Huffman shift on 1px cursor (>25% raw bytes differing), got ${((rawDiffBytes / minLen) * 100).toFixed(1)}%`,
    );

    const gridA = decodeJpegLumaBlockGrid(baseJpeg);
    const gridCursor = decodeJpegLumaBlockGrid(cursor1pxJpeg);
    assert.ok(gridA && gridCursor, 'Real encoded JPEGs must decode into 8x8 luma block grids');
    const cursorBlockRatio = computeLumaBlockGridChangeRatio(gridA, gridCursor);
    assert.ok(
      cursorBlockRatio < 0.015,
      `Expected 1px cursor blink decoded block change ratio < 1.5%, got ${(cursorBlockRatio * 100).toFixed(2)}%`,
    );

    frameData = cursor1pxJpeg;
    commitSeq = 2;
    for (const fn of commitListeners) fn(commitSeq);
    nowMs += 1_000;
    await streamer.tick(false);
    assert.equal(sentFrames.length, 1, 'Real-JPEG 1-pixel cursor blink must be suppressed while idle');

    // Also verify a 2x14px text caret blink stays well below 1.5% and is suppressed
    const caretCanvas = cloneRgba(baseCanvas);
    paintRect(caretCanvas, 18, 12, 2, 14, 248, 250, 252);
    const caretJpeg = encodeJPEG(caretCanvas, 62);
    const gridCaret = decodeJpegLumaBlockGrid(caretJpeg);
    assert.ok(gridCaret);
    assert.ok(computeLumaBlockGridChangeRatio(gridA, gridCaret) < 0.015);
    frameData = caretJpeg;
    commitSeq = 3;
    for (const fn of commitListeners) fn(commitSeq);
    nowMs += 1_000;
    await streamer.tick(false);
    assert.equal(sentFrames.length, 1, 'Real-JPEG 2x14px text caret blink must be suppressed while idle');

    // Real UI mutation (e.g., toast/dialog panel 120x64px) -> > 1.5% decoded blocks change -> streams immediately!
    const modalCanvas = cloneRgba(baseCanvas);
    paintRect(modalCanvas, 90, 60, 120, 64, 240, 244, 250);
    paintRect(modalCanvas, 102, 74, 88, 10, 30, 64, 175);
    const modalJpeg = encodeJPEG(modalCanvas, 62);
    const gridModal = decodeJpegLumaBlockGrid(modalJpeg);
    assert.ok(gridModal);
    const modalBlockRatio = computeLumaBlockGridChangeRatio(gridA, gridModal);
    assert.ok(
      modalBlockRatio >= 0.08,
      `Expected real UI dialog mutation decoded block ratio >= 8%, got ${(modalBlockRatio * 100).toFixed(2)}%`,
    );

    frameData = modalJpeg;
    commitSeq = 4;
    nowMs += 1_000;
    for (const fn of commitListeners) fn(commitSeq);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentFrames.length, 2, 'Significant real-JPEG UI mutation must stream immediately via onCommit');

    streamer.stop();
  });

  it('decodes real JPEGs robustly across qualities, fails open on undecodable buffers, and detects iso-luminant AC pattern changes', () => {
    const baseCanvas = makeUiCanvasRgba(160, 120, 96, 96, 96);
    const q58 = encodeJPEG(baseCanvas, 58);
    const q72 = encodeJPEG(baseCanvas, 72);
    const g58 = decodeJpegLumaBlockGrid(q58);
    const g72 = decodeJpegLumaBlockGrid(q72);
    assert.ok(g58 && g72);
    assert.equal(g58.blockCols, 20);
    assert.equal(g58.blockRows, 15);
    assert.ok(
      computeLumaBlockGridChangeRatio(g58, g72) < 0.015,
      'Identical pixels encoded at q58 vs q72 should have near-zero decoded luma block drift',
    );

    // Non-JPEG / corrupt buffers return null (never silently misclassified as unchanged)
    assert.equal(decodeJpegLumaBlockGrid(Buffer.from('not-a-jpeg')), null);
    const truncated = q58.subarray(0, 32);
    assert.equal(decodeJpegLumaBlockGrid(truncated), null);

    // Iso-luminant high-contrast checkerboard replacing flat gray (same mean luma ~128, different AC energy)
    const flatGray = makeUiCanvasRgba(160, 120, 128, 128, 128);
    paintRect(flatGray, 0, 0, 160, 120, 128, 128, 128);
    const checker = cloneRgba(flatGray);
    for (let y = 24; y < 88; y += 1) {
      for (let x = 32; x < 128; x += 1) {
        const v = ((x >> 1) + (y >> 1)) % 2 === 0 ? 228 : 28;
        const idx = (y * checker.width + x) * 4;
        checker.data[idx] = v;
        checker.data[idx + 1] = v;
        checker.data[idx + 2] = v;
      }
    }
    const gFlat = decodeJpegLumaBlockGrid(encodeJPEG(flatGray, 62))!;
    const gChecker = decodeJpegLumaBlockGrid(encodeJPEG(checker, 62))!;
    assert.ok(
      computeLumaBlockGridChangeRatio(gFlat, gChecker) >= 0.25,
      'Iso-luminant AC pattern change must still exceed micro-flicker threshold',
    );

    // High-contrast text/code UI across quality tiers (q42 vs q58 vs q72) must NOT false-positive!
    const textUi = makeUiCanvasRgba(320, 200, 22, 22, 22);
    for (let y = 0; y < 200; y += 1) {
      for (let x = 0; x < 320; x += 1) {
        const idx = (y * 320 + x) * 4;
        const isTextRow = y % 14 >= 3 && y % 14 <= 10;
        const isStroke = isTextRow && (x % 5 === 0 || (x % 7 === 1 && y % 3 === 0));
        const v = isStroke ? 240 : 22;
        textUi.data[idx] = v;
        textUi.data[idx + 1] = v;
        textUi.data[idx + 2] = v;
      }
    }
    const gText42 = decodeJpegLumaBlockGrid(encodeJPEG(textUi, 42))!;
    const gText58 = decodeJpegLumaBlockGrid(encodeJPEG(textUi, 58))!;
    const gText72 = decodeJpegLumaBlockGrid(encodeJPEG(textUi, 72))!;
    assert.ok(
      computeLumaBlockGridChangeRatio(gText58, gText72) < 0.015,
      'High-contrast text UI at q58 vs q72 must stay quality-invariant (< 1.5%)',
    );
    assert.ok(
      computeLumaBlockGridChangeRatio(gText42, gText58) < 0.015,
      'High-contrast text UI at q42 vs q58 must stay quality-invariant (< 1.5%)',
    );

    // Iso-luminant chroma-only mutation (vivid blue -> vivid red-orange at identical Y ~ 104) MUST be detected!
    const blueBanner = makeUiCanvasRgba(160, 120, 0, 128, 255);
    paintRect(blueBanner, 0, 0, 160, 120, 0, 128, 255);
    const redBanner = makeUiCanvasRgba(160, 120, 255, 48, 0);
    paintRect(redBanner, 0, 0, 160, 120, 255, 48, 0);
    const gBlue = decodeJpegLumaBlockGrid(encodeJPEG(blueBanner, 62))!;
    const gRed = decodeJpegLumaBlockGrid(encodeJPEG(redBanner, 62))!;
    assert.ok(
      computeLumaBlockGridChangeRatio(gBlue, gRed) >= 0.9,
      'Iso-luminant chroma-only color shift must be detected via Cb/Cr DC grid',
    );

    // Non-multiple-of-16 dimensions decode cleanly
    const oddImg = makeUiCanvasRgba(317, 193, 40, 48, 60);
    const gOdd = decodeJpegLumaBlockGrid(encodeJPEG(oddImg, 62));
    assert.ok(gOdd);
    assert.equal(gOdd.blockCols, 40);
    assert.equal(gOdd.blockRows, 25);

    // Corrupt DRI restart interval without matching RST0 marker fails open (returns null)
    const sosIdx = q58.indexOf(Buffer.from([0xff, 0xda]));
    assert.ok(sosIdx > 2);
    const driSeg = Buffer.from([0xff, 0xdd, 0x00, 0x04, 0x00, 0x01]);
    const corruptDriJpeg = Buffer.concat([q58.subarray(0, sosIdx), driSeg, q58.subarray(sosIdx)]);
    assert.equal(
      decodeJpegLumaBlockGrid(corruptDriJpeg),
      null,
      'Missing RST marker when DRI is active must fail open (return null)',
    );
  });

  it('transitions to standby after 30s idle, stops streaming, and wakes immediately on activity with fresh frame', async () => {
    let nowMs = 50_000;
    let frameData = makeRealJpeg(2);
    const states: LiveVisionState[] = [];
    const sentFrames: string[] = [];

    const mockShadow = makeMockShadow({
      getFrameData: () => frameData,
    });

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_standby',
      isConnected: () => true,
      isCleanedUp: () => false,
      getShadow: () => mockShadow,
      now: () => nowMs,
      minIntervalMs: 50,
      idleStandbyMs: 30_000,
      onStateChange: (s) => states.push(s),
      sendVideoFrame: (frame) => {
        sentFrames.push(frame.data);
        return true;
      },
    });

    streamer.start();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(streamer.currentState, 'active');
    assert.equal(sentFrames.length, 1);

    // Advance 31s with zero user activity -> enters standby & suppresses frames
    nowMs += 31_000;
    frameData = makeRealJpeg(5);
    await streamer.tick(false);
    assert.equal(streamer.currentState, 'standby');
    assert.ok(states.includes('standby'));
    assert.equal(sentFrames.length, 1, 'Standby mode must not stream frames upstream');

    // User speaks or triggers a tool -> wakes immediately to active & pushes fresh frame!
    nowMs += 500;
    streamer.markActivity({ pushIfWoken: true });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(streamer.currentState, 'active');
    assert.equal(states[states.length - 1], 'active');
    assert.equal(sentFrames.length, 2, 'Waking from standby must push a fresh frame immediately');

    streamer.stop();
  });

  it('enforces hard privacy fence during locked HUMAN_TAKEOVER / AWAITING_HUMAN (strictly 0 frames)', async () => {
    const arbiter = new InputArbiter();
    arbiter.takeover('local-console', { locked: true });
    const states: LiveVisionState[] = [];
    const sentFrames: string[] = [];

    const mockShadow = makeMockShadow({
      getFrameData: () => makeRealJpeg(3),
    });

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_privacy',
      isConnected: () => true,
      isCleanedUp: () => false,
      arbiter,
      getShadow: () => mockShadow,
      onStateChange: (s) => states.push(s),
      sendVideoFrame: (frame) => {
        sentFrames.push(frame.data);
        return true;
      },
    });

    await streamer.pushImmediateFrame();
    await streamer.tick(true);
    assert.equal(streamer.currentState, 'paused_privacy');
    assert.ok(states.includes('paused_privacy'));
    assert.equal(sentFrames.length, 0, 'Privacy takeover must strictly send 0 video frames');

    // Unlock takeover -> resumes active & streams frame
    arbiter.handback('local-console');
    await streamer.pushImmediateFrame();
    assert.equal(streamer.currentState, 'active');
    assert.equal(sentFrames.length, 1);

    streamer.stop();
  });

  it('never spin-loops when capture returns null or sendVideoFrame rejects, and detects browser tab switches with lower seq', async () => {
    let captureCount = 0;
    const commitListeners = new Set<(seq: number) => void>();
    const shadowEmpty = {
      windows: () => [],
      screenshotEncoded: async () => {
        captureCount += 1;
        return null;
      },
      onCommit: (fn: (seq: number) => void) => {
        commitListeners.add(fn);
        return () => commitListeners.delete(fn);
      },
    } as unknown as ShadowCompositor;

    let browserSeq = 10;
    let browserTarget = 'tab_a';
    let browserBuf = makeRealJpeg(1);
    const frameListeners = new Set<(info: { targetId: string; seq: number }) => void>();
    let browserRunning = false;
    let sendAccepts = false;
    const sentFrames: string[] = [];

    const mockBrowser = {
      isRunning: () => browserRunning,
      shouldPreferForDesktopScreenshot: () => browserRunning,
      getActiveTabId: () => browserTarget,
      getLatestScreencastJpeg: () =>
        browserRunning
          ? {
              buffer: browserBuf,
              updatedAt: Date.now(),
              live: true,
              capturedAt: Date.now(),
              targetId: browserTarget,
              seq: browserSeq,
            }
          : null,
      onScreencastFrame: (fn: (info: { targetId: string; seq: number }) => void) => {
        frameListeners.add(fn);
        return () => frameListeners.delete(fn);
      },
      cdpCommand: async () => ({ ok: false }),
    } as unknown as LiveReflexHostBrowserLike;

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_nospin',
      isConnected: () => true,
      isCleanedUp: () => false,
      getShadow: () => shadowEmpty,
      hostBrowser: mockBrowser,
      minIntervalMs: 30,
      sendVideoFrame: (frame) => {
        captureCount += 1;
        if (!sendAccepts) return false;
        sentFrames.push(frame.data);
        return true;
      },
    });

    streamer.start();
    // 1. Emit dirty Wayland commit when stage has 0 windows (capture returns null) -> must NOT spin-loop!
    for (const fn of commitListeners) fn(1);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(captureCount, 0, 'Empty stage returning null frame must consume dirty seq with zero spin-loop');

    // 2. Browser frame arrives while sendVideoFrame returns false -> must NOT spin-loop at 0ms!
    browserRunning = true;
    for (const fn of frameListeners) fn({ targetId: 'tab_a', seq: 10 });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(captureCount <= 2, `Expected bounded attempts when sendVideoFrame rejects, got ${captureCount}`);

    // 3. Accept send, then switch to tab_b with a LOWER seq (seq=2 < 10) -> must detect dirty & push!
    sendAccepts = true;
    await new Promise((r) => setTimeout(r, 40));
    for (const fn of frameListeners) fn({ targetId: 'tab_a', seq: 11 });
    browserSeq = 11;
    browserBuf = makeRealJpeg(2);
    await new Promise((r) => setTimeout(r, 50));
    const afterTabA = sentFrames.length;
    assert.ok(afterTabA >= 1);

    browserTarget = 'tab_b';
    browserSeq = 2;
    browserBuf = makeRealJpeg(6);
    for (const fn of frameListeners) fn({ targetId: 'tab_b', seq: 2 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sentFrames.length, afterTabA + 1, 'Switching to a tab with lower seq must still trigger dirty frame push');

    streamer.stop();
  });

  it('retries and delivers the same dirty sequence after a one-shot sendVideoFrame rejection without a new commit', async () => {
    let frameData = makeRealJpeg(10);
    const commitListeners = new Set<(seq: number) => void>();
    const sentFrames: string[] = [];
    let sendAttempts = 0;
    let rejectNext = false;

    const mockShadow = makeMockShadow({
      getFrameData: () => frameData,
      onCommit: (fn) => {
        commitListeners.add(fn);
        return () => commitListeners.delete(fn);
      },
    });

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_retry_oneshot',
      isConnected: () => true,
      isCleanedUp: () => false,
      getShadow: () => mockShadow,
      minIntervalMs: 25,
      idleStandbyMs: 30_000,
      sendVideoFrame: (frame) => {
        sendAttempts += 1;
        if (rejectNext) {
          rejectNext = false;
          return false;
        }
        sentFrames.push(frame.data);
        return true;
      },
    });

    streamer.start();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(sentFrames.length, 1);
    assert.equal(sendAttempts, 1);

    const updatedFrame = makeRealJpeg(11);
    frameData = updatedFrame;
    rejectNext = true;
    for (const fn of commitListeners) fn(2);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sendAttempts, 3, 'One-shot rejection must retry once and succeed without a new commit');
    assert.equal(sentFrames.length, 2, 'Retried dirty sequence must be delivered upstream');
    assert.equal(sentFrames[1], updatedFrame.toString('base64'));

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sendAttempts, 3, 'No additional retries should fire after dirty sequence is delivered');

    streamer.stop();
  });

  it('stops retrying after the consecutive rejection cap and resumes on a newer commit', async () => {
    let frameData = makeRealJpeg(12);
    const commitListeners = new Set<(seq: number) => void>();
    const sentFrames: string[] = [];
    let sendAccepts = true;
    let rejectedAttempts = 0;

    const mockShadow = makeMockShadow({
      getFrameData: () => frameData,
      onCommit: (fn) => {
        commitListeners.add(fn);
        return () => commitListeners.delete(fn);
      },
    });

    const streamer = new LiveVisionStreamer({
      getSessionId: () => 'sess_retry_cap',
      isConnected: () => true,
      isCleanedUp: () => false,
      getShadow: () => mockShadow,
      minIntervalMs: 25,
      idleStandbyMs: 30_000,
      sendVideoFrame: (frame) => {
        if (!sendAccepts) {
          rejectedAttempts += 1;
          return false;
        }
        sentFrames.push(frame.data);
        return true;
      },
    });

    streamer.start();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(sentFrames.length, 1);

    // Sustained rejection on seq=2 -> 1 initial attempt + 5 exponential backoff retries (25+50+100+200+400 = 775ms)
    sendAccepts = false;
    frameData = makeRealJpeg(13);
    for (const fn of commitListeners) fn(2);

    const deadline = Date.now() + 1_500;
    while (rejectedAttempts < 6 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(rejectedAttempts, 6, 'Expected 1 initial attempt plus 5 bounded backoff retries');

    // Wait beyond what a 6th retry (800ms) would start to confirm retries have stopped
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(rejectedAttempts, 6, 'Retries must stop after hitting the consecutive rejection cap');
    assert.equal(sentFrames.length, 1);

    // Re-enable sends and emit a newer commit seq=3 -> must deliver immediately
    sendAccepts = true;
    const recoveredFrame = makeRealJpeg(14);
    frameData = recoveredFrame;
    for (const fn of commitListeners) fn(3);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sentFrames.length, 2, 'Newer commit after cap exhaustion must resume delivery');
    assert.equal(sentFrames[1], recoveredFrame.toString('base64'));

    streamer.stop();
  });

  it('cancels pending rejection retries on stop(), reset(), standby, and paused_privacy', async () => {
    const runCancellationCase = async (
      mode: 'stop' | 'reset' | 'standby' | 'paused_privacy',
    ): Promise<void> => {
      let nowMs = 10_000;
      let frameData = makeRealJpeg(20);
      const commitListeners = new Set<(seq: number) => void>();
      const arbiter = new InputArbiter();
      let rejectSends = false;
      let rejectedAttempts = 0;

      const mockShadow = makeMockShadow({
        getFrameData: () => frameData,
        onCommit: (fn) => {
          commitListeners.add(fn);
          return () => commitListeners.delete(fn);
        },
      });

      const streamer = new LiveVisionStreamer({
        getSessionId: () => `sess_cancel_${mode}`,
        isConnected: () => true,
        isCleanedUp: () => false,
        arbiter,
        getShadow: () => mockShadow,
        now: () => nowMs,
        minIntervalMs: 45,
        idleStandbyMs: 1_000,
        sendVideoFrame: () => {
          if (rejectSends) {
            rejectedAttempts += 1;
            return false;
          }
          return true;
        },
      });

      streamer.start();
      await new Promise((r) => setTimeout(r, 20));

      nowMs += 100;
      rejectSends = true;
      frameData = makeRealJpeg(21);
      for (const fn of commitListeners) fn(2);

      // Wait briefly for the initial rejected attempt to schedule the 45ms backoff timer
      const waitFirst = Date.now() + 200;
      while (rejectedAttempts < 1 && Date.now() < waitFirst) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(rejectedAttempts, 1, `Expected initial rejection before ${mode}`);

      if (mode === 'stop') {
        streamer.stop();
      } else if (mode === 'reset') {
        streamer.reset();
      } else if (mode === 'standby') {
        nowMs += 2_000;
      } else if (mode === 'paused_privacy') {
        arbiter.takeover('local-console', { locked: true });
      }

      await new Promise((r) => setTimeout(r, 110));
      assert.equal(
        rejectedAttempts,
        1,
        `Pending rejection retry must not fire after ${mode}`,
      );
      if (mode === 'standby') {
        assert.equal(streamer.currentState, 'standby');
      } else if (mode === 'paused_privacy') {
        assert.equal(streamer.currentState, 'paused_privacy');
      }

      streamer.stop();
    };

    await runCancellationCase('stop');
    await runCancellationCase('reset');
    await runCancellationCase('standby');
    await runCancellationCase('paused_privacy');
  });
});
