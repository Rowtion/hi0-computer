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
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-voice-cold-load-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-voice-cold-load'),
    logLevel: 'silent',
    server: {
      port: 43000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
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

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 41200 + Math.floor(Math.random() * 1000);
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
        `${baseUrl}/__voice_cold_load_test__.html`,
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
  } finally {
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    if (chrome && !chrome.killed) {
      chrome.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 150));
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore transient Chromium lock cleanup
    }
  }
});
