import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  buildNormalizedUserAgentOverride,
  DEFAULT_HOST_BROWSER_IDLE_MS,
  HostBrowserManager,
  normalizeHeadlessUserAgent,
} from '../src/host-browser-manager.js';
import type { HostBrowserLike } from '../src/host-browser-routes.js';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.js';
import {
  classifyHostSurfacePreference,
  decideShellWindowWake,
  emitShellWindowWake,
  HI0_SHELL_CMD_PREFIX,
} from '../src/shell-wake.js';

function makeClearableMockBrowser() {
  let clearCalls = 0;
  let running = true;
  const browser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => running,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running,
      activeTabId: running ? 'tab-1' : null,
      tabCount: running ? 1 : 0,
      viewport: { width: 1280, height: 800, dpr: 2 },
      binary: { name: 'Chrome', kind: 'chrome', path: '/mock/chromium' },
      pid: running ? 1234 : null,
      debugPort: running ? 9222 : null,
    }),
    ensureStarted: async () => {
      running = true;
    },
    stop: async () => {
      running = false;
    },
    setDownloadsDir: async () => {},
    clearBrowserData: async () => {
      clearCalls += 1;
      running = false;
      return { ok: true };
    },
    listTabs: async () => ({ ok: true, backend: 'host-cdp', tabs: [], activeTabId: null }),
    newTab: async (url) => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: 'tab-1',
      tabs: [
        {
          id: 'tab-1',
          appId: 'chrome',
          targetId: 'tab-1',
          url: url ?? 'about:blank',
          title: 'New',
          canGoBack: false,
          canGoForward: false,
        },
      ],
    }),
    navigate: async (targetId, url) => ({ ok: true, backend: 'host-cdp', tabId: targetId, url }),
    activateTab: async (tabId) => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: tabId,
      tabs: [
        {
          id: tabId,
          appId: 'chrome',
          targetId: tabId,
          url: 'https://example.com',
          title: 'Ex',
          canGoBack: false,
          canGoForward: false,
        },
      ],
    }),
    closeTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    history: async (_targetId, action) => ({ ok: true, backend: 'host-cdp', action }),
    resizeViewport: async () => ({ width: 1280, height: 800, dpr: 2 }),
    closeAll: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    setColorScheme: async () => {},
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async <T = unknown>() => ({ ok: true, targetId: null, result: {} as T }),
    cdpBatch: async () => ({ ok: true, targetId: null, results: [] }),
    captureScreenshot: async () => ({
      ok: true,
      targetId: 'tab-1',
      format: 'png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      width: 1280,
      height: 800,
    }),
    subscribeFrames: () => () => {},
    subscribeState: () => () => {},
  };
  return { browser, getClearCalls: () => clearCalls };
}

test('Browser session preservation: DEFAULT_HOST_BROWSER_IDLE_MS=0, standard Chrome UA normalization, and clearBrowserData wipes profileDir', async () => {
  assert.equal(DEFAULT_HOST_BROWSER_IDLE_MS, 0);

  assert.equal(
    normalizeHeadlessUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/134.0.6998.89 Safari/537.36',
    ),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.6998.89 Safari/537.36',
  );
  assert.equal(normalizeHeadlessUserAgent('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'), null);
  assert.equal(normalizeHeadlessUserAgent(''), null);

  // buildNormalizedUserAgentOverride preserves UA-CH metadata (Sec-CH-UA / navigator.userAgentData)
  const macOverride = buildNormalizedUserAgentOverride({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
    product: 'Chrome/159.0.8154.58',
    browserKind: 'chrome',
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.ok(macOverride);
  assert.equal(macOverride.userAgent.includes('HeadlessChrome'), false);
  assert.equal(macOverride.userAgentMetadata.platform, 'macOS');
  assert.equal(macOverride.userAgentMetadata.architecture, 'arm');
  assert.equal(macOverride.userAgentMetadata.fullVersion, '159.0.8154.58');
  assert.ok(
    macOverride.userAgentMetadata.brands.some(
      (b) => b.brand === 'Google Chrome' && b.version === '159',
    ),
  );

  const winEdgeOverride = buildNormalizedUserAgentOverride({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 HeadlessChrome/134.0.0.0 Safari/537.36',
    browserKind: 'edge',
    platform: 'win32',
    arch: 'x64',
  });
  assert.ok(winEdgeOverride);
  assert.equal(winEdgeOverride.userAgentMetadata.platform, 'Windows');
  assert.equal(winEdgeOverride.userAgentMetadata.architecture, 'x86');
  assert.ok(
    winEdgeOverride.userAgentMetadata.brands.some(
      (b) => b.brand === 'Microsoft Edge' && b.version === '134',
    ),
  );
  assert.equal(
    buildNormalizedUserAgentOverride({
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      browserKind: 'chrome',
    }),
    null,
  );

  const root = mkdtempSync(join(tmpdir(), 'hi0-clear-browser-data-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  writeFileSync(join(profileDir, 'Cookies'), 'mock-cookie-db');

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
  });

  try {
    assert.equal(existsSync(join(profileDir, 'Cookies')), true);
    await mgr.clearBrowserData();
    assert.equal(existsSync(profileDir), true);
    assert.equal(existsSync(join(profileDir, 'Cookies')), false);
    if (process.platform !== 'win32') {
      const mode = statSync(profileDir).mode & 0o777;
      assert.equal(mode, 0o700);
    }
  } finally {
    await mgr.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Two-class host surface routing matrix (Class 1 embedded-first vs Class 2 standalone-first)', () => {
  assert.equal(classifyHostSurfacePreference('antigravity'), 'embedded');
  assert.equal(classifyHostSurfacePreference('openai'), 'embedded');
  assert.equal(classifyHostSurfacePreference('inline'), 'standalone');
  assert.equal(classifyHostSurfacePreference('none'), 'standalone');
  assert.equal(classifyHostSurfacePreference(undefined), 'standalone');

  // Class 1 (Antigravity, ChatGPT · Codex): never wake on normal work; fallback on takeover only when no embedded viewer
  assert.equal(
    decideShellWindowWake({
      hostProfile: 'antigravity',
      trigger: 'work',
      hasEmbeddedViewer: false,
      sessionKey: 's1',
    }),
    null,
  );
  assert.equal(
    decideShellWindowWake({
      hostProfile: 'openai',
      trigger: 'takeover',
      hasEmbeddedViewer: true,
      sessionKey: 's1',
    }),
    null,
  );
  assert.deepEqual(
    decideShellWindowWake({
      hostProfile: 'antigravity',
      trigger: 'takeover',
      hasEmbeddedViewer: false,
      sessionKey: 's1',
    }),
    {
      action: 'show_window',
      focus: true,
      force: true,
      reason: 'takeover',
      sessionKey: 's1',
    },
  );
  assert.deepEqual(
    decideShellWindowWake({
      hostProfile: 'openai',
      trigger: 'folder_approval',
      hasEmbeddedViewer: false,
      sessionKey: 's2',
    }),
    {
      action: 'show_window',
      focus: true,
      force: true,
      reason: 'folder_approval',
      sessionKey: 's2',
    },
  );

  // Class 2 (Claude Desktop inline, Claude Code TUI / Grok Build none): passive wake on work, focus wake on takeover
  assert.deepEqual(
    decideShellWindowWake({
      hostProfile: 'inline',
      trigger: 'work',
      hasEmbeddedViewer: false,
      sessionKey: 'claude-desktop-1',
    }),
    {
      action: 'show_window',
      focus: false,
      force: false,
      reason: 'work',
      sessionKey: 'claude-desktop-1',
    },
  );
  assert.deepEqual(
    decideShellWindowWake({
      hostProfile: 'none',
      trigger: 'work',
      hasEmbeddedViewer: true,
      sessionKey: 'claude-code-1',
    }),
    {
      action: 'show_window',
      focus: false,
      force: false,
      reason: 'work',
      sessionKey: 'claude-code-1',
    },
  );
  assert.deepEqual(
    decideShellWindowWake({
      hostProfile: 'none',
      trigger: 'takeover',
      hasEmbeddedViewer: false,
      sessionKey: 'claude-code-1',
    }),
    {
      action: 'show_window',
      focus: true,
      force: true,
      reason: 'takeover',
      sessionKey: 'claude-code-1',
    },
  );

  // emitShellWindowWake only writes to stdout when HI0_SHELL_PID is set (unless custom writer injected)
  const cmd = decideShellWindowWake({
    hostProfile: 'none',
    trigger: 'work',
    hasEmbeddedViewer: false,
    sessionKey: 's-emit',
  })!;
  assert.equal(emitShellWindowWake(cmd, { env: {} }), false);
  const captured: string[] = [];
  assert.equal(emitShellWindowWake(cmd, { write: (line) => captured.push(line) }), true);
  assert.equal(captured.length, 1);
  assert.ok(captured[0]!.startsWith(HI0_SHELL_CMD_PREFIX));
  assert.deepEqual(JSON.parse(captured[0]!.slice(HI0_SHELL_CMD_PREFIX.length)), cmd);
});

test('Hub E2E: /api/browser/clear-data enforces host session (403 for viewerToken) and two-class shell wake respects live embedded viewers', async () => {
  assert.equal(isAllowedViewerApiRoute('POST', '/api/browser/clear-data', true), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/browser/clear-data', false), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/host-browser/clear-data', true), false);

  const root = mkdtempSync(join(tmpdir(), 'hi0-wake-e2e-'));
  const shellCommands: Array<Record<string, unknown>> = [];
  const { browser, getClearCalls } = makeClearableMockBrowser();

  const hub = await createHubServer({
    port: 0,
    baseDataDir: root,
    workspaceDir: join(root, 'workspace'),
    hostBrowser: browser,
    initialControlState: 'AGENT_CONTROL',
    onShellCommand: (line) => {
      if (line.startsWith(HI0_SHELL_CMD_PREFIX)) {
        shellCommands.push(
          JSON.parse(line.slice(HI0_SHELL_CMD_PREFIX.length)) as Record<string, unknown>,
        );
      }
    },
  });

  try {
    // Provision an external user token
    const createUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({ displayName: 'Test Agent' }),
    });
    assert.equal(createUserRes.status, 200);
    const createdUser = (await createUserRes.json()) as {
      ok: boolean;
      token: string;
      user: { id: string };
    };
    assert.equal(createdUser.ok, true);
    const agentToken = createdUser.token;

    // Issue a viewerToken via MCP App live entrypoint launch (canControl = true)
    const entryRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentToken}`,
        'X-Hi0-Mcp-Apps': 'antigravity',
        'Mcp-Session-Id': 'sess-agy',
      },
      body: JSON.stringify({ tool: 'hi0_execute', input: {} }),
    });
    assert.equal(entryRes.status, 200);
    const entryBody = (await entryRes.json()) as {
      mcpAppResult?: { _meta?: { 'hi0/viewer'?: { token?: string } } };
    };
    const viewerToken = entryBody.mcpAppResult?._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(viewerToken.length >= 16);

    // 1. viewerToken MUST get 403 on POST /api/browser/clear-data even with canControl=true
    const deniedClear = await fetch(`${hub.url}/api/browser/clear-data`, {
      method: 'POST',
      headers: { 'X-Hi0-Viewer-Token': viewerToken },
    });
    assert.equal(deniedClear.status, 403);
    assert.equal(getClearCalls(), 0);

    // 2. Host session token SUCCEEDS on POST /api/browser/clear-data
    const okClear = await fetch(`${hub.url}/api/browser/clear-data`, {
      method: 'POST',
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(okClear.status, 200);
    const clearJson = (await okClear.json()) as { ok: boolean };
    assert.equal(clearJson.ok, true);
    assert.equal(getClearCalls(), 1);

    // 2b. Authoritative theme sync: POST /api/system/theme updates GET /api/wallpaper for viewerToken
    const setThemeRes = await fetch(`${hub.url}/api/system/theme`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({ theme: 'light', preference: 'system' }),
    });
    assert.equal(setThemeRes.status, 200);
    const wpViewerRes = await fetch(`${hub.url}/api/wallpaper`, {
      headers: { 'X-Hi0-Viewer-Token': viewerToken },
    });
    assert.equal(wpViewerRes.status, 200);
    const wpViewerJson = (await wpViewerRes.json()) as {
      ok: boolean;
      theme?: string | null;
      themePreference?: string | null;
    };
    assert.equal(wpViewerJson.ok, true);
    assert.equal(wpViewerJson.theme, 'light');
    assert.equal(wpViewerJson.themePreference, 'system');

    // 3. Class 2 client (Claude Code / no MCP Apps) triggers human_takeover -> wakes & focuses standalone window
    const ccTakeover = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentToken}`,
        'Mcp-Session-Id': 'sess-claude-code',
      },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: 'login', reason: 'Sign in', waitForHandback: false },
      }),
    });
    assert.equal(ccTakeover.status, 200);
    assert.equal(shellCommands.length, 1);
    assert.deepEqual(shellCommands[0], {
      action: 'show_window',
      focus: true,
      force: true,
      reason: 'takeover',
      sessionKey: 'sess-claude-code',
    });

    // Resume to AGENT_CONTROL
    hub.arbiter.handback('local-console');

    // 4. Class 1 client (Antigravity) with NO live embedded WS viewer triggers human_takeover -> safety fallback wake
    shellCommands.length = 0;
    const agyFallback = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentToken}`,
        'X-Hi0-Mcp-Apps': 'antigravity',
        'Mcp-Session-Id': 'sess-agy-fallback',
      },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: 'login', reason: 'Sign in', waitForHandback: false },
      }),
    });
    assert.equal(agyFallback.status, 200);
    assert.equal(shellCommands.length, 1);
    assert.equal(shellCommands[0]!.focus, true);
    assert.equal(shellCommands[0]!.force, true);

    // Resume to AGENT_CONTROL and connect an embedded viewer over /ws/control
    hub.arbiter.handback('local-console');
    shellCommands.length = 0;
    const embeddedWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/control?clientId=mcp-console&viewerToken=${encodeURIComponent(viewerToken)}`,
    );
    await new Promise<void>((resolve, reject) => {
      embeddedWs.once('open', () => resolve());
      embeddedWs.once('error', reject);
    });
    try {
      // 5. Class 1 client (Antigravity) WITH live embedded viewer connected -> does NOT wake standalone window!
      const agyLive = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${agentToken}`,
          'X-Hi0-Mcp-Apps': 'antigravity',
          'Mcp-Session-Id': 'sess-agy-live',
        },
        body: JSON.stringify({
          tool: 'human_takeover',
          input: { kind: 'login', reason: 'Sign in', waitForHandback: false },
        }),
      });
      assert.equal(agyLive.status, 200);
      assert.equal(shellCommands.length, 0);
    } finally {
      embeddedWs.close();
    }

    // 6. Custom agent auto-naming on MCP handshake: POST /api/users { autoName: true } -> initialize claims name once
    const autoUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({ autoName: true }),
    });
    assert.equal(autoUserRes.status, 200);
    const autoUserBody = (await autoUserRes.json()) as {
      ok: boolean;
      token: string;
      user: { id: string; displayName: string; autoNamePending?: boolean };
    };
    assert.equal(autoUserBody.ok, true);
    assert.equal(autoUserBody.user.autoNamePending, true);
    assert.ok(autoUserBody.token.startsWith('hi0_u_'));

    // Generic clientInfo name is ignored so autoNamePending stays true
    const genericInit = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${autoUserBody.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'mcp-http' } },
      }),
    });
    assert.equal(genericInit.status, 200);

    // Real self-reported name ("OpenHands") claims the displayName and clears autoNamePending
    const realInit = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${autoUserBody.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { clientInfo: { name: 'OpenHands' } },
      }),
    });
    assert.equal(realInit.status, 200);

    // Subsequent handshake with a different name must NOT overwrite the claimed name
    const laterInit = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${autoUserBody.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { clientInfo: { name: 'OtherAgent' } },
      }),
    });
    assert.equal(laterInit.status, 200);

    const listUsersRes = await fetch(`${hub.url}/api/users`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const listUsersBody = (await listUsersRes.json()) as {
      users: Array<{ id: string; displayName: string; autoNamePending?: boolean }>;
    };
    const claimed = listUsersBody.users.find((u) => u.id === autoUserBody.user.id);
    assert.ok(claimed);
    assert.equal(claimed.displayName, 'OpenHands');
    assert.equal(claimed.autoNamePending, undefined);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});
