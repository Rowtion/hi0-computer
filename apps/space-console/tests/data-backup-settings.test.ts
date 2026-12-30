import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getLocale, loadI18nNamespace, setLocale, t } from '../src/i18n';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`)}`,
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');
const repoRoot = resolve(consoleRoot, '../..');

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

  async pressKey(key: 'Escape'): Promise<void> {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  close(): void {
    this.ws.close();
  }
}

test('BACKUP_ERROR_CODE_KEYS maps every backend workspace-backup and system-routes backup errorCode in en and zh-Hans', async () => {
  const { BACKUP_ERROR_CODE_KEYS, resolveBackupErrorMessage } = await import(
    '../src/settings/DataBackupSettingsSection.js'
  );

  const wbSrc = readFileSync(resolve(repoRoot, 'packages/wland-hub/src/workspace-backup.ts'), 'utf8');
  const srSrc = readFileSync(
    resolve(repoRoot, 'packages/wland-hub/src/routes/system-routes.ts'),
    'utf8',
  );

  const backendCodes = new Set<string>();
  for (const m of wbSrc.matchAll(/new WorkspaceBackupError\(\s*\d+\s*,\s*'([^']+)'/g)) {
    if (m[1]) backendCodes.add(m[1]);
  }
  const backupRoutesStart = srSrc.indexOf('/api/system/backup/');
  assert.ok(backupRoutesStart >= 0, 'expected /api/system/backup/ routes in system-routes.ts');
  const backupRoutesChunk = srSrc.slice(backupRoutesStart, backupRoutesStart + 6000);
  for (const m of backupRoutesChunk.matchAll(/errorCode:\s*'([^']+)'/g)) {
    if (m[1]) backendCodes.add(m[1]);
  }

  assert.ok(backendCodes.size >= 25, `expected >=25 backend backup codes, found ${backendCodes.size}`);

  const prevLocale = getLocale();
  try {
    await loadI18nNamespace('settings', 'en');
    await loadI18nNamespace('settings', 'zh-Hans');

    for (const code of backendCodes) {
      assert.ok(
        code in BACKUP_ERROR_CODE_KEYS,
        `missing BACKUP_ERROR_CODE_KEYS mapping for backend errorCode: ${code}`,
      );

      await setLocale('en', { persist: false });
      const enMsg = resolveBackupErrorMessage(code, 'settings.backup.restoreError', t);
      assert.ok(enMsg.trim().length > 10, `expected non-empty English copy for ${code}`);
      assert.ok(!enMsg.includes(code), `English copy for ${code} must not leak raw code`);

      await setLocale('zh-Hans', { persist: false });
      const zhMsg = resolveBackupErrorMessage(code, 'settings.backup.restoreError', t);
      assert.ok(zhMsg.trim().length > 6, `expected non-empty zh-Hans copy for ${code}`);
      assert.ok(!zhMsg.includes(code), `zh-Hans copy for ${code} must not leak raw code`);
      assert.notEqual(zhMsg, enMsg, `zh-Hans copy for ${code} should be localized, not English`);
    }

    // Unknown or missing errorCode falls back cleanly
    await setLocale('en', { persist: false });
    assert.equal(
      resolveBackupErrorMessage('UNKNOWN_FUTURE_CODE', 'settings.backup.invalidFallback', t),
      t('settings.backup.invalidFallback'),
    );
    assert.equal(
      resolveBackupErrorMessage(undefined, 'settings.backup.exportError', t),
      t('settings.backup.exportError'),
    );

    // Honest rollbackHint copy in both locales
    const enHint = t('settings.backup.rollbackHint');
    assert.match(enHint, /permanently replaces/i);
    assert.match(enHint, /only if restore fails/i);
    assert.doesNotMatch(enHint, /backed up temporarily/i);

    await setLocale('zh-Hans', { persist: false });
    const zhHint = t('settings.backup.rollbackHint');
    assert.match(zhHint, /永久替换/);
    assert.match(zhHint, /仅在恢复失败时自动回滚/);
  } finally {
    await setLocale(prevLocale, { persist: false });
  }
});

test('DataBackupSettingsSection enforces destructive alertdialog confirmation, localized error mapping, and conditional reconnect banner in Chromium', async (tc) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    tc.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { I18nProvider, loadI18nNamespace, setLocale } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { DataBackupSettingsSection } from '/src/settings/DataBackupSettingsSection.tsx';

window.__testState = {
  exportCalls: 0,
  inspectCalls: 0,
  restoreCalls: 0,
  inspectResponse: {
    status: 200,
    body: {
      ok: true,
      valid: true,
      createdAt: '2026-12-20T12:00:00Z',
      archiveBytes: 44879052,
      counts: {
        preferences: 12,
        conversations: 31,
        memories: 86,
        providerProfiles: 2,
        connectorConfigs: 3,
        artifacts: 12,
      },
    },
  },
  restoreResponse: {
    status: 200,
    body: {
      ok: true,
      restored: true,
      counts: {
        preferences: 12,
        conversations: 31,
        memories: 86,
        providerProfiles: 0,
        connectorConfigs: 0,
        artifacts: 12,
      },
      requiresCredentialReconnect: false,
      providerIds: [],
      configuredConnectors: [],
    },
  },
  restoreDeferred: null,
};

window.__setLocale = async (loc) => {
  await loadI18nNamespace('settings', loc);
  await setLocale(loc, { persist: false });
};

// Intercept dynamic file input picker so tests can feed a mock File cleanly
const origCreateElement = document.createElement.bind(document);
document.createElement = ((tagName, options) => {
  const el = origCreateElement(tagName, options);
  if (String(tagName).toLowerCase() === 'input') {
    const origClick = el.click.bind(el);
    el.click = () => {
      if (el.type === 'file' && window.__nextMockFile) {
        const file = window.__nextMockFile;
        window.__nextMockFile = null;
        Object.defineProperty(el, 'files', { value: [file], configurable: true });
        if (typeof el.onchange === 'function') {
          el.onchange(new Event('change'));
        }
        return;
      }
      origClick();
    };
  }
  return el;
});

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  if (url.includes('/api/system/backup/summary')) {
    return new Response(
      JSON.stringify({
        ok: true,
        counts: {
          preferences: 14,
          conversations: 48,
          memories: 112,
          providerProfiles: 2,
          connectorConfigs: 4,
          artifacts: 19,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.includes('/api/system/backup/export')) {
    window.__testState.exportCalls += 1;
    return new Response(new Uint8Array([80, 75, 5, 6]), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="hi0-workspace-2026-12-29.hi0backup"',
      },
    });
  }
  if (url.includes('/api/system/backup/inspect')) {
    window.__testState.inspectCalls += 1;
    const cfg = window.__testState.inspectResponse;
    return new Response(JSON.stringify(cfg.body), {
      status: cfg.status,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (url.includes('/api/system/backup/restore')) {
    window.__testState.restoreCalls += 1;
    if (window.__testState.holdRestore) {
      await new Promise((resolve) => {
        window.__testState.restoreDeferred = resolve;
      });
    }
    const cfg = window.__testState.restoreResponse;
    return new Response(JSON.stringify(cfg.body), {
      status: cfg.status,
      headers: { 'content-type': 'application/json' },
    });
  }
  return origFetch(input, init);
};

async function mount() {
  await loadI18nNamespace('settings', 'en');
  await setLocale('en', { persist: false });
  const root = document.getElementById('root');
  createRoot(root).render(
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(
            'div',
            { className: 'hi0-macset', style: { maxWidth: 740, margin: '32px auto', padding: '0 20px' } },
            React.createElement(DataBackupSettingsSection, {
              active: true,
              onOpenProviderSettings: () => {},
              onOpenConnectorSettings: () => {},
            }),
          ),
        ),
      ),
    ),
  );
  window.__mounted = true;
}

void mount();
`;

  const virtualPlugin = {
    name: 'data-backup-test-harness',
    resolveId(id: string) {
      if (id === '/__test-backup-harness.tsx') return '/__test-backup-harness.tsx';
      return null;
    },
    load(id: string) {
      if (id === '/__test-backup-harness.tsx') return harnessCode;
      return null;
    },
    configureServer(server: {
      transformIndexHtml: (url: string, html: string) => Promise<string>;
      middlewares: {
        use: (
          fn: (
            req: { url?: string },
            res: {
              statusCode: number;
              setHeader: (k: string, v: string) => void;
              end: (b: string) => void;
            },
            next: () => void,
          ) => void,
        ) => void;
      };
    }) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/__test-backup-harness.html') {
          const rawHtml =
            '<!doctype html><html><head><meta charset="utf-8"><title>Backup Test</title></head><body><div id="root"></div><script type="module" src="/__test-backup-harness.tsx"></script></body></html>';
          const html = await server.transformIndexHtml(req.url, rawHtml);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(html);
          return;
        }
        next();
      });
    },
  };

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-backup-vite-',
    plugins: [virtualPlugin],
  });

  const chrome = await launchHeadlessChromium({
    chromePath: chromeBin,
    lang: 'en-US',
    windowSize: '1280,840',
    prefix: 'hi0-backup-chrome-',
  });

  const cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);

  async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown = null;
    while (Date.now() < deadline) {
      try {
        const val = await fn();
        if (predicate(val)) return val;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw lastErr instanceof Error ? lastErr : new Error('waitFor timed out');
  }

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 840,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${vite.baseUrl}/__test-backup-harness.html` });

    // Wait for mount & initial summary load
    await waitFor(
      () =>
        cdp.eval<boolean>(
          `Boolean(window.__mounted && document.querySelector('[data-action="choose-backup-archive"]'))`,
        ),
      Boolean,
    );

    // 1. Select valid archive
    await cdp.eval(`(async () => {
      window.__nextMockFile = new File([new Uint8Array([1, 2, 3, 4])], 'hi0-workspace-2026-12-20.hi0backup', { type: 'application/octet-stream' });
      document.querySelector('[data-action="choose-backup-archive"]').click();
      for (let i = 0; i < 100; i++) {
        if (document.querySelector('[data-action="restore-workspace-backup"]')) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('Inspect summary did not appear');
    })()`);

    // 2. Click Restore workspace trigger -> must open alertdialog, NOT call /restore
    const dialogState = await cdp.eval<{
      restoreCalls: number;
      hasAlertDialog: boolean;
      title: string;
      desc: string;
      compareText: string;
      hasExportBtn: boolean;
      hasCancelBtn: boolean;
      hasConfirmBtn: boolean;
    }>(`(async () => {
      const trigger = document.querySelector('[data-action="restore-workspace-backup"]');
      trigger.focus();
      trigger.click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-testid="backup-restore-confirm-dialog"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const overlay = document.querySelector('[data-testid="backup-restore-confirm-overlay"]');
      return {
        restoreCalls: window.__testState.restoreCalls,
        hasAlertDialog: overlay?.getAttribute('role') === 'alertdialog',
        title: document.getElementById('hi0-backup-restore-confirm-title')?.textContent ?? '',
        desc: document.getElementById('hi0-backup-restore-confirm-desc')?.textContent ?? '',
        compareText: document.querySelector('[data-testid="backup-restore-confirm-compare"]')?.textContent ?? '',
        hasExportBtn: Boolean(document.querySelector('[data-action="confirm-export-current-backup"]')),
        hasCancelBtn: Boolean(document.querySelector('[data-action="cancel-restore-workspace-backup"]')),
        hasConfirmBtn: Boolean(document.querySelector('[data-action="confirm-restore-workspace-backup"]')),
      };
    })()`);

    assert.equal(dialogState.restoreCalls, 0, 'Clicking trigger must not invoke /restore');
    assert.equal(dialogState.hasAlertDialog, true, 'Confirmation overlay must have role=alertdialog');
    assert.match(dialogState.title, /Replace current workspace\?/);
    assert.match(dialogState.desc, /hi0-workspace-2026-12-20\.hi0backup/);
    assert.match(dialogState.desc, /permanently replaces/i);
    assert.match(dialogState.compareText, /48 chats, 112 memories, 4 connectors, 19 artifacts/);
    assert.match(dialogState.compareText, /31 chats, 86 memories, 3 connectors, 12 artifacts/);
    assert.equal(dialogState.hasExportBtn, true);
    assert.equal(dialogState.hasCancelBtn, true);
    assert.equal(dialogState.hasConfirmBtn, true);

    if (process.env.CAPTURE_BACKUP_SCREENSHOTS === '1') {
      await new Promise((r) => setTimeout(r, 300));
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync('/tmp/backup-restore-confirm-dialog.png', Buffer.from(shot.data, 'base64'));
    }

    // 3. Click Export current backup inside dialog -> triggers export, keeps dialog open, does not restore
    const afterExport = await cdp.eval<{ exportCalls: number; restoreCalls: number; dialogOpen: boolean }>(`(async () => {
      document.querySelector('[data-action="confirm-export-current-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (window.__testState.exportCalls > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        exportCalls: window.__testState.exportCalls,
        restoreCalls: window.__testState.restoreCalls,
        dialogOpen: Boolean(document.querySelector('[data-testid="backup-restore-confirm-dialog"]')),
      };
    })()`);
    assert.equal(afterExport.exportCalls, 1);
    assert.equal(afterExport.restoreCalls, 0);
    assert.equal(afterExport.dialogOpen, true);

    // 4. Click Cancel -> closes dialog without calling restore and returns focus to trigger
    const afterCancel = await cdp.eval<{ dialogOpen: boolean; restoreCalls: number; focusedAction: string | null }>(`(async () => {
      document.querySelector('[data-action="cancel-restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (!document.querySelector('[data-testid="backup-restore-confirm-dialog"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        dialogOpen: Boolean(document.querySelector('[data-testid="backup-restore-confirm-dialog"]')),
        restoreCalls: window.__testState.restoreCalls,
        focusedAction: document.activeElement?.getAttribute('data-action') ?? null,
      };
    })()`);
    assert.equal(afterCancel.dialogOpen, false);
    assert.equal(afterCancel.restoreCalls, 0);
    assert.equal(afterCancel.focusedAction, 'restore-workspace-backup');

    // 5. Re-open dialog, hold restore in flight, verify Escape & backdrop click are blocked while restoring
    await cdp.eval(`(async () => {
      window.__testState.holdRestore = true;
      document.querySelector('[data-action="restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-action="confirm-restore-workspace-backup"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      document.querySelector('[data-action="confirm-restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (window.__testState.restoreDeferred) break;
        await new Promise((r) => setTimeout(r, 30));
      }
    })()`);

    await cdp.pressKey('Escape');
    const stillOpenDuringRestore = await cdp.eval<boolean>(`(async () => {
      const overlay = document.querySelector('[data-testid="backup-restore-confirm-overlay"]');
      if (overlay) {
        overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 80));
      return Boolean(document.querySelector('[data-testid="backup-restore-confirm-dialog"]'));
    })()`);
    assert.equal(stillOpenDuringRestore, true, 'Dialog must stay open while restoring');

    // Release restore (requiresCredentialReconnect: false) -> reconnect box must NOT render
    const afterRestoreNoReconnect = await cdp.eval<{
      restoreCalls: number;
      hasSuccess: boolean;
      hasReconnectBox: boolean;
    }>(`(async () => {
      window.__testState.holdRestore = false;
      window.__testState.restoreDeferred();
      window.__testState.restoreDeferred = null;
      for (let i = 0; i < 60; i++) {
        if (
          document.querySelector('[data-testid="backup-restore-success"]') &&
          !document.querySelector('[data-testid="backup-restore-confirm-dialog"]')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        restoreCalls: window.__testState.restoreCalls,
        hasSuccess: Boolean(document.querySelector('[data-testid="backup-restore-success"]')),
        hasReconnectBox: Boolean(document.querySelector('[data-testid="backup-reconnect-box"]')),
      };
    })()`);
    assert.equal(afterRestoreNoReconnect.restoreCalls, 1);
    assert.equal(afterRestoreNoReconnect.hasSuccess, true);
    assert.equal(afterRestoreNoReconnect.hasReconnectBox, false);

    // 6. Restore with requiresCredentialReconnect: true and only providerIds -> only Open Models renders
    const providerOnlyReconnect = await cdp.eval<{
      hasReconnectBox: boolean;
      hasModelsBtn: boolean;
      hasConnectorsBtn: boolean;
    }>(`(async () => {
      window.__testState.restoreResponse = {
        status: 200,
        body: {
          ok: true,
          restored: true,
          counts: { preferences: 1, conversations: 2, memories: 3, providerProfiles: 1, connectorConfigs: 0, artifacts: 0 },
          requiresCredentialReconnect: true,
          providerIds: ['openai'],
          configuredConnectors: [],
        },
      };
      document.querySelector('[data-action="restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-action="confirm-restore-workspace-backup"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      document.querySelector('[data-action="confirm-restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (
          document.querySelector('[data-testid="backup-reconnect-box"]') &&
          !document.querySelector('[data-testid="backup-restore-confirm-dialog"]')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        hasReconnectBox: Boolean(document.querySelector('[data-testid="backup-reconnect-box"]')),
        hasModelsBtn: Boolean(document.querySelector('[data-action="backup-open-models"]')),
        hasConnectorsBtn: Boolean(document.querySelector('[data-action="backup-open-connectors"]')),
      };
    })()`);
    assert.equal(providerOnlyReconnect.hasReconnectBox, true);
    assert.equal(providerOnlyReconnect.hasModelsBtn, true);
    assert.equal(providerOnlyReconnect.hasConnectorsBtn, false);

    if (process.env.CAPTURE_BACKUP_SCREENSHOTS === '1') {
      await new Promise((r) => setTimeout(r, 200));
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync('/tmp/backup-restore-post-reconnect.png', Buffer.from(shot.data, 'base64'));
    }

    // 6b. Restore with requiresCredentialReconnect: true and only configuredConnectors -> only Open Connectors renders
    const connectorOnlyReconnect = await cdp.eval<{
      hasReconnectBox: boolean;
      hasModelsBtn: boolean;
      hasConnectorsBtn: boolean;
    }>(`(async () => {
      window.__testState.restoreResponse = {
        status: 200,
        body: {
          ok: true,
          restored: true,
          counts: { preferences: 1, conversations: 2, memories: 3, providerProfiles: 0, connectorConfigs: 2, artifacts: 0 },
          requiresCredentialReconnect: true,
          providerIds: [],
          configuredConnectors: ['github', 'slack'],
        },
      };
      document.querySelector('[data-action="restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-action="confirm-restore-workspace-backup"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      document.querySelector('[data-action="confirm-restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (
          document.querySelector('[data-action="backup-open-connectors"]') &&
          !document.querySelector('[data-testid="backup-restore-confirm-dialog"]')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        hasReconnectBox: Boolean(document.querySelector('[data-testid="backup-reconnect-box"]')),
        hasModelsBtn: Boolean(document.querySelector('[data-action="backup-open-models"]')),
        hasConnectorsBtn: Boolean(document.querySelector('[data-action="backup-open-connectors"]')),
      };
    })()`);
    assert.equal(connectorOnlyReconnect.hasReconnectBox, true);
    assert.equal(connectorOnlyReconnect.hasModelsBtn, false);
    assert.equal(connectorOnlyReconnect.hasConnectorsBtn, true);

    // 7. Restore with ACTIVE_AGENT_RUN in zh-Hans -> localized Chinese error, never raw English data.error
    const zhRestoreError = await cdp.eval<string>(`(async () => {
      await window.__setLocale('zh-Hans');
      window.__testState.restoreResponse = {
        status: 409,
        body: {
          ok: false,
          errorCode: 'ACTIVE_AGENT_RUN',
          error: 'RAW_ENGLISH_SHOULD_NEVER_RENDER',
        },
      };
      document.querySelector('[data-action="restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-action="confirm-restore-workspace-backup"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      document.querySelector('[data-action="confirm-restore-workspace-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-testid="backup-restore-error"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      return document.querySelector('[data-testid="backup-restore-error"]')?.textContent ?? '';
    })()`);
    assert.match(zhRestoreError, /停止正在运行的智能体任务/);
    assert.ok(!zhRestoreError.includes('RAW_ENGLISH_SHOULD_NEVER_RENDER'));
    assert.ok(!zhRestoreError.includes('ACTIVE_AGENT_RUN'));

    // 8. Inspect error with SUPPORT_BUNDLE_NOT_BACKUP in zh-Hans -> localized copy, never raw data.error
    const zhInspectError = await cdp.eval<string>(`(async () => {
      window.__testState.inspectResponse = {
        status: 400,
        body: {
          ok: false,
          errorCode: 'SUPPORT_BUNDLE_NOT_BACKUP',
          error: 'RAW_SUPPORT_BUNDLE_ERROR',
        },
      };
      window.__nextMockFile = new File([new Uint8Array([1, 2, 3])], 'support.zip', { type: 'application/zip' });
      document.querySelector('[data-action="choose-other-backup"]').click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('[data-testid="backup-inspect-error"]')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      return document.querySelector('[data-testid="backup-inspect-error"]')?.textContent ?? '';
    })()`);
    assert.match(zhInspectError, /诊断支持包/);
    assert.ok(!zhInspectError.includes('RAW_SUPPORT_BUNDLE_ERROR'));
    assert.ok(!zhInspectError.includes('SUPPORT_BUNDLE_NOT_BACKUP'));
  } finally {
    cdp.close();
    chrome.cleanup();
    await vite.close();
  }
});
