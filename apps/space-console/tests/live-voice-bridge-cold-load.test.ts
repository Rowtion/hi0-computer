import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

const MOCK_USE_LIVE_DUPLEX_VOICE_ID = '\0mock-use-live-duplex-voice';

const mockUseLiveDuplexVoiceCode = `
import { useCallback, useEffect, useRef, useState } from 'react';
import { createVoiceLevelChannel } from '/src/managed-agent/live-voice-preferences.ts';

function ensureTrace() {
  if (!window.__VOICE_BRIDGE_TRACE__) {
    window.__VOICE_BRIDGE_TRACE__ = {
      mountCount: 0,
      unmountCount: 0,
      toggleCount: 0,
      startCount: 0,
      startOptsHistory: [],
      completeBootstrapCount: 0,
      prewarmMicCount: 0,
      stopCount: 0,
      active: false,
      status: 'idle',
      statusHistory: [],
    };
  }
  return window.__VOICE_BRIDGE_TRACE__;
}

export function useLiveDuplexVoice() {
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('idle');
  const voiceLevelChannelRef = useRef(null);
  if (!voiceLevelChannelRef.current) {
    voiceLevelChannelRef.current = createVoiceLevelChannel(0);
  }
  const activeRef = useRef(false);
  const timerRef = useRef(null);

  const bootstrapSignalRef = useRef({
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
    micDeniedAt: null,
  });

  useEffect(() => {
    const trace = ensureTrace();
    trace.mountCount += 1;
    trace.active = false;
    trace.status = 'idle';
    trace.statusHistory.push('mount:idle');
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      trace.unmountCount += 1;
      trace.active = false;
      trace.status = 'idle';
      trace.statusHistory.push('unmount:releaseAllResources');
    };
  }, []);

  const beginSession = useCallback(() => {
    const trace = ensureTrace();
    activeRef.current = true;
    setActive(true);
    setStatus('connecting');
    trace.active = true;
    trace.status = 'connecting';
    trace.statusHistory.push('connecting');
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStatus('listening');
      trace.active = true;
      trace.status = 'listening';
      trace.statusHistory.push('listening');
    }, 50);
  }, []);

  const stop = useCallback(() => {
    const trace = ensureTrace();
    trace.stopCount += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    activeRef.current = false;
    setActive(false);
    setStatus('idle');
    trace.active = false;
    trace.status = 'idle';
    trace.statusHistory.push('idle');
  }, []);

  const start = useCallback(async (_overrideModel, startOpts) => {
    const trace = ensureTrace();
    trace.startCount += 1;
    trace.startOptsHistory.push(startOpts ?? null);
    beginSession();
  }, [beginSession]);

  const toggle = useCallback(() => {
    const trace = ensureTrace();
    trace.toggleCount += 1;
    if (activeRef.current) {
      stop();
    } else {
      beginSession();
    }
  }, [beginSession, stop]);

  return {
    active,
    status,
    voiceLevelChannel: voiceLevelChannelRef.current,
    caption: null,
    userCaption: null,
    assistantCaption: null,
    error: null,
    errorCode: null,
    playbackBlocked: false,
    silentMode: false,
    recentToolCall: null,
    liveActivityPhase: 'idle',
    bootstrapSignal: bootstrapSignalRef.current,
    prepareBootstrapAudio: () => {},
    cancelBootstrapAudioPrep: () => {},
    prewarmMic: () => {
      const trace = ensureTrace();
      trace.prewarmMicCount += 1;
    },
    cancelPrewarmMic: () => {},
    start,
    stop,
    toggle,
    resumeBlockedAudio: async () => true,
    sendTextTurn: () => true,
    launchBootstrapMission: () => true,
    completeBootstrap: () => {
      const trace = ensureTrace();
      trace.completeBootstrapCount += 1;
    },
    sendBootstrapProgress: () => true,
    sendBootstrapStageCue: () => true,
  };
}
`;

const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';
import { getRegisteredLiveVoiceRuntimeBridge } from '/src/managed-agent/live-voice-bridge-registry.ts';

window.__GET_REGISTERED_BRIDGE__ = () => Boolean(getRegisteredLiveVoiceRuntimeBridge());
window.__AUDIO_CTX_TRACE__ = { createdCount: 0, closeCount: 0 };

const NativeAudioContext = window.AudioContext;
if (NativeAudioContext) {
  window.AudioContext = class TrackedAudioContext extends NativeAudioContext {
    constructor(...args) {
      super(...args);
      window.__AUDIO_CTX_TRACE__.createdCount += 1;
    }
    close() {
      window.__AUDIO_CTX_TRACE__.closeCount += 1;
      return super.close();
    }
  };
}

const noop = () => {};

function ColdLoadVoiceHarness() {
  const dockRef = useRef(null);
  const [rerenderSeq, setRerenderSeq] = useState(0);

  window.__TRIGGER_PARENT_RERENDER__ = () => {
    setRerenderSeq((n) => n + 1);
  };
  window.__START_VOICE_IMPERATIVE__ = () => {
    return dockRef.current?.startBootstrapVoice?.();
  };
  window.__COMPLETE_BOOTSTRAP_IMPERATIVE__ = () => {
    return dockRef.current?.completeBootstrap?.();
  };

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <div
          id="cold-load-harness"
          data-rerender-seq={rerenderSeq}
          style={{ position: 'relative', width: '100vw', height: '100vh', background: '#0b1020' }}
        >
          <SpiritOrbDock
            dockHandleRef={dockRef}
            visible={true}
            configured={true}
            session={null}
            streaming={null}
            lastError={null}
            backdropOccluded={rerenderSeq % 2 === 1}
            useSubtitlePortal={false}
            onSendPrompt={noop}
            onCancel={noop}
            onAnswerQuestion={noop}
            onCreateNewSession={noop}
            onOpenFullActivitySession={noop}
            onOpenAgentSettings={noop}
          />
        </div>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<ColdLoadVoiceHarness />);
`;

interface VoiceBridgeTrace {
  mountCount: number;
  unmountCount: number;
  toggleCount: number;
  startCount: number;
  startOptsHistory: Array<{ bootstrap?: boolean; silent?: boolean; locale?: string } | null>;
  completeBootstrapCount: number;
  prewarmMicCount: number;
  stopCount: number;
  active: boolean;
  status: string;
  statusHistory: string[];
}

test('SpiritOrbDock cold-load lazy bridge mounts once, drains queued toggle/start commands, and never unmounts across re-renders', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-voice-cold-load-',
    plugins: [
      {
        name: 'voice-cold-load-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__voice_cold_load_test__.html')) {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__voice_cold_load_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id, importer) {
          if (id === '/__voice_cold_load_test__.tsx') return '/__voice_cold_load_test__.tsx';
          if (
            importer?.includes('LiveVoiceRuntimeBridge') &&
            (id === './useLiveDuplexVoice' || id === './useLiveDuplexVoice.ts')
          ) {
            return MOCK_USE_LIVE_DUPLEX_VOICE_ID;
          }
          return null;
        },
        load(id) {
          if (id === '/__voice_cold_load_test__.tsx') return harnessCode;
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
      url: `${baseUrl}/__voice_cold_load_test__.html`,
      prefix: 'hi0-voice-cold-load-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // --- Scenario 1: First Spirit Orb click on cold load (queued `toggle` command) ---
    const orbReady = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-spirit-orb-btn'))`),
      Boolean,
      15_000,
    );
    if (!orbReady) {
      const diag = await cdp.eval<string>(
        `JSON.stringify({ html: document.getElementById('root')?.innerHTML?.slice(0, 300), err: window.__HARNESS_ERROR__ ?? null })`,
      );
      assert.fail(`Spirit Orb button did not mount on cold load: ${diag}`);
    }

    const registeredBeforeClick = await cdp.eval<boolean>(`window.__GET_REGISTERED_BRIDGE__()`);
    assert.equal(
      registeredBeforeClick,
      false,
      'LiveVoiceRuntimeBridge registry must start empty on a true cold load',
    );

    // Click the Spirit Orb to queue `toggle` and trigger lazy chunk load
    await cdp.eval<void>(`document.querySelector('.hi0-spirit-orb-btn').click()`);

    // Wait for lazy chunk to register and mount
    const settledClick = await waitFor(
      () =>
        cdp!.eval<{ registered: boolean; trace: VoiceBridgeTrace | null }>(
          `({ registered: window.__GET_REGISTERED_BRIDGE__(), trace: window.__VOICE_BRIDGE_TRACE__ ?? null })`,
        ),
      (v) =>
        v.registered &&
        v.trace !== null &&
        (v.trace.status === 'listening' || v.trace.unmountCount > 0),
      15_000,
    );
    assert.equal(
      settledClick.registered,
      true,
      'Lazy LiveVoiceRuntimeBridge chunk should register on module evaluation',
    );

    // Force additional parent re-renders after bridge registration to confirm stability
    await cdp.eval<void>(`window.__TRIGGER_PARENT_RERENDER__()`);
    await new Promise((r) => setTimeout(r, 80));
    await cdp.eval<void>(`window.__TRIGGER_PARENT_RERENDER__()`);
    await new Promise((r) => setTimeout(r, 100));

    const clickResult = await cdp.eval<{
      trace: VoiceBridgeTrace;
      ariaPressed: string | null;
    }>(`({
      trace: window.__VOICE_BRIDGE_TRACE__,
      ariaPressed: document.querySelector('.hi0-spirit-orb-btn')?.getAttribute('aria-pressed') ?? null,
    })`);

    assert.equal(
      clickResult.trace.mountCount,
      1,
      `Expected LiveVoiceRuntimeBridge to mount once on cold click, history: ${clickResult.trace.statusHistory.join(' -> ')}`,
    );
    assert.equal(
      clickResult.trace.unmountCount,
      0,
      `Expected zero unmount cleanups (releaseAllResources) on cold click, history: ${clickResult.trace.statusHistory.join(' -> ')}`,
    );
    assert.equal(clickResult.trace.toggleCount, 1, 'Queued toggle command should drain once');
    assert.equal(clickResult.trace.active, true, 'Voice session should remain active');
    assert.equal(
      clickResult.trace.status,
      'listening',
      `Expected status to settle in listening without dropping to idle, got ${clickResult.trace.status}`,
    );
    assert.ok(
      clickResult.trace.statusHistory.includes('connecting') &&
        clickResult.trace.statusHistory.includes('listening'),
      `Expected connecting -> listening progression, got ${clickResult.trace.statusHistory.join(' -> ')}`,
    );
    assert.equal(clickResult.ariaPressed, 'true', 'Spirit Orb button should reflect active voice');

    // --- Scenario 2: Imperative startLiveVoice() on a fresh cold load (queued `start` command) ---
    await cdp.send('Page.navigate', {
      url: `${baseUrl}/__voice_cold_load_test__.html?mode=start`,
    });

    const reloadedReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-spirit-orb-btn') && typeof window.__START_VOICE_IMPERATIVE__ === 'function' && window.__GET_REGISTERED_BRIDGE__() === false)`,
        ),
      Boolean,
      15_000,
    );
    assert.equal(reloadedReady, true, 'Reloaded cold page should start with an empty bridge registry');

    await cdp.eval<void>(`void window.__START_VOICE_IMPERATIVE__()`);

    await waitFor(
      () =>
        cdp!.eval<{ registered: boolean; trace: VoiceBridgeTrace | null }>(
          `({ registered: window.__GET_REGISTERED_BRIDGE__(), trace: window.__VOICE_BRIDGE_TRACE__ ?? null })`,
        ),
      (v) =>
        v.registered &&
        v.trace !== null &&
        (v.trace.status === 'listening' || v.trace.unmountCount > 0),
      15_000,
    );

    await cdp.eval<void>(`window.__TRIGGER_PARENT_RERENDER__()`);
    await new Promise((r) => setTimeout(r, 100));

    const startTrace = await cdp.eval<VoiceBridgeTrace>(`window.__VOICE_BRIDGE_TRACE__`);
    assert.equal(
      startTrace.mountCount,
      1,
      `Expected LiveVoiceRuntimeBridge to mount once on cold startLiveVoice, history: ${startTrace.statusHistory.join(' -> ')}`,
    );
    assert.equal(
      startTrace.unmountCount,
      0,
      `Expected zero unmount cleanups on cold startLiveVoice, history: ${startTrace.statusHistory.join(' -> ')}`,
    );
    assert.equal(startTrace.startCount, 1, 'Queued start command should drain once');
    assert.equal(startTrace.prewarmMicCount, 1, 'Queued prewarmMic bootstrap command should drain once');
    assert.equal(startTrace.active, true, 'Voice session should remain active after startBootstrapVoice');
    assert.equal(startTrace.status, 'listening', 'Voice session should reach listening state');

    // --- Scenario 3: Queued startBootstrapVoice() + completeBootstrap() coalesces to desktop mode ---
    await cdp.send('Page.navigate', {
      url: `${baseUrl}/__voice_cold_load_test__.html?mode=coalesce-bootstrap-exit`,
    });

    const coalesceReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-spirit-orb-btn') && typeof window.__START_VOICE_IMPERATIVE__ === 'function' && typeof window.__COMPLETE_BOOTSTRAP_IMPERATIVE__ === 'function' && window.__GET_REGISTERED_BRIDGE__() === false)`,
        ),
      Boolean,
      15_000,
    );
    assert.equal(coalesceReady, true, 'Reloaded cold page should start with an empty bridge registry');

    // Queue start({ bootstrap: true }) and completeBootstrap() synchronously before lazy bridge loads
    await cdp.eval<void>(
      `window.__START_VOICE_IMPERATIVE__(); window.__COMPLETE_BOOTSTRAP_IMPERATIVE__();`,
    );

    await waitFor(
      () =>
        cdp!.eval<{ registered: boolean; trace: VoiceBridgeTrace | null }>(
          `({ registered: window.__GET_REGISTERED_BRIDGE__(), trace: window.__VOICE_BRIDGE_TRACE__ ?? null })`,
        ),
      (v) =>
        v.registered &&
        v.trace !== null &&
        (v.trace.status === 'listening' || v.trace.unmountCount > 0),
      15_000,
    );

    const coalesceTrace = await cdp.eval<VoiceBridgeTrace>(`window.__VOICE_BRIDGE_TRACE__`);
    assert.equal(coalesceTrace.startCount, 1, 'Coalesced start command should drain once');
    assert.equal(
      coalesceTrace.startOptsHistory[0]?.bootstrap,
      false,
      'Queued start({ bootstrap: true }) + completeBootstrap() must coalesce to bootstrap: false',
    );
    assert.equal(
      coalesceTrace.completeBootstrapCount,
      0,
      'Cancelled bootstrap start must consume the paired completeBootstrap command',
    );
    assert.equal(coalesceTrace.active, true, 'Voice session should start cleanly in desktop mode');

    // --- Scenario 4: Cold-load double-click ([toggle, toggle]) cancels and disposes AudioContext ---
    await cdp.send('Page.navigate', {
      url: `${baseUrl}/__voice_cold_load_test__.html?mode=double-toggle-cancel`,
    });

    const doubleToggleReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-spirit-orb-btn') && window.__GET_REGISTERED_BRIDGE__() === false)`,
        ),
      Boolean,
      15_000,
    );
    assert.equal(doubleToggleReady, true, 'Reloaded cold page should start with an empty bridge registry');

    await cdp.eval<void>(
      `const btn = document.querySelector('.hi0-spirit-orb-btn'); btn.click(); btn.click();`,
    );

    const doubleToggleSettled = await waitFor(
      () =>
        cdp!.eval<{
          registered: boolean;
          trace: VoiceBridgeTrace | null;
          audioCtx: { createdCount: number; closeCount: number };
        }>(
          `({
            registered: window.__GET_REGISTERED_BRIDGE__(),
            trace: window.__VOICE_BRIDGE_TRACE__ ?? null,
            audioCtx: window.__AUDIO_CTX_TRACE__,
          })`,
        ),
      (v) => v.registered && v.trace !== null && v.trace.mountCount >= 1,
      15_000,
    );
    await new Promise((r) => setTimeout(r, 80));

    const doubleToggleResult = await cdp.eval<{
      trace: VoiceBridgeTrace;
      audioCtx: { createdCount: number; closeCount: number };
      ariaPressed: string | null;
    }>(`({
      trace: window.__VOICE_BRIDGE_TRACE__,
      audioCtx: window.__AUDIO_CTX_TRACE__,
      ariaPressed: document.querySelector('.hi0-spirit-orb-btn')?.getAttribute('aria-pressed') ?? null,
    })`);
    assert.equal(doubleToggleSettled.registered, true);
    assert.equal(doubleToggleResult.trace.toggleCount, 0, 'Coalesced [toggle, toggle] must not invoke toggle');
    assert.equal(doubleToggleResult.trace.startCount, 0, 'Coalesced [toggle, toggle] must not invoke start');
    assert.equal(doubleToggleResult.trace.active, false, 'Voice must remain inactive after double-toggle cancel');
    assert.equal(doubleToggleResult.trace.status, 'idle', 'Voice status must remain idle');
    assert.notEqual(doubleToggleResult.ariaPressed, 'true', 'Orb button must not show active voice');
    assert.ok(
      doubleToggleResult.audioCtx.createdCount >= 1 && doubleToggleResult.audioCtx.closeCount >= 1,
      `Expected preUnlockedAudioCtxRef to be disposed on cancelled double-toggle, got ${JSON.stringify(doubleToggleResult.audioCtx)}`,
    );

    // --- Scenario 5: Cold-load [start, toggle] cancels and disposes AudioContext ---
    await cdp.send('Page.navigate', {
      url: `${baseUrl}/__voice_cold_load_test__.html?mode=start-toggle-cancel`,
    });

    const startToggleReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-spirit-orb-btn') && typeof window.__START_VOICE_IMPERATIVE__ === 'function' && window.__GET_REGISTERED_BRIDGE__() === false)`,
        ),
      Boolean,
      15_000,
    );
    assert.equal(startToggleReady, true, 'Reloaded cold page should start with an empty bridge registry');

    await cdp.eval<void>(
      `window.__START_VOICE_IMPERATIVE__(); document.querySelector('.hi0-spirit-orb-btn').click();`,
    );

    await waitFor(
      () =>
        cdp!.eval<{ registered: boolean; trace: VoiceBridgeTrace | null }>(
          `({ registered: window.__GET_REGISTERED_BRIDGE__(), trace: window.__VOICE_BRIDGE_TRACE__ ?? null })`,
        ),
      (v) => v.registered && v.trace !== null && v.trace.mountCount >= 1,
      15_000,
    );
    await new Promise((r) => setTimeout(r, 80));

    const startToggleResult = await cdp.eval<{
      trace: VoiceBridgeTrace;
      audioCtx: { createdCount: number; closeCount: number };
      ariaPressed: string | null;
    }>(`({
      trace: window.__VOICE_BRIDGE_TRACE__,
      audioCtx: window.__AUDIO_CTX_TRACE__,
      ariaPressed: document.querySelector('.hi0-spirit-orb-btn')?.getAttribute('aria-pressed') ?? null,
    })`);
    assert.equal(startToggleResult.trace.startCount, 0, 'Coalesced [start, toggle] must record zero start calls');
    assert.equal(startToggleResult.trace.toggleCount, 0, 'Coalesced [start, toggle] must record zero toggle calls');
    assert.equal(startToggleResult.trace.active, false, 'Voice must remain inactive after [start, toggle]');
    assert.equal(startToggleResult.trace.status, 'idle', 'Voice status must remain idle');
    assert.notEqual(startToggleResult.ariaPressed, 'true', 'Orb button must not show active voice');
    assert.ok(
      startToggleResult.audioCtx.createdCount >= 1 && startToggleResult.audioCtx.closeCount >= 1,
      `Expected preUnlockedAudioCtxRef to be disposed on cancelled [start, toggle], got ${JSON.stringify(startToggleResult.audioCtx)}`,
    );
  } finally {
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    chrome?.cleanup();
    await vite.close();
  }
});

const realRuntimeHarnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n';
import { LiveVoiceRuntimeBridge } from '/src/managed-agent/LiveVoiceRuntimeBridge.tsx';

const wsLog = [];
const audioCtxLog = [];
let getUserMediaCalls = 0;

class StubWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = StubWebSocket.CONNECTING;
    this.binaryType = 'arraybuffer';
    this.closeCalls = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    wsLog.push(this);
  }
  send() {}
  close() {
    this.closeCalls += 1;
    this.readyState = StubWebSocket.CLOSED;
  }
}

class StubAudioContext {
  constructor() {
    this.state = 'suspended';
    this.sampleRate = 24000;
    this.currentTime = 0;
    this.destination = {};
    this.resumeCalls = 0;
    this.closeCalls = 0;
    audioCtxLog.push(this);
  }
  resume() {
    this.resumeCalls += 1;
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    this.closeCalls += 1;
    this.state = 'closed';
    return Promise.resolve();
  }
  createGain() {
    return {
      gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      disconnect() {},
    };
  }
  createOscillator() {
    return {
      type: 'sine',
      frequency: { value: 440, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      start() {},
      stop() {},
      disconnect() {},
    };
  }
}

window.WebSocket = StubWebSocket;
window.AudioContext = StubAudioContext;
Object.defineProperty(navigator, 'mediaDevices', {
  configurable: true,
  value: {
    getUserMedia: () => {
      getUserMediaCalls += 1;
      return new Promise(() => {});
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  },
});

const noop = () => {};
const statusHistory = [];
let latestState = { status: 'idle', active: false };
let controllerSnapshot = null;

function RealVoiceRuntimeHarness() {
  const controllerRef = useRef(null);
  const preUnlockedAudioCtxRef = useRef(null);
  const [state, setState] = useState({ status: 'idle', active: false });

  window.__REAL_VOICE_API__ = {
    getController: () => controllerRef.current,
    getInitialController: () => controllerSnapshot,
    getState: () => latestState,
    getStatusHistory: () => statusHistory.slice(),
    getWsSummary: () => wsLog.map((s) => ({ url: s.url, closeCalls: s.closeCalls, readyState: s.readyState })),
    getAudioCtxSummary: () => audioCtxLog.map((c) => ({ state: c.state, closeCalls: c.closeCalls, resumeCalls: c.resumeCalls })),
    getGetUserMediaCalls: () => getUserMediaCalls,
    resetLogs: () => {
      wsLog.length = 0;
      audioCtxLog.length = 0;
      getUserMediaCalls = 0;
      statusHistory.length = 0;
    },
    emitLiveReady: () => {
      const sock = wsLog[wsLog.length - 1];
      if (!sock) return false;
      sock.readyState = StubWebSocket.OPEN;
      sock.onopen?.(new Event('open'));
      sock.onmessage?.({ data: JSON.stringify({ type: 'live.ready', transport: 'websocket', model: 'gemini-2.5-flash-native-audio-preview-12-2025' }) });
      return true;
    },
  };

  return (
    <I18nProvider>
      <div id="real-voice-harness" data-status={state.status}>
        <LiveVoiceRuntimeBridge
          sessionId="msess_real_browser"
          configured={true}
          controllerRef={controllerRef}
          preUnlockedAudioCtxRef={preUnlockedAudioCtxRef}
          onReady={(ctrl) => {
            controllerSnapshot = ctrl;
          }}
          onStateChange={(next) => {
            latestState = { status: next.status, active: next.active };
            statusHistory.push(next.status);
            setState({ status: next.status, active: next.active });
          }}
          visible={false}
          ambientProps={{
            active: false,
            status: state.status,
            voiceLevelChannel: { get: () => 0, subscribe: () => () => {} },
            dockSide: 'right',
            anchorPoint: { x: 100, y: 100 },
          }}
          subtitleProps={{
            active: false,
            status: state.status,
            error: null,
            playbackBlocked: false,
            onResumeBlockedAudio: async () => true,
            dockSide: 'right',
            anchorPoint: { x: 100, y: 100 },
          }}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<RealVoiceRuntimeHarness />);
`;

test('Real useLiveDuplexVoice in Chromium handles synchronous double-toggle, start+toggle, duplicate start, and keeps callbacks referentially stable', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-real-voice-sync-',
    plugins: [
      {
        name: 'real-voice-sync-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__real_voice_sync_test__.html')) {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__real_voice_sync_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__real_voice_sync_test__.tsx') return '/__real_voice_sync_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__real_voice_sync_test__.tsx') return realRuntimeHarnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      windowSize: '1280,800',
      url: `${vite.baseUrl}/__real_voice_sync_test__.html`,
      prefix: 'hi0-real-voice-sync-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const ready = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(window.__REAL_VOICE_API__?.getInitialController())`),
      Boolean,
      15_000,
    );
    assert.equal(ready, true, 'Real LiveVoiceRuntimeBridge should mount and deliver initial controller');

    // 1. Two synchronous toggle() calls on the initial idle controller snapshot
    const doubleToggleRes = await cdp.eval<{
      state: { status: string; active: boolean };
      ws: Array<{ closeCalls: number }>;
    }>(`(async () => {
      const api = window.__REAL_VOICE_API__;
      api.resetLogs();
      const ctrl = api.getInitialController();
      ctrl.toggle();
      ctrl.toggle();
      await new Promise((r) => setTimeout(r, 60));
      return { state: api.getState(), ws: api.getWsSummary() };
    })()`);
    assert.equal(doubleToggleRes.ws.length, 1, 'Synchronous double toggle must open at most one socket');
    assert.equal(doubleToggleRes.ws[0]!.closeCalls, 1, 'Second toggle must close the in-flight socket');
    assert.equal(doubleToggleRes.state.status, 'idle', 'Status must settle in idle after double toggle');
    assert.equal(doubleToggleRes.state.active, false);

    // 2. Synchronous start() followed by toggle() on the same controller snapshot
    const startToggleRes = await cdp.eval<{
      state: { status: string; active: boolean };
      ws: Array<{ closeCalls: number }>;
    }>(`(async () => {
      const api = window.__REAL_VOICE_API__;
      api.resetLogs();
      const ctrl = api.getController();
      void ctrl.start();
      ctrl.toggle();
      await new Promise((r) => setTimeout(r, 60));
      return { state: api.getState(), ws: api.getWsSummary() };
    })()`);
    assert.equal(startToggleRes.ws.length, 1, 'Synchronous start+toggle must not open a second socket');
    assert.equal(startToggleRes.ws[0]!.closeCalls, 1, 'Synchronous toggle after start must close the socket');
    assert.equal(startToggleRes.state.status, 'idle', 'Status must settle in idle after start+toggle');

    // 3. Two synchronous start() calls + callback referential stability across idle -> connecting -> listening -> idle
    const dupStartRes = await cdp.eval<{
      wsCount: number;
      wsCloseCalls: number;
      audioCtxCloseCalls: number;
      audioCtxState: string;
      statusAfterReady: string;
      statusAfterStop: string;
      startStable: boolean;
      toggleStable: boolean;
      prewarmStable: boolean;
    }>(`(async () => {
      const api = window.__REAL_VOICE_API__;
      api.resetLogs();
      const before = api.getController();
      void before.start();
      void before.start();
      await new Promise((r) => setTimeout(r, 60));
      const duringConnecting = api.getController();
      api.emitLiveReady();
      await new Promise((r) => setTimeout(r, 60));
      const duringListening = api.getController();
      const statusAfterReady = api.getState().status;
      const ws = api.getWsSummary();
      const audio = api.getAudioCtxSummary();
      duringListening.stop();
      await new Promise((r) => setTimeout(r, 60));
      const afterStop = api.getController();
      return {
        wsCount: ws.length,
        wsCloseCalls: ws[0]?.closeCalls ?? -1,
        audioCtxCloseCalls: audio[0]?.closeCalls ?? -1,
        audioCtxState: audio[0]?.state ?? 'missing',
        statusAfterReady,
        statusAfterStop: api.getState().status,
        startStable: before.start === duringConnecting.start && before.start === duringListening.start && before.start === afterStop.start,
        toggleStable: before.toggle === duringConnecting.toggle && before.toggle === duringListening.toggle && before.toggle === afterStop.toggle,
        prewarmStable: before.prewarmMic === duringConnecting.prewarmMic && before.prewarmMic === duringListening.prewarmMic && before.prewarmMic === afterStop.prewarmMic,
      };
    })()`);

    assert.equal(dupStartRes.wsCount, 1, 'Duplicate synchronous start() must run one connection handshake');
    assert.equal(dupStartRes.wsCloseCalls, 0, 'Duplicate synchronous start() must not close the first socket');
    assert.equal(dupStartRes.audioCtxCloseCalls, 0, 'Duplicate synchronous start() must keep unlocked AudioContext intact');
    assert.equal(dupStartRes.audioCtxState, 'running');
    assert.equal(dupStartRes.statusAfterReady, 'listening');
    assert.equal(dupStartRes.statusAfterStop, 'idle');
    assert.equal(dupStartRes.startStable, true, 'start callback must remain referentially stable across status transitions');
    assert.equal(dupStartRes.toggleStable, true, 'toggle callback must remain referentially stable across status transitions');
    assert.equal(dupStartRes.prewarmStable, true, 'prewarmMic callback must remain referentially stable across status transitions');
  } finally {
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    chrome?.cleanup();
    await vite.close();
  }
});
