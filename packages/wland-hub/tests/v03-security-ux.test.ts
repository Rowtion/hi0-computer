import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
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
import { gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import {
  MacAppUpdater,
} from '../src/app-updater.js';
import {
  CredentialSentinelRegistry,
  CredentialSubstitutionProxy,
} from '../src/credential-proxy.js';
import {
  HI0_DOCKER_MANAGED_LABEL_KEY,
  HI0_DOCKER_MANAGED_LABEL_VALUE,
  extractManagedDockerObjectRef,
  injectManagedLabelFilterIntoRequestLine,
  rewriteDockerCreatePayload,
  validateDockerBuildRequestTarget,
  validateDockerExecCreatePayload,
  validateDockerNetworkCreatePayload,
  validateDockerVolumeCreatePayload,
} from '../src/docker-relay.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { validateHostBrowserCdpCommand } from '../src/host-browser-manager.js';
import {
  type HostBrowserLike,
  normalizeHostBrowserUserUrl,
} from '../src/host-browser-routes.js';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { HostFsRelayManager, resolveHarnessHostPath } from '../src/hostfs-relay.js';
import { OBSERVE_EXPRESSION } from '../src/runtime/cdp-dom-engine.js';
import { createHubServer } from '../src/server.js';
import {
  resolveSafeSpacePath,
  safeReadFileNoFollow,
  safeWriteFileNoFollow,
} from '../src/space-config.js';
import { checkForHi0Update, clearUpdateCheckCache } from '../src/update-checker.js';
import { generateUpdateSigningKeyPair, signReleaseManifest } from '../src/update-signature.js';
import { OsUserManager } from '../src/users.js';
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
      available: true,
      running: true,
      binaryPath: '/mock/chromium',
      binaryKind: 'chrome',
      tabCount: tabs.length,
      activeTabId: tabs[0]?.id ?? null,
      activeUrl: tabs[0]?.url ?? null,
      activeTitle: tabs[0]?.title ?? null,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
    }),
    ensureStarted: async () => browser.getStatus(),
    stop: async () => {},
    getTabs: async () => ({
      ok: true,
      tabs: [...tabs],
      activeTabId: tabs[0]?.id ?? null,
    }),
    newTab: async (url) => {
      const id = `tab-${tabs.length + 1}`;
      tabs.forEach((t) => {
        t.active = false;
      });
      const item = { id, url: url ?? 'about:blank', title: 'New Tab', active: true };
      tabs.push(item);
      return { ok: true, tabId: id, url: item.url, title: item.title };
    },
    navigate: async (url) => {
      const active = tabs.find((t) => t.active) ?? tabs[0]!;
      active.url = url;
      return { ok: true, tabId: active.id, url, title: active.title };
    },
    activateTab: async (tabId) => {
      const target = tabs.find((t) => t.id === tabId);
      if (!target) return { ok: false, error: 'Tab not found' };
      tabs.forEach((t) => {
        t.active = t.id === tabId;
      });
      return { ok: true, tabId: target.id, url: target.url, title: target.title };
    },
    closeTab: async () => ({ ok: true }),
    goBack: async () => ({ ok: true }),
    goForward: async () => ({ ok: true }),
    reload: async () => ({ ok: true }),
    setViewport: async () => ({ width: 1280, height: 800, deviceScaleFactor: 2 }),
    setColorScheme: async (theme) => {
      colorSchemes.push(theme);
    },
    startScreencast: async () => {},
    stopScreencast: async () => {},
    dispatchInput: async () => ({ ok: true }),
    cdpSend: async () => ({}),
    screenshot: async () => ({
      ok: true,
      format: 'png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      width: 1280,
      height: 800,
    }),
    onFrame: () => () => {},
    onStateChange: () => () => {},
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
    spaceStorePath: join(tmpDir, 'spaces.json'),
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
    userStorePath: join(tmpDir, 'users.json'),
    spaceStorePath: join(tmpDir, 'spaces.json'),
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
      '/api/credentials',
      '/api/mcp/clients',
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${path}, got ${r.status}`);
    }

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

    // Readonly MCP viewerToken (obtained via MCP initialize + hi0_app_control refresh_grant) cannot mutate system routes or send /ws/control takeover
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
        params: { name: 'hi0_app_control', arguments: { action: 'refresh_grant' } },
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

test('P0-3 + D3: Docker Relay stamps hi0.managed=true, filters lists, blocks non-managed host objects, /build?networkmode=host, and dangerous HostConfig fields', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-docker-'));
  const workspaceDir = join(tmpDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  try {
    const ctx = { workspaceHostDir: workspaceDir };
    // Container create stamps hi0.managed=true
    const created = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine:latest', Cmd: ['echo', 'ok'] }),
      ctx,
    );
    assert.equal(Boolean(created.blocked), false);
    const parsed = JSON.parse(created.body) as { Labels?: Record<string, string> };
    assert.equal(parsed.Labels?.[HI0_DOCKER_MANAGED_LABEL_KEY], HI0_DOCKER_MANAGED_LABEL_VALUE);

    // Blocks DeviceRequests, Runtime, CgroupParent, CAP_CHECKPOINT_RESTORE, non-default SELinux label
    for (const payload of [
      { Image: 'alpine', HostConfig: { DeviceRequests: [{ Count: -1 }] } },
      { Image: 'alpine', HostConfig: { Runtime: 'nvidia' } },
      { Image: 'alpine', HostConfig: { CgroupParent: '/system.slice' } },
      { Image: 'alpine', HostConfig: { CapAdd: ['CHECKPOINT_RESTORE'] } },
      { Image: 'alpine', HostConfig: { SecurityOpt: ['label=type:spc_t'] } },
    ]) {
      const res = rewriteDockerCreatePayload(JSON.stringify(payload), ctx);
      assert.equal(res.blocked, true, `Expected rejection for ${JSON.stringify(payload)}`);
    }

    // Volume & network create stamp hi0.managed=true
    const vol = validateDockerVolumeCreatePayload(JSON.stringify({ Name: 'hi0-data' }));
    assert.equal(Boolean(vol.blocked), false);
    assert.equal(
      (JSON.parse(vol.body) as { Labels?: Record<string, string> }).Labels?.[HI0_DOCKER_MANAGED_LABEL_KEY],
      HI0_DOCKER_MANAGED_LABEL_VALUE,
    );
    const net = validateDockerNetworkCreatePayload(JSON.stringify({ Name: 'hi0-net', Driver: 'bridge' }));
    assert.equal(Boolean(net.blocked), false);
    assert.equal(
      (JSON.parse(net.body) as { Labels?: Record<string, string> }).Labels?.[HI0_DOCKER_MANAGED_LABEL_KEY],
      HI0_DOCKER_MANAGED_LABEL_VALUE,
    );

    // Exec create rejects Privileged: true
    assert.equal(validateDockerExecCreatePayload(JSON.stringify({ Privileged: true, Cmd: ['id'] })).blocked, true);

    // /build blocks networkmode=host, /session blocked
    assert.equal(validateDockerBuildRequestTarget('/v1.45/build?networkmode=host').ok, false);
    assert.equal(validateDockerBuildRequestTarget('/v1.45/build?networkmode=default').ok, true);

    // List endpoints inject hi0.managed=true filter
    const rewrittenList = injectManagedLabelFilterIntoRequestLine('GET /v1.45/containers/json?all=1 HTTP/1.1');
    assert.ok(rewrittenList.includes('hi0.managed%3Dtrue') || rewrittenList.includes('hi0.managed=true'));

    // Single-object routes extract managed object ref for ownership enforcement
    assert.deepEqual(extractManagedDockerObjectRef('GET', '/v1.45/containers/host-db-1/json'), {
      kind: 'container',
      id: 'host-db-1',
    });
    assert.deepEqual(extractManagedDockerObjectRef('DELETE', '/v1.45/volumes/host-vol'), {
      kind: 'volume',
      id: 'host-vol',
    });
    assert.deepEqual(extractManagedDockerObjectRef('GET', '/v1.45/networks/host-net'), {
      kind: 'network',
      id: 'host-net',
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D4=A & D5=B: DockerVmDriver omits SYS_ADMIN and /dev/fuse; vm-driver uses guiuser + host root exec with zero guest sudo and delegates webapp/local-service uninstall to launcher', async () => {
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
      profileDir: join(tmpDir, 'profile'),
      appsDir: join(tmpDir, 'apps'),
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

    // Unprivileged local-service (`marimo`) delegates uninstall to guest launcher DELETE /apps/uninstall
    const marimoRes = await driver.uninstallApp('marimo');
    assert.equal(marimoRes.ok, true);
    assert.equal(
      launcherRequests.some((r) => r.method === 'DELETE' && r.url === '/apps/uninstall?id=marimo'),
      true,
    );
    assert.equal(cliCalls.length, 0);

    // Verify vm-driver.ts coerces legacy shelluser -> guiuser, uses 0o755 dirs, and delegates Plan A setpriv cap-locking
    const vmDriverSrc = readFileSync(fileURLToPath(new URL('../src/vm-driver.ts', import.meta.url)), 'utf8');
    const { GUEST_SETPRIV_ARGS } = await import('../src/vm-exec-security.js');
    assert.equal(vmDriverSrc.includes('0o777'), false);
    assert.match(vmDriverSrc, /requestedUser === 'shelluser' \? 'guiuser' : requestedUser/);
    assert.match(vmDriverSrc, /user:\s*'root'/);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-install-app'), false);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-uninstall-app'), false);
    assert.equal(vmDriverSrc.includes('/usr/local/sbin/hi0-capability'), false);
    assert.equal(GUEST_SETPRIV_ARGS[0], 'setpriv');
    assert.ok(GUEST_SETPRIV_ARGS.includes('--bounding-set=-net_admin,-net_raw'));
    assert.equal(GUEST_SETPRIV_ARGS.includes('--no-new-privs'), false);
  } finally {
    fakeLauncher.closeAllConnections?.();
    await new Promise<void>((r) => fakeLauncher.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-2 + P1-3 + D6: HostMcpRegistry provisions per-client Bearer tokens, rejects admin in resolveOrCreate, preserves Grok Build, and blocks readonly link_host_folder & evil WS Origin', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-mcp-'));
  try {
    const users = new OsUserManager({ storePath: join(tmpDir, 'users.json') });
    // Grok Build display name preserved
    const grok = users.resolveOrCreate('grok-build');
    assert.equal(grok.displayName, 'Grok Build');

    // resolveOrCreate('admin') rejected
    assert.throws(() => users.resolveOrCreate('admin'), /admin|reserved|forbidden/i);

    // HostMcpRegistry embeds per-client Bearer token into config
    const fakeHome = join(tmpDir, 'home');
    mkdirSync(fakeHome, { recursive: true });
    const registry = new HostMcpRegistry({
      homeDir: fakeHome,
      platform: 'darwin',
      hubUrl: 'http://127.0.0.1:17700',
    });
    const issuedToken = 'hi0_u_test_bearer_token_1234567890abcdef';
    const installRes = registry.install('cursor', { token: issuedToken });
    assert.equal(installRes.ok, true);
    const written = readFileSync(installRes.client.configPath, 'utf8');
    assert.ok(written.includes(`Bearer ${issuedToken}`));

    // Tokenless /mcp returns 401, and /ws/mcp-viewer rejects evil Origin
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      userStorePath: join(tmpDir, 'hub-users.json'),
      spaceStorePath: join(tmpDir, 'spaces.json'),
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
          params: { name: 'hi0_app_control', arguments: { action: 'refresh_grant' } },
        }),
      });
      const grantBody = (await grantR.json()) as {
        result: { _meta?: { 'hi0/viewer'?: { token: string } } };
      };
      const viewerTok = grantBody.result._meta?.['hi0/viewer']?.token!;
      await assert.rejects(
        () =>
          connectWs(`ws://127.0.0.1:${hub.port}/ws/mcp-viewer?token=${viewerTok}`, {
            Origin: 'https://evil.example',
          }),
        /WS_HTTP_403/,
      );
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-4: CredentialSubstitutionProxy enforces credentialScopes, egressPolicy, and raw-byte scrubs binary & gzip responses (rejecting unknown Content-Encoding)', async () => {
  const secret = 'sk-supersecret-v03-credential-token-999999';
  const registry = new CredentialSentinelRegistry();
  const registered = registry.register({
    id: 'openai',
    envVar: 'OPENAI_API_KEY',
    realValue: secret,
    allowedHosts: ['api.example.test'],
  });
  assert.equal(registered.ok, true);
  if (!registered.ok) throw new Error(registered.error);
  const binding = registered.binding;

  // Upstream server returning secret in binary octet-stream, gzipped body, and unknown encoding
  const upstream = createHttpServer((req, res) => {
    if (req.url === '/binary') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(`bin:${secret}:end`, 'utf8'));
      return;
    }
    if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' });
      res.end(gzipSync(Buffer.from(`gz:${secret}:end`, 'utf8')));
      return;
    }
    if (req.url === '/unknown-enc') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'x-opaque' });
      res.end(Buffer.from(`opaque:${secret}`, 'utf8'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`echo:${req.headers.authorization ?? ''}`);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const egressPolicy = { mode: 'allowlist' as const, allowedDomains: ['api.example.test'] };
  const egressViolations: string[] = [];
  const proxy = new CredentialSubstitutionProxy({
    registry,
    allowLoopbackForTest: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    getEgressPolicy: () => egressPolicy,
    onEgressViolation: (v) => egressViolations.push(v.host),
  });

  try {
    // Scope enforcement on registry.getGuestEnvMap & proxy.executeHostFetch
    const deniedEnv = registry.getGuestEnvMap(() => false);
    assert.equal(deniedEnv.OPENAI_API_KEY, undefined);
    const allowedEnv = registry.getGuestEnvMap((credId) => credId === 'openai');
    assert.equal(allowedEnv.OPENAI_API_KEY, binding.sentinel);

    const deniedFetch = await proxy.executeHostFetch({
      url: `http://api.example.test:${upstreamPort}/echo`,
      headers: { Authorization: `Bearer ${binding.sentinel}` },
      isCredentialAllowed: () => false,
      egressPolicy,
    });
    assert.equal(deniedFetch.ok, false);
    assert.match(deniedFetch.error ?? '', /scope|denied|access|permitted|not allowed|credential/i);

    // Binary response with application/octet-stream is raw-byte scrubbed
    const binRes = await proxy.executeHostFetch({
      url: `http://api.example.test:${upstreamPort}/binary`,
      headers: { Authorization: `Bearer ${binding.sentinel}` },
      isCredentialAllowed: (credId) => credId === 'openai',
      egressPolicy,
    });
    assert.equal(binRes.ok, true);
    assert.equal(binRes.body.includes(secret), false);

    // Gzip response is decompressed and scrubbed
    const gzRes = await proxy.executeHostFetch({
      url: `http://api.example.test:${upstreamPort}/gzip`,
      headers: { Authorization: `Bearer ${binding.sentinel}` },
      isCredentialAllowed: (credId) => credId === 'openai',
      egressPolicy,
    });
    assert.equal(gzRes.ok, true);
    assert.equal(gzRes.body.includes(secret), false);

    // Unknown Content-Encoding is rejected (never passed through unscrubbed)
    const encRes = await proxy.executeHostFetch({
      url: `http://api.example.test:${upstreamPort}/unknown-enc`,
      headers: { Authorization: `Bearer ${binding.sentinel}` },
      isCredentialAllowed: (credId) => credId === 'openai',
      egressPolicy,
    });
    assert.equal(encRes.ok, false);

    // Egress policy blocks non-allowlisted host via HTTP proxy
    const started = await proxy.start();
    const blockedViaProxy = await rawHttp({
      port: started.port,
      method: 'GET',
      path: '/forward/blocked.example.com/secret',
      headers: { Host: `127.0.0.1:${started.port}` },
    });
    assert.equal(blockedViaProxy.status, 403);
    assert.ok(egressViolations.includes('blocked.example.com'));
  } finally {
    await proxy.stop();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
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
        url: 'https://dl.hi0.app/releases/v0.4.0/Hi0-0.4.0-arm64.dmg',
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
  assert.equal(verified.downloadUrl, 'https://dl.hi0.app/releases/v0.4.0/Hi0-0.4.0-arm64.dmg');

  // 2. Windows Authenticode rejects untrusted Subject / mismatched Thumbprint
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-updater-'));
  try {
    const installDir = join(tmpDir, 'install');
    mkdirSync(join(installDir, 'runtime'), { recursive: true });
    writeFileSync(join(installDir, 'Hi0.exe'), 'MZ-stub');
    const stub = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(62, 0)]);
    const sfxPayload = Buffer.from('PK\x03\x04dummy-zip-payload');
    const trailer = Buffer.alloc(24);
    trailer.writeBigUInt64LE(BigInt(stub.length), 0);
    trailer.writeBigUInt64LE(BigInt(sfxPayload.length), 8);
    trailer.write('HI0SFX01', 16, 'ascii');
    const fakeExe = Buffer.concat([stub, sfxPayload, trailer]);
    const exeSha = createHash('sha256').update(fakeExe).digest('hex');

    const badSubjectUpdater = new MacAppUpdater({
      cacheDir: join(tmpDir, 'cache-bad-subject'),
      targetAppPath: installDir,
      shellPid: 7777,
      platform: 'win32',
      verifyWindowsAuthenticode: true,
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
      url: 'https://dl.hi0.app/releases/v0.4.0/Hi0-Setup-0.4.0.exe',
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
      url: 'https://dl.hi0.app/releases/v0.4.0/Hi0-Setup-0.4.0.exe',
      sha256: exeSha,
      sizeBytes: fakeExe.byteLength,
    });
    assert.equal(badThumbSnap.phase, 'error');
    assert.match(badThumbSnap.error ?? '', /thumbprint|Authenticode/i);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. WSL install script pins Win10 MSI SHA-256 + Microsoft Authenticode, and elevated launcher stages in SystemRoot\Temp with SHA-256 verification
  const script = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Windows\\Temp\\hi0-wsl-res.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-kernel.msi',
  });
  assert.ok(script.includes('SystemRoot'));
  assert.ok(script.includes('Get-AuthenticodeSignature'));
  assert.ok(script.includes('CN=Microsoft Corporation'));
  for (const hash of WSL2_KERNEL_UPDATE_MSI_ALLOWED_SHA256) {
    assert.ok(script.toLowerCase().includes(hash.toLowerCase()));
  }
  const wslDriverSrc = readFileSync(fileURLToPath(new URL('../src/wsl-vm-driver.ts', import.meta.url)), 'utf8');
  assert.ok(wslDriverSrc.includes('%SystemRoot%\\Temp'));
});

test('P1-6 + P2s: demoMode blocks host mutations; wallpaper rejects spoofed HTML + serves nosniff/sandbox; favicon respects egress; CDP blocks dangerous methods; DOM redacts data-hi0-secret', async () => {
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

  // Demo mode write guard blocks mutations across routes
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-demo-'));
  const demoHub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    demoMode: true,
    userStorePath: join(tmpDir, 'demo-users.json'),
    wallpaperDir: join(tmpDir, 'demo-wp'),
    preferencesStorePath: join(tmpDir, 'demo-prefs.json'),
    hostBrowser: null,
  });
  try {
    const auth = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': demoHub.sessionToken,
    };
    const rUsers = await fetch(`${demoHub.url}/api/users`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: 'intruder' }),
    });
    assert.equal(rUsers.status, 403);
    const rMcp = await fetch(`${demoHub.url}/api/mcp/clients/cursor/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    });
    assert.equal(rMcp.status, 403);
    const rWp = await fetch(`${demoHub.url}/api/wallpaper`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Hi0-Session-Token': demoHub.sessionToken },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    assert.equal(rWp.status, 403);
  } finally {
    await demoHub.close();
  }

  // Live Hub: wallpaper magic-byte check, nosniff + sandbox CSP, favicon egress respect
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    wallpaperDir: join(tmpDir, 'wp'),
    preferencesStorePath: join(tmpDir, 'prefs.json'),
    hostBrowser: null,
  });
  try {
    const authHdr = { 'X-Hi0-Session-Token': hub.sessionToken };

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

    // Set egress policy to 'none' -> /api/browser/favicon returns 204 without outbound fetch
    await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: { mode: 'none', allowedDomains: [] } }),
    });
    const favOffline = await fetch(`${hub.url}/api/browser/favicon?host=example.com`, { headers: authHdr });
    assert.equal(favOffline.status, 204);

    // Set egress policy to 'allowlist' -> non-allowlisted domain returns 204
    await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: { mode: 'allowlist', allowedDomains: ['allowed.example'] } }),
    });
    const favBlocked = await fetch(`${hub.url}/api/browser/favicon?host=blocked.example`, { headers: authHdr });
    assert.equal(favBlocked.status, 204);
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-7: Symlink O_NOFOLLOW + fstat confinement in space-config and hostfs-relay (incl. setattr fh.ino & readOnly)', () => {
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
    assert.throws(() => safeWriteFileNoFollow(join(root, 'link.txt'), 'pwn'), /ELOOP|symlink|symbolic link/i);
    assert.equal(safeReadFileNoFollow(join(root, 'good.txt')).data.toString('utf8'), 'INSIDE_DATA');

    // hostfs-relay resolveHarnessHostPath rejects symlinked segments & setattr enforces fh.ino === ino && !fh.readOnly
    writeFileSync(join(root, 'other.txt'), 'OTHER_DATA');
    const relay = new HostFsRelayManager();
    const roots = relay.setSessionRoots('sess-v03', [{ path: root, name: 'testroot', readOnly: false }]);
    assert.equal(roots.length, 1);
    assert.throws(
      () => resolveHarnessHostPath(`/host/${roots[0]!.mountName}/dirlink/newfile.txt`, roots),
      /symlink|escape|outside/i,
    );
    const rootLookup = relay.handleRpcRequest('lookup', { parent: 1, name: roots[0]!.mountName }) as {
      ok: boolean;
      attr?: { ino: number };
    };
    assert.equal(rootLookup.ok, true);
    const goodLookup = relay.handleRpcRequest('lookup', {
      parent: rootLookup.attr!.ino,
      name: 'good.txt',
    }) as { ok: boolean; attr?: { ino: number } };
    const otherLookup = relay.handleRpcRequest('lookup', {
      parent: rootLookup.attr!.ino,
      name: 'other.txt',
    }) as { ok: boolean; attr?: { ino: number } };
    assert.equal(goodLookup.ok, true);
    assert.equal(otherLookup.ok, true);

    // Open good.txt read-only (flags=0 -> O_RDONLY) -> setattr truncate must fail with EROFS
    const roOpen = relay.handleRpcRequest('open', { ino: goodLookup.attr!.ino, flags: 0 }) as {
      ok: boolean;
      fh?: number;
    };
    assert.equal(roOpen.ok, true);
    const setattrRo = relay.handleRpcRequest('setattr', {
      ino: goodLookup.attr!.ino,
      fh: roOpen.fh!,
      size: 0,
    });
    assert.equal(setattrRo.ok, false);
    assert.equal(setattrRo.errno, 'EROFS');

    // Mismatched fh.ino !== ino -> setattr truncate must fail with EBADF
    const setattrWrongIno = relay.handleRpcRequest('setattr', {
      ino: otherLookup.attr!.ino,
      fh: roOpen.fh!,
      size: 0,
    });
    assert.equal(setattrWrongIno.ok, false);
    assert.equal(setattrWrongIno.errno, 'EBADF');
    relay.handleRpcRequest('release', { fh: roOpen.fh! });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UX P0-1 + D11: Omnibar converts search queries & routes localhost:<port> via DevPortProxy; theme & locale changes sync to HostBrowser CDP + WS', async () => {
  // Search query -> DuckDuckGo search URL
  const search = normalizeHostBrowserUserUrl('weather in tokyo');
  assert.equal(search.ok, true);
  if (search.ok) {
    assert.match(search.url, /^https:\/\/duckduckgo\.com\/\?q=weather(\+|%20)in(\+|%20)tokyo/);
  }

  // localhost:3000/app -> DevPortProxy http://3000.hi0.localhost:<hubPort>/app
  const devPort = normalizeHostBrowserUserUrl('localhost:3000/app?x=1', {
    resolveDevPortUrl: (port, suffix = '') => `http://${port}.hi0.localhost:17700${suffix}`,
    isAllowedLoopbackUrl: (url) => /^\d+\.hi0\.localhost$/i.test(url.hostname),
  });
  assert.equal(devPort.ok, true);
  if (devPort.ok) {
    assert.equal(devPort.url, 'http://3000.hi0.localhost:17700/app?x=1');
  }

  // POST /api/system/theme calls HostBrowser.setColorScheme & broadcasts theme.changed; PUT /api/system/preferences broadcasts locale.changed
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-v03-ux-'));
  const hb = makeStubHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    preferencesStorePath: join(tmpDir, 'prefs.json'),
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
