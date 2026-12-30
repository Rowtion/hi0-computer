import assert from 'node:assert/strict';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isSettingsRouteId, SETTINGS_ROUTES } from '@hi0/protocol';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

const stubLoaderSource = `
export async function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  if (url.endsWith('.svg') || url.includes('?raw')) {
    return { format: 'module', shortCircuit: true, source: 'export default "";' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(stubLoaderSource)}`);

test('parseConnectorsSummary normalizes connected service counts and pending approvals safely', async () => {
  const { parseConnectorsSummary } = await import('../src/settings/ConnectorsSummaryRow');

  assert.equal(parseConnectorsSummary(null), null);
  assert.equal(parseConnectorsSummary(undefined), null);
  assert.equal(parseConnectorsSummary({ ok: false }), null);
  assert.equal(parseConnectorsSummary('invalid'), null);

  assert.deepEqual(
    parseConnectorsSummary({
      ok: true,
      github: { connected: false },
      slack: { connected: false },
      telegram: { connected: false },
      pendingApprovalsCount: 0,
    }),
    { connectedCount: 0, pendingApprovalsCount: 0 },
  );

  assert.deepEqual(
    parseConnectorsSummary({
      ok: true,
      github: { connected: true },
      slack: { connected: true },
      telegram: { connected: false },
      pendingApprovalsCount: 1,
    }),
    { connectedCount: 2, pendingApprovalsCount: 1 },
  );

  assert.deepEqual(
    parseConnectorsSummary({
      ok: true,
      github: { connected: true },
      slack: { connected: true },
      telegram: { connected: true },
      pendingApprovalsCount: -3,
    }),
    { connectedCount: 3, pendingApprovalsCount: 0 },
  );

  assert.deepEqual(
    parseConnectorsSummary({
      ok: true,
      github: { connected: true },
      pendingApprovalsCount: Number.NaN,
    }),
    { connectedCount: 1, pendingApprovalsCount: 0 },
  );
});

test('SettingsModal renders Connectors drill-down row in Preferences & Connections and resolves connectors detail route', async () => {
  assert.ok(SETTINGS_ROUTES.includes('connectors'));
  assert.equal(isSettingsRouteId('connectors'), true);

  const { SettingsModal } = await import('../src/settings/SettingsModal');
  const { I18nProvider, loadI18nNamespace, setLocale } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');

  await loadI18nNamespace('settings', 'en');
  await loadI18nNamespace('settings', 'zh-Hans');
  await setLocale('en', { persist: false });

  const renderAtRoute = (route?: 'general' | 'connectors') =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(SettingsModal, {
            open: true,
            onOpenChange: () => undefined,
            requestedRoute: route ? { route, seq: 1 } : null,
            theme: 'light',
            onThemeChange: () => undefined,
            customWallpaperUrl: null,
            uploadingWallpaper: false,
            onUploadWallpaper: () => undefined,
            onRemoveCustomWallpaper: () => undefined,
            resetting: false,
            onResetVm: () => undefined,
          }),
        ),
      ),
    );

  // 1. Settings home shows Connectors drill-down row inside Preferences & Connections
  const generalHtml = renderAtRoute('general');
  assert.match(generalHtml, /data-route-link="connectors"/);
  assert.match(generalHtml, /hi0-macset__row hi0-macset__row--drill/);
  assert.match(generalHtml, /Connectors/);
  assert.match(generalHtml, /GitHub, Slack, Telegram, and safety confirmations/);

  // Verify ordering: External AI App Access precedes Connectors, which precedes System
  const externalAgentIdx = generalHtml.indexOf('data-setting="external-agent-access"');
  const connectorsRowIdx = generalHtml.indexOf('data-route-link="connectors"');
  const systemSectionIdx = generalHtml.indexOf('>System<');
  assert.ok(externalAgentIdx > 0, 'External AI App Access row should be present');
  assert.ok(connectorsRowIdx > externalAgentIdx, 'Connectors row should follow External AI App Access');
  assert.ok(systemSectionIdx > connectorsRowIdx, 'Connectors row should appear before System section');

  // 2. Connectors detail route renders Connectors header title and Back button to Settings
  const connectorsHtml = renderAtRoute('connectors');
  assert.match(connectorsHtml, /hi0-macset__back-crumb/);
  assert.match(connectorsHtml, />Settings</);
  assert.match(connectorsHtml, />Connectors</);

  // 3. Simplified Chinese localization renders localized Connectors title and subtitle
  await setLocale('zh-Hans', { persist: false });
  const zhHtml = renderAtRoute('general');
  assert.match(zhHtml, /data-route-link="connectors"/);
  assert.match(zhHtml, /连接器/);
  assert.match(zhHtml, /GitHub、Slack、Telegram 与安全确认/);

  await setLocale('en', { persist: false });
});

test('SettingsModal Connectors row displays live status, navigates to Connectors, returns to Settings, and stays clickable on API errors in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { I18nProvider, loadI18nNamespace } from '/src/i18n/index.tsx';
import { SettingsModal } from '/src/settings/SettingsModal.tsx';

window.__connectorsMode = 'active_pending';

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const jsonRes = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  if (url.includes('/api/connectors/status')) {
    if (window.__connectorsMode === 'error') {
      return jsonRes({ ok: false, error: 'Internal Server Error' }, 500);
    }
    if (window.__connectorsMode === 'none') {
      return jsonRes({
        ok: true,
        github: { id: 'github', connected: false, actorType: 'agent', identityLabel: null, appId: null, appSlug: null, htmlUrl: null, gitAuthor: null, installationId: null, allowedRepos: [], etagPollerEnabled: false, autoTriageMentions: false, lastEtag: null, lastVerifiedAt: null, updatedAt: null },
        slack: { id: 'slack', connected: false, actorType: 'agent', identityLabel: null, botUserId: null, teamName: null, socketConnected: false, allowedChannels: [], lastVerifiedAt: null, updatedAt: null },
        telegram: { id: 'telegram', connected: false, actorType: 'agent', identityLabel: null, botUsername: null, botId: null, allowedChatIds: [], pollingActive: false, lastUpdateOffset: 0, pairingCodeExpiresAt: null, lastVerifiedAt: null, updatedAt: null },
        policy: { requireApprovalForMergePr: true, requireApprovalForPushBranch: true, requireApprovalForUninvitedChannel: true, requireApprovalForAllWrites: false },
        pendingApprovalsCount: 0,
        approvals: [],
      });
    }
    return jsonRes({
      ok: true,
      github: { id: 'github', connected: true, actorType: 'agent', identityLabel: 'hi0-bot', appId: 123, appSlug: 'hi0-bot', htmlUrl: 'https://github.com/apps/hi0-bot', gitAuthor: null, installationId: 456, allowedRepos: ['Rowtion/hi0-computer'], etagPollerEnabled: true, autoTriageMentions: false, lastEtag: null, lastVerifiedAt: Date.now(), updatedAt: Date.now() },
      slack: { id: 'slack', connected: true, actorType: 'agent', identityLabel: '@Hi0', botUserId: 'U123', teamName: 'Acme', socketConnected: true, allowedChannels: ['eng-alerts'], lastVerifiedAt: Date.now(), updatedAt: Date.now() },
      telegram: { id: 'telegram', connected: false, actorType: 'agent', identityLabel: null, botUsername: null, botId: null, allowedChatIds: [], pollingActive: false, lastUpdateOffset: 0, pairingCodeExpiresAt: null, lastVerifiedAt: null, updatedAt: null },
      policy: { requireApprovalForMergePr: true, requireApprovalForPushBranch: true, requireApprovalForUninvitedChannel: true, requireApprovalForAllWrites: false },
      pendingApprovalsCount: 1,
      approvals: [],
    });
  }
  if (url.includes('/api/system/external-agent-access')) {
    return jsonRes({ ok: true, enabled: true, endpoint: 'http://127.0.0.1:1108/mcp' });
  }
  if (url.includes('/api/users')) {
    return jsonRes({ ok: true, users: [] });
  }
  if (url.includes('/api/agent/config') || url.includes('/api/agent/providers')) {
    return jsonRes({ ok: true, activeProvider: 'anthropic', activeModel: 'claude-sonnet-4-5', providers: [] });
  }
  if (url.includes('/api/system/bootstrap')) {
    return jsonRes({ ok: true, bootstrap: { phase: 'ready', ready: true, stagedUpdateReady: false } });
  }
  if (url.includes('/api/system/update-check')) {
    return jsonRes({ ok: true, updateAvailable: false, currentVersion: '0.4.0' });
  }
  if (url.startsWith('/api/')) {
    return jsonRes({ ok: true });
  }
  return origFetch(input, init);
};

async function mount() {
  await loadI18nNamespace('settings', 'en');
  createRoot(document.getElementById('root')).render(
    React.createElement(
      LazyMotion,
      { features: domAnimation },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(SettingsModal, {
            open: true,
            onOpenChange: () => undefined,
            theme: 'light',
            themePreference: 'system',
            onThemeChange: () => undefined,
            onThemePreferenceChange: () => undefined,
            customWallpaperUrl: null,
            uploadingWallpaper: false,
            onUploadWallpaper: () => undefined,
            onRemoveCustomWallpaper: () => undefined,
            resetting: false,
            onResetVm: () => undefined,
            workspaceDir: '/Users/demo/Hi0',
            egressMode: 'all',
          }),
        ),
      ),
    ),
  );
}
void mount();
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-connectors-row-',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    plugins: [
      {
        name: 'connectors-row-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__connectors_row_test__.html') {
              const rawHtml =
                '<!doctype html><html lang="en" data-theme="light"><body><div id="root"></div><script type="module" src="/__connectors_row_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__connectors_row_test__.tsx') return '/__connectors_row_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__connectors_row_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  const chrome = await launchHeadlessChromium({
    chromePath: chromeBin,
    url: `${vite.baseUrl}/__connectors_row_test__.html`,
    windowSize: '1024,800',
  });

  try {
    const ws = new WebSocket(chrome.pageWebSocketUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res());
      ws.addEventListener('error', (err) => rej(new Error(String(err))));
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      }
    });

    const send = <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
      new Promise<T>((resolvePromise, rejectPromise) => {
        const id = nextId++;
        pending.set(id, {
          resolve: (v) => resolvePromise(v as T),
          reject: rejectPromise,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async <T = unknown>(expression: string): Promise<T> => {
      const res = await send<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            'Runtime.evaluate exception',
        );
      }
      return res.result?.value as T;
    };

    const waitFor = async (fnExpr: string, timeoutMs = 12_000): Promise<void> => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evalJs<boolean>(fnExpr)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for: ${fnExpr}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');

    // 1. Live status with 2 connected services and 1 pending confirmation
    await waitFor(`Boolean(
      document.querySelector('[data-route-link="connectors"]') &&
      document.querySelector('[data-testid="connectors-pending-badge"]')?.textContent?.includes('1 Pending') &&
      document.querySelector('[data-testid="connectors-status-summary"]')?.textContent?.includes('2 Connected')
    )`);

    // 2. Clicking the row opens ConnectorsSettingsSection with Connectors header and Settings back button
    await evalJs(`document.querySelector('[data-route-link="connectors"]')?.click()`);
    await waitFor(`Boolean(
      document.querySelector('.hi0-syswin__title')?.textContent?.trim() === 'Connectors' &&
      document.querySelector('.hi0-macset__back-crumb')?.textContent?.includes('Settings') &&
      (document.body.textContent || '').includes('Safety Confirmations')
    )`);

    // 3. Back returns to Settings home; when 0 connected, shows Not Connected and hides warning badge
    await evalJs(`window.__connectorsMode = 'none'; document.querySelector('.hi0-macset__back-crumb')?.click();`);
    await waitFor(`Boolean(
      document.querySelector('.hi0-syswin__title')?.textContent?.trim() === 'Settings' &&
      !document.querySelector('[data-testid="connectors-pending-badge"]') &&
      document.querySelector('[data-testid="connectors-status-summary"]')?.textContent?.trim() === 'Not Connected'
    )`);

    // 4. When /api/connectors/status fails, live count & badge are hidden, and keyboard Enter still opens Connectors
    await evalJs(`document.querySelector('[data-route-link="connectors"]')?.click()`);
    await waitFor(`document.querySelector('.hi0-syswin__title')?.textContent?.trim() === 'Connectors'`);
    await evalJs(`window.__connectorsMode = 'error'; document.querySelector('.hi0-macset__back-crumb')?.click();`);
    await waitFor(`document.querySelector('.hi0-syswin__title')?.textContent?.trim() === 'Settings'`);
    await waitFor(`Boolean(
      document.querySelector('[data-route-link="connectors"]') &&
      !document.querySelector('[data-testid="connectors-pending-badge"]') &&
      !document.querySelector('[data-testid="connectors-status-summary"]')
    )`);

    await evalJs(`document.querySelector('[data-route-link="connectors"]')?.focus()`);
    await send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'char',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
      unmodifiedText: '\r',
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await waitFor(`document.querySelector('.hi0-syswin__title')?.textContent?.trim() === 'Connectors'`);

    ws.close();
  } finally {
    chrome.cleanup();
    await vite.close();
  }
});
