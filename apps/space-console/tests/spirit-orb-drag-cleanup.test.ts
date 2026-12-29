import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP WebSocket error: ${String(err)}`));
      });
    });
    return new SimpleCdpClient(ws);
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error',
      );
    }
    return res.result?.value as T;
  }

  close() {
    this.ws.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last as T;
}

const MOCK_USE_LIVE_DUPLEX_VOICE_ID = '\0mock-use-live-duplex-voice-drag-cleanup';

const mockUseLiveDuplexVoiceCode = `
import { useCallback, useMemo, useRef, useState } from 'react';

function ensureTrace() {
  if (!window.__DRAG_VOICE_TRACE__) {
    window.__DRAG_VOICE_TRACE__ = {
      prewarmMicCount: 0,
      cancelPrewarmMicCount: 0,
      toggleCount: 0,
      startCount: 0,
      stopCount: 0,
    };
  }
  return window.__DRAG_VOICE_TRACE__;
}

export function useLiveDuplexVoice() {
  ensureTrace();
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('idle');
  const voiceLevelChannel = useRef({ current: 0, subscribe: () => () => {} }).current;
  const bootstrapSignal = useMemo(
    () => ({
      identitySavedAt: null,
      dawnAppliedAt: null,
      assistantTurnCompletedCount: 0,
      micDeniedAt: null,
    }),
    [],
  );

  const prewarmMic = useCallback(() => {
    ensureTrace().prewarmMicCount += 1;
  }, []);

  const cancelPrewarmMic = useCallback(() => {
    ensureTrace().cancelPrewarmMicCount += 1;
  }, []);

  const start = useCallback(async () => {
    ensureTrace().startCount += 1;
    setActive(true);
    setStatus('listening');
  }, []);

  const stop = useCallback(() => {
    ensureTrace().stopCount += 1;
    setActive(false);
    setStatus('idle');
  }, []);

  const toggle = useCallback(() => {
    ensureTrace().toggleCount += 1;
    setActive((prev) => {
      const next = !prev;
      setStatus(next ? 'listening' : 'idle');
      return next;
    });
  }, []);

  return {
    active,
    status,
    error: null,
    playbackBlocked: false,
    transcripts: [],
    hasAssistantCaption: false,
    voiceLevel: 0,
    voiceLevelChannel,
    liveVoiceWorking: false,
    silentMode: false,
    recentToolCall: null,
    liveActivityPhase: 'idle',
    bootstrapSignal,
    prepareBootstrapAudio: () => {},
    cancelBootstrapAudioPrep: () => {},
    prewarmMic,
    cancelPrewarmMic,
    start,
    stop,
    toggle,
    resumeBlockedAudio: async () => true,
    sendTextTurn: () => true,
    launchBootstrapMission: () => true,
    completeBootstrap: () => {},
    sendBootstrapProgress: () => true,
    sendBootstrapStageCue: () => true,
  };
}
`;

const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';

const noop = () => {};

function DragCleanupHarness() {
  const [mounted, setMounted] = useState(true);
  window.__SET_DOCK_MOUNTED__ = (next) => setMounted(Boolean(next));

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <div
          id="drag-cleanup-harness"
          style={{ position: 'relative', width: '100vw', height: '100vh', background: '#0b1020' }}
        >
          {mounted ? (
            <SpiritOrbDock
              visible={true}
              configured={true}
              session={null}
              streaming={null}
              lastError={null}
              useSubtitlePortal={false}
              onSendPrompt={noop}
              onCancel={noop}
              onAnswerQuestion={noop}
              onCreateNewSession={noop}
              onOpenFullActivitySession={noop}
              onOpenAgentSettings={noop}
            />
          ) : null}
        </div>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<DragCleanupHarness />);
`;

interface DragStateSnapshot {
  dragging: string | null;
  hasSnapGuides: boolean;
  hasOrb: boolean;
  capturedPointers: number[];
  releaseCalls: number[];
  trace: {
    prewarmMicCount: number;
    cancelPrewarmMicCount: number;
    toggleCount: number;
    startCount: number;
    stopCount: number;
  };
}

test('SpiritOrbDock resets drag state, snap guides, and prewarmed mic on capture loss, window blur, and hidden visibilitychange', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-orb-drag-cleanup-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-orb-drag-cleanup'),
    logLevel: 'silent',
    server: {
      port: 43200 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'orb-drag-cleanup-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__orb_drag_cleanup__.html')) {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__orb_drag_cleanup__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id, importer) {
          if (id === '/__orb_drag_cleanup__.tsx') return '/__orb_drag_cleanup__.tsx';
          if (
            importer?.includes('LiveVoiceRuntimeBridge') &&
            (id === './useLiveDuplexVoice' || id === './useLiveDuplexVoice.ts')
          ) {
            return MOCK_USE_LIVE_DUPLEX_VOICE_ID;
          }
          return null;
        },
        load(id) {
          if (id === '/__orb_drag_cleanup__.tsx') return harnessCode;
          if (id === MOCK_USE_LIVE_DUPLEX_VOICE_ID) return mockUseLiveDuplexVoiceCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 41500 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__orb_drag_cleanup__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      15_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const orbReady = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-spirit-orb-btn'))`),
      Boolean,
      15_000,
    );
    assert.equal(orbReady, true, 'Spirit Orb button should mount');

    // Instrument pointer capture on the orb button so synthetic PointerEvents behave like real pointer capture
    // (including firing `lostpointercapture` asynchronously when `releasePointerCapture` is called).
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const captured = new Set();
      const releaseCalls = [];
      window.__CAPTURE_TRACKER__ = { captured, releaseCalls };
      btn.setPointerCapture = (id) => {
        captured.add(id);
      };
      btn.hasPointerCapture = (id) => captured.has(id);
      btn.releasePointerCapture = (id) => {
        releaseCalls.push(id);
        if (captured.delete(id)) {
          btn.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: id }));
        }
      };
      window.__READ_DRAG_SNAPSHOT__ = () => {
        const dock = document.querySelector('.hi0-spirit-dock');
        return {
          dragging: dock ? dock.getAttribute('data-dragging') : null,
          hasSnapGuides: Boolean(document.querySelector('.hi0-spirit-snap-guides')),
          hasOrb: Boolean(document.querySelector('.hi0-spirit-orb-btn')),
          capturedPointers: Array.from(captured),
          releaseCalls: [...releaseCalls],
          trace: {
            prewarmMicCount: window.__DRAG_VOICE_TRACE__?.prewarmMicCount ?? 0,
            cancelPrewarmMicCount: window.__DRAG_VOICE_TRACE__?.cancelPrewarmMicCount ?? 0,
            toggleCount: window.__DRAG_VOICE_TRACE__?.toggleCount ?? 0,
            startCount: window.__DRAG_VOICE_TRACE__?.startCount ?? 0,
            stopCount: window.__DRAG_VOICE_TRACE__?.stopCount ?? 0,
          },
        };
      };
    })()`);

    const readSnapshot = () => cdp!.eval<DragStateSnapshot>(`window.__READ_DRAG_SNAPSHOT__()`);

    // Prime the lazy LiveVoiceRuntimeBridge once via a pointerdown + pointercancel so
    // voiceControllerRef.current is attached and subsequent prewarmMic / cancelPrewarmMic calls are directly observed.
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, button: 0, pointerId: 1, clientX: cx, clientY: cy }));
    })()`);

    // Wait for lazy voice bridge chunk to mount so voiceControllerRef.current is live.
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(window.__DRAG_VOICE_TRACE__ && typeof window.__DRAG_VOICE_TRACE__.cancelPrewarmMicCount === 'number')`,
        ),
      Boolean,
      10_000,
    );

    // Reset trace counters after bridge warm-up.
    await cdp.eval(`(() => {
      window.__DRAG_VOICE_TRACE__.prewarmMicCount = 0;
      window.__DRAG_VOICE_TRACE__.cancelPrewarmMicCount = 0;
      window.__DRAG_VOICE_TRACE__.toggleCount = 0;
      window.__CAPTURE_TRACKER__.releaseCalls.length = 0;
    })()`);

    // --- Case 1: Capture loss mid-drag (>= 6px movement) ---
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 11, clientX: cx - 40, clientY: cy - 30 }));
    })()`);

    const midDragSnap = await waitFor(readSnapshot, (s) => s.dragging === 'true' && s.hasSnapGuides, 5_000);
    assert.equal(midDragSnap.dragging, 'true', 'Case 1: dock must enter data-dragging="true" after >= 6px move');
    assert.equal(midDragSnap.hasSnapGuides, true, 'Case 1: snap guides must mount while dragging');
    assert.equal(midDragSnap.trace.prewarmMicCount, 1, 'Case 1: pointerdown should prewarm mic');
    assert.equal(midDragSnap.trace.cancelPrewarmMicCount, 1, 'Case 1: crossing 6px threshold cancels prewarm');

    // A lostpointercapture from an unrelated pointerId must be ignored
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      btn.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 999 }));
    })()`);
    const afterMismatchedLoss = await readSnapshot();
    assert.equal(afterMismatchedLoss.dragging, 'true', 'Case 1: unrelated pointerId lostpointercapture must be ignored');
    assert.equal(afterMismatchedLoss.hasSnapGuides, true, 'Case 1: snap guides must remain while active pointer holds drag');
    assert.equal(afterMismatchedLoss.trace.cancelPrewarmMicCount, 1, 'Case 1: unrelated pointerId must not cancel prewarm');

    // Simulate OS/browser dropping pointer capture without pointerup or pointercancel
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      window.__CAPTURE_TRACKER__.captured.delete(11);
      btn.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 11 }));
    })()`);

    const afterMidDragLoss = await waitFor(
      readSnapshot,
      (s) => s.dragging === 'false' && !s.hasSnapGuides,
      5_000,
    );
    assert.equal(afterMidDragLoss.dragging, 'false', 'Case 1: lostpointercapture must reset data-dragging to false');
    assert.equal(afterMidDragLoss.hasSnapGuides, false, 'Case 1: lostpointercapture must remove snap guides');
    assert.equal(
      afterMidDragLoss.trace.cancelPrewarmMicCount,
      2,
      'Case 1: abortOrbDrag must invoke cancelPrewarmMic on capture loss',
    );
    assert.equal(afterMidDragLoss.trace.toggleCount, 0, 'Case 1: capture loss must not trigger orb primary action');

    // --- Case 2: Capture loss under 6px movement (prewarmMic leak guard) ---
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 12, clientX: cx + 2, clientY: cy + 1 }));
    })()`);

    const underThresholdSnap = await readSnapshot();
    assert.equal(underThresholdSnap.dragging, 'false', 'Case 2: movement under 6px should not enter drag state');
    assert.equal(underThresholdSnap.trace.prewarmMicCount, 2, 'Case 2: pointerdown should prewarm mic');
    assert.equal(
      underThresholdSnap.trace.cancelPrewarmMicCount,
      2,
      'Case 2: cancelPrewarmMic should not run before 6px threshold',
    );

    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      window.__CAPTURE_TRACKER__.captured.delete(12);
      btn.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 12 }));
    })()`);

    const afterUnderThresholdLoss = await waitFor(
      readSnapshot,
      (s) => s.trace.cancelPrewarmMicCount === 3,
      5_000,
    );
    assert.equal(
      afterUnderThresholdLoss.trace.cancelPrewarmMicCount,
      3,
      'Case 2: lostpointercapture under 6px must call cancelPrewarmMic',
    );
    assert.equal(
      afterUnderThresholdLoss.trace.toggleCount,
      0,
      'Case 2: capture loss under 6px must not trigger handleOrbPrimaryAction',
    );
    assert.equal(afterUnderThresholdLoss.dragging, 'false');
    assert.equal(afterUnderThresholdLoss.hasSnapGuides, false);

    // --- Case 3: window blur during active drag ---
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 13, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 13, clientX: cx - 35, clientY: cy - 25 }));
    })()`);

    const beforeBlur = await waitFor(readSnapshot, (s) => s.dragging === 'true' && s.hasSnapGuides, 5_000);
    assert.equal(beforeBlur.dragging, 'true');
    assert.equal(beforeBlur.hasSnapGuides, true);
    assert.deepEqual(beforeBlur.capturedPointers, [13]);

    await cdp.eval(`window.dispatchEvent(new Event('blur'))`);

    const afterBlur = await waitFor(
      readSnapshot,
      (s) => s.dragging === 'false' && !s.hasSnapGuides,
      5_000,
    );
    assert.equal(afterBlur.dragging, 'false', 'Case 3: window blur must reset data-dragging');
    assert.equal(afterBlur.hasSnapGuides, false, 'Case 3: window blur must remove snap guides');
    assert.deepEqual(afterBlur.capturedPointers, [], 'Case 3: window blur must release active pointer capture');
    assert.equal(
      afterBlur.trace.cancelPrewarmMicCount,
      5,
      'Case 3: window blur must invoke cancelPrewarmMic once (without duplicate cleanup from lostpointercapture)',
    );

    // --- Case 4: document visibilitychange (document.hidden = true) during active drag ---
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 14, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 14, clientX: cx - 32, clientY: cy - 28 }));
    })()`);

    const beforeHide = await waitFor(readSnapshot, (s) => s.dragging === 'true' && s.hasSnapGuides, 5_000);
    assert.equal(beforeHide.dragging, 'true');
    assert.equal(beforeHide.hasSnapGuides, true);

    await cdp.eval(`(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);

    const afterHide = await waitFor(
      readSnapshot,
      (s) => s.dragging === 'false' && !s.hasSnapGuides,
      5_000,
    );
    assert.equal(afterHide.dragging, 'false', 'Case 4: hidden visibilitychange must reset data-dragging');
    assert.equal(afterHide.hasSnapGuides, false, 'Case 4: hidden visibilitychange must remove snap guides');
    assert.deepEqual(afterHide.capturedPointers, [], 'Case 4: hidden visibilitychange must release pointer capture');
    assert.equal(
      afterHide.trace.cancelPrewarmMicCount,
      7,
      'Case 4: hidden visibilitychange must invoke cancelPrewarmMic once',
    );

    // Restore document.hidden = false
    await cdp.eval(`(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);

    // --- Case 5: Normal pointerup click still toggles voice and does not trigger duplicate cancelPrewarmMic on lostpointercapture ---
    const cancelCountBeforeClick = afterHide.trace.cancelPrewarmMicCount;
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 15, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 15, clientX: cx, clientY: cy }));
    })()`);

    const afterNormalClick = await waitFor(
      readSnapshot,
      (s) => s.trace.toggleCount === 1,
      5_000,
    );
    assert.equal(afterNormalClick.trace.toggleCount, 1, 'Case 5: normal pointerup click must still trigger voice toggle');
    assert.equal(
      afterNormalClick.trace.cancelPrewarmMicCount,
      cancelCountBeforeClick,
      'Case 5: lostpointercapture fired by normal pointerup releasePointerCapture must be a no-op',
    );
    assert.deepEqual(afterNormalClick.capturedPointers, []);

    // Toggle voice back off so prewarmMic runs on the next pointerdown
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 16, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 16, clientX: cx, clientY: cy }));
    })()`);
    await waitFor(readSnapshot, (s) => s.trace.toggleCount === 2, 5_000);

    // --- Case 6: Unmount while an orb drag is in-flight cancels prewarmed mic and removes listeners ---
    const cancelCountBeforeUnmount = (await readSnapshot()).trace.cancelPrewarmMicCount;
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 17, clientX: cx, clientY: cy }));
      window.__SET_DOCK_MOUNTED__(false);
    })()`);

    const afterUnmount = await waitFor(
      readSnapshot,
      (s) => !s.hasOrb && s.trace.cancelPrewarmMicCount === cancelCountBeforeUnmount + 1,
      5_000,
    );
    assert.equal(afterUnmount.hasOrb, false, 'Case 6: SpiritOrbDock should unmount');
    assert.equal(afterUnmount.hasSnapGuides, false, 'Case 6: snap guides must be absent after unmount');
    assert.equal(
      afterUnmount.trace.cancelPrewarmMicCount,
      cancelCountBeforeUnmount + 1,
      'Case 6: unmount cleanup must abort in-flight drag and cancel prewarmed mic',
    );
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // Ignore close errors
      }
    }
    if (chrome) {
      try {
        chrome.kill('SIGKILL');
      } catch {
        // Ignore kill errors
      }
    }
    await vite.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});
