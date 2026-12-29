import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { setLocale, t } from '../src/i18n';
import {
  deriveWslInstallerState,
  formatWslRowSub,
  requestWslInstall,
  type WslInstallSnapshot,
} from '../src/lib/use-wsl-installer';
import {
  applyHubStatusPayload,
  getHubStatusSnapshot,
} from '../src/stores/hub-status-store';

test('hub-status-store preserves bootstrap.needsReboot and detects needsReboot transitions', () => {
  applyHubStatusPayload({
    ok: true,
    vm: { waylandReady: false, vmRunning: false },
    bootstrap: {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: false,
      error: 'WSL2 虚拟化未启用（0x80370102）',
      errorCode: 'CONTAINER_CLI_MISSING',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    },
  });

  const before = getHubStatusSnapshot().bootstrapIssue;
  assert.ok(before);
  assert.equal(before.needsReboot, false);
  assert.equal(before.error, 'WSL2 虚拟化未启用（0x80370102）');
  assert.equal(before.runtimeEngine, 'wsl2');

  // Flipping only needsReboot must update the stored bootstrapIssue reference
  applyHubStatusPayload({
    ok: true,
    vm: { waylandReady: false, vmRunning: false },
    bootstrap: {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: true,
      error: 'WSL2 虚拟化未启用（0x80370102）',
      errorCode: 'CONTAINER_CLI_MISSING',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    },
  });

  const after = getHubStatusSnapshot().bootstrapIssue;
  assert.ok(after);
  assert.notEqual(after, before);
  assert.equal(after.needsReboot, true);
});

test('deriveWslInstallerState derives needsReboot and BIOS/kernel diagnostics from Hub bootstrap without local install click', () => {
  const biosError =
    'WSL2 虚拟化未启用（0x80370102）：请在 BIOS/UEFI 中开启虚拟化（Intel VT-x / AMD-V）。';
  const biosState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: false, error: biosError },
  });
  assert.equal(biosState.needsReboot, false);
  assert.equal(biosState.busy, false);
  assert.equal(biosState.diagnosticText, biosError);

  const kernelError = 'WSL2 内核组件需要更新（0x800701bc）。';
  const kernelState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: false, error: kernelError },
  });
  assert.equal(kernelState.diagnosticText, kernelError);

  const hubRebootState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: true, error: null },
  });
  assert.equal(hubRebootState.needsReboot, true);
  assert.equal(hubRebootState.diagnosticText, null);
});

test('deriveWslInstallerState tracks downloading, verifying, installing, needs_reboot, and error transitions', () => {
  const preInstallError = '未检测到已启用的 WSL2，请点击“一键启用 WSL2”完成安装。';

  const downloading = deriveWslInstallerState({
    installer: {
      phase: 'downloading',
      percent: 42.6,
      speedBps: 5_000_000,
      needsReboot: false,
      error: null,
    },
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(downloading.phase, 'downloading');
  assert.equal(downloading.percent, 43);
  assert.equal(downloading.busy, true);
  assert.equal(downloading.needsReboot, false);

  const installing = deriveWslInstallerState({
    installer: {
      phase: 'installing',
      percent: 100,
      speedBps: 0,
      needsReboot: false,
      error: null,
    },
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(installing.phase, 'installing');
  assert.equal(installing.busy, true);

  // Local needs_reboot supersedes stale pre-install bootstrap.error so reboot prompt is shown
  const rebooting = deriveWslInstallerState({
    installer: {
      phase: 'needs_reboot',
      percent: 100,
      speedBps: 0,
      needsReboot: true,
      error: null,
    },
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(rebooting.needsReboot, true);
  assert.equal(rebooting.busy, false);
  assert.equal(rebooting.diagnosticText, null);

  // Installer error overrides bootstrap.error and never triggers reboot even if needsReboot is set
  const failed = deriveWslInstallerState({
    installer: {
      phase: 'error',
      percent: 0,
      speedBps: 0,
      needsReboot: true,
      error: 'UAC elevation cancelled',
    },
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(failed.busy, false);
  assert.equal(failed.needsReboot, false);
  assert.equal(failed.installerError, 'UAC elevation cancelled');
  assert.equal(failed.diagnosticText, 'UAC elevation cancelled');
});

test('formatWslRowSub displays installing status instead of subNeedInstall during installing phase', async () => {
  await setLocale('en', { persist: false, syncStorage: false });

  assert.equal(
    formatWslRowSub({ phase: 'downloading', percent: 64, speedLabel: '8.0 MB/s' }),
    '64% · 8.0 MB/s',
  );
  assert.equal(
    formatWslRowSub({ phase: 'verifying', percent: 100, speedLabel: '' }),
    t('onboarding.os.subVerifying'),
  );
  assert.equal(
    formatWslRowSub({ phase: 'installing', percent: 100, speedLabel: '' }),
    t('onboarding.os.wslInstalling'),
  );
  assert.notEqual(
    formatWslRowSub({ phase: 'installing', percent: 100, speedLabel: '' }),
    t('onboarding.os.subNeedInstall'),
  );
  assert.equal(
    formatWslRowSub({ phase: 'idle', percent: 0, speedLabel: '' }),
    t('onboarding.os.subNeedInstall'),
  );
});

test('requestWslInstall posts to /api/system/bootstrap/install-wsl and normalizes success, reboot, and error states', async () => {
  let calledUrl = '';
  let calledMethod = '';
  let calledBody = '';

  const okRes = await requestWslInstall((async (input, init) => {
    calledUrl = String(input);
    calledMethod = init?.method ?? '';
    calledBody = String(init?.body ?? '');
    const installer: WslInstallSnapshot = {
      phase: 'downloading',
      percent: 12,
      speedBps: 1024,
      needsReboot: false,
      error: null,
    };
    return new Response(JSON.stringify({ ok: true, installer }), { status: 200 });
  }) as typeof fetch);

  assert.equal(calledUrl, '/api/system/bootstrap/install-wsl');
  assert.equal(calledMethod, 'POST');
  assert.equal(calledBody, JSON.stringify({ async: true }));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.installer?.phase, 'downloading');
  assert.equal(okRes.needsReboot, false);
  assert.equal(okRes.error, null);

  const rebootRes = await requestWslInstall((async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        installer: {
          phase: 'needs_reboot',
          percent: 100,
          speedBps: 0,
          needsReboot: true,
          error: null,
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(rebootRes.ok, true);
  assert.equal(rebootRes.needsReboot, true);

  const errWithRebootFlagRes = await requestWslInstall((async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        installer: {
          phase: 'error',
          percent: 100,
          speedBps: 0,
          needsReboot: true,
          error: 'msiexec failed (exitCode=1618)',
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(errWithRebootFlagRes.ok, false);
  assert.equal(errWithRebootFlagRes.needsReboot, false);
  assert.equal(errWithRebootFlagRes.done, false);
  assert.equal(errWithRebootFlagRes.error, 'msiexec failed (exitCode=1618)');

  const failRes = await requestWslInstall((async () => {
    return new Response(JSON.stringify({ ok: false, error: 'Driver unavailable' }), {
      status: 500,
    });
  }) as typeof fetch);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, 'Driver unavailable');

  const netErrRes = await requestWslInstall((async () => {
    throw new Error('network down');
  }) as typeof fetch);
  assert.equal(netErrRes.ok, false);
  assert.ok(netErrRes.error);
});

test('deriveWslInstallerState ignores stale local installer state when disabled while preserving bootstrap state', () => {
  const staleRebootSnapshot: WslInstallSnapshot = {
    phase: 'needs_reboot',
    percent: 100,
    speedBps: 2_048,
    needsReboot: true,
    error: null,
  };

  const recoveredState = deriveWslInstallerState({
    enabled: false,
    installer: staleRebootSnapshot,
    bootstrap: { needsReboot: false, error: null },
    localNeedsReboot: true,
    localError: 'stale local error',
    starting: true,
  });
  assert.equal(recoveredState.installer, null);
  assert.equal(recoveredState.phase, 'idle');
  assert.equal(recoveredState.percent, 0);
  assert.equal(recoveredState.speedBps, 0);
  assert.equal(recoveredState.busy, false);
  assert.equal(recoveredState.needsReboot, false);
  assert.equal(recoveredState.installerError, null);
  assert.equal(recoveredState.diagnosticText, null);

  const hubRebootState = deriveWslInstallerState({
    enabled: false,
    installer: staleRebootSnapshot,
    bootstrap: { needsReboot: true, error: 'Hub detected reboot required' },
    localNeedsReboot: true,
    localError: 'stale local error',
    starting: true,
  });
  assert.equal(hubRebootState.installer, null);
  assert.equal(hubRebootState.phase, 'idle');
  assert.equal(hubRebootState.busy, false);
  assert.equal(hubRebootState.needsReboot, true);
  assert.equal(hubRebootState.installerError, null);
  assert.equal(hubRebootState.diagnosticText, 'Hub detected reboot required');

  const bootstrapDiagState = deriveWslInstallerState({
    enabled: false,
    installer: staleRebootSnapshot,
    bootstrap: { needsReboot: false, error: 'WSL2 virtualization disabled' },
    localNeedsReboot: true,
  });
  assert.equal(bootstrapDiagState.needsReboot, false);
  assert.equal(bootstrapDiagState.diagnosticText, 'WSL2 virtualization disabled');
});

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
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error',
      );
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (val: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastVal!: T;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (predicate(lastVal)) return lastVal;
    await new Promise((r) => setTimeout(r, 40));
  }
  return lastVal;
}

const wslHookHarnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useWslInstaller } from '/src/lib/use-wsl-installer.ts';

let pollSnapshot = {
  phase: 'needs_reboot',
  percent: 100,
  speedBps: 0,
  needsReboot: true,
  error: null,
};
let holdInstallResolve = null;
let lastStartPromise = null;
const renderLog = [];

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith('/api/system/bootstrap/wsl')) {
    return new Response(JSON.stringify({ ok: true, installer: pollSnapshot }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.endsWith('/api/system/bootstrap/install-wsl')) {
    return await new Promise((resolve) => {
      holdInstallResolve = (payload) => {
        resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      };
    });
  }
  return originalFetch(input, init);
};

function WslInstallerHarness() {
  const [enabled, setEnabled] = useState(true);
  const [bootstrap, setBootstrap] = useState({ needsReboot: false, error: null });
  const wsl = useWslInstaller({ enabled, bootstrap });

  const snapshot = {
    enabled,
    needsReboot: wsl.needsReboot,
    phase: wsl.phase,
    busy: wsl.busy,
    installerPhase: wsl.installer ? wsl.installer.phase : null,
    installerError: wsl.installerError,
    diagnosticText: wsl.diagnosticText,
  };
  renderLog.push(snapshot);

  window.__WSL_TEST__ = {
    getState: () => snapshot,
    getRenderLog: () => renderLog.slice(),
    clearRenderLog: () => {
      renderLog.length = 0;
    },
    setEnabled: (next) => setEnabled(next),
    setBootstrap: (next) => setBootstrap(next),
    setPollSnapshot: (next) => {
      pollSnapshot = next;
    },
    startInstall: () => {
      lastStartPromise = wsl.startInstall();
    },
    hasPendingInstall: () => typeof holdInstallResolve === 'function',
    resolvePendingInstall: async (payload) => {
      const fn = holdInstallResolve;
      holdInstallResolve = null;
      if (fn) fn(payload);
      if (lastStartPromise) {
        await lastStartPromise;
        lastStartPromise = null;
      }
    },
  };

  return <div id="wsl-harness" data-phase={wsl.phase} data-reboot={String(wsl.needsReboot)} />;
}

createRoot(document.getElementById('root')).render(<WslInstallerHarness />);
`;

interface HarnessSnapshot {
  enabled: boolean;
  needsReboot: boolean;
  phase: string;
  busy: boolean;
  installerPhase: string | null;
  installerError: string | null;
  diagnosticText: string | null;
}

test('useWslInstaller clears needs_reboot snapshot on disable and ignores late startInstall responses', async (tCtx) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    tCtx.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-wsl-installer-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-wsl-installer'),
    logLevel: 'silent',
    server: {
      port: 44000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'wsl-installer-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__wsl_installer_test__.html')) {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__wsl_installer_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__wsl_installer_test__.tsx') return '/__wsl_installer_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__wsl_installer_test__.tsx') return wslHookHarnessCode;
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

    const cdpPort = 42200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__wsl_installer_test__.html`,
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

    // 1. Wait for initial poll to hydrate needs_reboot snapshot while enabled is true
    const hydrated = await waitFor(
      () => cdp!.eval<HarnessSnapshot | null>(`window.__WSL_TEST__?.getState() ?? null`),
      (s) => s !== null && s.needsReboot === true && s.installerPhase === 'needs_reboot',
      15_000,
    );
    assert.ok(hydrated);
    assert.equal(hydrated.needsReboot, true);
    assert.equal(hydrated.phase, 'needs_reboot');
    assert.equal(hydrated.installerPhase, 'needs_reboot');

    // 2. Flip enabled -> false and verify immediate (zero-lag) clearing of needsReboot & installer
    await cdp.eval<void>(`window.__WSL_TEST__.clearRenderLog()`);
    await cdp.eval<void>(`window.__WSL_TEST__.setEnabled(false)`);

    const disabledState = await waitFor(
      () => cdp!.eval<HarnessSnapshot>(`window.__WSL_TEST__.getState()`),
      (s) => s.enabled === false,
      5_000,
    );
    assert.equal(disabledState.needsReboot, false);
    assert.equal(disabledState.phase, 'idle');
    assert.equal(disabledState.installerPhase, null);
    assert.equal(disabledState.busy, false);

    const disableRenders = await cdp.eval<HarnessSnapshot[]>(`window.__WSL_TEST__.getRenderLog()`);
    const disabledOnlyRenders = disableRenders.filter((r) => !r.enabled);
    assert.ok(disabledOnlyRenders.length >= 1, 'Expected at least one render after disabling');
    for (const r of disabledOnlyRenders) {
      assert.equal(r.needsReboot, false, 'Disabled render must not leak stale needsReboot');
      assert.equal(r.installerPhase, null, 'Disabled render must not leak stale installer snapshot');
    }

    // 3. Re-enable with an idle poll snapshot to verify React state itself was cleared by setInstaller(null)
    await cdp.eval<void>(
      `window.__WSL_TEST__.setPollSnapshot({ phase: 'idle', percent: 0, speedBps: 0, needsReboot: false, error: null })`,
    );
    await cdp.eval<void>(`window.__WSL_TEST__.clearRenderLog()`);
    await cdp.eval<void>(`window.__WSL_TEST__.setEnabled(true)`);

    const reenabledState = await waitFor(
      () => cdp!.eval<HarnessSnapshot>(`window.__WSL_TEST__.getState()`),
      (s) => s.enabled === true && s.installerPhase === 'idle',
      5_000,
    );
    assert.equal(reenabledState.needsReboot, false);
    assert.equal(reenabledState.phase, 'idle');

    const reenableRenders = await cdp.eval<HarnessSnapshot[]>(`window.__WSL_TEST__.getRenderLog()`);
    for (const r of reenableRenders) {
      assert.equal(
        r.needsReboot,
        false,
        'Re-enabling after disable must not resurrect previously stored needs_reboot snapshot',
      );
    }

    // 4. Start an install while enabled, disable while POST is in flight, then resolve POST with needs_reboot
    await cdp.eval<void>(`window.__WSL_TEST__.startInstall()`);
    const installPending = await waitFor(
      () => cdp!.eval<boolean>(`window.__WSL_TEST__.hasPendingInstall()`),
      Boolean,
      5_000,
    );
    assert.equal(installPending, true, 'POST /api/system/bootstrap/install-wsl should be in flight');

    await cdp.eval<void>(`window.__WSL_TEST__.setEnabled(false)`);
    await waitFor(
      () => cdp!.eval<HarnessSnapshot>(`window.__WSL_TEST__.getState()`),
      (s) => s.enabled === false && s.busy === false,
      5_000,
    );

    await cdp.eval<void>(
      `window.__WSL_TEST__.resolvePendingInstall({
        ok: true,
        installer: {
          phase: 'needs_reboot',
          percent: 100,
          speedBps: 0,
          needsReboot: true,
          error: null,
        },
      })`,
    );
    await new Promise((r) => setTimeout(r, 80));

    const afterLateResponse = await cdp.eval<HarnessSnapshot>(`window.__WSL_TEST__.getState()`);
    assert.equal(afterLateResponse.enabled, false);
    assert.equal(afterLateResponse.needsReboot, false);
    assert.equal(afterLateResponse.installerPhase, null);
    assert.equal(afterLateResponse.busy, false);

    // Re-enable again to verify the late startInstall response did not write into React state
    await cdp.eval<void>(`window.__WSL_TEST__.clearRenderLog()`);
    await cdp.eval<void>(`window.__WSL_TEST__.setEnabled(true)`);
    await waitFor(
      () => cdp!.eval<HarnessSnapshot>(`window.__WSL_TEST__.getState()`),
      (s) => s.enabled === true && s.installerPhase === 'idle',
      5_000,
    );

    const postLateRenders = await cdp.eval<HarnessSnapshot[]>(`window.__WSL_TEST__.getRenderLog()`);
    for (const r of postLateRenders) {
      assert.equal(
        r.needsReboot,
        false,
        'Late startInstall response after disable must not write needs_reboot into hook state',
      );
      assert.notEqual(
        r.installerPhase,
        'needs_reboot',
        'Late startInstall response after disable must not write installer snapshot into hook state',
      );
    }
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
