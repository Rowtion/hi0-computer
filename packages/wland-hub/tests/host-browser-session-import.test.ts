import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import {
  buildOriginStorageHydrationScript,
  MAX_BROWSER_SESSION_IMPORT_BYTES,
  parseAndFilterSessionImport,
  readImportedSessionMetadata,
  writeImportedSessionMetadata,
} from '../src/host-browser-session-import.js';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.js';

interface MockCdpCall {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

async function createMockCdpServer() {
  const calls: MockCdpCall[] = [];
  const storedCookies: Array<Record<string, unknown>> = [];
  let scriptSeq = 0;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/mock`;

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (!msg.id || !msg.method) return;
      calls.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });

      let result: Record<string, unknown> = {};
      if (msg.method === 'Browser.getVersion') {
        result = { userAgent: 'Mozilla/5.0 HeadlessChrome/130.0.0.0 Safari/537.36', product: 'Chrome/130.0.0.0' };
      } else if (msg.method === 'Target.getTargets') {
        result = {
          targetInfos: [
            {
              targetId: 'page-1',
              type: 'page',
              title: 'GitHub',
              url: 'https://github.com/dashboard',
            },
          ],
        };
      } else if (msg.method === 'Target.attachToTarget') {
        result = { sessionId: 'sess-page-1' };
      } else if (msg.method === 'Network.setCookies' || msg.method === 'Storage.setCookies') {
        const list = Array.isArray(msg.params?.cookies) ? msg.params.cookies : [];
        for (const c of list) {
          storedCookies.push(c as Record<string, unknown>);
        }
        result = {};
      } else if (msg.method === 'Network.getAllCookies' || msg.method === 'Storage.getCookies') {
        result = { cookies: [...storedCookies] };
      } else if (msg.method === 'Network.deleteCookies') {
        const name = msg.params?.name;
        const domain = msg.params?.domain;
        for (let i = storedCookies.length - 1; i >= 0; i -= 1) {
          if (storedCookies[i]?.name === name && storedCookies[i]?.domain === domain) {
            storedCookies.splice(i, 1);
          }
        }
        result = {};
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        result = { identifier: `script-${++scriptSeq}` };
      }
      ws.send(JSON.stringify({ id: msg.id, result }));
    });
  });

  const close = async () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };

  return { wsUrl, calls, storedCookies, close };
}

function createFakeLaunchImpl(wsUrl: string, profileDir: string) {
  return async () => {
    let alive = true;
    const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
    return {
      pid: 99999,
      debugPort: 9222,
      wsUrl,
      profileDir,
      process: {} as ChildProcess,
      binary: {
        name: 'Mock Chrome',
        kind: 'chrome' as const,
        path: '/mock/chrome',
        source: 'platform' as const,
      },
      isAlive: () => alive,
      onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => {
        exitListeners.add(cb);
        return () => {
          exitListeners.delete(cb);
        };
      },
      stop: async () => {
        alive = false;
        for (const cb of exitListeners) cb(0, null);
      },
    };
  };
}

function makeSampleStorageState() {
  return {
    cookies: [
      {
        name: 'gh_sess',
        value: 'super-secret-gh-token-12345',
        domain: '.github.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax' as const,
        expires: Math.floor(Date.now() / 1000) + 86400 * 30,
      },
      {
        name: 'linear_sid',
        value: 'super-secret-linear-token-67890',
        domain: 'linear.app',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Strict' as const,
      },
      {
        name: 'notion_auth',
        value: 'unselected-notion-secret',
        domain: '.notion.so',
        path: '/',
        secure: true,
        httpOnly: true,
      },
    ],
    origins: [
      {
        origin: 'https://github.com',
        localStorage: [{ name: 'color_mode', value: 'dark' }],
        sessionStorage: [{ name: 'tab_tok', value: 'ephemeral-gh-tab-secret' }],
      },
      {
        origin: 'https://notion.so',
        localStorage: [{ name: 'notion_user', value: 'should-not-be-imported' }],
      },
    ],
  };
}

test('parseAndFilterSessionImport filters strictly by domain allowlist and caps cookie TTL', () => {
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const res = parseAndFilterSessionImport(
    {
      storageState: makeSampleStorageState(),
      allowedDomains: ['github.com', 'linear.app'],
      ttlSeconds: 3600,
      sourceLabel: 'work-session.json',
    },
    nowMs,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.prepared.allowedDomains, ['github.com', 'linear.app']);
  assert.equal(res.prepared.cookies.length, 2);
  assert.ok(res.prepared.cookies.every((c) => !c.domain.includes('notion.so')));
  assert.equal(res.prepared.origins.length, 1);
  assert.equal(res.prepared.origins[0]?.origin, 'https://github.com');
  assert.equal(res.prepared.origins[0]?.sessionStorage[0]?.name, 'tab_tok');
  const expectedExpirySec = Math.floor((nowMs + 3600 * 1000) / 1000);
  assert.equal(res.prepared.cookies[0]?.expires, expectedExpirySec);
  assert.equal(res.prepared.cookies[1]?.expires, expectedExpirySec);
});

test('parseAndFilterSessionImport rejects malformed JSON, >5MiB payloads, and insecure cookies by default', () => {
  const badJson = parseAndFilterSessionImport({
    storageState: '{not-valid-json',
    allowedDomains: ['github.com'],
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.statusCode, 400);

  const oversized = parseAndFilterSessionImport({
    storageState: 'x'.repeat(MAX_BROWSER_SESSION_IMPORT_BYTES + 16),
    allowedDomains: ['github.com'],
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.statusCode, 413);

  const insecureCookie = parseAndFilterSessionImport({
    storageState: {
      cookies: [
        {
          name: 'plain',
          value: 'abc',
          domain: 'github.com',
          secure: false,
        },
      ],
    },
    allowedDomains: ['github.com'],
  });
  assert.equal(insecureCookie.ok, false);
  assert.equal(insecureCookie.statusCode, 400);

  const insecureAllowed = parseAndFilterSessionImport({
    storageState: {
      cookies: [
        {
          name: 'plain',
          value: 'abc',
          domain: 'github.com',
          secure: false,
        },
      ],
    },
    allowedDomains: ['github.com'],
    allowInsecure: true,
  });
  assert.equal(insecureAllowed.ok, true);

  const loopbackRejected = parseAndFilterSessionImport({
    storageState: {
      cookies: [{ name: 'c', value: 'v', domain: 'localhost', secure: true }],
    },
    allowedDomains: ['localhost'],
    allowInsecure: true,
  });
  assert.equal(loopbackRejected.ok, false);
});

test('buildOriginStorageHydrationScript scopes localStorage and sessionStorage to exact matching origins', () => {
  const script = buildOriginStorageHydrationScript(
    [
      {
        origin: 'https://github.com',
        hostname: 'github.com',
        localStorage: [{ name: 'k1', value: 'v1' }],
        sessionStorage: [{ name: 's1', value: 'sv1' }],
      },
    ],
    'rev-1',
  );
  assert.ok(script.includes('https://github.com'));
  assert.ok(script.includes('localStorage'));
  assert.ok(script.includes('sessionStorage'));
});

test('HostBrowserManager hydrates via CDP Network.setCookies, persists non-secret 0600 metadata, wipes, and expires', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-session-import-mgr-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
  // Create an unrelated file in profileDir to confirm one-click wipe does not nuke other settings
  const otherSettingsFile = join(profileDir, 'other-space-settings.txt');
  writeFileSync(otherSettingsFile, 'keep-me', 'utf8');

  const cdp = await createMockCdpServer();
  const manager = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: root,
    egressBrowserPort: 31280,
    idleShutdownMs: 0,
    binary: { name: 'Mock Chrome', kind: 'chrome', path: '/mock/chrome', source: 'platform' },
    launchImpl: createFakeLaunchImpl(cdp.wsUrl, profileDir),
  });

  try {
    const imported = await manager.importBrowserSession({
      storageState: makeSampleStorageState(),
      allowedDomains: ['github.com', 'linear.app'],
      ttlSeconds: 86400,
      sourceLabel: 'work-session.json',
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.importedCookies, 2);
    assert.equal(imported.importedOrigins, 1);
    assert.equal(imported.session?.state, 'active');
    assert.deepEqual(imported.session?.allowedDomains, ['github.com', 'linear.app']);

    // Verify CDP Network.setCookies received only the 2 allowlisted cookies (never notion.so)
    const setCookiesCalls = cdp.calls.filter((c) => c.method === 'Network.setCookies');
    assert.ok(setCookiesCalls.length >= 1);
    assert.equal(cdp.storedCookies.length, 2);
    assert.ok(cdp.storedCookies.every((c) => c.name !== 'notion_auth'));

    // Verify Page.addScriptToEvaluateOnNewDocument registered for localStorage/sessionStorage
    const addScriptCalls = cdp.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument',
    );
    assert.ok(addScriptCalls.length >= 1);

    // Verify metadata file exists with 0600 permissions and contains NO raw secret values
    const metaPath = join(profileDir, 'hi0-imported-session.json');
    assert.equal(existsSync(metaPath), true);
    const metaRaw = readFileSync(metaPath, 'utf8');
    assert.ok(!metaRaw.includes('super-secret-gh-token-12345'));
    assert.ok(!metaRaw.includes('super-secret-linear-token-67890'));
    assert.ok(!metaRaw.includes('ephemeral-gh-tab-secret'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(metaPath).mode & 0o777, 0o600);
    }

    // One-click wipe clears imported cookies & storage and deletes metadata, preserving other files
    const wiped = await manager.wipeImportedSession();
    assert.equal(wiped.ok, true);
    assert.equal(wiped.session.state, 'none');
    assert.deepEqual(wiped.clearedDomains, ['github.com', 'linear.app']);
    assert.equal(existsSync(metaPath), false);
    assert.equal(existsSync(otherSettingsFile), true);
    assert.equal(cdp.storedCookies.length, 0);
    assert.ok(cdp.calls.some((c) => c.method === 'Network.deleteCookies'));
    assert.ok(cdp.calls.some((c) => c.method === 'Storage.clearDataForOrigin'));
    assert.ok(cdp.calls.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'));

    // Automatic expiry on startup: write an already-expired metadata file, stop & restart browser
    await manager.stop();
    cdp.storedCookies.push({
      name: 'gh_sess',
      value: 'expired-secret',
      domain: '.github.com',
      path: '/',
    });
    writeImportedSessionMetadata(profileDir, {
      version: 1,
      status: 'active',
      sourceLabel: 'old.json',
      allowedDomains: ['github.com'],
      importedAt: new Date(Date.now() - 7200_000).toISOString(),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      ttlSeconds: 3600,
      cookieCount: 1,
      originCount: 0,
      expiredAt: null,
    });
    await manager.ensureStarted();
    assert.equal(cdp.storedCookies.length, 0);
    const expiredMeta = readImportedSessionMetadata(profileDir);
    assert.equal(expiredMeta?.status, 'expired');
    assert.ok(expiredMeta?.expiredAt);
  } finally {
    await manager.stop().catch(() => undefined);
    await cdp.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Hub routes /api/browser/session/* enforce full session auth (403 for viewerToken) and 5MiB cap', async () => {
  assert.equal(isAllowedViewerApiRoute('GET', '/api/browser/session/status', true), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/browser/session/import', true), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/browser/session/wipe', true), false);

  const root = mkdtempSync(join(tmpdir(), 'hi0-session-import-hub-'));
  const dataDir = join(root, 'data');
  const spaceDir = join(root, 'space');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  const cdp = await createMockCdpServer();
  const profileDir = join(dataDir, 'host-browser-profiles', 'test-profile');
  const downloadsDir = join(spaceDir, 'Downloads');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });

  const hostBrowser = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir,
    egressBrowserPort: 31281,
    idleShutdownMs: 0,
    binary: { name: 'Mock Chrome', kind: 'chrome', path: '/mock/chrome', source: 'platform' },
    launchImpl: createFakeLaunchImpl(cdp.wsUrl, profileDir),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: spaceDir,
    initialControlState: 'AGENT_CONTROL',
    hostBrowser,
  });

  try {
    const baseUrl = hub.url;
    const hostHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Unauthenticated request fails with 401
    const unauth = await fetch(`${baseUrl}/api/browser/session/status`);
    assert.equal(unauth.status, 401);

    // Mint a real scoped viewerToken via /api/users + /mcp and confirm 403 on all /api/browser/session/* routes
    const createUserRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({ id: 'session-test-viewer', displayName: 'Session Test Viewer' }),
    });
    assert.equal(createUserRes.status, 200);
    const userJson = (await createUserRes.json()) as { token: string };
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userJson.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
          clientInfo: { name: 'antigravity' },
        },
      }),
    });
    const mcpSid = initRes.headers.get('mcp-session-id') ?? '';
    const launchRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userJson.token}`,
        'Mcp-Session-Id': mcpSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const launchBody = (await launchRes.json()) as {
      result?: { _meta?: { 'hi0/viewer'?: { token?: string } } };
    };
    const vToken = launchBody.result?._meta?.['hi0/viewer']?.token;
    assert.ok(vToken, `Expected scoped viewerToken from MCP launch, got status=${launchRes.status} body=${JSON.stringify(launchBody)}`);

    const vStatus = await fetch(`${baseUrl}/api/browser/session/status?viewerToken=${encodeURIComponent(vToken)}`);
    assert.equal(vStatus.status, 403);

    const vImport = await fetch(`${baseUrl}/api/browser/session/import?viewerToken=${encodeURIComponent(vToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storageState: makeSampleStorageState(), allowedDomains: ['github.com'] }),
    });
    assert.equal(vImport.status, 403);

    const vWipe = await fetch(`${baseUrl}/api/browser/session/wipe?viewerToken=${encodeURIComponent(vToken)}`, {
      method: 'POST',
    });
    assert.equal(vWipe.status, 403);

    // Full host session: status -> none
    const st0 = await fetch(`${baseUrl}/api/browser/session/status`, { headers: hostHeaders });
    assert.equal(st0.status, 200);
    const st0Json = (await st0.json()) as { ok: boolean; session: { state: string } };
    assert.equal(st0Json.ok, true);
    assert.equal(st0Json.session.state, 'none');

    // Full host session: import valid scoped session
    const imp = await fetch(`${baseUrl}/api/browser/session/import`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        storageState: makeSampleStorageState(),
        allowedDomains: ['github.com'],
        ttlSeconds: 3600,
        sourceLabel: 'work-session.json',
      }),
    });
    assert.equal(imp.status, 200);
    const impText = await imp.text();
    assert.ok(!impText.includes('super-secret-gh-token-12345'));
    const impJson = JSON.parse(impText) as {
      ok: boolean;
      importedCookies: number;
      session: { state: string; allowedDomains: string[] };
    };
    assert.equal(impJson.ok, true);
    assert.equal(impJson.importedCookies, 1);
    assert.equal(impJson.session.state, 'active');
    assert.deepEqual(impJson.session.allowedDomains, ['github.com']);

    // Oversized >5 MiB payload rejected with 413
    const huge = await fetch(`${baseUrl}/api/browser/session/import`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        storageState: 'a'.repeat(MAX_BROWSER_SESSION_IMPORT_BYTES + 100),
        allowedDomains: ['github.com'],
      }),
    });
    assert.equal(huge.status, 413);

    // Wipe clears imported session
    const wipe = await fetch(`${baseUrl}/api/browser/session/wipe`, {
      method: 'POST',
      headers: hostHeaders,
    });
    assert.equal(wipe.status, 200);
    const wipeJson = (await wipe.json()) as { ok: boolean; session: { state: string } };
    assert.equal(wipeJson.ok, true);
    assert.equal(wipeJson.session.state, 'none');
  } finally {
    await hub.close().catch(() => undefined);
    await hostBrowser.stop().catch(() => undefined);
    await cdp.close();
    rmSync(root, { recursive: true, force: true });
  }
});
