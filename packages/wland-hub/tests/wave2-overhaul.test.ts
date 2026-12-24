import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TakeoverKindSchema } from '@hi0/protocol';
import WebSocket from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import {
  buildMcpServerInstructions,
  CODE_MODE_DEFAULT_TIMEOUT_MS,
  CODE_MODE_MAX_TIMEOUT_MS,
} from '../src/code-mode-mcp.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { runInit } from '../src/hi0-cli.js';
import type { HostBrowserLike } from '../src/host-browser-routes.js';
import { getMcpPrompt, MCP_PROMPTS, readMcpResource } from '../src/mcp-extensions.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { pruneThumbCacheDir } from '../src/routes/space-routes.js';
import {
  computeSpaceBrowserProfileDir,
  createHubServer,
  isAllowedDevPortUrl,
  isAllowedViewerApiRoute,
  type VmController,
} from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function makeSwitchableHostBrowser() {
  const switches: Array<{ profileDir: string; downloadsDir?: string; spaceDir?: string }> = [];
  const tabs = [
    {
      id: 'tab-1',
      appId: 'chrome',
      targetId: 'tab-1',
      url: 'https://example.com',
      title: 'Example',
      canGoBack: false,
      canGoForward: false,
    },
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
      activeTabId: tabs[0]!.id,
      viewport: { width: 1280, height: 800, dpr: 2 },
      binary: { name: 'Chrome', kind: 'chrome', path: '/mock/chromium' },
      pid: 1234,
      debugPort: 9222,
    }),
    ensureStarted: async () => {},
    stop: async () => {},
    setDownloadsDir: async () => {},
    switchProfileDir: async (profileDir, downloadsDir, spaceDir) => {
      switches.push({ profileDir, downloadsDir, spaceDir });
    },
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp',
      tabs: [...tabs],
      activeTabId: tabs[0]!.id,
    }),
    newTab: async (url) => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: 'tab-2',
      tabs: [
        ...tabs,
        {
          id: 'tab-2',
          appId: 'chrome',
          targetId: 'tab-2',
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
      tabs: [...tabs],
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
  return { browser, switches };
}

test('Wave 2 P0: viewerToken enforces STRICT allowlist (403 on host-admin routes even when canControl=true)', async () => {
  // Unit assertions on isAllowedViewerApiRoute
  for (const [method, path] of [
    ['GET', '/api/mcp/clients'],
    ['POST', '/api/mcp/clients/cursor/install'],
    ['GET', '/api/system/preferences'],
    ['PUT', '/api/system/preferences'],
    ['GET', '/api/system/uninstall'],
    ['POST', '/api/system/uninstall'],
    ['GET', '/api/system/update-status'],
    ['POST', '/api/system/update/apply'],
    ['GET', '/api/users'],
    ['POST', '/api/users'],
    ['POST', '/api/space/select'],
    ['POST', '/api/space/switch'],
    ['GET', '/api/activity'],
    ['GET', '/api/space/linked-folders'],
    ['DELETE', '/api/outputs'],
    ['POST', '/api/wallpaper'],
    ['DELETE', '/api/wallpaper'],
    ['POST', '/api/session/reset'],
    ['POST', '/api/session/restart'],
  ] as const) {
    assert.equal(
      isAllowedViewerApiRoute(method, path, true),
      false,
      `Must deny canControl=true on ${method} ${path}`,
    );
    assert.equal(
      isAllowedViewerApiRoute(method, path, false),
      false,
      `Must deny canControl=false on ${method} ${path}`,
    );
  }

  for (const [method, path] of [
    ['GET', '/api/status'],
    ['GET', '/api/space'],
    ['POST', '/api/space/preview-url'],
    ['GET', '/api/apps/foot/icon'],
    ['GET', '/api/browser/status'],
    ['GET', '/api/windows'],
    ['GET', '/api/outputs'],
    ['GET', '/api/wallpaper'],
  ] as const) {
    assert.equal(
      isAllowedViewerApiRoute(method, path, true),
      true,
      `Must allow canControl=true on ${method} ${path}`,
    );
    assert.equal(
      isAllowedViewerApiRoute(method, path, false),
      true,
      `Must allow canControl=false on ${method} ${path}`,
    );
  }

  for (const [method, path] of [
    ['POST', '/api/browser/navigate'],
    ['POST', '/api/windows/action'],
    ['POST', '/api/control/takeover'],
    ['POST', '/api/control/handback'],
  ] as const) {
    assert.equal(
      isAllowedViewerApiRoute(method, path, true),
      true,
      `Must allow canControl=true on ${method} ${path}`,
    );
    assert.equal(
      isAllowedViewerApiRoute(method, path, false),
      false,
      `Must deny canControl=false on ${method} ${path}`,
    );
  }

  // Live Hub HTTP E2E verification with real MCP-minted rw + ro viewerTokens
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-wave2-viewer-'));
  const wsDir = join(tmpDir, 'space');
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'report.html'), '<h1>Report</h1>', 'utf8');
  const hb = makeSwitchableHostBrowser();

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmpDir, 'data'),
    workspaceDir: wsDir,
    usersStorePath: join(tmpDir, 'users.json'),
    hostBrowser: hb.browser,
  });

  try {
    const adminHdr = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    async function mintViewerToken(
      id: string,
      trustLevel: 'collaborator' | 'readonly',
    ): Promise<string> {
      const uRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({ id, displayName: id, trustLevel }),
      });
      const { token } = (await uRes.json()) as { token: string };
      const initRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            clientInfo: { name: 'antigravity' },
            capabilities: {
              extensions: {
                'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
              },
            },
          },
        }),
      });
      const sid = initRes.headers.get('mcp-session-id')!;
      const callRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Mcp-Session-Id': sid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'hi0_execute', arguments: {} },
        }),
      });
      const callJson = (await callRes.json()) as {
        result: { _meta?: { 'hi0/viewer'?: { token: string } } };
      };
      const vt = callJson.result._meta?.['hi0/viewer']?.token;
      assert.ok(vt, `Expected viewer token for ${id}`);
      return vt;
    }

    const rwToken = await mintViewerToken('rw-viewer-bot', 'collaborator');
    const roToken = await mintViewerToken('ro-viewer-bot', 'readonly');

    // BOTH rw and ro viewerTokens MUST receive 403 on host-admin routes
    for (const [label, tok] of [
      ['rw', rwToken],
      ['ro', roToken],
    ] as const) {
      const hdr = { 'X-Hi0-Viewer-Token': tok };
      const jsonHdr = { 'Content-Type': 'application/json', ...hdr };

      assert.equal(
        (await fetch(`${hub.url}/api/mcp/clients`, { headers: hdr })).status,
        403,
        `${label} GET /api/mcp/clients`,
      );
      assert.equal(
        (
          await fetch(`${hub.url}/api/system/preferences`, {
            method: 'PUT',
            headers: jsonHdr,
            body: '{}',
          })
        ).status,
        403,
        `${label} PUT /api/system/preferences`,
      );
      assert.equal(
        (
          await fetch(`${hub.url}/api/system/uninstall`, {
            method: 'POST',
            headers: jsonHdr,
            body: '{"confirm":true}',
          })
        ).status,
        403,
        `${label} POST /api/system/uninstall`,
      );
      assert.equal(
        (await fetch(`${hub.url}/api/users`, { headers: hdr })).status,
        403,
        `${label} GET /api/users`,
      );
      assert.equal(
        (await fetch(`${hub.url}/api/activity`, { headers: hdr })).status,
        403,
        `${label} GET /api/activity`,
      );
      assert.equal(
        (
          await fetch(`${hub.url}/api/space/select`, {
            method: 'POST',
            headers: jsonHdr,
            body: '{}',
          })
        ).status,
        403,
        `${label} POST /api/space/select`,
      );

      // /ws/activity MUST reject scoped viewerToken grants with HTTP 403 (no upgrade / snapshot)
      const wsStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const ws = new WebSocket(
          `${hub.url.replace(/^http/, 'ws')}/ws/activity?viewerToken=${encodeURIComponent(tok)}`,
        );
        const timer = setTimeout(() => {
          ws.terminate();
          rejectStatus(new Error(`${label} /ws/activity upgrade check timed out`));
        }, 4000);
        ws.once('open', () => {
          clearTimeout(timer);
          ws.terminate();
          rejectStatus(new Error(`${label} viewerToken unexpectedly upgraded /ws/activity`));
        });
        ws.once('unexpected-response', (_req, res) => {
          clearTimeout(timer);
          const code = res.statusCode ?? 0;
          res.resume();
          ws.terminate();
          resolveStatus(code);
        });
        ws.once('error', (err) => {
          clearTimeout(timer);
          rejectStatus(err);
        });
      });
      assert.equal(wsStatus, 403, `${label} WS /ws/activity must reject with 403`);

      // Whitelisted read-only + POST /api/space/preview-url succeed for both
      assert.equal((await fetch(`${hub.url}/api/status`, { headers: hdr })).status, 200);
      assert.equal((await fetch(`${hub.url}/api/space`, { headers: hdr })).status, 200);
      assert.equal((await fetch(`${hub.url}/api/outputs`, { headers: hdr })).status, 200);
      assert.equal((await fetch(`${hub.url}/api/wallpaper`, { headers: hdr })).status, 200);
      const previewRes = await fetch(`${hub.url}/api/space/preview-url`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ path: 'out/report.html' }),
      });
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as { ok: boolean; url: string };
      assert.equal(previewJson.ok, true);
      assert.ok(previewJson.url.startsWith(`${hub.previewOrigin}/`));
    }

    // Mutating control / browser routes: rw allowed, ro denied (403)
    const rwCtrl = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': rwToken },
      body: JSON.stringify({ clientId: 'rw-viewer', locked: false }),
    });
    assert.equal(rwCtrl.status, 200);

    const roCtrl = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': roToken },
      body: JSON.stringify({ clientId: 'ro-viewer', locked: false }),
    });
    assert.equal(roCtrl.status, 403);

    const roNav = await fetch(`${hub.url}/api/browser/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Viewer-Token': roToken },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    assert.equal(roNav.status, 403);

    // Full Hub sessionToken MUST still upgrade /ws/activity and receive activity.snapshot
    const sessionActivityWs = await connectControlWs(
      `${hub.url.replace(/^http/, 'ws')}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      hub.url,
    );
    try {
      const snapshot = await sessionActivityWs.nextJson((m) => m.type === 'activity.snapshot');
      assert.equal(snapshot.type, 'activity.snapshot');
      assert.ok(Array.isArray(snapshot.entries));
    } finally {
      sessionActivityWs.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2: Per-Space host-browser-profile isolation, named *.hi0.localhost dev ports, and thumb-cache LRU cap', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-wave2-space-'));
  const baseDataDir = join(tmpDir, 'data');
  const spaceA = join(tmpDir, 'space-a');
  const spaceB = join(tmpDir, 'space-b');
  mkdirSync(spaceA, { recursive: true });
  mkdirSync(spaceB, { recursive: true });

  // 1. Deterministic per-Space profile paths with 16-hex SHA-256 hash
  const profA = computeSpaceBrowserProfileDir(baseDataDir, spaceA);
  const profB = computeSpaceBrowserProfileDir(baseDataDir, spaceB);
  assert.notEqual(profA, profB);
  assert.match(profA, /host-browser-profiles[/\\][0-9a-f]{16}$/);
  assert.match(profB, /host-browser-profiles[/\\][0-9a-f]{16}$/);
  assert.equal(profA, computeSpaceBrowserProfileDir(baseDataDir, `${spaceA}/`));

  // 2. Switching Spaces via POST /api/space/select switches Host Browser profile dir
  const spaceConfig = new SpaceConfigManager(baseDataDir);
  spaceConfig.selectSpace(spaceA);
  const hb = makeSwitchableHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    spaceConfig,
    workspaceDir: spaceA,
    hostBrowser: hb.browser,
  });
  try {
    const res = await fetch(`${hub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hi0-Session-Token': hub.sessionToken },
      body: JSON.stringify({ spaceDir: spaceB }),
    });
    assert.equal(res.status, 200);
    assert.equal(hb.switches.length, 1);
    assert.equal(hb.switches[0]?.profileDir, profB);
    assert.equal(hb.switches[0]?.downloadsDir, join(spaceB, 'downloads'));
    assert.equal(hb.switches[0]?.spaceDir, spaceB);
  } finally {
    await hub.close();
  }

  // 3. Named *.hi0.localhost:<hubPort> allowlist validation
  assert.equal(isAllowedDevPortUrl(new URL('http://3000.hi0.localhost:1108/app'), 1108), true);
  assert.equal(isAllowedDevPortUrl(new URL('http://web-app.hi0.localhost:1108/'), 1108), true);
  assert.equal(isAllowedDevPortUrl(new URL('http://a.hi0.localhost:1108/'), 1108), true);
  assert.equal(isAllowedDevPortUrl(new URL('http://hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://sub.web.hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://1108.hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://48081.hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://3000.hi0.localhost:9999/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('https://web.hi0.localhost:1108/'), 1108), false);

  // 4. thumb-cache LRU eviction enforces maxFiles and maxBytes and skips symlinks
  const thumbDir = join(tmpDir, 'thumb-cache');
  mkdirSync(thumbDir, { recursive: true });
  const outsideFile = join(tmpDir, 'outside.png');
  writeFileSync(outsideFile, 'keep-me');
  symlinkSync(outsideFile, join(thumbDir, 'link.png'));
  const baseTime = Date.now() - 10_000;
  for (let i = 0; i < 6; i += 1) {
    const p = join(thumbDir, `thumb-${i}.png`);
    writeFileSync(p, Buffer.alloc(100, i));
    const t = new Date(baseTime + i * 1000);
    utimesSync(p, t, t);
  }
  const pruned = pruneThumbCacheDir(thumbDir, 3, 250);
  assert.equal(pruned.removed, 4);
  assert.equal(pruned.remainingFiles, 2);
  assert.equal(pruned.remainingBytes, 200);
  assert.equal(existsSync(join(thumbDir, 'thumb-4.png')), true);
  assert.equal(existsSync(join(thumbDir, 'thumb-5.png')), true);
  assert.equal(existsSync(join(thumbDir, 'thumb-0.png')), false);
  assert.equal(existsSync(outsideFile), true);

  rmSync(tmpDir, { recursive: true, force: true });
});

test('Wave 2: MCP / Code Mode contracts (human_takeover payment/other, ui_type submit, ui_screenshot target, ui_pointer right_click, unified timeout, single-source instructions)', async () => {
  // 1. TakeoverKindSchema aligns on all 6 kinds
  for (const kind of ['login', '2fa', 'captcha', 'payment', 'review', 'other'] as const) {
    assert.equal(TakeoverKindSchema.parse(kind), kind);
  }

  // 2. Unified Code Mode timeout constants (default 60s, max 180s)
  assert.equal(CODE_MODE_DEFAULT_TIMEOUT_MS, 60_000);
  assert.equal(CODE_MODE_MAX_TIMEOUT_MS, 180_000);

  // 3. Single-source instructions & all 3 prompts strictly in Code Mode (zero V1 tool names, zero /host/)
  const instructions = buildMcpServerInstructions({
    userId: 'codex',
    linkedProjectPaths: ['/projects/demo'],
  });
  assert.match(instructions, /hi0_execute/);
  assert.match(instructions, /\/projects\/demo/);
  assert.equal(instructions.includes('/host/'), false);
  assert.equal(/\b(ui_observe|ui_act|shell_exec|workspace_files)\b/.test(instructions), false);

  assert.equal(MCP_PROMPTS.length, 3);
  for (const prompt of MCP_PROMPTS) {
    const rendered = getMcpPrompt(prompt.name, { goal: 'test', topic: 'test' });
    assert.ok(rendered);
    const text = rendered.messages.map((m) => m.content.text).join('\n');
    assert.match(text, /hi0_execute/);
    assert.equal(text.includes('/host/'), false);
    assert.equal(/\b(ui_observe|ui_act|shell_exec|workspace_files)\b/.test(text), false);
  }

  const overviewRes = readMcpResource('hi0://space/overview', {
    controlState: 'AGENT_CONTROL',
    epoch: 0,
    vmRunning: true,
    waylandReady: true,
    apps: [],
  });
  assert.ok(overviewRes);
  const overviewText = overviewRes.contents[0]!.text;
  assert.equal(overviewText.includes('/host/'), false);

  // 4. McpRuntime contract fixes: ui_type(submit), ui_screenshot(target), ui_pointer(right_click), human_takeover(payment/other + app/windowId)
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-wave2-rt-'));
  const pointerCalls: Array<{ action: string; x?: number; y?: number; button?: string }> = [];
  const typeCalls: Array<{ text: string; pressEnter?: boolean }> = [];
  const screenshotRefs: Array<unknown> = [];
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const winObj = {
    key: 'c1s1',
    appId: 'foot',
    title: 'Terminal',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    focused: true,
    minimized: false,
    maximized: false,
  };

  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const fakeShadow = {
    ensureConnected: async () => true,
    disconnect: () => {},
    windows: () => [winObj],
    findWindow: () => winObj,
    getActiveFocusKey: () => 'c1s1',
    getCommitSeq: () => 1,
    windowAction: async () => ({ ok: true, windows: [winObj] }),
    pointerAction: async (opts: { action: string; x?: number; y?: number; button?: string }) => {
      pointerCalls.push(opts);
    },
    typeText: async (text: string, opts?: { pressEnter?: boolean }) => {
      typeCalls.push({ text, pressEnter: opts?.pressEnter });
      return { typed: text.length, method: 'keys' as const };
    },
    screenshotPng: async (winRef?: unknown) => {
      screenshotRefs.push(winRef ?? null);
      return { png: tinyPng, width: 1, height: 1 };
    },
  };

  const runtime = createMcpRuntime({
    arbiter,
    workspaceDir: wsDir,
    shadow: fakeShadow as never,
    onTakeoverRequested: () => {},
  });

  try {
    // ui_type accepts submit: true AND pressEnter: true
    const typeSubmitRes = await runtime.executeTool('ui_type', {
      text: 'hello world',
      submit: true,
    });
    assert.equal(typeSubmitRes.ok, true);
    const typeEnterRes = await runtime.executeTool('ui_type', {
      text: 'second line',
      pressEnter: true,
    });
    assert.equal(typeEnterRes.ok, true);
    assert.deepEqual(typeCalls, [
      { text: 'hello world', pressEnter: true },
      { text: 'second line', pressEnter: true },
    ]);

    // ui_screenshot accepts target: 'window' AND legacy scope: 'desktop'
    const shotTarget = await runtime.executeTool('ui_screenshot', {
      target: 'window',
      app: 'foot',
    });
    assert.equal(shotTarget.ok, true);
    const shotScope = await runtime.executeTool('ui_screenshot', { scope: 'desktop' });
    assert.equal(shotScope.ok, true);
    assert.equal(screenshotRefs.length, 2);
    assert.ok(screenshotRefs[0] !== null, 'target="window" must pass window ref to screenshotPng');
    assert.equal(
      screenshotRefs[1],
      null,
      'scope="desktop" must pass no window ref to screenshotPng',
    );

    // ui_pointer maps right_click -> click with button="right"
    const rcRes = await runtime.executeTool('ui_pointer', {
      action: 'right_click',
      x: 100,
      y: 200,
    });
    assert.equal(rcRes.ok, true);
    assert.equal(pointerCalls.length, 1);
    assert.equal(pointerCalls[0]?.action, 'click');
    assert.equal(pointerCalls[0]?.button, 'right');

    // human_takeover accepts payment & other + app + windowId
    const payRes = await runtime.executeTool('human_takeover', {
      kind: 'payment',
      reason: 'Confirm Stripe checkout',
      app: 'browser',
      windowId: 'w-checkout',
      waitForHandback: false,
      timeoutSeconds: 180,
    });
    assert.equal(payRes.ok, true);
    arbiter.handback('human');

    const otherRes = await runtime.executeTool('human_takeover', {
      kind: 'other',
      reason: 'Verify legal checkbox',
      waitForHandback: false,
    });
    assert.equal(otherRes.ok, true);

    // Concurrent stderr handling in CodeModeDispatcher
    const dispatcher = new CodeModeDispatcher((runnerPyCode) => ({
      command: 'python3',
      args: ['-u', '-c', runnerPyCode],
      env: process.env,
    }));
    try {
      const [r1, r2] = await Promise.all([
        dispatcher.execute({
          language: 'python',
          cwd: wsDir,
          timeoutMs: 10_000,
          code: 'import sys, time\nsys.stderr.write("err-one\\n")\nsys.stderr.flush()\ntime.sleep(0.05)\nhi0.result({"run": 1})\n',
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
        dispatcher.execute({
          language: 'python',
          cwd: wsDir,
          timeoutMs: 10_000,
          code: 'import sys, time\nsys.stderr.write("err-two\\n")\nsys.stderr.flush()\ntime.sleep(0.05)\nhi0.result({"run": 2})\n',
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.match(r1.stderrTail, /err-one/);
      assert.match(r2.stderrTail, /err-two/);
    } finally {
      dispatcher.close();
    }
  } finally {
    runtime.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Wave 2: Egress proxy container gateway env wiring across Apple/Docker/WSL drivers + CLI runInit Bearer token provisioning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wave2-gw-'));
  try {
    const endpoint = {
      hostGatewayIp: '192.168.64.1',
      port: 18888,
      url: 'http://192.168.64.1:18888',
    };

    const apple = new AppleContainerVmDriver({ baseDataDir: dir });
    apple.setEgressProxyEndpoint(endpoint);
    const appleArgs = apple.buildContainerRunArgs();
    assert.ok(appleArgs.includes('HI0_EGRESS_PROXY_URL=http://192.168.64.1:18888'));
    assert.ok(appleArgs.includes('HTTP_PROXY=http://192.168.64.1:18888'));
    assert.ok(appleArgs.includes('HTTPS_PROXY=http://192.168.64.1:18888'));
    assert.ok(appleArgs.includes('HI0_HOST_GATEWAY_IP=192.168.64.1'));
    assert.equal(
      appleArgs.some((a) => a.includes('SYS_ADMIN')),
      false,
    );
    assert.equal(
      appleArgs.some((a) => a.includes('/var/lib/hi0-browser-profile')),
      false,
    );

    const docker = new DockerVmDriver({ baseDataDir: dir });
    docker.setEgressProxyEndpoint(endpoint);
    const dockerArgs = docker.buildContainerRunArgs();
    assert.ok(dockerArgs.includes('HI0_EGRESS_PROXY_URL=http://192.168.64.1:18888'));
    assert.ok(dockerArgs.includes('HTTP_PROXY=http://192.168.64.1:18888'));
    assert.ok(dockerArgs.includes('HTTPS_PROXY=http://192.168.64.1:18888'));

    const wsl = new WslVmDriver({ baseDataDir: dir });
    wsl.setEgressProxyEndpoint(endpoint);
    const wslArgs = wsl.buildEntrypointCommandArgs();
    assert.ok(wslArgs.includes('HI0_EGRESS_PROXY_URL=http://192.168.64.1:18888'));
    assert.ok(wslArgs.includes('HTTP_PROXY=http://192.168.64.1:18888'));
    assert.ok(wslArgs.includes('HTTPS_PROXY=http://192.168.64.1:18888'));

    // CLI runInit provisions Bearer token matching UI install() and writes zero .hi0.bak files
    const fakeHome = join(dir, 'home');
    const fakeData = join(dir, 'data');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.cursor'), { recursive: true });
    const report = runInit(
      { clients: ['claude-code', 'cursor'], noSkill: true },
      {
        homeDir: fakeHome,
        baseDataDir: fakeData,
        hubUrl: 'http://127.0.0.1:1108',
        stdioCommand: '/usr/local/bin/node',
        stdioScriptPath: '/opt/hi0/stdio.js',
        pathExists: (p) => p.startsWith(fakeHome) && existsSync(p),
      },
    );
    assert.equal(report.ok, true);
    assert.equal(report.clients.length, 2);

    const claudeCfg = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')) as {
      mcpServers: { hi0: { headers?: { Authorization?: string } } };
    };
    assert.match(claudeCfg.mcpServers.hi0.headers?.Authorization ?? '', /^Bearer hi0_u_[a-f0-9]+$/);
    assert.equal(existsSync(join(fakeHome, '.claude.json.hi0.bak')), false);

    const cursorCfg = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'mcp.json'), 'utf8')) as {
      mcpServers: { hi0: { headers?: { Authorization?: string } } };
    };
    assert.match(cursorCfg.mcpServers.hi0.headers?.Authorization ?? '', /^Bearer hi0_u_[a-f0-9]+$/);
    assert.equal(existsSync(join(fakeHome, '.cursor', 'mcp.json.hi0.bak')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function connectControlWs(
  url: string,
  origin: string,
): Promise<{
  ws: WebSocket;
  nextJson: (
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    const queue: Record<string, unknown>[] = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on('message', (data) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
      const idx = waiters.findIndex((w) => !w.predicate || w.predicate(msg));
      if (idx >= 0) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter!.timer);
        waiter!.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        nextJson: (predicate, timeoutMs = 4000) => {
          const idx = queue.findIndex((m) => !predicate || predicate(m));
          if (idx >= 0) {
            return Promise.resolve(queue.splice(idx, 1)[0]!);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === res);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error(`Timed out waiting for WS JSON message after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, reject: rej, timer });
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

    ws.once('error', (err) => reject(err));
  });
}

test('Wave 2 P0: /ws/control restricts session.reset to full Hub sessions while preserving viewer control commands', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-control-reset-'));
  const wsDir = join(tmpDir, 'space');
  mkdirSync(wsDir, { recursive: true });
  const hb = makeSwitchableHostBrowser();

  let resetCalls = 0;
  const mockVm: VmController = {
    runtime: 'apple-container',
    vmName: 'hi0-reset-test',
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-reset-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: wsDir,
      apps: [],
    }),
    ensureRunning: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-reset-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: wsDir,
      apps: [],
    }),
    launchApp: async (app: string) => ({ ok: true, app }),
    reset: async () => {
      resetCalls += 1;
      return {
        runtime: 'apple-container',
        vmName: 'hi0-reset-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsDir,
        apps: [],
      };
    },
  };

  async function mintViewerToken(
    hubUrl: string,
    sessionToken: string,
    id: string,
    trustLevel: 'collaborator' | 'readonly',
  ): Promise<string> {
    const adminHdr = { 'Content-Type': 'application/json', 'X-Hi0-Session-Token': sessionToken };
    const uRes = await fetch(`${hubUrl}/api/users`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ id, displayName: id, trustLevel }),
    });
    const { token } = (await uRes.json()) as { token: string };
    const initRes = await fetch(`${hubUrl}/mcp?user=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;
    const callRes = await fetch(`${hubUrl}/mcp?user=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    const vt = callJson.result._meta?.['hi0/viewer']?.token;
    assert.ok(vt, `Expected viewer token for ${id}`);
    return vt;
  }

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmpDir, 'data'),
    workspaceDir: wsDir,
    usersStorePath: join(tmpDir, 'users.json'),
    hostBrowser: hb.browser,
    vm: mockVm,
  });

  try {
    const rwToken = await mintViewerToken(
      hub.url,
      hub.sessionToken,
      'rw-reset-bot',
      'collaborator',
    );
    const roToken = await mintViewerToken(hub.url, hub.sessionToken, 'ro-reset-bot', 'readonly');

    // Confirm HTTP POST /api/session/reset denies collaborator viewerToken with 403 SESSION_AUTH_REQUIRED
    const httpResetRes = await fetch(`${hub.url}/api/session/reset`, {
      method: 'POST',
      headers: { 'X-Hi0-Viewer-Token': rwToken },
    });
    assert.equal(httpResetRes.status, 403);
    const httpResetBody = (await httpResetRes.json()) as { code?: string };
    assert.equal(httpResetBody.code, 'SESSION_AUTH_REQUIRED');
    assert.equal(resetCalls, 0);

    // 1. Collaborator viewerToken (canControl: true) on /ws/control is denied session.reset
    //    but retains control.takeover, control.handback, control.pause, control.resume.
    const rwWs = await connectControlWs(
      `ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${encodeURIComponent(rwToken)}`,
      hub.url,
    );
    try {
      await rwWs.nextJson((m) => m.type === 'session.state');

      const errP = rwWs.nextJson((m) => m.type === 'error');
      rwWs.ws.send(JSON.stringify({ type: 'session.reset', clientId: 'mcp-console' }));
      const errMsg = await errP;
      assert.equal(errMsg.code, 'SESSION_AUTH_REQUIRED');
      assert.match(String(errMsg.message ?? ''), /Full Hub session authentication/i);
      assert.equal(resetCalls, 0);

      // control.takeover
      const takeoverP = rwWs.nextJson(
        (m) => m.type === 'session.state' && m.state === 'HUMAN_TAKEOVER',
      );
      rwWs.ws.send(
        JSON.stringify({ type: 'control.takeover', clientId: 'mcp-console', locked: false }),
      );
      await takeoverP;

      // control.handback
      const handbackP = rwWs.nextJson(
        (m) => m.type === 'session.state' && m.state === 'AGENT_CONTROL',
      );
      rwWs.ws.send(JSON.stringify({ type: 'control.handback', clientId: 'mcp-console' }));
      await handbackP;

      // control.pause
      const pauseP = rwWs.nextJson((m) => m.type === 'session.state' && m.state === 'PAUSED');
      rwWs.ws.send(JSON.stringify({ type: 'control.pause', clientId: 'mcp-console' }));
      await pauseP;

      // control.resume
      const resumeP = rwWs.nextJson(
        (m) => m.type === 'session.state' && m.state === 'AGENT_CONTROL',
      );
      rwWs.ws.send(JSON.stringify({ type: 'control.resume', clientId: 'mcp-console' }));
      await resumeP;
      assert.equal(resetCalls, 0);
    } finally {
      rwWs.close();
    }

    // 2. Read-only viewerToken (canControl: false) is still rejected early on all control commands
    const roWs = await connectControlWs(
      `ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${encodeURIComponent(roToken)}`,
      hub.url,
    );
    try {
      await roWs.nextJson((m) => m.type === 'session.state');
      const roErrP = roWs.nextJson((m) => m.type === 'error');
      roWs.ws.send(JSON.stringify({ type: 'session.reset', clientId: 'mcp-console' }));
      const roErr = await roErrP;
      assert.match(String(roErr.message ?? ''), /Read-only viewer/i);
      assert.equal(resetCalls, 0);
    } finally {
      roWs.close();
    }

    // 3. Full Hub session token can still invoke session.reset over /ws/control
    const sessionWs = await connectControlWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      hub.url,
    );
    try {
      await sessionWs.nextJson((m) => m.type === 'session.state');
      const resetStateP = sessionWs.nextJson((m) => m.type === 'session.state');
      sessionWs.ws.send(JSON.stringify({ type: 'session.reset', clientId: 'local-console' }));
      await resetStateP;
      assert.equal(resetCalls, 1);
    } finally {
      sessionWs.close();
    }
  } finally {
    await hub.close();
  }

  // 4. Even when options.vm is not configured, viewer sockets still receive SESSION_AUTH_REQUIRED
  const hubNoVm = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmpDir, 'data-novm'),
    workspaceDir: wsDir,
    usersStorePath: join(tmpDir, 'users-novm.json'),
    hostBrowser: hb.browser,
  });
  try {
    const rwTokenNoVm = await mintViewerToken(
      hubNoVm.url,
      hubNoVm.sessionToken,
      'rw-novm-bot',
      'collaborator',
    );
    const rwWsNoVm = await connectControlWs(
      `ws://127.0.0.1:${hubNoVm.port}/ws/control?viewerToken=${encodeURIComponent(rwTokenNoVm)}`,
      hubNoVm.url,
    );
    try {
      await rwWsNoVm.nextJson((m) => m.type === 'session.state');
      const errP = rwWsNoVm.nextJson((m) => m.type === 'error');
      rwWsNoVm.ws.send(JSON.stringify({ type: 'session.reset', clientId: 'mcp-console' }));
      const errMsg = await errP;
      assert.equal(errMsg.code, 'SESSION_AUTH_REQUIRED');
    } finally {
      rwWsNoVm.close();
    }
  } finally {
    await hubNoVm.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
