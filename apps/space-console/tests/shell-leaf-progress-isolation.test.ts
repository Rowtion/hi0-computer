import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createServer as createViteServer } from 'vite';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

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

test('progressListeners skips pure text.delta, same-heading thought.delta, and sidecar.delta while notifying on tools and new thought headings', async () => {
  const {
    applyManagedEventsToStoreForTest,
    resetManagedAgentStoreForTest,
    subscribeManagedAgentProgress,
    subscribeManagedAgentShell,
    subscribeManagedAgentStreaming,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  let shellNotifies = 0;
  let streamingNotifies = 0;
  let progressNotifies = 0;

  const unsubShell = subscribeManagedAgentShell(() => {
    shellNotifies += 1;
  });
  const unsubStreaming = subscribeManagedAgentStreaming(() => {
    streamingNotifies += 1;
  });
  const unsubProgress = subscribeManagedAgentProgress(() => {
    progressNotifies += 1;
  });

  try {
    // 1. turn.started notifies all three channels once
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 's_prog', timestamp: 1000, type: 'turn.started', turnId: 't1' },
    ]);
    assert.equal(shellNotifies, 1);
    assert.equal(streamingNotifies, 1);
    assert.equal(progressNotifies, 1);

    shellNotifies = 0;
    streamingNotifies = 0;
    progressNotifies = 0;

    // 2. 60 text.delta flushes: 0 shell, 0 progress, 60 streaming
    for (let i = 0; i < 60; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 2 + i, sessionId: 's_prog', timestamp: 1010 + i, type: 'text.delta', delta: `word${i} ` },
      ]);
    }
    assert.equal(shellNotifies, 0, 'text.delta burst must not notify shellListeners');
    assert.equal(progressNotifies, 0, 'text.delta burst must not notify progressListeners');
    assert.equal(streamingNotifies, 60, 'text.delta burst must notify streamingListeners');

    // 3. Initial bold heading notifies progressListeners once; subsequent non-heading thought.delta skips it
    progressNotifies = 0;
    applyManagedEventsToStoreForTest([
      { seq: 100, sessionId: 's_prog', timestamp: 2000, type: 'thought.delta', delta: '**Inspecting workspace**\nChecking files' },
    ]);
    assert.equal(progressNotifies, 1, 'New bold thought heading must notify progressListeners');

    progressNotifies = 0;
    for (let i = 0; i < 15; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 101 + i, sessionId: 's_prog', timestamp: 2010 + i, type: 'thought.delta', delta: ` detail-${i}` },
      ]);
    }
    assert.equal(progressNotifies, 0, 'Plain thought.delta without a new heading must not notify progressListeners');

    // 4. New bold heading notifies progressListeners once
    applyManagedEventsToStoreForTest([
      { seq: 120, sessionId: 's_prog', timestamp: 2100, type: 'thought.delta', delta: '\n**Applying patch**\n' },
    ]);
    assert.equal(progressNotifies, 1, 'Changed bold thought heading must notify progressListeners');

    // 5. Sidecar stream events never notify progressListeners or shellListeners
    shellNotifies = 0;
    progressNotifies = 0;
    applyManagedEventsToStoreForTest([
      { seq: 130, sessionId: 's_prog', timestamp: 2200, type: 'sidecar.started', queryId: 'q1', question: 'ETA?' },
    ]);
    for (let i = 0; i < 10; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 131 + i, sessionId: 's_prog', timestamp: 2210 + i, type: 'sidecar.delta', queryId: 'q1', delta: `s${i}` },
      ]);
    }
    applyManagedEventsToStoreForTest([
      { seq: 150, sessionId: 's_prog', timestamp: 2300, type: 'sidecar.completed', queryId: 'q1', question: 'ETA?', answer: 'Done', durationMs: 100 },
    ]);
    assert.equal(shellNotifies, 0, 'sidecar events must not notify shellListeners');
    assert.equal(progressNotifies, 0, 'sidecar events must not notify progressListeners');

    // 6. Tool start & tool complete notify progressListeners
    applyManagedEventsToStoreForTest([
      {
        seq: 160,
        sessionId: 's_prog',
        timestamp: 2400,
        type: 'tool.started',
        tool: { callId: 'c1', toolName: 'shell_exec', status: 'running', startedAt: 2400 },
      },
    ]);
    assert.equal(progressNotifies, 1, 'tool.started must notify progressListeners');

    applyManagedEventsToStoreForTest([
      {
        seq: 161,
        sessionId: 's_prog',
        timestamp: 2500,
        type: 'tool.completed',
        tool: { callId: 'c1', toolName: 'shell_exec', status: 'completed', startedAt: 2400, endedAt: 2500 },
      },
    ]);
    assert.equal(progressNotifies, 2, 'tool.completed must notify progressListeners');

    // 7. turn.completed clears progress entry and notifies once
    applyManagedEventsToStoreForTest([
      { seq: 170, sessionId: 's_prog', timestamp: 2600, type: 'turn.completed', status: 'idle' },
    ]);
    assert.equal(progressNotifies, 3, 'turn.completed must notify progressListeners');
  } finally {
    unsubShell();
    unsubStreaming();
    unsubProgress();
    resetManagedAgentStoreForTest();
  }
});

test('production shell callers migrate to useManagedAgentShell and SpiritOrbDock root drops streaming/sidecar hooks', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { useManagedAgent } = await import('../src/managed-agent/useManagedAgent');

  const shellOnlyFiles = [
    'src/managed-agent/StageModelPopover.tsx',
    'src/settings/AgentModelsSettingsSection.tsx',
    'src/onboarding/OnboardingModelSystemStep.tsx',
    'src/onboarding/OnboardingByokBrainForm.tsx',
    'src/native-apps/Hi0ActivityApp.tsx',
  ];

  for (const relPath of shellOnlyFiles) {
    const src = readFileSync(resolve(consoleRoot, relPath), 'utf8');
    assert.match(src, /useManagedAgentShell\(/, `${relPath} must subscribe via useManagedAgentShell`);
    assert.doesNotMatch(src, /\buseManagedAgent\(/, `${relPath} must not call unsplit useManagedAgent`);
  }

  const activitySrc = readFileSync(resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'), 'utf8');
  assert.match(activitySrc, /useManagedAgentActions\(\)/, 'Hi0ActivityApp must use useManagedAgentActions');
  assert.match(activitySrc, /useManagedSessionStreaming\(/, 'Hi0ActivityApp must localize streaming to ManagedSessionDetailView wrapper');

  const orbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const orbRootIdx = orbSrc.indexOf('export function SpiritOrbDock(');
  assert.ok(orbRootIdx >= 0, 'SpiritOrbDock export must exist');
  const orbRootBody = orbSrc.slice(orbRootIdx);
  assert.doesNotMatch(
    orbRootBody,
    /\buseManagedSessionStreaming\(/,
    'SpiritOrbDock root must not call useManagedSessionStreaming',
  );
  assert.doesNotMatch(
    orbRootBody,
    /\buseManagedSessionSidecar\(/,
    'SpiritOrbDock root must not call useManagedSessionSidecar',
  );
  assert.match(
    orbRootBody,
    /\buseManagedSessionTools\(/,
    'SpiritOrbDock root should read tool state via useManagedSessionTools',
  );

  // Verify legacy unsplit useManagedAgent remains exported and functional for backward compatibility
  function LegacyConsumer() {
    const managed = useManagedAgent(false);
    return React.createElement(
      'span',
      { 'data-has-actions': String(typeof managed.sendPrompt === 'function') },
      String(managed.sessions.length),
    );
  }
  const legacyHtml = renderToStaticMarkup(React.createElement(LegacyConsumer));
  assert.match(legacyHtml, /data-has-actions="true"/);
});

const benchHarnessCode = `
import React, { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n';
import { Hi0ActivityApp } from '/src/native-apps/Hi0ActivityApp.tsx';
import { StageModelPopover } from '/src/managed-agent/StageModelPopover.tsx';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';
import {
  applyManagedEventsToStoreForTest,
  resetManagedAgentStoreForTest,
  useManagedAgentShell,
  useManagedRunningSessionsLiveProgress,
} from '/src/managed-agent/useManagedAgent.ts';

// Ensure headless Chromium treats window as focused so SpiritOrbDock displays live receipts
document.hasFocus = () => true;

window.__RENDER_COUNTS__ = {
  Hi0ActivityApp: 0,
  StageModelPopover: 0,
  SpiritOrbDock: 0,
  ProgressObserver: 0,
};
window.__PROGRESS_SNAPSHOT_CALLS__ = 0;
window.__LATEST_PROGRESS__ = null;

window.__APPLY_EVENTS__ = (events) => {
  applyManagedEventsToStoreForTest(events);
};
window.__RESET_STORE__ = () => {
  resetManagedAgentStoreForTest();
};

const noop = () => {};
const RUNNING_IDS = ['s_bench', 's_bg'];

function ProgressObserver() {
  window.__RENDER_COUNTS__.ProgressObserver += 1;
  const progress = useManagedRunningSessionsLiveProgress(RUNNING_IDS);
  window.__LATEST_PROGRESS__ = progress ?? null;
  const benchTools = progress?.s_bench?.tools?.map((t) => t.toolName + ':' + t.status).join(',') ?? '';
  const bgHeading = progress?.s_bg?.latestThoughtHeading ?? '';
  return (
    <div id="progress-observer" data-tools={benchTools} data-bg-heading={bgHeading}>
      {benchTools} | {bgHeading}
    </div>
  );
}

function BenchHarness() {
  const shell = useManagedAgentShell(false);
  const benchSession = useMemo(
    () =>
      shell.sessionDetails.s_bench ??
      shell.sessions.find((s) => s.id === 's_bench') ??
      null,
    [shell.sessionDetails.s_bench, shell.sessions],
  );

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <div id="bench-harness" style={{ width: '1280px', height: '800px', position: 'relative' }}>
          <ProgressObserver />
          <StageModelPopover />
          <Hi0ActivityApp
            initialManagedSessionId="s_bench"
            recentOutputs={[]}
            onOpenOutput={noop}
          />
          <SpiritOrbDock
            visible={true}
            configured={true}
            session={benchSession}
            lastError={shell.lastError}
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

createRoot(document.getElementById('root')).render(<BenchHarness />);
`;

test('render-count benchmark: Hi0ActivityApp, StageModelPopover, SpiritOrbDock roots and useManagedRunningSessionsLiveProgress stay flat across text.delta burst while live leaves update', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-split-sub-bench-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-split-sub-bench'),
    logLevel: 'silent',
    server: {
      port: 43200 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'split-sub-bench-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__split_sub_bench__.html')) {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__split_sub_bench__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/managed/')) {
              res.statusCode = 503;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: false }));
              return;
            }
            if (req.url?.startsWith('/api/')) {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: true, sessions: [], providers: [], clients: [], artifacts: [] }));
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__split_sub_bench__.tsx') return '/__split_sub_bench__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__split_sub_bench__.tsx') return benchHarnessCode;
          return null;
        },
        transform(code, id) {
          const cleanId = id.split('?')[0] ?? id;
          if (cleanId.endsWith('/Hi0ActivityApp.tsx')) {
            return code.replace(
              'export function Hi0ActivityApp({',
              'export function Hi0ActivityApp({\n  /* bench */',
            ).replace(
              'const storeEntries = useActivityEntries();',
              'if (globalThis.__RENDER_COUNTS__) globalThis.__RENDER_COUNTS__.Hi0ActivityApp += 1;\n  const storeEntries = useActivityEntries();',
            );
          }
          if (cleanId.endsWith('/StageModelPopover.tsx')) {
            return code.replace(
              "useI18nNamespace('settings');",
              "if (globalThis.__RENDER_COUNTS__) globalThis.__RENDER_COUNTS__.StageModelPopover += 1;\n  useI18nNamespace('settings');",
            );
          }
          if (cleanId.endsWith('/SpiritOrbDock.tsx')) {
            return code.replace(
              'const dormantTipId = useId();',
              'if (globalThis.__RENDER_COUNTS__) globalThis.__RENDER_COUNTS__.SpiritOrbDock += 1;\n  const dormantTipId = useId();',
            );
          }
          if (cleanId.endsWith('/useManagedAgent.ts')) {
            return code.replace(
              'const getSnapshot = useCallback((): Readonly<Record<string, ManagedStreamingTurnState>> | undefined => {',
              'const getSnapshot = useCallback((): Readonly<Record<string, ManagedStreamingTurnState>> | undefined => {\n    if (typeof globalThis.__PROGRESS_SNAPSHOT_CALLS__ === "number") globalThis.__PROGRESS_SNAPSHOT_CALLS__ += 1;',
            );
          }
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

    const cdpPort = 41400 + Math.floor(Math.random() * 1000);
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
        `${baseUrl}/__split_sub_bench__.html`,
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
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected Chromium page target');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    // Wait for harness to mount and finish initial effects
    const mounted = await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.getElementById("bench-harness") && window.__APPLY_EVENTS__)'),
      (ok) => ok === true,
      15_000,
    );
    assert.equal(mounted, true, 'Benchmark harness must mount cleanly');

    // Start two concurrent running turns (s_bench active in Activity + SpiritOrbDock, s_bg in background)
    await cdp.eval(`
      window.__APPLY_EVENTS__([
        {
          seq: 1,
          sessionId: 's_bench',
          timestamp: 1000,
          type: 'turn.started',
          turnId: 't_bench',
          userMessage: { id: 'u1', sessionId: 's_bench', role: 'user', text: 'Summarize findings', createdAt: 1000 }
        },
        {
          seq: 2,
          sessionId: 's_bg',
          timestamp: 1001,
          type: 'turn.started',
          turnId: 't_bg',
          userMessage: { id: 'u2', sessionId: 's_bg', role: 'user', text: 'Background audit', createdAt: 1001 }
        }
      ]);
    `);

    // Wait for initial mount effects (i18n, MCP clients lease, managed shell) and turn.started to settle
    let lastSig = '';
    let stableChecks = 0;
    await waitFor(
      async () => {
        const snap = await cdp!.eval<string>(
          'JSON.stringify({ c: window.__RENDER_COUNTS__, p: window.__PROGRESS_SNAPSHOT_CALLS__ })',
        );
        if (snap === lastSig) {
          stableChecks += 1;
        } else {
          lastSig = snap;
          stableChecks = 0;
        }
        return stableChecks;
      },
      (count) => count >= 4,
      10_000,
      80,
    );

    const beforeTextBurst = await cdp.eval<{
      counts: Record<string, number>;
      progressSnapshotCalls: number;
    }>(`({
      counts: { ...window.__RENDER_COUNTS__ },
      progressSnapshotCalls: window.__PROGRESS_SNAPSHOT_CALLS__,
    })`);

    assert.ok(beforeTextBurst.counts.Hi0ActivityApp >= 1, 'Hi0ActivityApp must have mounted');
    assert.ok(beforeTextBurst.counts.StageModelPopover >= 1, 'StageModelPopover must have mounted');
    assert.ok(beforeTextBurst.counts.SpiritOrbDock >= 1, 'SpiritOrbDock must have mounted');

    // Burst 40 text.delta flushes across both sessions
    await cdp.eval(`
      for (let i = 0; i < 40; i++) {
        window.__APPLY_EVENTS__([
          { seq: 10 + i * 2, sessionId: 's_bench', timestamp: 2000 + i, type: 'text.delta', delta: 't' + i + ' ' }
        ]);
        window.__APPLY_EVENTS__([
          { seq: 11 + i * 2, sessionId: 's_bg', timestamp: 2000 + i, type: 'text.delta', delta: 'b' + i + ' ' }
        ]);
      }
    `);

    // Wait for leaf text to appear in both ManagedSessionDetailView and SpiritOrbDock receipt
    const textRendered = await waitFor(
      () =>
        cdp!.eval<{ activityText: boolean; receiptText: string }>(`({
          activityText: (document.body.textContent || '').includes('t39'),
          receiptText: document.querySelector('.hi0-spirit-text-receipt__text')?.textContent || '',
        })`),
      (res) => res.activityText && res.receiptText.includes('t39'),
      5_000,
    );
    assert.equal(textRendered.activityText, true, 'ManagedSessionDetailView must render live streaming text');
    assert.ok(textRendered.receiptText.includes('t39'), 'SpiritOrbDock overhead receipt must render live streaming text');

    const afterTextBurst = await cdp.eval<{
      counts: Record<string, number>;
      progressSnapshotCalls: number;
    }>(`({
      counts: { ...window.__RENDER_COUNTS__ },
      progressSnapshotCalls: window.__PROGRESS_SNAPSHOT_CALLS__,
    })`);

    assert.equal(
      afterTextBurst.counts.Hi0ActivityApp - beforeTextBurst.counts.Hi0ActivityApp,
      0,
      'Hi0ActivityApp root must have 0 re-renders during 40 text.delta flushes',
    );
    assert.equal(
      afterTextBurst.counts.StageModelPopover - beforeTextBurst.counts.StageModelPopover,
      0,
      'StageModelPopover must have 0 re-renders during 40 text.delta flushes',
    );
    assert.equal(
      afterTextBurst.counts.SpiritOrbDock - beforeTextBurst.counts.SpiritOrbDock,
      0,
      'SpiritOrbDock root must have 0 re-renders during 40 text.delta flushes',
    );
    assert.equal(
      afterTextBurst.progressSnapshotCalls - beforeTextBurst.progressSnapshotCalls,
      0,
      'useManagedRunningSessionsLiveProgress must have 0 getSnapshot calls during pure text.delta burst',
    );
    assert.equal(
      afterTextBurst.counts.ProgressObserver - beforeTextBurst.counts.ProgressObserver,
      0,
      'ProgressObserver must have 0 re-renders during pure text.delta burst',
    );

    // Burst thought.delta and sidecar.delta: SpiritOrbDock root must stay at 0 re-renders while sidecar leaf updates
    const beforeThoughtSidecar = await cdp.eval<number>('window.__RENDER_COUNTS__.SpiritOrbDock');
    await cdp.eval(`
      window.__APPLY_EVENTS__([
        { seq: 200, sessionId: 's_bench', timestamp: 3000, type: 'thought.delta', delta: '**Analyzing results**\\n' },
        { seq: 201, sessionId: 's_bench', timestamp: 3001, type: 'sidecar.started', queryId: 'sc1', question: 'Status?' }
      ]);
      for (let i = 0; i < 15; i++) {
        window.__APPLY_EVENTS__([
          { seq: 210 + i * 2, sessionId: 's_bench', timestamp: 3010 + i, type: 'thought.delta', delta: 'more reasoning ' + i },
        ]);
        window.__APPLY_EVENTS__([
          { seq: 211 + i * 2, sessionId: 's_bench', timestamp: 3010 + i, type: 'sidecar.delta', queryId: 'sc1', delta: 'sidecar-' + i + ' ' },
        ]);
      }
    `);

    const sidecarRendered = await waitFor(
      () => cdp!.eval<string>('document.querySelector(".hi0-spirit-text-receipt__text")?.textContent || ""'),
      (txt) => txt.includes('sidecar-14'),
      5_000,
    );
    assert.ok(sidecarRendered.includes('sidecar-14'), 'SpiritOrbDock overhead sidecar card must render streaming sidecar deltas');

    const afterThoughtSidecar = await cdp.eval<number>('window.__RENDER_COUNTS__.SpiritOrbDock');
    assert.equal(
      afterThoughtSidecar - beforeThoughtSidecar,
      0,
      'SpiritOrbDock root must have 0 re-renders during thought.delta and sidecar.delta bursts',
    );

    // Tool start/error + background bold thought heading must update progress observer
    await cdp.eval(`
      window.__APPLY_EVENTS__([
        {
          seq: 300,
          sessionId: 's_bench',
          timestamp: 4000,
          type: 'tool.started',
          tool: { callId: 'tool_1', toolName: 'shell_exec', status: 'running', startedAt: 4000 }
        },
        {
          seq: 301,
          sessionId: 's_bg',
          timestamp: 4005,
          type: 'thought.delta',
          delta: '**Synthesizing report**\\nBuilding summary...'
        }
      ]);
    `);

    const progressUpdated = await waitFor(
      () =>
        cdp!.eval<{ tools: string; bgHeading: string }>(`({
          tools: document.getElementById('progress-observer')?.getAttribute('data-tools') || '',
          bgHeading: document.getElementById('progress-observer')?.getAttribute('data-bg-heading') || '',
        })`),
      (res) => res.tools.includes('shell_exec:running') && res.bgHeading === 'Synthesizing report',
      5_000,
    );
    assert.ok(progressUpdated.tools.includes('shell_exec:running'), 'ProgressObserver must reflect tool.started');
    assert.equal(progressUpdated.bgHeading, 'Synthesizing report', 'ProgressObserver must reflect new bold thought heading');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 150));
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore late Chrome profile file cleanup races
    }
  }
});
