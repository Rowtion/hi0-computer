import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startSpiritOrbDrag } from '../src/managed-agent/spirit-orb-drag';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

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
import React, { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';

const noop = () => {};
window.__ORB_DOCK_COMMIT_COUNT__ = 0;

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
            <Profiler
              id="spirit-orb-dock"
              onRender={() => {
                window.__ORB_DOCK_COMMIT_COUNT__ += 1;
              }}
            >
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
            </Profiler>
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
  anchor: string | null;
  nearestSnapAnchor: string | null;
  shellTransform: string;
  commitCount: number;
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
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-orb-drag-cleanup-',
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

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const baseUrl = vite.baseUrl;

    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      windowSize: '1280,800',
      url: `${baseUrl}/__orb_drag_cleanup__.html`,
      prefix: 'hi0-orb-drag-cleanup-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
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
        const shell = document.querySelector('.hi0-spirit-shell');
        const nearest = document.querySelector('.hi0-spirit-snap-target[data-nearest="true"]');
        return {
          dragging: dock ? dock.getAttribute('data-dragging') : null,
          anchor: dock ? dock.getAttribute('data-anchor') : null,
          nearestSnapAnchor: nearest ? nearest.getAttribute('data-anchor') : null,
          shellTransform: shell ? shell.style.transform : '',
          commitCount: window.__ORB_DOCK_COMMIT_COUNT__ ?? 0,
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
    assert.equal(afterMidDragLoss.shellTransform, '', 'Case 1: lostpointercapture must clear inline shell transform');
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
    assert.equal(afterBlur.shellTransform, '', 'Case 3: window blur must clear inline shell transform');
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
    assert.equal(afterHide.shellTransform, '', 'Case 4: hidden visibilitychange must clear inline shell transform');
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

    // --- Case 5b: High-rate pointermove bursts coalesce to <= 1 transform per rAF and only commit React on start, anchor crossings, and drop ---
    // Wait for Case 5's voice-off ambient overlay collapse timer to unmount so Profiler counts only drag commits.
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('.hi0-voice-ambient')`),
      Boolean,
      5_000,
    );

    await cdp.eval(`(() => {
      const shell = document.querySelector('.hi0-spirit-shell');
      window.__SHELL_STYLE_MUTATIONS__ = 0;
      if (window.__SHELL_OBSERVER__) {
        window.__SHELL_OBSERVER__.disconnect();
      }
      const obs = new MutationObserver(() => {
        window.__SHELL_STYLE_MUTATIONS__ += 1;
      });
      obs.observe(shell, { attributes: true, attributeFilter: ['style'] });
      window.__SHELL_OBSERVER__ = obs;
    })()`);

    const beforeCoalesce = await readSnapshot();
    const initialCommits = beforeCoalesce.commitCount;

    // Frame 1: 24 pointermove events staying near bottom-center
    const frame1 = await cdp.eval<{ styleMutations: number; transform: string }>(`new Promise((resolve) => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const shell = document.querySelector('.hi0-spirit-shell');
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      window.__DRAG_START_CENTER__ = { cx, cy };
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 21, clientX: cx, clientY: cy }));
      for (let i = 1; i <= 24; i += 1) {
        btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 21, clientX: cx - i * 2, clientY: cy - i }));
      }
      requestAnimationFrame(() => {
        setTimeout(() => {
          resolve({
            styleMutations: window.__SHELL_STYLE_MUTATIONS__,
            transform: shell.style.transform,
          });
        }, 0);
      });
    })`);

    assert.equal(frame1.styleMutations, 1, 'Case 5b: 24 pointermoves in one frame must coalesce to 1 shell style mutation');
    assert.equal(frame1.transform, 'translate3d(-48px, -24px, 0px)', 'Case 5b: shell transform must reflect latest coalesced pointer position');

    const afterFrame1 = await readSnapshot();
    assert.equal(afterFrame1.dragging, 'true', 'Case 5b: dock should be dragging');
    assert.equal(afterFrame1.nearestSnapAnchor, 'bottom-center', 'Case 5b: initial snap anchor should be bottom-center');
    assert.equal(
      afterFrame1.commitCount - initialCommits,
      1,
      'Case 5b: 24 same-anchor pointermoves must trigger only 1 React commit (drag start)',
    );

    // Frame 2: 12 more pointermove events still inside bottom-center snap zone -> 0 React commits, 1 DOM transform update
    const frame2 = await cdp.eval<{ styleMutations: number; transform: string }>(`new Promise((resolve) => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const shell = document.querySelector('.hi0-spirit-shell');
      const { cx, cy } = window.__DRAG_START_CENTER__;
      window.__SHELL_STYLE_MUTATIONS__ = 0;
      for (let i = 25; i <= 36; i += 1) {
        btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 21, clientX: cx - i * 2, clientY: cy - i }));
      }
      requestAnimationFrame(() => {
        setTimeout(() => {
          resolve({
            styleMutations: window.__SHELL_STYLE_MUTATIONS__,
            transform: shell.style.transform,
          });
        }, 0);
      });
    })`);

    assert.equal(frame2.styleMutations, 1, 'Case 5b: 12 pointermoves in frame 2 must coalesce to 1 shell style mutation');
    assert.equal(frame2.transform, 'translate3d(-72px, -36px, 0px)');

    const afterFrame2 = await readSnapshot();
    assert.equal(
      afterFrame2.commitCount,
      afterFrame1.commitCount,
      'Case 5b: moving within the same snap anchor must trigger 0 React commits',
    );

    // Frame 3: 12 pointermove events crossing into top-left snap anchor -> 1 DOM transform update, 1 React commit
    const frame3 = await cdp.eval<{ styleMutations: number; transform: string }>(`new Promise((resolve) => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      const shell = document.querySelector('.hi0-spirit-shell');
      const { cx, cy } = window.__DRAG_START_CENTER__;
      window.__SHELL_STYLE_MUTATIONS__ = 0;
      for (let i = 1; i <= 12; i += 1) {
        const targetX = 80 - i * 2;
        const targetY = 120 - i * 2;
        btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, pointerId: 21, clientX: targetX, clientY: targetY }));
      }
      requestAnimationFrame(() => {
        setTimeout(() => {
          resolve({
            styleMutations: window.__SHELL_STYLE_MUTATIONS__,
            transform: shell.style.transform,
          });
        }, 0);
      });
    })`);

    assert.equal(frame3.styleMutations, 1, 'Case 5b: 12 pointermoves crossing into top-left must coalesce to 1 shell style mutation');
    assert.ok(frame3.transform.startsWith('translate3d('), 'Case 5b: shell transform should remain translated');

    const afterFrame3 = await waitFor(
      readSnapshot,
      (s) => s.nearestSnapAnchor === 'top-left',
      5_000,
    );
    assert.equal(afterFrame3.nearestSnapAnchor, 'top-left', 'Case 5b: snap anchor should update to top-left');
    assert.equal(
      afterFrame3.commitCount - afterFrame2.commitCount,
      1,
      'Case 5b: crossing into a new snap anchor must trigger only 1 React commit',
    );

    // Drop on top-left -> clears inline transform and commits snapped rail
    await cdp.eval(`(() => {
      const btn = document.querySelector('.hi0-spirit-orb-btn');
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 21, clientX: 56, clientY: 96 }));
      window.__SHELL_OBSERVER__?.disconnect();
    })()`);

    const afterDrop = await waitFor(
      readSnapshot,
      (s) => s.dragging === 'false' && s.anchor === 'top-left',
      5_000,
    );
    assert.equal(afterDrop.dragging, 'false', 'Case 5b: drop must exit dragging state');
    assert.equal(afterDrop.hasSnapGuides, false, 'Case 5b: drop must hide snap guides');
    assert.equal(afterDrop.shellTransform, '', 'Case 5b: drop must clear inline shell transform');
    assert.equal(afterDrop.anchor, 'top-left', 'Case 5b: drop must persist snapped top-left anchor');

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
    chrome?.cleanup();
    await vite.close();
  }
});

test('startSpiritOrbDrag coalesces pointermove bursts per rAF, reports only discrete snap changes, and respects dragDisabled', () => {
  const target = new EventTarget();
  const captured = new Set<number>();
  const captureTarget = {
    setPointerCapture(id: number) {
      captured.add(id);
    },
    releasePointerCapture(id: number) {
      captured.delete(id);
    },
    hasPointerCapture(id: number) {
      return captured.has(id);
    },
  };

  let nextFrameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const rafScheduler = {
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  };
  const flushNextFrame = () => {
    const first = frames.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    frames.delete(id);
    cb(performance.now());
    return true;
  };

  let transformWrites = 0;
  let currentTransform = '';
  const shellElement = {
    style: {
      get transform() {
        return currentTransform;
      },
      set transform(value: string) {
        transformWrites += 1;
        currentTransform = value;
      },
    },
  } as unknown as HTMLElement;

  const snapChanges: Array<string | null> = [];
  let dragStartCount = 0;
  let dropCount = 0;
  let abortCount = 0;

  const cleanup = startSpiritOrbDrag({
    target,
    captureTarget,
    shellElement,
    pointerId: 7,
    startX: 640,
    startY: 750,
    originCenterX: 640,
    originCenterY: 750,
    viewport: { width: 1280, height: 800 },
    topIslandVisible: false,
    rafScheduler,
    onDragStart: () => {
      dragStartCount += 1;
    },
    onSnapAnchorChange: (anchor) => {
      snapChanges.push(anchor);
    },
    onDrop: () => {
      dropCount += 1;
    },
    onAbort: () => {
      abortCount += 1;
    },
  });

  const dispatchPointer = (type: string, clientX: number, clientY: number, pointerId = 7) => {
    const ev = new Event(type) as Event & { pointerId: number; clientX: number; clientY: number };
    ev.pointerId = pointerId;
    ev.clientX = clientX;
    ev.clientY = clientY;
    target.dispatchEvent(ev);
  };

  // Sub-threshold movement does not start drag
  dispatchPointer('pointermove', 643, 752);
  assert.equal(dragStartCount, 0);
  assert.equal(transformWrites, 0);
  assert.equal(snapChanges.length, 0);

  // Burst of 10 moves within bottom-center -> 0 transform writes before rAF, 1 on rAF
  for (let i = 1; i <= 10; i += 1) {
    dispatchPointer('pointermove', 640 - i * 4, 750 - i * 2);
  }
  assert.equal(dragStartCount, 1);
  assert.equal(transformWrites, 0, 'transform should wait for rAF');
  assert.deepEqual([...snapChanges], ['bottom-center']);

  assert.equal(flushNextFrame(), true);
  assert.equal(transformWrites, 1, '10 moves in one frame must coalesce to 1 transform write');
  assert.equal(currentTransform, 'translate3d(-40px, -20px, 0)');
  assert.deepEqual([...snapChanges], ['bottom-center']);

  // Burst crossing into top-left
  for (let i = 1; i <= 5; i += 1) {
    dispatchPointer('pointermove', 120 - i * 5, 100 - i * 2);
  }
  assert.equal(flushNextFrame(), true);
  assert.equal(transformWrites, 2);
  assert.equal(currentTransform, 'translate3d(-545px, -660px, 0)');
  assert.deepEqual([...snapChanges], ['bottom-center', 'top-left']);

  // Manual cleanup aborts cleanly and clears transform
  cleanup();
  assert.equal(currentTransform, '');
  assert.equal(abortCount, 1);
  assert.equal(dropCount, 0);
  assert.deepEqual([...snapChanges], ['bottom-center', 'top-left', null]);
  assert.equal(captured.size, 0);

  // Idempotent second cleanup call does nothing
  cleanup();
  assert.equal(abortCount, 1);

  // dragDisabled=true ignores drag movement and still triggers onClick on pointerup
  let clickCount = 0;
  startSpiritOrbDrag({
    target,
    captureTarget,
    shellElement,
    pointerId: 8,
    startX: 640,
    startY: 750,
    originCenterX: 640,
    originCenterY: 750,
    viewport: { width: 1280, height: 800 },
    topIslandVisible: false,
    dragDisabled: true,
    rafScheduler,
    onDragStart: () => {
      dragStartCount += 1;
    },
    onSnapAnchorChange: (anchor) => {
      snapChanges.push(anchor);
    },
    onClick: () => {
      clickCount += 1;
    },
  });

  dispatchPointer('pointermove', 200, 200, 8);
  dispatchPointer('pointerup', 200, 200, 8);
  assert.equal(dragStartCount, 1, 'dragDisabled must not trigger onDragStart');
  assert.equal(clickCount, 1, 'dragDisabled must still invoke onClick on pointerup');
});
