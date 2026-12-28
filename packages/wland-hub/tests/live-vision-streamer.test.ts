import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import {
  LiveVisionStreamer,
  type LiveVisionState,
} from '../src/live/live-vision-streamer.js';
import type { LiveReflexHostBrowserLike } from '../src/managed-live-reflex.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';

function makeJpegBuffer(fillByte: number, size = 50_000): Buffer {
  const buf = Buffer.alloc(size, fillByte);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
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
    const frameBuf = makeJpegBuffer(0x41, 60_000);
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
        return buf.subarray(0, 1024).toString('base64');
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
    const updatedBuf = makeJpegBuffer(0x99, 60_000);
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

  it('sends 0 extra frames when ShadowCompositor.commitSeq is unchanged and suppresses sub-1.5% micro-flicker while idle', async () => {
    let nowMs = 10_000;
    let commitSeq = 1;
    let frameData = makeJpegBuffer(0x20, 8_000);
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

    // Simulate sub-1.5% cursor-blink micro-flicker (flip only 10 bytes out of 8,000 = 0.125%)
    const microFlickerBuf = Buffer.from(frameData);
    for (let k = 100; k < 110; k += 1) {
      microFlickerBuf[k] = 0xfe;
    }
    frameData = microFlickerBuf;
    commitSeq = 2;
    for (const fn of commitListeners) fn(commitSeq);
    nowMs += 1_000;
    await streamer.tick(false);
    assert.equal(sentFrames.length, 1, 'Sub-1.5% micro-flicker must be suppressed while idle');

    // Real visual change (> 20% bytes modified) -> event-driven onCommit listener automatically streams 2nd frame!
    frameData = makeJpegBuffer(0x77, 8_000);
    commitSeq = 3;
    nowMs += 1_000;
    for (const fn of commitListeners) fn(commitSeq);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentFrames.length, 2, 'Significant visual mutation must stream immediately via onCommit');

    streamer.stop();
  });

  it('transitions to standby after 30s idle, stops streaming, and wakes immediately on activity with fresh frame', async () => {
    let nowMs = 50_000;
    let frameData = makeJpegBuffer(0x30, 6_000);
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
    frameData = makeJpegBuffer(0x66, 6_000);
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
      getFrameData: () => makeJpegBuffer(0x55, 4_000),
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
    let browserBuf = makeJpegBuffer(0x11, 5_000);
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
    browserBuf = makeJpegBuffer(0x22, 5_000);
    await new Promise((r) => setTimeout(r, 50));
    const afterTabA = sentFrames.length;
    assert.ok(afterTabA >= 1);

    browserTarget = 'tab_b';
    browserSeq = 2;
    browserBuf = makeJpegBuffer(0x77, 5_000);
    for (const fn of frameListeners) fn({ targetId: 'tab_b', seq: 2 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sentFrames.length, afterTabA + 1, 'Switching to a tab with lower seq must still trigger dirty frame push');

    streamer.stop();
  });
});
