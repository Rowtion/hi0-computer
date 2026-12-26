import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  return new Promise((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => rej(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => res(port));
    });
  });
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public errors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails as
          | { text?: string; exception?: { description?: string } }
          | undefined;
        this.errors.push(
          details?.exception?.description || details?.text || 'Runtime.exceptionThrown',
        );
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const args = (msg.params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        this.errors.push(args.map((a) => String(a.description ?? a.value ?? '')).join(' '));
      }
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

  async pressKey(key: 'Escape' | 'Enter' | 'Tab'): Promise<void> {
    const keyCode = key === 'Escape' ? 27 : key === 'Enter' ? 13 : 9;
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function waitFor<T>(fn: () => Promise<T>, label: string, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastErr ? ` (${String(lastErr)})` : ''}`,
  );
}

test('InlineConfirm and ConfirmDialog are exported from src/ui and used across Settings Maintenance without duplicated alertdialog markup', () => {
  const uiIndexSrc = readFileSync(resolve(consoleRoot, 'src/ui/index.tsx'), 'utf8');
  assert.match(uiIndexSrc, /export \{ InlineConfirm, ConfirmDialog \} from "\.\/destructive-confirm";/);

  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /<InlineConfirm\b/);
  assert.match(settingsSrc, /<ConfirmDialog\b/);
  assert.doesNotMatch(settingsSrc, /<OverlayDialog\b/, 'SettingsModal must not duplicate OverlayDialog markup');
  assert.doesNotMatch(settingsSrc, /role="alertdialog"/, 'SettingsModal must not duplicate alertdialog markup');

  const uninstallSrc = readFileSync(resolve(consoleRoot, 'src/settings/UninstallSection.tsx'), 'utf8');
  assert.match(uninstallSrc, /<ConfirmDialog\b/);
  assert.doesNotMatch(uninstallSrc, /<OverlayDialog\b/, 'UninstallSection must not duplicate OverlayDialog markup');
  assert.doesNotMatch(uninstallSrc, /role="alertdialog"/, 'UninstallSection must not duplicate alertdialog markup');

  const sessionSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'),
    'utf8',
  );
  assert.match(sessionSrc, /<InlineConfirm\b/);
  assert.match(sessionSrc, /useLiveAnnouncer/);

  const queueSrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/ManagedQueueScheduleView.tsx'),
    'utf8',
  );
  assert.match(queueSrc, /<InlineConfirm\b/);
  assert.match(queueSrc, /useLiveAnnouncer/);
});

test('Two-tier destructive confirmations protect all four delete flows with Cancel focus, Escape dismissal, single-panel-per-list, loading states, and failure recovery in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { SettingsModal } from '/src/settings/SettingsModal.tsx';
import { ManagedSessionDetailView } from '/src/managed-agent/ManagedSessionDetailView.tsx';
import { ManagedQueueScheduleView } from '/src/native-apps/ManagedQueueScheduleView.tsx';

setLocale('en');

const initialSnapshots = [
  {
    id: 'snap-1',
    name: 'Before package upgrade',
    runtime: 'container',
    vmName: 'hi0-default',
    createdAt: '2026-12-24T14:20:00.000Z',
    sizeBytes: 840 * 1024 * 1024,
    includesWorkspace: true,
    artifactType: 'oci',
    artifactRef: 'snap-1',
  },
  {
    id: 'snap-2',
    name: 'Clean browser state',
    runtime: 'container',
    vmName: 'hi0-default',
    createdAt: '2026-12-22T09:10:00.000Z',
    sizeBytes: 560 * 1024 * 1024,
    includesWorkspace: false,
    artifactType: 'oci',
    artifactRef: 'snap-2',
  },
];

const harnessState = {
  snapshots: initialSnapshots.slice(),
  snapshotDeleteCalls: [],
  snapshotFailNext: false,
  snapshotPendingResolve: null,
  sessionDeleteCalls: [],
  sessionFailNext: false,
  sessionPendingResolve: null,
  queueDeleteCalls: [],
  queueFailNext: false,
  queuePendingResolve: null,
  scheduleDeleteCalls: [],
  scheduleFailNext: false,
  schedulePendingResolve: null,
  setView: null,
};
window.__HARNESS__ = harnessState;

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  const method = (init?.method || 'GET').toUpperCase();
  if (url.includes('/api/session/snapshots')) {
    if (method === 'GET') {
      return new Response(
        JSON.stringify({
          ok: true,
          snapshots: harnessState.snapshots,
          limits: {
            count: harnessState.snapshots.length,
            maxCount: 5,
            totalBytes: harnessState.snapshots.reduce((s, i) => s + i.sizeBytes, 0),
            maxTotalBytes: 10 * 1024 * 1024 * 1024,
            localMode: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/session/snapshots/')[1] || '');
      harnessState.snapshotDeleteCalls.push(id);
      if (harnessState.snapshotFailNext) {
        harnessState.snapshotFailNext = false;
        return new Response(JSON.stringify({ ok: false, error: 'Snapshot storage busy' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      await new Promise((res) => {
        harnessState.snapshotPendingResolve = res;
      });
      harnessState.snapshots = harnessState.snapshots.filter((s) => s.id !== id);
      return new Response(
        JSON.stringify({
          ok: true,
          snapshots: harnessState.snapshots,
          limits: {
            count: harnessState.snapshots.length,
            maxCount: 5,
            totalBytes: harnessState.snapshots.reduce((s, i) => s + i.sizeBytes, 0),
            maxTotalBytes: 10 * 1024 * 1024 * 1024,
            localMode: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
  }
  if (url.includes('/api/system/uninstall-plan')) {
    return new Response(JSON.stringify({ ok: true, plan: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch(input, init);
};

function HarnessApp() {
  const [view, setView] = useState('settings');
  harnessState.setView = setView;

  const [session, setSession] = useState({
    id: 'sess-1',
    title: 'Quarterly report audit',
    status: 'completed',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    createdAt: Date.now() - 60000,
    updatedAt: Date.now(),
    messages: [{ id: 'm1', role: 'user', text: 'Audit Q4 report', createdAt: Date.now() - 60000 }],
  });

  const [queuedTasks, setQueuedTasks] = useState([
    {
      id: 'task-1',
      title: 'Export invoices',
      prompt: 'Export monthly invoices to CSV',
      priority: 'HIGH',
      status: 'queued',
      queuedAt: Date.now() - 30000,
      scheduledFor: null,
      sessionId: null,
      error: null,
    },
    {
      id: 'task-2',
      title: 'Sync bookmarks',
      prompt: 'Sync browser bookmarks',
      priority: 'MEDIUM',
      status: 'queued',
      queuedAt: Date.now() - 10000,
      scheduledFor: null,
      sessionId: null,
      error: null,
    },
  ]);

  const [schedules, setSchedules] = useState([
    {
      id: 'sched-1',
      title: 'Morning standup digest',
      prompt: 'Summarize overnight PRs',
      priority: 'MEDIUM',
      scheduleType: 'cron',
      cronExpression: '0 8 * * 1-5',
      timezone: 'UTC',
      misfirePolicy: 'coalesce',
      status: 'active',
      scheduledFor: null,
      nextRunAt: Date.now() + 3600000,
      lastRunAt: null,
      runCount: 4,
    },
    {
      id: 'sched-2',
      title: 'Weekly dependency scan',
      prompt: 'Check outdated packages',
      priority: 'LOW',
      scheduleType: 'cron',
      cronExpression: '0 9 * * 1',
      timezone: 'UTC',
      misfirePolicy: 'skip',
      status: 'active',
      scheduledFor: null,
      nextRunAt: Date.now() + 7200000,
      lastRunAt: null,
      runCount: 2,
    },
  ]);

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <div className="shell" style={{ padding: 16 }}>
            {view === 'settings' ? (
              <SettingsModal
                open
                onOpenChange={() => {}}
                requestedRoute={{ route: 'general/maintenance', nonce: 1 }}
                themePreference="light"
                onThemeChange={() => {}}
                onResetVm={() => {}}
                resetting={false}
              />
            ) : view === 'session' ? (
              <ManagedSessionDetailView
                configured
                session={session}
                streaming={null}
                onCreateSession={() => {}}
                onDeleteSession={async (id) => {
                  harnessState.sessionDeleteCalls.push(id);
                  if (harnessState.sessionFailNext) {
                    harnessState.sessionFailNext = false;
                    return false;
                  }
                  await new Promise((res) => {
                    harnessState.sessionPendingResolve = res;
                  });
                  setSession(null);
                  return true;
                }}
                onSendPrompt={() => {}}
                onSteer={() => {}}
                onCancel={() => {}}
                onAnswerQuestion={() => {}}
              />
            ) : (
              <ManagedQueueScheduleView
                queuedTasks={queuedTasks}
                schedules={schedules}
                blockedByHumanLock={false}
                lastError={null}
                onRefresh={async () => {}}
                onEnqueueTask={async () => null}
                onUpdateQueuedTask={async () => null}
                onDeleteQueuedTask={async (id) => {
                  harnessState.queueDeleteCalls.push(id);
                  if (harnessState.queueFailNext) {
                    harnessState.queueFailNext = false;
                    return false;
                  }
                  await new Promise((res) => {
                    harnessState.queuePendingResolve = res;
                  });
                  setQueuedTasks((prev) => prev.filter((item) => item.id !== id));
                  return true;
                }}
                onCreateSchedule={async () => null}
                onUpdateSchedule={async () => null}
                onDeleteSchedule={async (id) => {
                  harnessState.scheduleDeleteCalls.push(id);
                  if (harnessState.scheduleFailNext) {
                    harnessState.scheduleFailNext = false;
                    return false;
                  }
                  await new Promise((res) => {
                    harnessState.schedulePendingResolve = res;
                  });
                  setSchedules((prev) => prev.filter((item) => item.id !== id));
                  return true;
                }}
              />
            )}
          </div>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<HarnessApp />);
`;

  const vitePort = await getFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-destructive-confirm'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: vitePort, strictPort: false },
    plugins: [
      {
        name: 'destructive-confirm-harness',
        resolveId(id) {
          if (id === '/__dc_harness.tsx') return id;
          return null;
        },
        load(id) {
          if (id === '/__dc_harness.tsx') return harnessCode;
          return null;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__dc_harness.html') {
              const rawHtml =
                '<!doctype html><html data-theme="light"><body><div id="root"></div><script type="module" src="/__dc_harness.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-dc-test-'));

  try {
    await vite.listen();
    const cdpPort = await getFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1280,900',
        `http://127.0.0.1:${vitePort}/__dc_harness.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
      const list = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) ?? null;
    }, 'Chrome CDP target');

    cdp = await SimpleCdpClient.connect(targets!.webSocketDebuggerUrl!);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 1. Settings Maintenance — Checkpoint Delete & Restore + ConfirmDialog
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-checkpoint-id="snap-1"]'))`),
      'checkpoint list rendered',
      15_000,
    ).catch(async (err) => {
      const diag = await cdp!.eval<string>(
        `JSON.stringify({ url: location.href, rootLen: document.getElementById('root')?.innerHTML.length, bodyText: document.body.innerText.slice(0, 300) })`,
      );
      throw new Error(`${String(err)} | diag=${diag} | errors=${JSON.stringify(cdp!.errors)}`);
    });

    // Single click on Delete opens InlineConfirm without sending DELETE
    await cdp.eval(`document.querySelector('[data-checkpoint-id="snap-1"] [data-action="delete-checkpoint"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 1`),
      'checkpoint InlineConfirm opened',
    );
    assert.equal(await cdp.eval<number>(`window.__HARNESS__.snapshotDeleteCalls.length`), 0);

    // Focus lands on Cancel button so Enter does not delete
    await waitFor(
      () => cdp!.eval<boolean>(`document.activeElement?.getAttribute('data-inline-confirm-cancel') === 'true'`),
      'Cancel button focused on InlineConfirm open',
    );

    // Capture screenshot of approved Settings Maintenance inline confirmation view if requested
    if (process.env.HI0_CAPTURE_CONFIRM_SCREENSHOT) {
      await new Promise((r) => setTimeout(r, 320));
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.HI0_CAPTURE_CONFIRM_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }

    // Opening confirmation on second checkpoint closes the first panel automatically (single panel per list)
    await cdp.eval(`document.querySelector('[data-checkpoint-id="snap-2"] [data-action="delete-checkpoint"]').click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelectorAll('[data-inline-confirm="true"]').length === 1 &&
           Boolean(document.querySelector('[data-checkpoint-id="snap-2"] [data-inline-confirm="true"]'))`,
        ),
      'only second checkpoint InlineConfirm open',
    );

    // Escape dismisses InlineConfirm and returns focus to triggering Delete button
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 0`),
      'checkpoint InlineConfirm dismissed by Escape',
    );
    const snap2Focused = await cdp.eval<boolean>(
      `document.activeElement === document.querySelector('[data-checkpoint-id="snap-2"] [data-action="delete-checkpoint"]')`,
    );
    assert.equal(snap2Focused, true, 'Escape must return focus to triggering checkpoint Delete button');

    // Failed delete keeps InlineConfirm open with inline error and assertive announcement
    await cdp.eval(`window.__HARNESS__.snapshotFailNext = true; document.querySelector('[data-checkpoint-id="snap-1"] [data-action="delete-checkpoint"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="confirm-delete-checkpoint"]'))`),
      'snap-1 confirm delete button rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-checkpoint"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-inline-confirm="true"] [role="alert"]'))`),
      'inline error shown on failed checkpoint delete',
    );
    const snapErrText = await cdp.eval<string>(`document.querySelector('[data-inline-confirm="true"] [role="alert"]').textContent`);
    assert.match(snapErrText, /Snapshot storage busy/);

    // Successful delete disables buttons while pending, blocks duplicate clicks, removes item, and announces
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-checkpoint"]').click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('[data-inline-confirm-cancel="true"]')?.disabled === true &&
           document.querySelector('[data-action="confirm-delete-checkpoint"]')?.disabled === true`,
        ),
      'checkpoint Cancel and Confirm buttons disabled while pending',
    );
    const callsBeforeDup = await cdp.eval<number>(`window.__HARNESS__.snapshotDeleteCalls.length`);
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-checkpoint"]').click()`);
    assert.equal(
      await cdp.eval<number>(`window.__HARNESS__.snapshotDeleteCalls.length`),
      callsBeforeDup,
      'duplicate clicks must be ignored while delete is pending',
    );
    await cdp.eval(`window.__HARNESS__.snapshotPendingResolve()`);
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-checkpoint-id="snap-1"]')`),
      'snap-1 removed after delete resolves',
    );
    const politeSnapAnnounce = await cdp.eval<string>(`document.querySelector('[data-live-announcer="polite"]')?.textContent || ''`);
    assert.match(politeSnapAnnounce, /Before package upgrade/);

    // ConfirmDialog check: Clear Browser Data opens alertdialog, focuses Cancel, Escape returns focus to trigger
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /^Clear Data$/i.test((b.textContent || '').trim()));
      if (!btn) throw new Error('Clear Data button not found');
      btn.setAttribute('data-test-clear-trigger', 'true');
      btn.focus();
      btn.click();
    })()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('[data-confirm-dialog="true"][role="alertdialog"]'))`,
        ),
      'ConfirmDialog alertdialog opened',
    );
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.activeElement?.getAttribute('data-confirm-dialog-cancel') === 'true'`,
        ),
      'ConfirmDialog Cancel button focused on open',
    );
    await cdp.pressKey('Escape');
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `!document.querySelector('[data-confirm-dialog="true"]')`,
        ),
      'ConfirmDialog dismissed on Escape',
    );
    assert.equal(
      await cdp.eval<boolean>(
        `document.activeElement === document.querySelector('[data-test-clear-trigger="true"]')`,
      ),
      true,
      'ConfirmDialog Escape must restore focus to triggering button',
    );

    // 2. Agent Session Delete in ManagedSessionDetailView
    await cdp.eval(`window.__HARNESS__.setView('session')`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="delete-session"]'))`),
      'session delete trigger rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="delete-session"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="confirm-delete-session"]'))`),
      'session InlineConfirm opened',
    );
    assert.equal(await cdp.eval<number>(`window.__HARNESS__.sessionDeleteCalls.length`), 0);
    await waitFor(
      () => cdp!.eval<boolean>(`document.activeElement?.getAttribute('data-inline-confirm-cancel') === 'true'`),
      'session Cancel button focused',
    );

    // Escape closes and restores focus to header Delete button
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 0`),
      'session InlineConfirm closed on Escape',
    );
    assert.equal(
      await cdp.eval<boolean>(`document.activeElement === document.querySelector('[data-action="delete-session"]')`),
      true,
      'Escape must return focus to session Delete button',
    );

    // Failed session delete keeps panel open with inline error
    await cdp.eval(`window.__HARNESS__.sessionFailNext = true; document.querySelector('[data-action="delete-session"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="confirm-delete-session"]'))`),
      'session InlineConfirm reopened',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-session"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-inline-confirm="true"] [role="alert"]'))`),
      'session inline error rendered on failure',
    );

    // Successful session delete disables buttons while pending and completes cleanly
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-session"]').click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('[data-inline-confirm-cancel="true"]')?.disabled === true &&
           document.querySelector('[data-action="confirm-delete-session"]')?.disabled === true`,
        ),
      'session Cancel and Confirm disabled while pending',
    );
    await cdp.eval(`window.__HARNESS__.sessionPendingResolve()`);
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-action="delete-session"]')`),
      'session view cleared after delete',
    );

    // 3. Queued Tasks & Recurring Schedules in ManagedQueueScheduleView
    await cdp.eval(`window.__HARNESS__.setView('queue')`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-action="delete-queued-task"]').length === 2`),
      'queued task delete buttons rendered',
    ).catch(async (err) => {
      const diag = await cdp!.eval<string>(
        `JSON.stringify({ rootText: document.getElementById('root')?.innerText?.slice(0, 400), cards: document.querySelectorAll('.hi0-qs-card').length, btns: document.querySelectorAll('.hi0-qs-icon-btn--danger').length })`,
      );
      throw new Error(`${String(err)} | diag=${diag} | errors=${JSON.stringify(cdp!.errors)}`);
    });

    // Single click opens InlineConfirm without calling delete
    await cdp.eval(`document.querySelectorAll('[data-action="delete-queued-task"]')[0].click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 1`),
      'first queued task InlineConfirm opened',
    );
    assert.equal(await cdp.eval<number>(`window.__HARNESS__.queueDeleteCalls.length`), 0);

    // Clicking second task trash icon closes first panel (single panel per list)
    await cdp.eval(`document.querySelectorAll('[data-action="delete-queued-task"]')[1].click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelectorAll('[data-inline-confirm="true"]').length === 1 &&
           (document.querySelector('[data-inline-confirm="true"]')?.textContent || '').includes('Sync bookmarks')`,
        ),
      'second queued task InlineConfirm replaced first',
    );

    // Escape closes and returns focus
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 0`),
      'queued task InlineConfirm dismissed by Escape',
    );

    // Failed queued task delete keeps panel open with inline error, then retry succeeds
    await cdp.eval(`window.__HARNESS__.queueFailNext = true; document.querySelectorAll('[data-action="delete-queued-task"]')[0].click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="confirm-delete-queued-task"]'))`),
      'queued task confirm button rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-queued-task"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-inline-confirm="true"] [role="alert"]'))`),
      'queued task inline error rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-queued-task"]').click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('[data-inline-confirm-cancel="true"]')?.disabled === true &&
           document.querySelector('[data-action="confirm-delete-queued-task"]')?.disabled === true`,
        ),
      'queued task confirm buttons disabled while pending',
    );
    await cdp.eval(`window.__HARNESS__.queuePendingResolve()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-action="delete-queued-task"]').length === 1`),
      'queued task removed after confirm',
    );

    // Switch to Schedules tab
    await cdp.eval(`Array.from(document.querySelectorAll('[role="tab"]'))[1].click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-action="delete-schedule"]').length === 2`),
      'schedule delete buttons rendered',
    );

    // Single click opens InlineConfirm without calling delete; second closes first
    await cdp.eval(`document.querySelectorAll('[data-action="delete-schedule"]')[0].click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 1`),
      'first schedule InlineConfirm opened',
    );
    assert.equal(await cdp.eval<number>(`window.__HARNESS__.scheduleDeleteCalls.length`), 0);
    await cdp.eval(`document.querySelectorAll('[data-action="delete-schedule"]')[1].click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelectorAll('[data-inline-confirm="true"]').length === 1 &&
           (document.querySelector('[data-inline-confirm="true"]')?.textContent || '').includes('Weekly dependency scan')`,
        ),
      'second schedule InlineConfirm replaced first',
    );

    // Escape closes, then test failed delete recovery + pending loading + success
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-inline-confirm="true"]').length === 0`),
      'schedule InlineConfirm dismissed by Escape',
    );
    await cdp.eval(`window.__HARNESS__.scheduleFailNext = true; document.querySelectorAll('[data-action="delete-schedule"]')[0].click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="confirm-delete-schedule"]'))`),
      'schedule confirm button rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-schedule"]').click()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-inline-confirm="true"] [role="alert"]'))`),
      'schedule inline error rendered',
    );
    await cdp.eval(`document.querySelector('[data-action="confirm-delete-schedule"]').click()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('[data-inline-confirm-cancel="true"]')?.disabled === true &&
           document.querySelector('[data-action="confirm-delete-schedule"]')?.disabled === true`,
        ),
      'schedule confirm buttons disabled while pending',
    );
    await cdp.eval(`window.__HARNESS__.schedulePendingResolve()`);
    await waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-action="delete-schedule"]').length === 1`),
      'schedule removed after confirm',
    );
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => chrome!.once('exit', () => res()));
      chrome.kill('SIGKILL');
      await exited;
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore residual Chromium lockfile cleanup race in /tmp
    }
  }
});
