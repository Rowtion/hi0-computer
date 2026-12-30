import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import WebSocket from 'ws';
import type { ToolResponse } from '@hi0/protocol';
import {
  MacAppUpdater,
} from '../src/app-updater.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { validateHostBrowserCdpCommand } from '../src/host-browser-manager.js';
import {
  type HostBrowserLike,
  normalizeHostBrowserUserUrl,
} from '../src/host-browser-routes.js';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { OBSERVE_EXPRESSION } from '../src/runtime/cdp-dom-engine.js';
import { executeWorkspaceFilesTool } from '../src/runtime/workspace-files-engine.js';
import { createHubServer } from '../src/server.js';
import {
  resolveSafeSpacePath,
  safeCopyNoFollow,
  safeCopyNoFollowAsync,
  safeMkdirNoFollow,
  safeMkdirNoFollowAsync,
  safeOpenRegularFileNoFollowAsync,
  safeReadFileNoFollow,
  safeReadFileNoFollowAsync,
  safeWriteFileNoFollow,
  safeWriteFileNoFollowAsync,
} from '../src/space-config.js';
import {
  DEFAULT_UPDATE_PUBLIC_KEYS,
  hasConfiguredUpdatePublicKeys,
  checkForHi0Update,
  clearUpdateCheckCache,
} from '../src/update-checker.js';
import { generateUpdateSigningKeyPair, signReleaseManifest } from '../src/update-signature.js';
import { OsUserManager } from '../src/users.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import {
  LEGACY_SPACE_PREVIEW_ROUTE_PREFIX,
  SPACE_PREVIEW_NEW_TAB_PATH,
  SPACE_PREVIEW_ROUTE_PREFIX,
  renderBrowserNewTabHtml,
} from '../src/workspace-preview.js';
import {
  WSL2_KERNEL_UPDATE_MSI_ALLOWED_SHA256,
  buildWslInstallPowerShellScript,
} from '../src/wsl-vm-driver.js';

function rawHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  nextJson: (predicate?: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue: Record<string, unknown>[] = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      for (let i = 0; i < waiters.length; i += 1) {
        const w = waiters[i]!;
        if (!w.predicate || w.predicate(parsed)) {
          waiters.splice(i, 1);
          w.resolve(parsed);
          return;
        }
      }
      queue.push(parsed);
    });

    ws.once('open', () => {
      resolve({
        ws,
        nextJson: (predicate, timeoutMs = 4000) => {
          for (let i = 0; i < queue.length; i += 1) {
            const msg = queue[i]!;
            if (!predicate || predicate(msg)) {
              queue.splice(i, 1);
              return Promise.resolve(msg);
            }
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
            waiters.push({
              predicate,
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
        close: () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      });
    });
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`WS_HTTP_${res.statusCode}`));
    });
  });
}

function makeStubHostBrowser() {
  const colorSchemes: Array<'light' | 'dark'> = [];
  const tabs: Array<{ id: string; url: string; title: string; active: boolean }> = [
    { id: 'tab-1', url: 'https://example.com', title: 'Example', active: true },
  ];
  const browser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running: true,
      tabCount: tabs.length,
      activeTabId: tabs[0]?.id ?? null,
      viewport: { width: 1280, height: 800, dpr: 2 },
      binary: { name: 'Chrome', kind: 'chrome', path: '/mock/chromium' },
      pid: 1234,
      debugPort: 9222,
    }),
    ensureStarted: async () => {},
    stop: async () => {},
    setDownloadsDir: async () => {},
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp',
      tabs: tabs.map((t) => ({
        id: t.id,
        appId: 'chrome',
        targetId: t.id,
        url: t.url,
        title: t.title,
        canGoBack: false,
        canGoForward: false,
      })),
      activeTabId: tabs[0]?.id ?? null,
    }),
    newTab: async (url) => {
      const id = `tab-${tabs.length + 1}`;
      tabs.forEach((t) => {
        t.active = false;
      });
      const item = { id, url: url ?? 'about:blank', title: 'New Tab', active: true };
      tabs.push(item);
      const result = {
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: id,
        url: item.url,
        tabs: tabs.map((t) => ({
          id: t.id,
          appId: 'chrome',
          targetId: t.id,
          url: t.url,
          title: t.title,
          canGoBack: false,
          canGoForward: false,
        })),
      };
      return result;
    },
    navigate: async (targetId, url) => {
      const active = tabs.find((t) => t.id === targetId) ?? tabs.find((t) => t.active) ?? tabs[0]!;
      active.url = url;
      return { ok: true, backend: 'host-cdp', tabId: active.id, url };
    },
    activateTab: async (tabId) => {
      const target = tabs.find((t) => t.id === tabId);
      if (!target) return { ok: false, backend: 'host-cdp', activeTabId: tabs[0]?.id ?? null, tabs: [], error: 'Tab not found' };
      tabs.forEach((t) => {
        t.active = t.id === tabId;
      });
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId: target.id,
        tabs: tabs.map((t) => ({
          id: t.id,
          appId: 'chrome',
          targetId: t.id,
          url: t.url,
          title: t.title,
          canGoBack: false,
          canGoForward: false,
        })),
      };
    },
    closeTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: tabs[0]?.id ?? null, tabs: [] }),
    history: async (_targetId, action) => ({ ok: true, backend: 'host-cdp', action }),
    resizeViewport: async () => ({ width: 1280, height: 800, dpr: 2 }),
    closeAll: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    setColorScheme: async (theme) => {
      colorSchemes.push(theme);
    },
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async <T = unknown>() => ({ ok: true, targetId: null, result: {} as T }),
    cdpBatch: async () => ({ ok: true, targetId: null, results: [] }),
    captureScreenshot: async () => ({
      ok: true,
      targetId: tabs[0]?.id ?? null,
      format: 'png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      width: 1280,
      height: 800,
    }),
    subscribeFrames: () => () => {},
    subscribeState: () => () => {},
  };
  return { browser, colorSchemes, tabs };
}

test('P0-1 + D1: Dedicated preview origin is isolated from Hub, scopes tokens to subtree, serves bilingual Cloud/Abyss /new-tab, and rejects cross-origin', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-preview-'));
  const workspaceDir = join(tmpDir, 'workspace');
  mkdirSync(join(workspaceDir, 'app'), { recursive: true });
  mkdirSync(join(workspaceDir, 'other'), { recursive: true });
  writeFileSync(join(workspaceDir, 'app', 'index.html'), '<h1>App</h1><script src="app.js"></script>');
  writeFileSync(join(workspaceDir, 'app', 'app.js'), 'console.log("ok")');
  writeFileSync(join(workspaceDir, 'other', 'secret.html'), '<h1>SIBLING_SECRET</h1>');
  writeFileSync(join(workspaceDir, 'root.html'), '<h1>RootOnly</h1>');

  const hb = makeStubHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmpDir,
    workspaceDir,
    hostBrowser: hb.browser,
  });

  try {
    assert.ok(hub.previewPort > 0);
    assert.notEqual(hub.previewPort, hub.port);
    assert.equal(hub.previewOrigin, `http://127.0.0.1:${hub.previewPort}`);

    // Legacy /api/space-preview/* on Hub port is permanently 410 Gone
    const legacyRes = await fetch(`${hub.url}${LEGACY_SPACE_PREVIEW_ROUTE_PREFIX}deadbeef/app/index.html`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(legacyRes.status, 410);

    // Open app/index.html via /api/browser/tabs/new -> URL must be on previewOrigin
    const openApp = await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({ url: '/workspace/app/index.html' }),
    });
    assert.equal(openApp.status, 200);
    const openAppJson = (await openApp.json()) as { ok: boolean; url: string };
    assert.equal(openAppJson.ok, true);
    const appUrl = new URL(openAppJson.url);
    assert.equal(appUrl.origin, hub.previewOrigin);
    assert.ok(appUrl.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX));
    const appToken = appUrl.pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;

    // Same subtree asset succeeds
    const assetRes = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${appToken}/app/app.js`);
    assert.equal(assetRes.status, 200);
    assert.equal(await assetRes.text(), 'console.log("ok")');

    // Sibling directory is rejected with 403 even with valid token
    const siblingRes = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${appToken}/other/secret.html`);
    assert.equal(siblingRes.status, 403);
    assert.equal((await siblingRes.text()).includes('SIBLING_SECRET'), false);

    // Space-root HTML token is scoped to that exact file only (cannot read app/index.html)
    const openRoot = await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({ url: '/workspace/root.html' }),
    });
    const rootUrl = new URL(((await openRoot.json()) as { url: string }).url);
    const rootToken = rootUrl.pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;
    const rootSelf = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${rootToken}/root.html`);
    assert.equal(rootSelf.status, 200);
    const rootEscape = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${rootToken}/app/index.html`);
    assert.equal(rootEscape.status, 403);

    // Cross-origin request on preview server is blocked (403) while same-origin passes
    const badOrigin = await rawHttp({
      port: hub.previewPort,
      path: appUrl.pathname,
      headers: { Host: `127.0.0.1:${hub.previewPort}`, Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);
    const sameOrigin = await rawHttp({
      port: hub.previewPort,
      path: appUrl.pathname,
      headers: { Host: `127.0.0.1:${hub.previewPort}`, Origin: hub.previewOrigin },
    });
    assert.equal(sameOrigin.status, 200);

    // Bilingual Cloud/Abyss /new-tab served on previewOrigin
    const zhDark = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_NEW_TAB_PATH}?theme=dark&locale=zh-Hans`);
    assert.equal(zhDark.status, 200);
    const zhHtml = await zhDark.text();
    assert.ok(zhHtml.includes('lang="zh-Hans"'));
    assert.ok(zhHtml.includes('data-theme="dark"'));
    assert.ok(zhHtml.includes('#05070a'));
    assert.ok(zhHtml.includes('新标签页'));

    const enLight = renderBrowserNewTabHtml({ theme: 'light', locale: 'en' });
    assert.ok(enLight.includes('lang="en"'));
    assert.ok(enLight.includes('data-theme="light"'));
    assert.ok(enLight.includes('#f9f9fa'));
    assert.ok(enLight.includes('New Tab'));
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-1 + D2: Hub Session Auth gates privileged HTTP/WS routes, supports one-time /?sessionToken cookie handoff & POST /api/auth/session, and restricts readonly viewerTokens', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-auth-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    usersStorePath: join(tmpDir, 'users.json'),
    baseDataDir: tmpDir,
    hostBrowser: null,
  });

  try {
    // Public status & health expose discovery metadata without secrets
    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusJson.authRequired, true);
    assert.equal(statusJson.previewOrigin, hub.previewOrigin);
    assert.ok(String(statusJson.browserNewTabUrl).startsWith(`${hub.previewOrigin}/new-tab`));
    assert.equal('sessionToken' in statusJson, false);

    // Privileged endpoints reject unauthenticated requests with 401
    for (const path of [
      '/api/users',
      '/api/system/preferences',
      '/api/space/linked-folders',
      '/api/mcp/clients',
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${path}, got ${r.status}`);
    }

    // Deleted credential-proxy route returns 404 even when authenticated
    const retiredCreds = await fetch(`${hub.url}/api/credentials`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(retiredCreds.status, 404);

    // Unauthenticated /ws/control rejected with 401
    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${hub.port}/ws/control`, { Origin: hub.url }),
      /WS_HTTP_401/,
    );

    // Invalid ?sessionToken handoff returns 403
    const badHandoff = await rawHttp({
      port: hub.port,
      path: '/?sessionToken=invalid-token-value',
      headers: { Host: `127.0.0.1:${hub.port}` },
    });
    assert.equal(badHandoff.status, 403);

    // Valid ?sessionToken sets HttpOnly; SameSite=Strict cookie and 302 redirects to /
    const goodHandoff = await rawHttp({
      port: hub.port,
      path: `/?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      headers: { Host: `127.0.0.1:${hub.port}` },
    });
    assert.equal(goodHandoff.status, 302);
    assert.equal(goodHandoff.headers.location, '/');
    const setCookie = Array.isArray(goodHandoff.headers['set-cookie'])
      ? goodHandoff.headers['set-cookie'].join('; ')
      : String(goodHandoff.headers['set-cookie'] ?? '');
    assert.match(setCookie, /hi0_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(';')[0]!;

    // Cookie unlocks privileged API
    const viaCookie = await fetch(`${hub.url}/api/users`, { headers: { Cookie: cookiePair } });
    assert.equal(viaCookie.status, 200);

    // POST /api/auth/session also exchanges token for cookie
    const postAuth = await rawHttp({
      port: hub.port,
      method: 'POST',
      path: '/api/auth/session',
      headers: {
        Host: `127.0.0.1:${hub.port}`,
        'Content-Type': 'application/json',
        Origin: hub.url,
      },
      body: JSON.stringify({ token: hub.sessionToken }),
    });
    assert.equal(postAuth.status, 200);
    assert.match(String(postAuth.headers['set-cookie'] ?? ''), /hi0_session=/);

    // Readonly MCP viewerToken (obtained via MCP initialize + hi0_execute canvas open) cannot mutate system routes or send /ws/control takeover
    const roUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Session-Token': hub.sessionToken },
      body: JSON.stringify({ id: 'ro-v03', displayName: 'RO Viewer', trustLevel: 'readonly' }),
    });
    assert.equal(roUserRes.status, 200);
    const roUserJson = (await roUserRes.json()) as { token: string };
    const roInit = await fetch(`${hub.url}/mcp?user=ro-v03`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roUserJson.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
        },
      }),
    });
    const roSid = roInit.headers.get('mcp-session-id')!;
    const roGrantRes = await fetch(`${hub.url}/mcp?user=ro-v03`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUserJson.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const roGrantBody = (await roGrantRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string; canControl?: boolean } } };
    };
    const roViewer = roGrantBody.result._meta?.['hi0/viewer']!;
    assert.equal(roViewer.canControl, false);

    const roMutation = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'X-Hi0-Viewer-Token': roViewer.token },
    });
    assert.equal(roMutation.status, 403);

    const roWs = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${encodeURIComponent(roViewer.token)}`,
      { Origin: hub.url },
    );
    try {
      const errP = roWs.nextJson((m) => m.type === 'error');
      roWs.ws.send(JSON.stringify({ type: 'takeover' }));
      const err = await errP;
      assert.match(String(err.message ?? err.error ?? ''), /read-only|permission|denied/i);
    } finally {
      roWs.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D4=A & D5=B: Apple & Docker drivers omit SYS_ADMIN and /dev/fuse; vm-driver uses guiuser + setpriv (-net_admin,-net_raw,-sys_admin) and delegates webapp/local-service uninstall to launcher', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-driver-'));
  const launcherRequests: Array<{ method: string; url: string }> = [];
  const fakeLauncher = createHttpServer((req, res) => {
    launcherRequests.push({ method: req.method ?? '', url: req.url ?? '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uninstalled: 'marimo' }));
  });
  await new Promise<void>((r) => fakeLauncher.listen(0, '127.0.0.1', () => r()));
  const fakeLauncherPort = (fakeLauncher.address() as AddressInfo).port;
  const cliCalls: string[][] = [];
  try {
    const driver = new DockerVmDriver({
      vmName: 'hi0-test-vm',
      workspaceDir: join(tmpDir, 'ws'),
      baseDataDir: tmpDir,
      displayPort: 48080,
      launcherPort: fakeLauncherPort,
      execCli: async (args) => {
        cliCalls.push(args);
        return '';
      },
    });
    const args = driver.buildContainerRunArgs();
    assert.equal(args.includes('SYS_ADMIN'), false);
    assert.equal(args.includes('/dev/fuse'), false);
    assert.equal(args.includes('--device'), false);
    assert.equal(args.includes('NET_ADMIN'), true);

    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: tmpDir,
      workspaceDir: join(tmpDir, 'ws'),
    });
    const appleArgs = appleDriver.buildContainerRunArgs();
    assert.equal(appleArgs.some((a) => a.includes('SYS_ADMIN')), false);

    // Unprivileged local-service (`marimo`) delegates uninstall to guest launcher DELETE /apps/uninstall
    const marimoRes = await driver.uninstallApp('marimo');
    assert.equal(marimoRes.ok, true);
    assert.equal(
      launcherRequests.some((r) => r.method === 'DELETE' && r.url === '/apps/uninstall?id=marimo'),
      true,
    );
    assert.equal(cliCalls.length, 0);

    // Verify vm-driver.ts has no legacy shelluser reference, uses 0o755 dirs, and delegates Plan A setpriv cap-locking
    const vmDriverSrc = readFileSync(fileURLToPath(new URL('../src/vm-driver.ts', import.meta.url)), 'utf8');
    const { GUEST_SETPRIV_ARGS } = await import('../src/vm-exec-security.js');
    assert.equal(vmDriverSrc.includes('0o777'), false);
    assert.equal(vmDriverSrc.includes('shelluser'), false);
    assert.match(vmDriverSrc, /user:\s*'root'/);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-install-app'), false);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-uninstall-app'), false);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-capability'), false);
    assert.equal(GUEST_SETPRIV_ARGS[0], 'setpriv');
    assert.ok(GUEST_SETPRIV_ARGS.includes('--bounding-set=-net_admin,-net_raw,-sys_admin'));
    assert.ok(GUEST_SETPRIV_ARGS.includes('--inh-caps=-net_admin,-net_raw,-sys_admin'));
    assert.equal(GUEST_SETPRIV_ARGS.includes('--no-new-privs'), false);
  } finally {
    fakeLauncher.closeAllConnections?.();
    await new Promise<void>((r) => fakeLauncher.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-2 + P1-3 + D6: HostMcpRegistry provisions per-client Bearer tokens, rejects admin in resolveOrCreate, normalizes grok-build alias to Cursor, and blocks evil WS Origin + retired /ws/mcp-viewer', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-mcp-'));
  try {
    const users = new OsUserManager({ storePath: join(tmpDir, 'users.json') });
    // grok-build alias maps to cursor with canonical Cursor display name
    const grok = users.resolveOrCreate('grok-build');
    assert.equal(grok.id, 'cursor');
    assert.equal(grok.displayName, 'Cursor');

    // resolveOrCreate('admin') rejected
    assert.throws(() => users.resolveOrCreate('admin'), /admin|reserved|forbidden/i);

    // HostMcpRegistry embeds per-client Bearer token into config
    const fakeHome = join(tmpDir, 'home');
    mkdirSync(fakeHome, { recursive: true });
    const registry = new HostMcpRegistry({
      homeDir: fakeHome,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
    });
    const issuedToken = 'hi0_u_test_bearer_token_1234567890abcdef';
    const installRes = registry.install('cursor', { token: issuedToken });
    assert.equal(installRes.ok, true);
    const written = readFileSync(installRes.client.configPath, 'utf8');
    assert.ok(written.includes(`Bearer ${issuedToken}`));

    // Tokenless /mcp returns 401; /ws/control rejects evil Origin; retired /ws/mcp-viewer returns 404
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      usersStorePath: join(tmpDir, 'hub-users.json'),
      baseDataDir: tmpDir,
      hostBrowser: null,
    });
    try {
      const noTok = await fetch(`${hub.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(noTok.status, 401);

      const uRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hi0-Session-Token': hub.sessionToken },
        body: JSON.stringify({ id: 'v03-mcp-u1', displayName: 'U1' }),
      });
      const uJson = (await uRes.json()) as { token: string };
      const initR = await fetch(`${hub.url}/mcp?user=v03-mcp-u1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${uJson.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            clientInfo: { name: 'antigravity' },
            capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
          },
        }),
      });
      const sid = initR.headers.get('mcp-session-id')!;
      const grantR = await fetch(`${hub.url}/mcp?user=v03-mcp-u1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${uJson.token}`,
          'Mcp-Session-Id': sid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'hi0_execute', arguments: {} },
        }),
      });
      const grantBody = (await grantR.json()) as {
        result: { _meta?: { 'hi0/viewer'?: { token: string } } };
      };
      const viewerTok = grantBody.result._meta?.['hi0/viewer']?.token!;
      assert.ok(viewerTok);
      await assert.rejects(
        () =>
          connectWs(`ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${viewerTok}`, {
            Origin: 'https://evil.example',
          }),
        /WS_HTTP_403/,
      );
      await assert.rejects(
        () =>
          connectWs(`ws://127.0.0.1:${hub.port}/ws/mcp-viewer?token=${viewerTok}`, {
            Origin: hub.url,
          }),
        /WS_HTTP_401/,
      );
      await assert.rejects(
        () =>
          connectWs(`ws://127.0.0.1:${hub.port}/ws/mcp-viewer`, {
            Origin: hub.url,
            'X-Hi0-Session-Token': hub.sessionToken,
          }),
        /socket hang up|WS_HTTP_404/,
      );
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5: Update checker enforces pinned signature & blocks unsigned GitHub fallback; Windows Authenticode pins Subject/Thumbprint; WSL script pins MSI SHA-256 + Microsoft signer in SystemRoot\\Temp', async () => {
  const kp = generateUpdateSigningKeyPair();

  // 1. Unsigned manifest rejected when public key is pinned, AND unsigned GitHub API fallback is NOT used
  clearUpdateCheckCache();
  const unsignedManifest = {
    version: '0.4.0',
    platforms: {
      'darwin-arm64': {
        url: 'https://dl.hi0.dev/releases/v0.4.0/Hi0-0.4.0-arm64.dmg',
        sha256: 'a'.repeat(64),
      },
    },
  };
  const rejected = await checkForHi0Update({
    currentVersion: '0.3.0',
    platform: 'darwin',
    arch: 'arm64',
    publicKey: kp.publicKeyBase64,
    force: true,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('latest.json')) {
        return new Response(JSON.stringify(unsignedManifest), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v0.4.0',
            assets: [
              {
                name: 'Hi0-0.4.0-arm64.dmg',
                browser_download_url:
                  'https://github.com/Rowtion/hi0-computer/releases/download/v0.4.0/Hi0-0.4.0-arm64.dmg',
              },
            ],
          },
        ]),
        { status: 200 },
      );
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.updateAvailable, false);
  assert.notEqual(rejected.canSelfUpdate, true);
  assert.equal(rejected.sha256 ?? null, null);
  assert.notEqual(rejected.signatureVerified, true);

  // Valid Ed25519 signature passes
  clearUpdateCheckCache();
  const signedManifest = signReleaseManifest(unsignedManifest, kp.privateKeyPem);
  const verified = await checkForHi0Update({
    currentVersion: '0.3.0',
    platform: 'darwin',
    arch: 'arm64',
    publicKey: kp.publicKeyBase64,
    force: true,
    fetchImpl: async () => new Response(JSON.stringify(signedManifest), { status: 200 }),
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.signatureVerified, true);
  assert.equal(verified.downloadUrl, 'https://dl.hi0.dev/releases/v0.4.0/Hi0-0.4.0-arm64.dmg');

  // 1b. Even when unconfigured (no env key / empty pinned keys), forAutoApply strictly fails closed
  // on unsigned and forged manifests (and cannot be bypassed with requireSignature: false).
  const prevEnvKey = process.env.HI0_UPDATE_PUBLIC_KEY;
  delete process.env.HI0_UPDATE_PUBLIC_KEY;
  try {
    assert.ok(Array.isArray(DEFAULT_UPDATE_PUBLIC_KEYS));
    assert.equal(hasConfiguredUpdatePublicKeys(null), false);
    assert.equal(hasConfiguredUpdatePublicKeys(kp.publicKeyBase64), true);
    assert.equal(hasConfiguredUpdatePublicKeys(), DEFAULT_UPDATE_PUBLIC_KEYS.length > 0);
    clearUpdateCheckCache();
    const forgedManifest = {
      ...unsignedManifest,
      signatureAlg: 'ed25519',
      signature: 'forged-invalid-sig',
    };
    const unconfiguredUnsignedAutoApply = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(unsignedManifest), { status: 200 }),
    });
    assert.equal(unconfiguredUnsignedAutoApply.ok, false);
    assert.equal(unconfiguredUnsignedAutoApply.updateAvailable, false);
    assert.equal(unconfiguredUnsignedAutoApply.signatureVerified, false);
    assert.match(unconfiguredUnsignedAutoApply.error ?? '', /signature/i);

    const unconfiguredForgedAutoApply = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      forAutoApply: true,
      allowUnsignedFallback: false,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(forgedManifest), { status: 200 }),
    });
    assert.equal(unconfiguredForgedAutoApply.ok, false);
    assert.equal(unconfiguredForgedAutoApply.updateAvailable, false);
    assert.equal(unconfiguredForgedAutoApply.signatureVerified, false);
    assert.match(unconfiguredForgedAutoApply.error ?? '', /signature/i);

    const bypassAttemptAutoApply = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      forAutoApply: true,
      requireSignature: false,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(forgedManifest), { status: 200 }),
    });
    assert.equal(bypassAttemptAutoApply.ok, false);
    assert.equal(bypassAttemptAutoApply.updateAvailable, false);
    assert.equal(bypassAttemptAutoApply.signatureVerified, false);
    assert.match(bypassAttemptAutoApply.error ?? '', /signature/i);

    const unsignedWithKeyAutoApply = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: kp.publicKeyBase64,
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(unsignedManifest), { status: 200 }),
    });
    assert.equal(unsignedWithKeyAutoApply.ok, false);
    assert.equal(unsignedWithKeyAutoApply.updateAvailable, false);
    assert.equal(unsignedWithKeyAutoApply.signatureVerified, false);
    assert.match(unsignedWithKeyAutoApply.error ?? '', /signature/i);

    // Key rotation: array and comma-separated PEM public keys verify manifests signed by either key, reject unknown key
    const kpNext = generateUpdateSigningKeyPair();
    const kpRogue = generateUpdateSigningKeyPair();
    const signedByNext = signReleaseManifest(unsignedManifest, kpNext.privateKeyPem);
    const signedByRogue = signReleaseManifest(unsignedManifest, kpRogue.privateKeyPem);
    const rotatedKeys = [kp.publicKeyBase64, kpNext.publicKeyBase64] as const;

    const verifiedOldKey = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: rotatedKeys,
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(signedManifest), { status: 200 }),
    });
    assert.equal(verifiedOldKey.ok, true);
    assert.equal(verifiedOldKey.signatureVerified, true);

    const { createPublicKey: toPubKey } = await import('node:crypto');
    const pem1 = toPubKey(kp.privateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
    const pem2 = toPubKey(kpNext.privateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
    const verifiedCommaPem = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: `${pem1},${pem2}`,
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(signedByNext), { status: 200 }),
    });
    assert.equal(verifiedCommaPem.ok, true);
    assert.equal(verifiedCommaPem.signatureVerified, true);

    const verifiedNewKey = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: rotatedKeys,
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(signedByNext), { status: 200 }),
    });
    assert.equal(verifiedNewKey.ok, true);
    assert.equal(verifiedNewKey.signatureVerified, true);

    const rejectedRogueKey = await checkForHi0Update({
      currentVersion: '0.3.0',
      platform: 'darwin',
      arch: 'arm64',
      publicKey: rotatedKeys,
      forAutoApply: true,
      force: true,
      fetchImpl: async () => new Response(JSON.stringify(signedByRogue), { status: 200 }),
    });
    assert.equal(rejectedRogueKey.ok, false);
    assert.equal(rejectedRogueKey.signatureVerified, false);
  } finally {
    if (prevEnvKey !== undefined) {
      process.env.HI0_UPDATE_PUBLIC_KEY = prevEnvKey;
    } else {
      delete process.env.HI0_UPDATE_PUBLIC_KEY;
    }
  }

  // 2. Windows Authenticode rejects untrusted Subject / mismatched Thumbprint
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-updater-'));
  try {
    const installDir = join(tmpDir, 'install');
    mkdirSync(join(installDir, 'runtime'), { recursive: true });
    writeFileSync(join(installDir, 'Hi0.exe'), 'MZ-stub');
    writeFileSync(join(installDir, 'unins000.exe'), 'MZ-unins');
    const fakeExe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(1024, 0x90)]);
    const exeSha = createHash('sha256').update(fakeExe).digest('hex');

    const badSubjectUpdater = new MacAppUpdater({
      cacheDir: join(tmpDir, 'cache-bad-subject'),
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      verifyWindowsAuthenticode: true,
      expectedWindowsSignerSubject: /Rowtion/i,
      fetchFn: async () =>
        new Response(fakeExe, {
          status: 200,
          headers: { 'Content-Length': String(fakeExe.byteLength) },
        }),
      execFileFn: async () => ({
        stdout: 'VALID:DEADBEEF1234567890|CN=Evil Corp, O=Untrusted',
        stderr: '',
      }),
    });
    const badSubjSnap = await badSubjectUpdater.downloadAndStage({
      version: '0.4.0',
      url: 'https://dl.hi0.dev/releases/v0.4.0/Hi0-Setup-0.4.0.exe',
      sha256: exeSha,
      sizeBytes: fakeExe.byteLength,
    });
    assert.equal(badSubjSnap.phase, 'error');
    assert.match(badSubjSnap.error ?? '', /untrusted|Authenticode/i);

    const badThumbUpdater = new MacAppUpdater({
      cacheDir: join(tmpDir, 'cache-bad-thumb'),
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      verifyWindowsAuthenticode: true,
      expectedWindowsSignerThumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetchFn: async () =>
        new Response(fakeExe, {
          status: 200,
          headers: { 'Content-Length': String(fakeExe.byteLength) },
        }),
      execFileFn: async () => ({
        stdout: 'VALID:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB|CN=Hi0, O=Rowtion',
        stderr: '',
      }),
    });
    const badThumbSnap = await badThumbUpdater.downloadAndStage({
      version: '0.4.0',
      url: 'https://dl.hi0.dev/releases/v0.4.0/Hi0-Setup-0.4.0.exe',
      sha256: exeSha,
      sizeBytes: fakeExe.byteLength,
    });
    assert.equal(badThumbSnap.phase, 'error');
    assert.match(badThumbSnap.error ?? '', /thumbprint|Authenticode/i);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. WSL install script pins Win10 MSI SHA-256 + Microsoft Authenticode, stages pre-downloaded MSI in SystemRoot\Temp before hashing/executing, and elevated launcher stages in SystemRoot\Temp with SHA-256 verification
  const script = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Windows\\Temp\\hi0-wsl-res.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-kernel.msi',
    preDownloadedMsiPath: 'C:\\Users\\Alice\\AppData\\Local\\Hi0\\downloads\\wsl-2.7.14.0-x64.msi',
  });
  assert.ok(script.includes('SystemRoot'));
  assert.ok(script.includes('Get-AuthenticodeSignature'));
  assert.ok(script.includes('CN=Microsoft Corporation'));
  for (const hash of WSL2_KERNEL_UPDATE_MSI_ALLOWED_SHA256) {
    assert.ok(script.toLowerCase().includes(hash.toLowerCase()));
  }
  const preSectionMatch = script.match(
    /if\s*\(-not\s+\$kernelOk\s+-and\s+\$preDownloadedMsi\.Length\s+-gt\s+0[\s\S]*?(?=if\s*\(-not\s+\$kernelOk\)\s*\{\r?\n\s+foreach\s*\(\$url\s+in\s+\$modernMsiUrls\))/,
  );
  assert.ok(preSectionMatch, 'Expected pre-downloaded MSI section in WSL install script');
  const preSection = preSectionMatch[0];
  assert.match(preSection, /Copy-Item[^\r\n]*\$preDownloadedMsi[^\r\n]*\$msiPath\b/);
  assert.match(preSection, /Get-FileHash\s+-(?:Literal)?Path\s+\$msiPath\b/);
  assert.doesNotMatch(preSection, /Get-FileHash[^\r\n]*\$preDownloadedMsi\b/);
  assert.match(preSection, /Join-Path\s+\$env:SystemRoot\s+"System32\\msiexec\.exe"/);
  assert.match(preSection, /Start-Process[^\r\n]*\$msiExecBin[^\r\n]*\$msiPath\b/);
  assert.doesNotMatch(preSection, /Start-Process[^\r\n]*\$preDownloadedMsi\b/);
  assert.match(preSection, /finally\s*\{[\s\S]*Remove-Item[^\r\n]*\$msiPath\b/);
  assert.doesNotMatch(script, /Start-Process\s+-FilePath\s+"msiexec\.exe"/);
  const wslDriverSrc = readFileSync(fileURLToPath(new URL('../src/wsl-vm-driver.ts', import.meta.url)), 'utf8');
  assert.ok(wslDriverSrc.includes('%SystemRoot%\\Temp'));
});

test('P1-6 + P2s: retired demo routes return 404; wallpaper rejects spoofed HTML + serves nosniff/sandbox; favicon leaks zero DuckDuckGo traffic; CDP blocks dangerous methods; DOM redacts data-hi0-secret', async () => {
  // CDP external command blocklist
  for (const method of [
    'Target.createBrowserContext',
    'Target.setAutoAttach',
    'DOM.setFileInputFiles',
    'Page.setInterceptFileChooserDialog',
    'Target.exposeDevToolsProtocol',
    'Browser.getVersion',
    'Fetch.enable',
  ]) {
    const check = validateHostBrowserCdpCommand(method, {});
    assert.equal(check.ok, false, `Expected CDP method ${method} to be blocked`);
  }

  // cdp-dom-engine OBSERVE_EXPRESSION checks data-hi0-secret in textSample extraction
  assert.ok(OBSERVE_EXPRESSION.includes('data-hi0-secret'));

  // Zero hardcoded Chinese strings in system-routes.ts error paths
  const sysRoutesSrc = readFileSync(
    fileURLToPath(new URL('../src/routes/system-routes.ts', import.meta.url)),
    'utf8',
  );
  assert.equal(/[\u4e00-\u9fff]/.test(sysRoutesSrc), false);

  // uninstaller.ts uses exclusive 'wx' flag for temp script creation
  const uninstallerSrc = readFileSync(fileURLToPath(new URL('../src/uninstaller.ts', import.meta.url)), 'utf8');
  assert.match(uninstallerSrc, /flag:\s*'wx'/);

  // Live Hub: retired demo routes, wallpaper magic-byte check, nosniff + sandbox CSP, zero-leak favicon
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-p16-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    wallpaperDir: join(tmpDir, 'wp'),
    baseDataDir: tmpDir,
    hostBrowser: null,
  });
  try {
    const authHdr = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Deleted demo subsystem returns 404
    const demoState = await fetch(`${hub.url}/api/demo/state`, { headers: authHdr });
    assert.equal(demoState.status, 404);

    // Spoofed HTML declared as image/png -> 400
    const spoofedWp = await fetch(`${hub.url}/api/wallpaper`, {
      method: 'POST',
      headers: { ...authHdr, 'Content-Type': 'image/png' },
      body: '<html><script>alert(1)</script></html>',
    });
    assert.equal(spoofedWp.status, 400);

    // Valid PNG magic bytes -> 200, GET returns nosniff + sandbox CSP
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const okWp = await fetch(`${hub.url}/api/wallpaper`, {
      method: 'POST',
      headers: { ...authHdr, 'Content-Type': 'image/png' },
      body: validPng,
    });
    assert.equal(okWp.status, 200);
    const getWp = await fetch(`${hub.url}/api/wallpaper/current`, { headers: authHdr });
    assert.equal(getWp.status, 200);
    assert.equal(getWp.headers.get('x-content-type-options'), 'nosniff');
    assert.match(getWp.headers.get('content-security-policy') ?? '', /default-src 'none'.*sandbox/);

    // /api/browser/favicon ALWAYS returns 204 locally (never sends hostnames to icons.duckduckgo.com)
    for (const mode of ['all', 'none', 'allowlist'] as const) {
      await fetch(`${hub.url}/api/system/preferences`, {
        method: 'PUT',
        headers: { ...authHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          network: { mode, allowedDomains: mode === 'allowlist' ? ['allowed.example'] : [] },
        }),
      });
      const favRes = await fetch(`${hub.url}/api/browser/favicon?host=secret.corp.example`, {
        headers: authHdr,
      });
      assert.equal(favRes.status, 204);
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-7: Symlink O_NOFOLLOW + fstat confinement in space-config', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-symlink-'));
  const root = join(tmpDir, 'space');
  const outside = join(tmpDir, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_DATA');
  writeFileSync(join(root, 'good.txt'), 'INSIDE_DATA');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(outside, join(root, 'dirlink'));

  try {
    // resolveSafeSpacePath & safeRead/Write reject symlinks & dangling symlinks
    assert.throws(() => resolveSafeSpacePath(root, 'link.txt'), /symlink|escape|outside/i);
    assert.throws(() => resolveSafeSpacePath(root, 'dirlink/newfile.txt'), /symlink|escape|outside/i);
    assert.throws(() => safeReadFileNoFollow(join(root, 'link.txt')), /ELOOP|symlink|symbolic link/i);
    assert.throws(() => safeWriteFileNoFollow(join(root, 'link.txt'), Buffer.from('pwn')), /ELOOP|symlink|symbolic link/i);
    assert.equal(safeReadFileNoFollow(join(root, 'good.txt')).data.toString('utf8'), 'INSIDE_DATA');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-7b: safeMkdirNoFollow, safeWriteFileNoFollow, and executeWorkspaceFilesTool enforce boundary roots and reject symlinked ancestors (including concurrent symlink swaps)', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-boundary-'));
  const wsDir = join(tmpDir, 'ws');
  const outsideDir = join(tmpDir, 'outside');
  const linkedWritableDir = join(tmpDir, 'linked-rw');
  const linkedReadOnlyDir = join(tmpDir, 'linked-ro');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(join(outsideDir, 'existing_sub'), { recursive: true });
  mkdirSync(linkedWritableDir, { recursive: true });
  mkdirSync(linkedReadOnlyDir, { recursive: true });

  const makeOk = <T>(data: T): ToolResponse<T> => ({
    ok: true,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'confirmed', retry: 'safe' },
    data,
  });
  const makeFail = (code: string, message: string) => ({
    ok: false as const,
    error: { code, message },
  });

  try {
    // 1. safeMkdirNoFollow without boundaryRoot must reject symlinked ancestor (ELOOP)
    symlinkSync(outsideDir, join(wsDir, 'link_out'));
    assert.throws(
      () => safeMkdirNoFollow(join(wsDir, 'link_out', 'canary_subdir')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    assert.throws(
      () => safeMkdirNoFollow(join(wsDir, 'link_out', 'existing_sub', 'canary_nested')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    // And with boundaryRoot, both symlinked ancestors and out-of-root paths are rejected
    assert.throws(
      () => safeMkdirNoFollow(join(wsDir, 'link_out', 'canary_with_root'), wsDir),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    assert.throws(
      () => safeMkdirNoFollow(join(outsideDir, 'escaped_dir'), wsDir),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
    );
    assert.deepEqual(readdirSync(outsideDir), ['existing_sub']);
    assert.deepEqual(readdirSync(join(outsideDir, 'existing_sub')), []);

    // 2. safeWriteFileNoFollow with boundaryRoot rejects symlinked ancestors & escapes for overwrite and append
    assert.throws(
      () => safeWriteFileNoFollow(join(wsDir, 'link_out', 'pwn.txt'), Buffer.from('x'), { boundaryRoot: wsDir }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    assert.throws(
      () =>
        safeWriteFileNoFollow(join(wsDir, 'link_out', 'pwn-append.txt'), Buffer.from('x'), {
          append: true,
          boundaryRoot: wsDir,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    assert.throws(
      () => safeWriteFileNoFollow(join(outsideDir, 'escaped.txt'), Buffer.from('x'), { boundaryRoot: wsDir }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
    );
    assert.throws(
      () =>
        safeWriteFileNoFollow(join(outsideDir, 'escaped-append.txt'), Buffer.from('x'), {
          append: true,
          boundaryRoot: wsDir,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
    );
    assert.deepEqual(readdirSync(outsideDir), ['existing_sub']);

    // 3. safeCopyNoFollow with destBoundaryRoot rejects symlinked destination ancestor
    const singleSrc = join(wsDir, 'single.txt');
    writeFileSync(singleSrc, 'hello');
    assert.throws(
      () => safeCopyNoFollow(singleSrc, join(wsDir, 'link_out', 'copied.txt'), { destBoundaryRoot: wsDir }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    assert.deepEqual(readdirSync(outsideDir), ['existing_sub']);

    // 4. executeWorkspaceFilesTool legitimate mutations in Space root & writable linked folder, while read-only linked folder stays blocked
    const linkedFolders = [
      {
        id: 'rw',
        name: 'Writable',
        hostPath: linkedWritableDir,
        mountName: 'rw',
        addedAt: new Date().toISOString(),
      },
      {
        id: 'ro',
        name: 'ReadOnly',
        hostPath: linkedReadOnlyDir,
        mountName: 'ro',
        readOnly: true,
        addedAt: new Date().toISOString(),
      },
    ];

    const mkRes = await executeWorkspaceFilesTool({
      wsRoot: wsDir,
      input: { action: 'mkdir', path: 'projects/rw/sub' },
      linkedFolders,
      makeOk,
      makeFail: makeFail as never,
    });
    assert.equal(mkRes.ok, true);

    const wrRes = await executeWorkspaceFilesTool({
      wsRoot: wsDir,
      input: { action: 'write', path: 'projects/rw/sub/note.txt', content: 'line1\n' },
      linkedFolders,
      makeOk,
      makeFail: makeFail as never,
    });
    assert.equal(wrRes.ok, true);

    const appRes = await executeWorkspaceFilesTool({
      wsRoot: wsDir,
      input: { action: 'write', path: 'projects/rw/sub/note.txt', content: 'line2\n', append: true },
      linkedFolders,
      makeOk,
      makeFail: makeFail as never,
    });
    assert.equal(appRes.ok, true);
    assert.equal(readFileSync(join(linkedWritableDir, 'sub', 'note.txt'), 'utf8'), 'line1\nline2\n');

    const edRes = await executeWorkspaceFilesTool({
      wsRoot: wsDir,
      input: {
        action: 'edit',
        path: 'projects/rw/sub/note.txt',
        edits: [{ oldText: 'line2', newText: 'line2-edited' }],
      },
      linkedFolders,
      makeOk,
      makeFail: makeFail as never,
    });
    assert.equal(edRes.ok, true);
    assert.equal(readFileSync(join(linkedWritableDir, 'sub', 'note.txt'), 'utf8'), 'line1\nline2-edited\n');

    const roWrite = await executeWorkspaceFilesTool({
      wsRoot: wsDir,
      input: { action: 'write', path: 'projects/ro/blocked.txt', content: 'nope' },
      linkedFolders,
      makeOk,
      makeFail: makeFail as never,
    });
    assert.equal(roWrite.ok, false);
    assert.deepEqual(readdirSync(linkedReadOnlyDir), []);

    // 5. executeWorkspaceFilesTool rejects concurrent mid-copy symlink swap of dst -> outsideDir
    const raceOutsideDir = join(tmpDir, 'race-outside');
    mkdirSync(raceOutsideDir, { recursive: true });
    const srcDir = join(wsDir, 'src');
    mkdirSync(srcDir, { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      const sub = join(srcDir, `dir_${i}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'file.txt'), `payload-${i}`);
    }

    const dstPath = join(wsDir, 'dst');
    const stopFlag = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(
      `
      const { workerData } = require('node:worker_threads');
      const fs = require('node:fs');
      const path = require('node:path');
      const { dstPath, outsideDir, stopFlag } = workerData;
      const arr = new Int32Array(stopFlag);
      const tmpLink = dstPath + '.swaplink';
      while (Atomics.load(arr, 0) === 0) {
        try {
          fs.rmSync(dstPath, { recursive: true, force: true });
          fs.symlinkSync(outsideDir, dstPath);
        } catch {}
        try {
          fs.rmSync(tmpLink, { force: true });
        } catch {}
      }
      `,
      {
        eval: true,
        workerData: { dstPath, outsideDir: raceOutsideDir, stopFlag: stopFlag.buffer },
      },
    );

    try {
      let sawRejection = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        try {
          rmSync(dstPath, { recursive: true, force: true });
        } catch {
          // ignore race with worker
        }
        try {
          await executeWorkspaceFilesTool({
            wsRoot: wsDir,
            input: { action: 'copy', path: 'src', destPath: 'dst' },
            linkedFolders: [],
            makeOk,
            makeFail: makeFail as never,
          });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          const msg = (err as Error)?.message ?? '';
          assert.ok(
            code === 'ELOOP' ||
              code === 'EACCES' ||
              code === 'EPERM' ||
              code === 'ENOENT' ||
              code === 'EINVAL' ||
              code === 'ENOTDIR' ||
              /symlink|escape|outside/i.test(msg),
            `Unexpected error during concurrent symlink swap: ${code ?? ''} ${msg}`,
          );
          sawRejection = true;
        }
        // Regardless of timing, zero entries may ever be created in raceOutsideDir
        assert.deepEqual(readdirSync(raceOutsideDir), []);
      }
      assert.equal(sawRejection, true, 'Expected concurrent symlink swapper to trigger at least one rejection');
    } finally {
      Atomics.store(stopFlag, 0, 1);
      await worker.terminate();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UX P0-1 + D11: Omnibar converts search queries & routes localhost:<port> via DevPortProxy; theme & locale changes sync to HostBrowser CDP + WS', async () => {
  // Search query -> Google search URL
  const search = normalizeHostBrowserUserUrl('weather in tokyo');
  assert.equal(search.ok, true);
  if (search.ok) {
    assert.match(search.url, /^https:\/\/www\.google\.com\/search\?q=weather(\+|%20)in(\+|%20)tokyo/);
  }

  // localhost:3000/app -> DevPortProxy http://3000.hi0.localhost:<hubPort>/app
  const devPort = normalizeHostBrowserUserUrl('localhost:3000/app?x=1', {
    resolveDevPortUrl: (port, suffix = '') => `http://${port}.hi0.localhost:1108${suffix}`,
    isAllowedLoopbackUrl: (url) => /^\d+\.hi0\.localhost$/i.test(url.hostname),
  });
  assert.equal(devPort.ok, true);
  if (devPort.ok) {
    assert.equal(devPort.url, 'http://3000.hi0.localhost:1108/app?x=1');
  }

  // POST /api/system/theme calls HostBrowser.setColorScheme & broadcasts theme.changed; PUT /api/system/preferences broadcasts locale.changed
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-ux-'));
  const hb = makeStubHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmpDir,
    hostBrowser: hb.browser,
  });

  try {
    const ws = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control`,
      { Origin: hub.url, 'X-Hi0-Session-Token': hub.sessionToken },
    );
    try {
      const themeEvtP = ws.nextJson((m) => m.type === 'theme.changed');
      const themeRes = await fetch(`${hub.url}/api/system/theme`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ theme: 'light', preference: 'light', source: 'console' }),
      });
      assert.equal(themeRes.status, 200);
      const themeEvt = await themeEvtP;
      assert.equal(themeEvt.theme, 'light');
      assert.ok(hb.colorSchemes.includes('light'));

      const localeEvtP = ws.nextJson((m) => m.type === 'locale.changed');
      const prefRes = await fetch(`${hub.url}/api/system/preferences`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ language: 'zh-Hans' }),
      });
      assert.equal(prefRes.status, 200);
      const localeEvt = await localeEvtP;
      assert.equal(localeEvt.locale, 'zh-Hans');
    } finally {
      ws.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('async safe*NoFollowAsync helpers and executeWorkspaceFilesTool enforce confinement and read-only linked folders', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-async-sec-'));
  const wsDir = join(tmpDir, 'ws');
  const outsideDir = join(tmpDir, 'outside');
  const linkedReadOnlyDir = join(tmpDir, 'linked-ro');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(linkedReadOnlyDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  writeFileSync(join(linkedReadOnlyDir, 'existing.txt'), 'readonly-content', 'utf8');
  writeFileSync(join(wsDir, 'local.txt'), 'local-content', 'utf8');
  symlinkSync(join(outsideDir, 'secret.txt'), join(wsDir, 'sym-file.txt'));
  symlinkSync(outsideDir, join(wsDir, 'sym-dir'));

  const makeOk = <T>(data: T): ToolResponse<T> => ({
    ok: true,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'confirmed', retry: 'safe' },
    data,
  });
  const makeFail = (code: string, message: string) => ({
    ok: false as const,
    error: { code, message },
  });

  try {
    // 1. safeOpenRegularFileNoFollowAsync & safeReadFileNoFollowAsync
    const opened = await safeOpenRegularFileNoFollowAsync(join(wsDir, 'local.txt'));
    await opened.handle.close();
    await assert.rejects(
      () => safeOpenRegularFileNoFollowAsync(join(wsDir, 'sym-file.txt')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    const readRes = await safeReadFileNoFollowAsync(join(wsDir, 'local.txt'));
    assert.equal(readRes.data.toString('utf8'), 'local-content');
    await assert.rejects(
      () => safeReadFileNoFollowAsync(join(wsDir, 'sym-file.txt')),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );

    // 2. safeMkdirNoFollowAsync & safeWriteFileNoFollowAsync & safeCopyNoFollowAsync
    await assert.rejects(
      () => safeMkdirNoFollowAsync(join(wsDir, 'sym-dir', 'nested'), wsDir),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    await assert.rejects(
      () =>
        safeWriteFileNoFollowAsync(join(wsDir, 'sym-dir', 'pwn.txt'), 'x', {
          boundaryRoot: wsDir,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    await assert.rejects(
      () =>
        safeWriteFileNoFollowAsync(join(wsDir, 'sym-dir', 'pwn-append.txt'), 'x', {
          append: true,
          boundaryRoot: wsDir,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    await assert.rejects(
      () =>
        safeCopyNoFollowAsync(join(wsDir, 'local.txt'), join(wsDir, 'sym-dir', 'copied.txt'), {
          destBoundaryRoot: wsDir,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    // Directory copy rejects symlink destination directly, merges cleanly into an existing real
    // directory without leaving staging temps, and rejects copying a directory into itself.
    const dirSrc = join(wsDir, 'dir-src');
    mkdirSync(join(dirSrc, 'nested'), { recursive: true });
    writeFileSync(join(dirSrc, 'nested', 'new.txt'), 'new-val');
    writeFileSync(join(dirSrc, 'shared.txt'), 'from-src');
    const dirExisting = join(wsDir, 'dir-existing');
    mkdirSync(join(dirExisting, 'nested'), { recursive: true });
    writeFileSync(join(dirExisting, 'keep.txt'), 'keep-val');
    writeFileSync(join(dirExisting, 'shared.txt'), 'old-val');
    writeFileSync(join(dirExisting, 'nested', 'keep-nested.txt'), 'keep-nested');
    await assert.rejects(
      () => safeCopyNoFollowAsync(dirSrc, join(wsDir, 'sym-dir'), { destBoundaryRoot: wsDir }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ELOOP',
    );
    await assert.rejects(
      () => safeCopyNoFollowAsync(dirSrc, join(dirSrc, 'inside'), { destBoundaryRoot: wsDir }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EINVAL',
    );
    await safeCopyNoFollowAsync(dirSrc, dirExisting, { destBoundaryRoot: wsDir });
    assert.equal(readFileSync(join(dirExisting, 'keep.txt'), 'utf8'), 'keep-val');
    assert.equal(readFileSync(join(dirExisting, 'shared.txt'), 'utf8'), 'from-src');
    assert.equal(readFileSync(join(dirExisting, 'nested', 'new.txt'), 'utf8'), 'new-val');
    assert.equal(readFileSync(join(dirExisting, 'nested', 'keep-nested.txt'), 'utf8'), 'keep-nested');
    assert.equal(
      readdirSync(wsDir).some((name) => name.startsWith('.hi0copy')),
      false,
      'No leftover staging directories should remain in workspace root',
    );
    assert.equal(readFileSync(join(outsideDir, 'secret.txt'), 'utf8'), 'OUTSIDE_SECRET');
    assert.deepEqual(readdirSync(outsideDir), ['secret.txt']);

    // 3. Read-only linked folder blocks write, edit, mkdir, and copy with ACTION_BLOCKED
    const linkedFolders = [
      {
        id: 'ro',
        name: 'ReadOnly',
        hostPath: linkedReadOnlyDir,
        mountName: 'ro',
        readOnly: true,
        addedAt: new Date().toISOString(),
      },
    ];
    for (const input of [
      { action: 'write', path: 'projects/ro/new.txt', content: 'blocked' },
      {
        action: 'edit',
        path: 'projects/ro/existing.txt',
        edits: [{ oldText: 'readonly', newText: 'mutated' }],
      },
      { action: 'mkdir', path: 'projects/ro/sub' },
      { action: 'copy', path: 'local.txt', destPath: 'projects/ro/copied.txt' },
    ]) {
      const res = await executeWorkspaceFilesTool({
        wsRoot: wsDir,
        input,
        linkedFolders,
        makeOk,
        makeFail: makeFail as never,
      });
      assert.equal(res.ok, false, `Expected ACTION_BLOCKED for ${input.action}`);
      assert.equal((res as { error?: { code?: string } }).error?.code, 'ACTION_BLOCKED');
    }
    assert.equal(readFileSync(join(linkedReadOnlyDir, 'existing.txt'), 'utf8'), 'readonly-content');
    assert.deepEqual(readdirSync(linkedReadOnlyDir), ['existing.txt']);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
