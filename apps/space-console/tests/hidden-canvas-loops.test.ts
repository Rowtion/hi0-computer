import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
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

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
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

  async evalJson<T>(expression: string): Promise<T> {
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
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore
    }
  }
}

async function waitForChromeWsUrl(port: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Retry until Chrome binds its debugging port
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for headless Chrome DevTools WebSocket URL');
}

const HARNESS_MODULE = `
import React, { Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { I18nProvider } from '/src/i18n';
import { PixelStatusMatrix } from '/src/agent-island/MotionPrimitives.tsx';
import { LiveVoiceAmbientOverlay } from '/src/managed-agent/LiveVoiceAmbientOverlay.tsx';
import { createVoiceLevelChannel } from '/src/managed-agent/useLiveDuplexVoice.ts';
import { Hi0Onboarding } from '/src/onboarding/Hi0Onboarding.tsx';

// Controlled matchMedia shim for useReducedMotion()
let mockReducedMotion = false;
const reducedMotionMediaListeners = new Set();
const origMatchMedia = window.matchMedia?.bind(window);
window.matchMedia = (query) => {
  if (query.includes('prefers-reduced-motion')) {
    return {
      get matches() {
        return mockReducedMotion;
      },
      media: query,
      onchange: null,
      addEventListener: (_type, cb) => reducedMotionMediaListeners.add(cb),
      removeEventListener: (_type, cb) => reducedMotionMediaListeners.delete(cb),
      addListener: (cb) => reducedMotionMediaListeners.add(cb),
      removeListener: (cb) => reducedMotionMediaListeners.delete(cb),
      dispatchEvent: () => false,
    };
  }
  return origMatchMedia
    ? origMatchMedia(query)
    : {
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
};
function setReducedMotion(next) {
  mockReducedMotion = next;
  for (const cb of [...reducedMotionMediaListeners]) {
    cb({ matches: next });
  }
}

// Controlled visibilityState shim
let mockVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => mockVisibilityState,
});

// Track visibilitychange listeners
const origDocAdd = document.addEventListener.bind(document);
const origDocRemove = document.removeEventListener.bind(document);
const activeVisibilityListeners = new Set();
document.addEventListener = (type, listener, options) => {
  if (type === 'visibilitychange') activeVisibilityListeners.add(listener);
  return origDocAdd(type, listener, options);
};
document.removeEventListener = (type, listener, options) => {
  if (type === 'visibilitychange') activeVisibilityListeners.delete(listener);
  return origDocRemove(type, listener, options);
};

// Controlled rAF queue
let nextRafId = 1;
const pendingRafs = new Map();
let totalRafScheduled = 0;
let totalRafCancelled = 0;
window.requestAnimationFrame = (cb) => {
  totalRafScheduled += 1;
  const id = nextRafId++;
  pendingRafs.set(id, cb);
  return id;
};
window.cancelAnimationFrame = (id) => {
  if (pendingRafs.delete(id)) {
    totalRafCancelled += 1;
  }
};

// Controlled ResizeObserver shim
const resizeObserverCallbacks = [];
window.ResizeObserver = class MockResizeObserver {
  constructor(cb) {
    this._cb = cb;
    resizeObserverCallbacks.push(cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    const idx = resizeObserverCallbacks.indexOf(this._cb);
    if (idx >= 0) resizeObserverCallbacks.splice(idx, 1);
  }
};

// Mock WebGL context so tests work deterministically even without GPU acceleration
const webglContextCalls = [];
const webglUniformHistory = [];
const origGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (type, attrs) {
  if (type === 'webgl' || type === 'experimental-webgl') {
    webglContextCalls.push({ attrs: attrs ? { ...attrs } : null, canvas: this });
    const locMap = new Map();
    let nextLoc = 1;
    return {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      COLOR_BUFFER_BIT: 0x4000,
      BLEND: 0x0be2,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      TRIANGLES: 4,
      TRIANGLE_STRIP: 5,
      POINTS: 0,
      isContextLost: () => false,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      deleteProgram: () => {},
      useProgram: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: () => {},
      deleteBuffer: () => {},
      getAttribLocation: () => 0,
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      getUniformLocation: (_prog, name) => {
        const id = nextLoc++;
        locMap.set(id, name);
        return id;
      },
      viewport: () => {},
      clearColor: () => {},
      clear: () => {},
      enable: () => {},
      blendFunc: () => {},
      uniform1f: (loc, v) => {
        const name = locMap.get(loc);
        if (name === 'uTime' || name === 'u_time') {
          webglUniformHistory.push({ name, value: v });
        }
      },
      uniform2f: () => {},
      drawArrays: () => {},
    };
  }
  return origGetContext.call(this, type, attrs);
};

// Mock fetch for Hi0Onboarding endpoints
let mockBootstrapPhase = 'ready';
window.fetch = async (input) => {
  const url = String(input);
  if (url.includes('/api/gemini/key')) {
    return new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        maskedKey: 'AIza...test',
        storageBackend: 'keychain',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.includes('/api/managed/status')) {
    return new Response(
      JSON.stringify({
        configured: true,
        activeProviderLabel: 'Gemini',
        activeModelLabel: 'gemini-2.5-flash',
        geminiConfigured: true,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.includes('/api/system/bootstrap')) {
    const isReady = mockBootstrapPhase === 'ready';
    return new Response(
      JSON.stringify({
        ok: true,
        bootstrap: {
          phase: mockBootstrapPhase,
          ready: isReady,
          downloadedBytes: isReady ? 1000 : 420,
          totalBytes: 1000,
          percent: isReady ? 100 : 42,
          speedBps: 100,
          error: null,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.includes('/api/status')) {
    const isReady = mockBootstrapPhase === 'ready';
    return new Response(
      JSON.stringify({
        ok: true,
        ready: isReady,
        phase: mockBootstrapPhase,
        runtimeBootstrap: {
          phase: mockBootstrapPhase,
          ready: isReady,
          downloadedBytes: isReady ? 1000 : 420,
          totalBytes: 1000,
          percent: isReady ? 100 : 42,
          speedBps: 100,
          error: null,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

// Mock microphone getUserMedia + AudioContext for mic meter test
let mockMicByteSample = 128;
window.AudioContext = class MockAudioContext {
  createMediaStreamSource() {
    return { connect: () => {} };
  }
  createAnalyser() {
    return {
      fftSize: 256,
      getByteTimeDomainData: (arr) => {
        arr.fill(mockMicByteSample);
      },
    };
  }
  close() {
    return Promise.resolve();
  }
};
Object.defineProperty(navigator, 'mediaDevices', {
  configurable: true,
  value: {
    getUserMedia: async () => ({
      getTracks: () => [{ stop: () => {} }],
    }),
  },
});

const container = document.getElementById('root');
let root = createRoot(container);

function flushReact() {
  return new Promise((r) => setTimeout(r, 40));
}

function stepRaf(ts) {
  const entries = [...pendingRafs.entries()];
  pendingRafs.clear();
  for (const [, cb] of entries) {
    cb(ts);
  }
  return entries.length;
}

function setVisibility(state) {
  mockVisibilityState = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

window.__RUN_ALL_CHECKS__ = async () => {
  const results = {};

  // === 1. PixelStatusMatrix ===
  {
    pendingRafs.clear();
    totalRafScheduled = 0;
    totalRafCancelled = 0;
    mockVisibilityState = 'hidden';

    root.render(React.createElement(PixelStatusMatrix, { active: true, size: 15 }));
    await flushReact();
    const rafWhenMountedHidden = pendingRafs.size;
    const listenersAfterMount = activeVisibilityListeners.size;

    setVisibility('visible');
    const rafAfterVisible = pendingRafs.size;
    const tickedVisible = stepRaf(100);
    const rafAfterTick = pendingRafs.size;

    setVisibility('hidden');
    const rafAfterHidden = pendingRafs.size;

    root.unmount();
    await flushReact();
    const listenersAfterUnmount = activeVisibilityListeners.size;
    root = createRoot(container);

    results.pixelStatusMatrix = {
      rafWhenMountedHidden,
      listenersAfterMount,
      rafAfterVisible,
      tickedVisible,
      rafAfterTick,
      rafAfterHidden,
      listenersAfterUnmount,
    };
  }

  // === 2. LiveVoiceAmbientOverlay ===
  {
    pendingRafs.clear();
    webglUniformHistory.length = 0;
    mockVisibilityState = 'visible';
    const voiceChannel = createVoiceLevelChannel();

    root.render(
      React.createElement(
        MotionConfig,
        { reducedMotion: 'never' },
        React.createElement(LiveVoiceAmbientOverlay, {
          active: true,
          status: 'listening',
          voiceLevelChannel: voiceChannel,
          originX: 400,
          originY: 600,
          anchor: 'bottom-center',
          wakePulseSeq: 1,
          docTheme: 'dark',
          usePortal: false,
        }),
      ),
    );
    await flushReact();
    const rafInitial = pendingRafs.size;
    stepRaf(1000);
    const timeAfterFirstFrame = webglUniformHistory.at(-1)?.value ?? -1;

    setVisibility('hidden');
    const rafWhenHidden = pendingRafs.size;

    // Simulate a 10-second hidden gap before resuming
    setVisibility('visible');
    const rafAfterResume = pendingRafs.size;
    stepRaf(performance.now() + 16);
    const timeAfterResumeFrame = webglUniformHistory.at(-1)?.value ?? -1;

    root.unmount();
    await flushReact();
    root = createRoot(container);

    // Reduced-motion mode: renderOnceRef skipped when hidden, and resume does not start a loop
    pendingRafs.clear();
    setReducedMotion(true);
    mockVisibilityState = 'hidden';
    root.render(
      React.createElement(
        MotionConfig,
        { reducedMotion: 'always' },
        React.createElement(LiveVoiceAmbientOverlay, {
          active: true,
          status: 'listening',
          voiceLevelChannel: voiceChannel,
          originX: 400,
          originY: 600,
          anchor: 'bottom-center',
          wakePulseSeq: 2,
          docTheme: 'dark',
          usePortal: false,
        }),
      ),
    );
    await flushReact();
    voiceChannel.set(0.5);
    const rafReducedWhileHidden = pendingRafs.size;
    setVisibility('visible');
    const rafReducedAfterResume = pendingRafs.size;
    setReducedMotion(false);

    root.unmount();
    await flushReact();
    const listenersAfterOverlayUnmount = activeVisibilityListeners.size;
    root = createRoot(container);

    results.liveVoiceAmbientOverlay = {
      rafInitial,
      rafWhenHidden,
      rafAfterResume,
      timeDeltaOnResume: timeAfterResumeFrame - timeAfterFirstFrame,
      rafReducedWhileHidden,
      rafReducedAfterResume,
      listenersAfterOverlayUnmount,
    };
  }

  // === 3. Hi0Onboarding: WaveBackgroundCanvas (bootstrap downloading state) ===
  {
    pendingRafs.clear();
    webglContextCalls.length = 0;
    webglUniformHistory.length = 0;
    mockVisibilityState = 'visible';
    mockBootstrapPhase = 'downloading';

    root.render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(Hi0Onboarding, {
          open: true,
          workspaceDir: '/tmp/test-space',
          spaceInitialized: true,
          reconfigureMode: false,
          initialStep: 'byok-brain',
          onSpaceInitialized: () => {},
          onComplete: () => {},
        }),
      ),
    );
    await flushReact();
    await flushReact();

    const waveGlCall = webglContextCalls[0];
    if (!waveGlCall) {
      throw new Error(
        'WaveBackgroundCanvas did not initialize WebGL context: ' +
          document.body.innerHTML.slice(0, 600),
      );
    }
    const wavePowerPreference = waveGlCall.attrs?.powerPreference ?? null;

    // Spy on wave canvas parent's getBoundingClientRect across multiple frames
    const waveCanvas = waveGlCall.canvas;
    const waveParent = waveCanvas?.parentElement;
    let rectCallsDuringFrames = 0;
    const mockParentWidth = 800;
    const mockParentHeight = 600;
    if (waveParent) {
      waveParent.getBoundingClientRect = () => {
        rectCallsDuringFrames += 1;
        return {
          width: mockParentWidth,
          height: mockParentHeight,
          top: 0,
          left: 0,
          right: mockParentWidth,
          bottom: mockParentHeight,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      };
    }

    // Trigger ResizeObserver once to populate cached dimensions (1 rect read)
    for (const cb of [...resizeObserverCallbacks]) cb([]);
    const rectCallsAfterResize = rectCallsDuringFrames;

    // Step 5 animation frames: paintFrame must make 0 getBoundingClientRect() calls
    for (let i = 0; i < 5; i += 1) {
      stepRaf(1000 + i * 16);
    }
    const rectCallsAfter5Frames = rectCallsDuringFrames;
    const waveTimeBeforeHide = webglUniformHistory.at(-1)?.value ?? 0;

    // Pause on visibility hidden, then resume after a 10s jump: dt should be 0.016 (state.lastTs reset)
    setVisibility('hidden');
    const waveRafWhileHidden = pendingRafs.size;
    setVisibility('visible');
    const waveRafAfterVisible = pendingRafs.size;
    stepRaf(12_000);
    const waveTimeAfterResume = webglUniformHistory.at(-1)?.value ?? 0;

    root.unmount();
    await flushReact();
    pendingRafs.clear();
    setVisibility('hidden');
    setVisibility('visible');
    const waveRafAfterUnmount = pendingRafs.size;
    root = createRoot(container);

    // === 4. Hi0Onboarding: Ref-based Mic Meter (byok-voice step) ===
    pendingRafs.clear();
    mockVisibilityState = 'visible';
    mockBootstrapPhase = 'ready';
    let onboardingRenderCount = 0;

    root.render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          Profiler,
          {
            id: 'onboarding-prof',
            onRender: () => {
              onboardingRenderCount += 1;
            },
          },
          React.createElement(Hi0Onboarding, {
            open: true,
            workspaceDir: '/tmp/test-space',
            spaceInitialized: true,
            reconfigureMode: true,
            initialStep: 'byok-voice',
            onSpaceInitialized: () => {},
            onComplete: () => {},
          }),
        ),
      ),
    );
    await flushReact();
    await flushReact();

    const micTrack = document.querySelector('.hi0-os-ob__mic-meter-track');
    const micFill = document.querySelector('.hi0-os-ob__mic-meter-fill');
    const micBtn = micTrack?.previousElementSibling?.querySelector('button');
    if (!micTrack || !micFill || !micBtn) {
      throw new Error(
        'Mic meter elements not found in byok-voice step: ' +
          JSON.stringify({
            hasTrack: Boolean(micTrack),
            hasFill: Boolean(micFill),
            hasBtn: Boolean(micBtn),
            htmlSnippet: document.body.innerHTML.slice(0, 600),
          }),
      );
    }

    const listenersBeforeMicStart = activeVisibilityListeners.size;
    micBtn.click();
    await flushReact();
    const micListenerDeltaWhileActive = activeVisibilityListeners.size - listenersBeforeMicStart;
    const rendersBeforeMicFrames = onboardingRenderCount;

    // Simulate loud mic input across 5 rAF ticks
    mockMicByteSample = 192; // (192-128)/128 = 0.5 -> rms 0.5 -> min(100, round(0.5*280)) = 100
    for (let i = 0; i < 5; i += 1) {
      stepRaf(13_000 + i * 16);
    }
    const rendersAfterMicFrames = onboardingRenderCount;
    const widthAfterLoud = micFill.style.width;
    const ariaAfterLoud = micTrack.getAttribute('aria-valuenow');

    // Pause mic loop when hidden
    setVisibility('hidden');
    const rafAllHiddenWithMic = pendingRafs.size;

    // Resume when visible and change mic amplitude
    mockMicByteSample = 154; // (154-128)/128 = 0.203125 -> round(56.875) = 57
    setVisibility('visible');
    stepRaf(14_000);
    const widthAfterModerate = micFill.style.width;
    const ariaAfterModerate = micTrack.getAttribute('aria-valuenow');
    const rendersAfterResumeMicFrame = onboardingRenderCount;

    // Click Stop Mic Check -> resets DOM width to 0% and aria-valuenow to 0
    micBtn.click();
    await flushReact();
    const micListenerDeltaAfterStop = activeVisibilityListeners.size - listenersBeforeMicStart;
    const widthAfterStop = micFill.style.width;
    const ariaAfterStop = micTrack.getAttribute('aria-valuenow');

    root.unmount();
    await flushReact();

    results.onboarding = {
      wavePowerPreference,
      rectCallsAfterResize,
      rectCallsAfter5Frames,
      waveRafWhileHidden,
      waveRafAfterVisible,
      waveTimeDeltaOnResume: waveTimeAfterResume - waveTimeBeforeHide,
      waveRafAfterUnmount,
      micListenerDeltaWhileActive,
      micListenerDeltaAfterStop,
      rendersDuringMicFrames: rendersAfterMicFrames - rendersBeforeMicFrames,
      rendersAfterResumeMicFrame: rendersAfterResumeMicFrame - rendersBeforeMicFrames,
      widthAfterLoud,
      ariaAfterLoud,
      rafAllHiddenWithMic,
      widthAfterModerate,
      ariaAfterModerate,
      widthAfterStop,
      ariaAfterStop,
    };
  }

  return results;
};
`;

test('LiveVoiceAmbientOverlay, PixelStatusMatrix, and Hi0Onboarding pause hidden loops, cache resize dimensions, and update mic meter via DOM refs without re-renders', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('Headless Chrome binary not found');
    return;
  }

  const vitePort = await getFreePort();
  const cdpPort = await getFreePort();
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-hidden-canvas-loops-'));
  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  const viteServer = await createViteServer({
    root: consoleRoot,
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: vitePort,
      strictPort: false,
    },
    plugins: [
      {
        name: 'hidden-canvas-loops-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__harness__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module">import "virtual:hidden-canvas-harness";</script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === 'virtual:hidden-canvas-harness') return '\0virtual:hidden-canvas-harness.tsx';
          return null;
        },
        load(id) {
          if (id === '\0virtual:hidden-canvas-harness.tsx') return HARNESS_MODULE;
          return null;
        },
      },
    ],
  });

  try {
    await viteServer.listen();
    const resolvedAddr = viteServer.httpServer?.address();
    const actualVitePort =
      resolvedAddr && typeof resolvedAddr !== 'string' ? resolvedAddr.port : vitePort;

    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const wsUrl = await waitForChromeWsUrl(cdpPort);
    cdp = await SimpleCdpClient.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    await cdp.send('Page.navigate', {
      url: `http://127.0.0.1:${actualVitePort}/__harness__.html`,
    });

    // Wait for module script to register window.__RUN_ALL_CHECKS__
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const ready = await cdp.evalJson<boolean>('typeof window.__RUN_ALL_CHECKS__ === "function"');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const res = await cdp.evalJson<{
      pixelStatusMatrix: {
        rafWhenMountedHidden: number;
        listenersAfterMount: number;
        rafAfterVisible: number;
        tickedVisible: number;
        rafAfterTick: number;
        rafAfterHidden: number;
        listenersAfterUnmount: number;
      };
      liveVoiceAmbientOverlay: {
        rafInitial: number;
        rafWhenHidden: number;
        rafAfterResume: number;
        timeDeltaOnResume: number;
        rafReducedWhileHidden: number;
        rafReducedAfterResume: number;
        listenersAfterOverlayUnmount: number;
      };
      onboarding: {
        wavePowerPreference: string | null;
        rectCallsAfterResize: number;
        rectCallsAfter5Frames: number;
        waveRafWhileHidden: number;
        waveRafAfterVisible: number;
        waveTimeDeltaOnResume: number;
        waveRafAfterUnmount: number;
        micListenerDeltaWhileActive: number;
        micListenerDeltaAfterStop: number;
        rendersDuringMicFrames: number;
        rendersAfterResumeMicFrame: number;
        widthAfterLoud: string;
        ariaAfterLoud: string | null;
        rafAllHiddenWithMic: number;
        widthAfterModerate: string;
        ariaAfterModerate: string | null;
        widthAfterStop: string;
        ariaAfterStop: string | null;
      };
    }>('window.__RUN_ALL_CHECKS__()');

    // 1. PixelStatusMatrix assertions
    assert.equal(
      res.pixelStatusMatrix.rafWhenMountedHidden,
      0,
      'PixelStatusMatrix must not schedule rAF when mounted while hidden',
    );
    assert.equal(
      res.pixelStatusMatrix.listenersAfterMount,
      1,
      'PixelStatusMatrix must register visibilitychange listener',
    );
    assert.equal(
      res.pixelStatusMatrix.rafAfterVisible,
      1,
      'PixelStatusMatrix must schedule rAF when becoming visible',
    );
    assert.equal(res.pixelStatusMatrix.tickedVisible, 1);
    assert.equal(res.pixelStatusMatrix.rafAfterTick, 1);
    assert.equal(
      res.pixelStatusMatrix.rafAfterHidden,
      0,
      'PixelStatusMatrix must cancel rAF when hidden',
    );
    assert.equal(
      res.pixelStatusMatrix.listenersAfterUnmount,
      0,
      'PixelStatusMatrix must remove visibilitychange listener on unmount',
    );

    // 2. LiveVoiceAmbientOverlay assertions
    assert.equal(res.liveVoiceAmbientOverlay.rafInitial, 1);
    assert.equal(
      res.liveVoiceAmbientOverlay.rafWhenHidden,
      0,
      'LiveVoiceAmbientOverlay must cancel rAF when hidden',
    );
    assert.equal(
      res.liveVoiceAmbientOverlay.rafAfterResume,
      1,
      'LiveVoiceAmbientOverlay must resume rAF when active and visible',
    );
    assert.ok(
      res.liveVoiceAmbientOverlay.timeDeltaOnResume >= 0 &&
        res.liveVoiceAmbientOverlay.timeDeltaOnResume <= 0.055,
      `LiveVoiceAmbientOverlay must reset lastTs on resume (got dt=${res.liveVoiceAmbientOverlay.timeDeltaOnResume})`,
    );
    assert.equal(
      res.liveVoiceAmbientOverlay.rafReducedWhileHidden,
      0,
      'LiveVoiceAmbientOverlay renderOnceRef must not schedule rAF while hidden',
    );
    assert.equal(
      res.liveVoiceAmbientOverlay.rafReducedAfterResume,
      0,
      'LiveVoiceAmbientOverlay must not restart rAF loop on resume when reducedMotion is true',
    );
    assert.equal(
      res.liveVoiceAmbientOverlay.listenersAfterOverlayUnmount,
      0,
      'LiveVoiceAmbientOverlay must remove visibilitychange listener on unmount',
    );

    // 3. Hi0Onboarding WaveBackgroundCanvas + mic meter assertions
    assert.equal(
      res.onboarding.wavePowerPreference,
      null,
      'WaveBackgroundCanvas must not request powerPreference: high-performance',
    );
    assert.equal(
      res.onboarding.rectCallsAfterResize,
      1,
      'WaveBackgroundCanvas ResizeObserver must update cached parent dimensions once',
    );
    assert.equal(
      res.onboarding.rectCallsAfter5Frames,
      1,
      'WaveBackgroundCanvas paintFrame must not call getBoundingClientRect() per frame',
    );
    assert.equal(
      res.onboarding.waveRafWhileHidden,
      0,
      'WaveBackgroundCanvas must pause rAF when hidden',
    );
    assert.equal(
      res.onboarding.waveRafAfterVisible,
      1,
      'WaveBackgroundCanvas must resume rAF when visible',
    );
    assert.ok(
      Math.abs(res.onboarding.waveTimeDeltaOnResume - 0.016) < 0.005,
      `WaveBackgroundCanvas must reset state.lastTs = 0 on resume (got dt=${res.onboarding.waveTimeDeltaOnResume})`,
    );
    assert.equal(
      res.onboarding.waveRafAfterUnmount,
      0,
      'WaveBackgroundCanvas must remove visibilitychange listener on unmount (0 rAF on subsequent visibility toggle)',
    );
    assert.equal(
      res.onboarding.micListenerDeltaWhileActive,
      1,
      'startMicCheck must register visibilitychange listener while active',
    );
    assert.equal(
      res.onboarding.micListenerDeltaAfterStop,
      0,
      'stopMicCheck must remove visibilitychange listener',
    );
    assert.equal(
      res.onboarding.rendersDuringMicFrames,
      0,
      'Mic check rAF loop must update DOM refs with 0 Hi0Onboarding React re-renders',
    );
    assert.equal(
      res.onboarding.rendersAfterResumeMicFrame,
      0,
      'Mic check resume tick must also cause 0 Hi0Onboarding React re-renders',
    );
    assert.equal(res.onboarding.widthAfterLoud, '100%');
    assert.equal(res.onboarding.ariaAfterLoud, '100');
    assert.equal(
      res.onboarding.rafAllHiddenWithMic,
      0,
      'Mic check rAF loop must pause when document is hidden',
    );
    assert.equal(res.onboarding.widthAfterModerate, '57%');
    assert.equal(res.onboarding.ariaAfterModerate, '57');
    assert.equal(
      res.onboarding.widthAfterStop,
      '0%',
      'stopMicCheck must reset mic meter fill width to 0%',
    );
    assert.equal(
      res.onboarding.ariaAfterStop,
      '0',
      'stopMicCheck must reset mic meter aria-valuenow to 0',
    );
  } finally {
    cdp?.close();
    if (chromeProc) {
      const exitPromise = new Promise<void>((res) => {
        chromeProc!.once('exit', () => res());
      });
      chromeProc.kill('SIGTERM');
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))]);
    }
    await viteServer.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
