import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 12_000): Promise<T> {
  const start = Date.now();
  let last: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => rej(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

test('Source wiring preserves scoped SurfaceErrorBoundary invariants across IUI, SpatialDeliverableCard, Hi0Onboarding, SettingsModal, and DesktopWidgetLayer', () => {
  const iuiSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/IntelligentUiRenderer.tsx'),
    'utf8',
  );
  assert.match(iuiSrc, /import \{ SurfaceErrorBoundary \} from '\.\.\/components\/SurfaceErrorBoundary'/);
  assert.match(iuiSrc, /fallback\?: ReactNode;/);
  assert.match(iuiSrc, /<SurfaceErrorBoundary[\s\S]*?resetKey=\{resetKey\}[\s\S]*?fallback=\{props\.fallback\}/);
  assert.match(iuiSrc, /<IntelligentUiRendererInner \{\.\.\.props\} \/>/);

  const cardSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpatialDeliverableCard.tsx'),
    'utf8',
  );
  assert.match(
    cardSrc,
    /<IntelligentUiRenderer[\s\S]*?titleOverride=\{resolvedTitle\}/,
    'SpatialDeliverableCard must pass readable resolvedTitle into IntelligentUiRenderer',
  );

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /<SurfaceErrorBoundary[\s\S]*?presentation="overlay"[\s\S]*?resetKey=\{`\$\{onboardingStepReq\.step\}:\$\{onboardingStepReq\.seq\}:[\s\S]*?onClose=\{[\s\S]*?<Hi0Onboarding/,
    'App.tsx must wrap Hi0Onboarding in an overlay SurfaceErrorBoundary with step-based resetKey and onClose',
  );
  assert.match(
    appSrc,
    /<SurfaceErrorBoundary[\s\S]*?surfaceName=\{t\('settings\.dialogAria'\)\}[\s\S]*?<SettingsModal/,
    'App.tsx must keep the outer SurfaceErrorBoundary around SettingsModal',
  );

  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /import \{ SurfaceErrorBoundary \} from '\.\.\/components\/SurfaceErrorBoundary'/);
  const windowIdx = settingsSrc.indexOf('<SystemWindow');
  const firstBoundaryIdx = settingsSrc.indexOf('<SurfaceErrorBoundary');
  assert.ok(
    windowIdx !== -1 && firstBoundaryIdx > windowIdx,
    'SettingsModal SystemWindow header and navigation must stay outside the inner SurfaceErrorBoundary',
  );
  assert.match(settingsSrc, /resetKey=\{currentRoute\}/);
  assert.match(settingsSrc, /surfaceName=\{t\('settings\.section\.models'\)\}/);
  assert.match(settingsSrc, /surfaceName=\{t\('settings\.section\.system'\)\}/);

  const widgetLayerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'),
    'utf8',
  );
  assert.match(
    widgetLayerSrc,
    /<SurfaceErrorBoundary[\s\S]*?resetKey=\{w\.updatedAt\}[\s\S]*?\{renderWidgetBody\(w\)\}/,
    'DesktopWidgetLayer must keep its per-widget SurfaceErrorBoundary intact',
  );
});

test('SurfaceErrorBoundary isolates IntelligentUiRenderer, SpatialDeliverableCard, Hi0Onboarding, and SettingsModal with resetKey recovery in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { Component, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { setLocale } from '/src/i18n/index.tsx';
import { SurfaceErrorBoundary } from '/src/components/SurfaceErrorBoundary.tsx';
import { IntelligentUiRenderer } from '/src/managed-agent/IntelligentUiRenderer.tsx';
import { ManagedMarkdown } from '/src/managed-agent/ManagedMarkdown.tsx';
import { SpatialDeliverableCard } from '/src/components/SpatialDeliverableCard.tsx';
import { SettingsModal } from '/src/settings/SettingsModal.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';

window.__hi0CrashFlags = {
  settingsAccount: false,
  settingsNetwork: false,
  onboarding: false,
};

function makeThrowingDocument(title) {
  const throwingNode = { type: 'text' };
  Object.defineProperty(throwingNode, 'content', {
    enumerable: true,
    get() {
      throw new Error('Simulated IUI crash: ' + title);
    },
  });
  return {
    id: 'broken-' + title,
    title,
    root: {
      type: 'stack',
      children: [throwingNode],
    },
  };
}

const VALID_DOC = {
  id: 'healthy-doc',
  title: 'Healthy Summary',
  root: {
    type: 'stack',
    children: [
      { type: 'text', content: 'Recovered interactive content' },
    ],
  },
};

class RootTrap extends Component {
  constructor(props) {
    super(props);
    this.state = { crashed: false };
  }
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  render() {
    if (this.state.crashed) {
      return <div data-testid="root-app-boundary">ROOT CRASHED</div>;
    }
    return this.props.children;
  }
}

function MockOnboarding({ step }) {
  if (window.__hi0CrashFlags.onboarding) {
    throw new Error('Simulated Hi0Onboarding crash on step ' + step);
  }
  return <div data-testid="onboarding-healthy">Onboarding Step: {step}</div>;
}

function TestHarness() {
  // 1. Streaming / ManagedMarkdown IUI state
  const [streamBroken, setStreamBroken] = useState(true);
  const [streamingDoc, setStreamingDoc] = useState(() => makeThrowingDocument('Stream Card'));
  const [customFallbackDoc] = useState(() => makeThrowingDocument('Custom Fallback Card'));

  // 2. SpatialDeliverableCard state
  const [activeTab, setActiveTab] = useState('tab-1');
  const [brokenDeliverableDoc] = useState(() => makeThrowingDocument('Broken Market Brief'));

  // 3. Hi0Onboarding overlay state
  const [onboardingOpen, setOnboardingOpen] = useState(true);
  const [onboardingStep, setOnboardingStep] = useState('login');
  const [onboardingSeq, setOnboardingSeq] = useState(0);
  const [onboardingClosedCount, setOnboardingClosedCount] = useState(0);

  // 4. SettingsModal state
  const [settingsOpen, setSettingsOpen] = useState(false);

  window.__harness = {
    recoverStreamingDoc() {
      setStreamBroken(false);
      setStreamingDoc({
        id: 'stream-doc',
        title: 'Stream Card',
        root: {
          type: 'stack',
          children: [{ type: 'text', content: 'Streaming recovered cleanly' }],
        },
      });
    },
    crashOnboarding() {
      window.__hi0CrashFlags.onboarding = true;
      setOnboardingOpen(true);
      setOnboardingStep('runtime');
      setOnboardingSeq((s) => s + 1);
    },
    recoverOnboardingStep() {
      window.__hi0CrashFlags.onboarding = false;
      setOnboardingStep('done');
      setOnboardingSeq((s) => s + 1);
    },
    openSettings({ crashAccount = false, crashNetwork = false } = {}) {
      window.__hi0CrashFlags.settingsAccount = crashAccount;
      window.__hi0CrashFlags.settingsNetwork = crashNetwork;
      setSettingsOpen(true);
    },
    closeSettings() {
      setSettingsOpen(false);
    },
    getOnboardingClosedCount() {
      return onboardingClosedCount;
    },
  };

  return (
    <MotionConfig reducedMotion="always">
      <LiveAnnouncerProvider>
        <RootTrap>
          <div data-testid="desktop-shell">
            {/* Section 1: Chat / ManagedMarkdown + IntelligentUiRenderer */}
            <div data-testid="chat-surface" style={{ maxWidth: 420 }}>
              <ManagedMarkdown
                text={'Sibling intro paragraph\\n\\n\`\`\`hi0-ui\\n{"id":"sibling-ok","title":"Sibling Card","root":{"type":"stack","children":[{"type":"text","content":"Sibling block stays visible"}]}}\\n\`\`\`'}
              />
              <IntelligentUiRenderer
                document={streamingDoc}
                scopeKey="inline:stream-card"
                surface="inline"
                streaming={streamBroken}
              />
              <IntelligentUiRenderer
                document={customFallbackDoc}
                scopeKey="inline:custom-fallback"
                surface="inline"
                fallback={<pre data-testid="custom-raw-fallback">raw hi0-ui code</pre>}
              />
            </div>

            {/* Section 2: SpatialDeliverableCard inside outer browser boundary */}
            <SurfaceErrorBoundary surfaceName="Browser">
              <div data-testid="browser-shell">
                <div role="tablist">
                  <button type="button" data-testid="browser-tab-1" onClick={() => setActiveTab('tab-1')}>Tab 1</button>
                  <button type="button" data-testid="browser-tab-2" onClick={() => setActiveTab('tab-2')}>Tab 2</button>
                  <span data-testid="active-tab">{activeTab}</span>
                </div>
                <SpatialDeliverableCard
                  deliverable={{
                    id: 'deliv-broken',
                    scopeKey: 'canvas:deliv-broken',
                    title: 'Broken Market Brief',
                    document: brokenDeliverableDoc,
                    streaming: false,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  }}
                  mode="focused"
                  onToggleFocus={() => undefined}
                  onClose={() => undefined}
                />
                <SpatialDeliverableCard
                  deliverable={{
                    id: 'deliv-healthy',
                    scopeKey: 'canvas:deliv-healthy',
                    title: 'Healthy Forecast',
                    document: VALID_DOC,
                    streaming: false,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  }}
                  mode="focused"
                  onToggleFocus={() => undefined}
                  onClose={() => undefined}
                />
              </div>
            </SurfaceErrorBoundary>

            {/* Section 3: Hi0Onboarding overlay boundary */}
            {onboardingOpen ? (
              <SurfaceErrorBoundary
                surfaceName="Setup"
                presentation="overlay"
                resetKey={onboardingStep + ':' + onboardingSeq}
                onClose={() => {
                  setOnboardingClosedCount((c) => c + 1);
                  setOnboardingOpen(false);
                }}
              >
                <MockOnboarding step={onboardingStep} />
              </SurfaceErrorBoundary>
            ) : null}

            {/* Section 4: Real SettingsModal with outer + inner boundaries */}
            {settingsOpen ? (
              <SurfaceErrorBoundary
                surfaceName="Settings"
                presentation="overlay"
                onClose={() => setSettingsOpen(false)}
              >
                <SettingsModal
                  open={settingsOpen}
                  onOpenChange={setSettingsOpen}
                  theme="light"
                  onThemeChange={() => undefined}
                  customWallpaperUrl={null}
                  uploadingWallpaper={false}
                  onUploadWallpaper={() => undefined}
                  onRemoveCustomWallpaper={() => undefined}
                  restarting={false}
                  onRestartVm={() => undefined}
                  resetting={false}
                  onResetVm={() => undefined}
                  workspaceDir="/tmp/workspace"
                  egressMode="all"
                />
              </SurfaceErrorBoundary>
            ) : null}
          </div>
        </RootTrap>
      </LiveAnnouncerProvider>
    </MotionConfig>
  );
}

void setLocale('en', { persist: false, syncStorage: false }).then(() => {
  createRoot(document.getElementById('root')).render(<TestHarness />);
});
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-boundary-test-'));
  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-boundary'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: [
        'index.html',
        'src/managed-agent/ManagedMarkdown.tsx',
        'src/managed-agent/IntelligentUiRenderer.tsx',
        'src/components/SpatialDeliverableCard.tsx',
        'src/settings/SettingsModal.tsx',
      ],
    },
    server: { port: vitePort, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'surface-error-boundaries-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__boundary_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__boundary_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__boundary_test__.tsx') return '/__boundary_test__.tsx';
          if (id.endsWith('/AgentModelsSettingsSection') || id === './AgentModelsSettingsSection') {
            return '/__mock_agent_models_section__.tsx';
          }
          if (id.endsWith('/NetworkSettingsSection') || id === './NetworkSettingsSection') {
            return '/__mock_network_section__.tsx';
          }
          if (id.endsWith('/ExternalAgentAccessRow') || id === './ExternalAgentAccessRow') {
            return '/__mock_external_agent_row__.tsx';
          }
          if (id.endsWith('/UninstallSection') || id === './UninstallSection') {
            return '/__mock_uninstall_section__.tsx';
          }
          return null;
        },
        load(id) {
          if (id === '/__boundary_test__.tsx') return harnessCode;
          if (id === '/__mock_agent_models_section__.tsx') {
            return `
import React from 'react';
export function AgentModelsSettingsSection() {
  if (window.__hi0CrashFlags?.settingsAccount) {
    throw new Error('Simulated Account section crash');
  }
  return <div data-testid="settings-account-ok">Account Section OK</div>;
}
`;
          }
          if (id === '/__mock_network_section__.tsx') {
            return `
import React from 'react';
export function NetworkSettingsSection() {
  if (window.__hi0CrashFlags?.settingsNetwork) {
    throw new Error('Simulated Network pane crash');
  }
  return <div data-testid="settings-network-ok">Network Section OK</div>;
}
`;
          }
          if (id === '/__mock_external_agent_row__.tsx') {
            return `
import React from 'react';
export function ExternalAgentAccessRow() {
  return <div data-testid="settings-external-row-ok">External Agent Row OK</div>;
}
`;
          }
          if (id === '/__mock_uninstall_section__.tsx') {
            return `
import React from 'react';
export function UninstallSection() {
  return <div data-testid="settings-uninstall-ok">Uninstall OK</div>;
}
`;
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

    const cdpPort = await allocateFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__boundary_test__.html`,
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
      20_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // Wait for harness mount (allow cold Vite dep pre-bundling under parallel test load)
    const mounted = await waitFor(
      () => cdp!.eval<boolean>('Boolean(window.__harness && document.querySelector("[data-testid=desktop-shell]"))'),
      (ready) => ready === true,
      25_000,
    );
    assert.equal(mounted, true, 'SurfaceErrorBoundary test harness should mount');

    // 1. Verify IntelligentUiRenderer isolation inside chat surface + custom fallback
    const chatState = await cdp.eval<{
      rootCrashed: boolean;
      siblingTextVisible: boolean;
      streamBoundaryVisible: boolean;
      streamHasRetryAndCopy: boolean;
      customFallbackVisible: boolean;
    }>(`(() => {
      const chat = document.querySelector('[data-testid="chat-surface"]');
      const streamAlert = chat?.querySelector('[data-surface-error-boundary="Stream Card"]');
      const buttons = streamAlert ? Array.from(streamAlert.querySelectorAll('button')).map((b) => b.textContent || '') : [];
      return {
        rootCrashed: Boolean(document.querySelector('[data-testid="root-app-boundary"]')),
        siblingTextVisible: Boolean(chat?.textContent?.includes('Sibling block stays visible')),
        streamBoundaryVisible: Boolean(streamAlert),
        streamHasRetryAndCopy: buttons.some((b) => /Retry/i.test(b)) && buttons.some((b) => /Copy/i.test(b)),
        customFallbackVisible: Boolean(chat?.querySelector('[data-testid="custom-raw-fallback"]')),
      };
    })()`);

    assert.equal(chatState.rootCrashed, false, 'Root boundary must not trip');
    assert.equal(chatState.siblingTextVisible, true, 'Sibling ManagedMarkdown block must stay visible');
    assert.equal(chatState.streamBoundaryVisible, true, 'Broken streaming IUI block must show inline SurfaceErrorBoundary');
    assert.equal(chatState.streamHasRetryAndCopy, true, 'Inline fallback must include Retry and Copy details controls');
    assert.equal(chatState.customFallbackVisible, true, 'Optional fallback prop must render custom fallback');

    // 2. Verify streaming resetKey recovery when broken document updates to valid document
    await cdp.eval('window.__harness.recoverStreamingDoc()');
    const recoveredStream = await waitFor(
      () =>
        cdp!.eval<{ alertGone: boolean; recoveredVisible: boolean; alertText: string; debug: string }>(`(() => {
          const chat = document.querySelector('[data-testid="chat-surface"]');
          const alertEl = chat?.querySelector('[data-surface-error-boundary="Stream Card"]');
          return {
            alertGone: !alertEl,
            recoveredVisible: Boolean(chat?.textContent?.includes('Streaming recovered cleanly')),
            alertText: alertEl?.textContent || '',
            debug: JSON.stringify({
              hasChat: Boolean(chat),
              alerts: Array.from(document.querySelectorAll('[data-surface-error-boundary]')).map((el) => el.getAttribute('data-surface-error-boundary')),
            }),
          };
        })()`),
      (s) => s.alertGone && s.recoveredVisible,
    );
    assert.equal(
      recoveredStream.alertGone,
      true,
      `Updating broken streaming document must clear inline boundary error (debug: ${recoveredStream.debug}, got: ${recoveredStream.alertText.slice(0, 200)})`,
    );
    assert.equal(recoveredStream.recoveredVisible, true, 'Valid streaming document must render after recovery');

    // 3. Verify SpatialDeliverableCard per-card isolation below header & interactive browser tabs
    const browserState = await cdp.eval<{
      outerBrowserTripped: boolean;
      brokenCardHeaderVisible: boolean;
      brokenCardBoundaryBelowHeader: boolean;
      healthyCardVisible: boolean;
    }>(`(() => {
      const shell = document.querySelector('[data-testid="browser-shell"]');
      const outerAlert = document.querySelector('[data-surface-error-boundary="Browser"]');
      const brokenAlert = shell?.querySelector('[data-surface-error-boundary="Broken Market Brief"]');
      const sheet = brokenAlert?.closest('.hi0-spatial-deliverable__sheet');
      const head = sheet?.querySelector('.hi0-spatial-deliverable__doc-head');
      return {
        outerBrowserTripped: Boolean(outerAlert),
        brokenCardHeaderVisible: Boolean(head?.textContent?.includes('Broken Market Brief')),
        brokenCardBoundaryBelowHeader: Boolean(head && brokenAlert && (head.compareDocumentPosition(brokenAlert) & Node.DOCUMENT_POSITION_FOLLOWING)),
        healthyCardVisible: Boolean(shell?.textContent?.includes('Recovered interactive content')),
      };
    })()`);

    assert.equal(browserState.outerBrowserTripped, false, 'Coarse Browser boundary must NOT trip when one deliverable card fails');
    assert.equal(browserState.brokenCardHeaderVisible, true, 'Broken deliverable card must keep its header visible');
    assert.equal(browserState.brokenCardBoundaryBelowHeader, true, 'Card error fallback must stay inside card body below header');
    assert.equal(browserState.healthyCardVisible, true, 'Sibling SpatialDeliverableCard must remain visible');

    // Verify browser tabs remain interactive
    await cdp.eval('document.querySelector("[data-testid=browser-tab-2]").click()');
    const activeTabAfterClick = await waitFor(
      () => cdp!.eval<string>('document.querySelector("[data-testid=active-tab]")?.textContent || ""'),
      (val) => val === 'tab-2',
    );
    assert.equal(activeTabAfterClick, 'tab-2', 'Browser tabs must remain interactive');

    // 4. Verify Hi0Onboarding overlay SurfaceErrorBoundary, step resetKey recovery, and Close
    await cdp.eval('window.__harness.crashOnboarding()');
    const onboardingCrash = await waitFor(
      () =>
        cdp!.eval<{
          rootCrashed: boolean;
          desktopStillMounted: boolean;
          overlayAlertVisible: boolean;
          hasRetryAndClose: boolean;
        }>(`(() => {
          const alert = document.querySelector('[data-surface-error-boundary="Setup"]');
          const buttons = alert ? Array.from(alert.querySelectorAll('button')).map((b) => b.textContent || '') : [];
          return {
            rootCrashed: Boolean(document.querySelector('[data-testid="root-app-boundary"]')),
            desktopStillMounted: Boolean(document.querySelector('[data-testid="desktop-shell"]')),
            overlayAlertVisible: Boolean(alert),
            hasRetryAndClose: buttons.some((b) => /Retry/i.test(b)) && buttons.some((b) => /Close/i.test(b)),
          };
        })()`),
      (s) => s.overlayAlertVisible,
    );
    assert.equal(onboardingCrash.rootCrashed, false, 'Onboarding crash must NOT escalate to root AppErrorBoundary');
    assert.equal(onboardingCrash.desktopStillMounted, true, 'Desktop shell must remain mounted behind overlay fallback');
    assert.equal(onboardingCrash.overlayAlertVisible, true, 'Onboarding overlay SurfaceErrorBoundary must render');
    assert.equal(onboardingCrash.hasRetryAndClose, true, 'Onboarding overlay fallback must have Retry and Close');

    // Step resetKey recovery
    await cdp.eval('window.__harness.recoverOnboardingStep()');
    const onboardingRecovered = await waitFor(
      () => cdp!.eval<string>('document.querySelector("[data-testid=onboarding-healthy]")?.textContent || ""'),
      (txt) => txt.includes('Onboarding Step: done'),
    );
    assert.match(onboardingRecovered, /Onboarding Step: done/, 'Step resetKey change must clear onboarding boundary error');

    // Crash again and verify Close dismisses cleanly
    await cdp.eval('window.__harness.crashOnboarding()');
    await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.querySelector("[data-surface-error-boundary=Setup]"))'),
      (ok) => ok === true,
    );
    await cdp.eval(`(() => {
      const alert = document.querySelector('[data-surface-error-boundary="Setup"]');
      const closeBtn = Array.from(alert.querySelectorAll('button')).find((b) => /Close/i.test(b.textContent || ''));
      closeBtn.click();
    })()`);
    const closedCount = await waitFor(
      () => cdp!.eval<number>('window.__harness.getOnboardingClosedCount()'),
      (c) => c === 1,
    );
    assert.equal(closedCount, 1, 'Clicking Close on onboarding overlay boundary must invoke onClose cleanly');

    // 5. Verify SettingsModal unified section isolation + detail route crash + back navigation recovery
    await cdp.eval('window.__harness.openSettings({ crashAccount: true, crashNetwork: true })');
    const settingsUnifiedState = await waitFor(
      () =>
        cdp!.eval<{
          outerSettingsTripped: boolean;
          accountBoundaryVisible: boolean;
          systemSectionStillInteractive: boolean;
          headerVisible: boolean;
        }>(`(() => {
          const outerAlert = document.querySelector('[data-surface-error-boundary="Settings"]');
          const accountAlert = document.querySelector('[data-surface-error-boundary="Models & Services"]');
          const networkBtn = document.querySelector('[data-route-link="network"]');
          const header = document.querySelector('.hi0-macset-window .hi0-syswin__bar');
          return {
            outerSettingsTripped: Boolean(outerAlert),
            accountBoundaryVisible: Boolean(accountAlert),
            systemSectionStillInteractive: Boolean(networkBtn),
            headerVisible: Boolean(header),
          };
        })()`),
      (s) => s.accountBoundaryVisible,
    );
    assert.equal(settingsUnifiedState.outerSettingsTripped, false, 'Outer Settings boundary must NOT trip on section crash');
    assert.equal(settingsUnifiedState.accountBoundaryVisible, true, 'Failed Account section must show inline SurfaceErrorBoundary');
    assert.equal(settingsUnifiedState.systemSectionStillInteractive, true, 'Sibling System section must stay interactive');
    assert.equal(settingsUnifiedState.headerVisible, true, 'Settings header must remain active');

    // Navigate into crashing Network detail route
    await cdp.eval('document.querySelector("[data-route-link=network]").click()');
    const settingsNetworkState = await waitFor(
      () =>
        cdp!.eval<{
          outerSettingsTripped: boolean;
          networkBoundaryVisible: boolean;
          backButtonVisible: boolean;
        }>(`(() => {
          const outerAlert = document.querySelector('[data-surface-error-boundary="Settings"]');
          const networkAlert = document.querySelector('[data-surface-error-boundary="Network & Firewall"]');
          const backBtn = document.querySelector('.hi0-macset__back-crumb');
          return {
            outerSettingsTripped: Boolean(outerAlert),
            networkBoundaryVisible: Boolean(networkAlert),
            backButtonVisible: Boolean(backBtn),
          };
        })()`),
      (s) => s.networkBoundaryVisible,
    );
    assert.equal(settingsNetworkState.outerSettingsTripped, false, 'Outer Settings boundary must NOT trip on detail route crash');
    assert.equal(settingsNetworkState.networkBoundaryVisible, true, 'Failed Network detail route must show inline SurfaceErrorBoundary');
    assert.equal(settingsNetworkState.backButtonVisible, true, 'Back navigation button in header must stay active');

    // Click Back to recover via resetKey={currentRoute}
    await cdp.eval(`(() => {
      window.__hi0CrashFlags.settingsAccount = false;
      document.querySelector('.hi0-macset__back-crumb').click();
    })()`);
    const settingsRecovered = await waitFor(
      () =>
        cdp!.eval<{ networkAlertGone: boolean; accountOkVisible: boolean }>(`(() => ({
          networkAlertGone: !document.querySelector('[data-surface-error-boundary="Network & Firewall"]'),
          accountOkVisible: Boolean(document.querySelector('[data-testid="settings-account-ok"]')),
        }))()`),
      (s) => s.networkAlertGone && s.accountOkVisible,
    );
    assert.equal(settingsRecovered.networkAlertGone, true, 'Switching route back must clear detail route error');
    assert.equal(settingsRecovered.accountOkVisible, true, 'Unified Settings sections must render cleanly after route switch');
  } finally {
    cdp?.close();
    if (chrome) {
      const exitPromise = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(() => res(), 2000);
      });
      try {
        chrome.kill('SIGKILL');
      } catch {
        // Ignore
      }
      await exitPromise;
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup races
    }
  }
});

test('Source wiring preserves scoped SurfaceErrorBoundary invariants across Hi0ActivityApp panes', () => {
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(
    activitySrc,
    /import \{ SurfaceErrorBoundary \} from '\.\.\/components\/SurfaceErrorBoundary'/,
  );

  const asideIdx = activitySrc.indexOf('<m.aside');
  const firstBoundaryIdx = activitySrc.indexOf('<SurfaceErrorBoundary');
  assert.ok(
    asideIdx !== -1 && firstBoundaryIdx > asideIdx,
    'Hi0ActivityApp sidebar must stay outside per-pane SurfaceErrorBoundary wrappers',
  );

  assert.match(
    activitySrc,
    /<SurfaceErrorBoundary[\s\S]*?presentation="inline"[\s\S]*?resetKey=\{`gallery:\$\{galleryFocusSignal \?\? 0\}`\}[\s\S]*?<OutputsGalleryView/,
    'OutputsGalleryView must be wrapped in an inline SurfaceErrorBoundary',
  );
  assert.match(
    activitySrc,
    /<SurfaceErrorBoundary[\s\S]*?presentation="inline"[\s\S]*?resetKey=\{queueViewActive \? 'queue' : ''\}[\s\S]*?<ManagedQueueScheduleView/,
    'ManagedQueueScheduleView must be wrapped in an inline SurfaceErrorBoundary',
  );
  assert.match(
    activitySrc,
    /<SurfaceErrorBoundary[\s\S]*?presentation="inline"[\s\S]*?resetKey=\{managedViewId \?\? ''\}[\s\S]*?<ManagedSessionDetailView/,
    'ManagedSessionDetailView must be wrapped in an inline SurfaceErrorBoundary with managedViewId resetKey',
  );
});

test('SurfaceErrorBoundary isolates Hi0ActivityApp panes and resets when resetKey changes in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { SurfaceErrorBoundary } from '/src/components/SurfaceErrorBoundary.tsx';
import { Hi0ActivityApp } from '/src/native-apps/Hi0ActivityApp.tsx';

window.__activityCrashFlags = {
  detailBySessionId: { 'sess-broken': true },
  queue: false,
  gallery: false,
  inlinePane: true,
};

function CrashingPane({ paneId }) {
  if (window.__activityCrashFlags.inlinePane && paneId === 'pane-a') {
    throw new Error('Simulated pane crash on ' + paneId);
  }
  return <div data-testid="inline-pane-ok">Healthy Pane: {paneId}</div>;
}

function ActivityBoundaryHarness() {
  const [paneId, setPaneId] = useState('pane-a');
  const [initialSessionId, setInitialSessionId] = useState('sess-broken');

  window.__activityHarness = {
    switchResetKeyPane(nextPaneId) {
      setPaneId(nextPaneId);
    },
    setQueueCrash(flag) {
      window.__activityCrashFlags.queue = flag;
    },
    setGalleryCrash(flag) {
      window.__activityCrashFlags.gallery = flag;
    },
    selectSession(id) {
      setInitialSessionId(id);
    },
  };

  return (
    <LazyMotion features={domAnimation}>
      <MotionConfig reducedMotion="always">
        <I18nProvider>
          <LiveAnnouncerProvider>
            <div data-testid="activity-test-root">
              {/* Direct resetKey recovery check on a single mounted SurfaceErrorBoundary */}
              <SurfaceErrorBoundary
                surfaceName="Direct Activity Pane"
                presentation="inline"
                resetKey={paneId}
              >
                <CrashingPane paneId={paneId} />
              </SurfaceErrorBoundary>

              {/* Real Hi0ActivityApp inside outer Activity window boundary */}
              <SurfaceErrorBoundary surfaceName="Task History" presentation="inline">
                <Hi0ActivityApp
                  entries={[]}
                  liveHierarchies={[]}
                  recentOutputs={[]}
                  initialManagedSessionId={initialSessionId}
                  onOpenOutput={() => undefined}
                />
              </SurfaceErrorBoundary>
            </div>
          </LiveAnnouncerProvider>
        </I18nProvider>
      </MotionConfig>
    </LazyMotion>
  );
}

void setLocale('en', { persist: false, syncStorage: false }).then(() => {
  createRoot(document.getElementById('root')).render(<ActivityBoundaryHarness />);
});
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-activity-boundary-test-'));
  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-activity-boundary'),
    logLevel: 'silent',
    server: { port: vitePort, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'activity-pane-boundary-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__activity_boundary__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__activity_boundary__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id, importer) {
          if (id === '/__activity_boundary__.tsx') return '/__activity_boundary__.tsx';
          if (importer?.endsWith('/Hi0ActivityApp.tsx')) {
            if (id === '../managed-agent/ManagedSessionDetailView') {
              return '/__mock_managed_session_detail__.tsx';
            }
            if (id === './ManagedQueueScheduleView') {
              return '/__mock_managed_queue__.tsx';
            }
            if (id === './OutputsGalleryView') {
              return '/__mock_outputs_gallery__.tsx';
            }
            if (id === '../managed-agent/useManagedAgent') {
              return '/__mock_use_managed_agent__.ts';
            }
          }
          return null;
        },
        load(id) {
          if (id === '/__activity_boundary__.tsx') return harnessCode;
          if (id === '/__mock_use_managed_agent__.ts') {
            return `
const SESSIONS = [
  {
    id: 'sess-broken',
    agentId: 'default-operator',
    title: 'Broken Session',
    status: 'idle',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    createdAt: Date.now() - 2000,
    updatedAt: Date.now() - 1000,
    messages: [],
  },
  {
    id: 'sess-healthy',
    agentId: 'default-operator',
    title: 'Healthy Session',
    status: 'idle',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    createdAt: Date.now() - 4000,
    updatedAt: Date.now() - 3000,
    messages: [],
  },
];
const MOCK_MANAGED_STATE = {
  configured: true,
  sessions: SESSIONS,
  sessionDetails: {
    'sess-broken': SESSIONS[0],
    'sess-healthy': SESSIONS[1],
  },
  streamingBySession: {},
  queuedTasks: [],
  schedules: [],
  queueBlockedByHumanLock: false,
  sending: false,
  lastError: null,
  refreshStatus: () => Promise.resolve(),
  refreshQueue: () => Promise.resolve(),
  selectSession: () => Promise.resolve(null),
  createNewSession: () => Promise.resolve(null),
  deleteSession: () => Promise.resolve(true),
  sendPrompt: () => Promise.resolve(),
  steer: () => Promise.resolve(true),
  cancel: () => Promise.resolve(true),
  answerQuestion: () => Promise.resolve(true),
  updateSessionBudget: () => Promise.resolve(true),
  enqueueTask: () => Promise.resolve(null),
  updateQueuedTask: () => Promise.resolve(null),
  deleteQueuedTask: () => Promise.resolve(true),
  createSchedule: () => Promise.resolve(null),
  updateSchedule: () => Promise.resolve(null),
  deleteSchedule: () => Promise.resolve(true),
};
export function useManagedAgent() {
  return MOCK_MANAGED_STATE;
}
export function useManagedAgentShell() {
  return MOCK_MANAGED_STATE;
}
export function useManagedAgentActions() {
  return MOCK_MANAGED_STATE;
}
export function useManagedSessionStreaming(sessionId) {
  return sessionId ? MOCK_MANAGED_STATE.streamingBySession[sessionId] ?? null : null;
}
`;
          }
          if (id === '/__mock_managed_session_detail__.tsx') {
            return `
import React from 'react';
export function ManagedSessionDetailView({ session }) {
  const sid = session?.id ?? '';
  if (window.__activityCrashFlags?.detailBySessionId?.[sid]) {
    throw new Error('Simulated detail pane crash for ' + sid);
  }
  return <div data-testid="mock-detail-ok">Detail OK: {sid || 'empty'}</div>;
}
`;
          }
          if (id === '/__mock_managed_queue__.tsx') {
            return `
import React from 'react';
export function ManagedQueueScheduleView() {
  if (window.__activityCrashFlags?.queue) {
    throw new Error('Simulated queue pane crash');
  }
  return <div data-testid="mock-queue-ok">Queue Pane OK</div>;
}
`;
          }
          if (id === '/__mock_outputs_gallery__.tsx') {
            return `
import React from 'react';
export function OutputsGalleryView() {
  if (window.__activityCrashFlags?.gallery) {
    throw new Error('Simulated outputs gallery crash');
  }
  return <div data-testid="mock-gallery-ok">Outputs Gallery OK</div>;
}
`;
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
    const cdpPort = await allocateFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `http://127.0.0.1:${addr.port}/__activity_boundary__.html`,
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
      20_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 1. Both direct resetKey boundary and Hi0ActivityApp detail pane boundary catch errors inline
    const initialState = await waitFor(
      () =>
        cdp!.eval<{
          mounted: boolean;
          directAlertVisible: boolean;
          outerActivityTripped: boolean;
          detailAlertVisible: boolean;
          detailHasRetry: boolean;
          sidebarVisible: boolean;
        }>(`(() => {
          const directAlert = document.querySelector('[data-surface-error-boundary="Direct Activity Pane"]');
          const outerAlert = document.querySelector('[data-surface-error-boundary="Task History"]');
          const detailAlert = document.querySelector('[data-surface-error-boundary="Activity"]');
          const buttons = detailAlert ? Array.from(detailAlert.querySelectorAll('button')).map((b) => b.textContent || '') : [];
          return {
            mounted: Boolean(window.__activityHarness && document.querySelector('[data-testid="activity-test-root"]')),
            directAlertVisible: Boolean(directAlert),
            outerActivityTripped: Boolean(outerAlert),
            detailAlertVisible: Boolean(detailAlert),
            detailHasRetry: buttons.some((b) => /Retry/i.test(b)),
            sidebarVisible: Boolean(document.querySelector('aside.hi0-act-rail')),
          };
        })()`),
      (s) => s.mounted && s.directAlertVisible && s.detailAlertVisible,
      25_000,
    );

    assert.equal(initialState.mounted, true, 'ActivityBoundaryHarness should mount');
    assert.equal(initialState.outerActivityTripped, false, 'Outer Activity window boundary must NOT trip when a pane crashes');
    assert.equal(initialState.detailAlertVisible, true, 'Crashing detail pane must render inline Activity SurfaceErrorBoundary');
    assert.equal(initialState.detailHasRetry, true, 'Inline Activity pane boundary must offer Retry');
    assert.equal(initialState.sidebarVisible, true, 'Activity sidebar must stay visible and usable when detail pane crashes');

    // 2. Changing resetKey clears error on the same mounted SurfaceErrorBoundary
    await cdp.eval('window.__activityHarness.switchResetKeyPane("pane-b")');
    const directRecovered = await waitFor(
      () =>
        cdp!.eval<{ alertGone: boolean; healthyText: string }>(`(() => ({
          alertGone: !document.querySelector('[data-surface-error-boundary="Direct Activity Pane"]'),
          healthyText: document.querySelector('[data-testid="inline-pane-ok"]')?.textContent || '',
        }))()`),
      (s) => s.alertGone && s.healthyText.includes('Healthy Pane: pane-b'),
    );
    assert.equal(directRecovered.alertGone, true, 'Changing resetKey must clear SurfaceErrorBoundary error');
    assert.match(directRecovered.healthyText, /Healthy Pane: pane-b/);

    // 3. Clicking Healthy Session in the Activity sidebar recovers from detail pane crash
    await cdp.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('button.hi0-act-task-row'));
      const healthyRow = rows.find((b) => (b.textContent || '').includes('Healthy Session'));
      healthyRow?.click();
    })()`);
    const detailRecovered = await waitFor(
      () =>
        cdp!.eval<{ outerTripped: boolean; detailAlertGone: boolean; detailText: string }>(`(() => ({
          outerTripped: Boolean(document.querySelector('[data-surface-error-boundary="Task History"]')),
          detailAlertGone: !document.querySelector('[data-surface-error-boundary="Activity"]'),
          detailText: document.querySelector('[data-testid="mock-detail-ok"]')?.textContent || '',
        }))()`),
      (s) => s.detailAlertGone && s.detailText.includes('Detail OK: sess-healthy'),
    );
    assert.equal(detailRecovered.outerTripped, false);
    assert.equal(detailRecovered.detailAlertGone, true, 'Switching to another session must clear prior detail pane error');
    assert.match(detailRecovered.detailText, /Detail OK: sess-healthy/);

    // 4. Crashing Queue pane stays isolated while Outputs gallery remains reachable via sidebar
    await cdp.eval(`(() => {
      window.__activityHarness.setQueueCrash(true);
      const navBtns = Array.from(document.querySelectorAll('aside.hi0-act-rail button'));
      const queueBtn = navBtns.find((b) => /Queue/i.test(b.textContent || ''));
      queueBtn?.click();
    })()`);
    const queueCrashState = await waitFor(
      () =>
        cdp!.eval<{ outerTripped: boolean; queueAlertVisible: boolean; sidebarVisible: boolean }>(`(() => ({
          outerTripped: Boolean(document.querySelector('[data-surface-error-boundary="Task History"]')),
          queueAlertVisible: Boolean(document.querySelector('[data-surface-error-boundary="Queue & Schedules"]')),
          sidebarVisible: Boolean(document.querySelector('aside.hi0-act-rail')),
        }))()`),
      (s) => s.queueAlertVisible,
    );
    assert.equal(queueCrashState.outerTripped, false, 'Queue pane crash must not trip outer Activity boundary');
    assert.equal(queueCrashState.queueAlertVisible, true);
    assert.equal(queueCrashState.sidebarVisible, true);

    await cdp.eval(`(() => {
      const navBtns = Array.from(document.querySelectorAll('aside.hi0-act-rail button'));
      const outputsBtn = navBtns.find((b) => /Outputs/i.test(b.textContent || ''));
      outputsBtn?.click();
    })()`);
    const galleryHealthy = await waitFor(
      () =>
        cdp!.eval<{ queueAlertGone: boolean; galleryText: string }>(`(() => ({
          queueAlertGone: !document.querySelector('[data-surface-error-boundary="Queue & Schedules"]'),
          galleryText: document.querySelector('[data-testid="mock-gallery-ok"]')?.textContent || '',
        }))()`),
      (s) => s.queueAlertGone && s.galleryText.includes('Outputs Gallery OK'),
    );
    assert.equal(galleryHealthy.queueAlertGone, true);
    assert.match(galleryHealthy.galleryText, /Outputs Gallery OK/);
  } finally {
    cdp?.close();
    if (chrome) {
      const exitPromise = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(() => res(), 2000);
      });
      try {
        chrome.kill('SIGKILL');
      } catch {
        // Ignore
      }
      await exitPromise;
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup races
    }
  }
});
