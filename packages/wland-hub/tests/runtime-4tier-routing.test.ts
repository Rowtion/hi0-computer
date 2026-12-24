import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InputArbiter } from '../src/index.js';
import {
  createMcpRuntime,
  parseValidCdpPort,
  resolveAtspiWindowOrigin,
  resolveCdpRoute,
  selectCdpTargetForApp,
  type McpVmController,
} from '../src/mcp-runtime.js';
import { computeExternalAgentIdleYieldMs, createHubServer } from '../src/server.js';
import { classifyFloatingDialogs, type ShadowCompositor } from '../src/shadow-compositor.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  return {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp',
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp(app) {
      return { ok: true, app };
    },
    async reset() {
      return this.status();
    },
    async cdpTargets() {
      return [];
    },
    async atspiApps() {
      return [];
    },
    ...overrides,
  };
}

test('resolveCdpRoute routes explicit cdpPorts, browser URLs, chrome-* windows, and native AT-SPI apps cleanly', () => {
  // Valid vs invalid explicit ports
  assert.equal(parseValidCdpPort(9230), 9230);
  assert.equal(parseValidCdpPort(1024), 1024);
  assert.equal(parseValidCdpPort(65535), 65535);
  assert.equal(parseValidCdpPort(80), undefined);
  assert.equal(parseValidCdpPort(70000), undefined);
  assert.equal(parseValidCdpPort(9230.5), undefined);
  assert.equal(parseValidCdpPort('9230'), undefined);

  // Explicit cdpPort override routes cleanly to CDP
  const customElectron = resolveCdpRoute('custom-electron', undefined, 9245);
  assert.equal(customElectron.useCdp, true);
  assert.equal(customElectron.cdpPort, 9245);

  // Direct browser URL and chrome-* windows route to Chromium CDP
  const urlRoute = resolveCdpRoute('https://hoppscotch.io');
  assert.equal(urlRoute.useCdp, true);
  assert.equal(urlRoute.cdpPort, undefined);
  assert.equal(urlRoute.isBrowserUrl, true);

  const chromeWin = resolveCdpRoute(undefined, {
    appId: 'chrome-127.0.0.1__browser_t_t1-Default',
    title: 'Hoppscotch',
  });
  assert.equal(chromeWin.useCdp, true);
  assert.equal(chromeWin.cdpPort, undefined);

  // Local-service Chromium app window resolves to CDP via chrome-* prefix
  const marimoByWin = resolveCdpRoute(undefined, {
    appId: 'chrome-127.0.0.1__-Default',
    title: 'marimo',
  });
  assert.equal(marimoByWin.useCdp, true);
  assert.equal(marimoByWin.cdpPort, undefined);

  // Native non-CDP apps never misroute to Chromium even when a Chromium window is passed
  for (const nativeApp of [
    'gimp',
    'okular',
    'gnome-calculator',
    'aisleriot',
    'libreoffice-writer',
  ]) {
    const r = resolveCdpRoute(nativeApp, { appId: 'chromium', title: 'Chromium' });
    assert.equal(r.useCdp, false, `Expected ${nativeApp} not to route to CDP`);
  }
});

test('selectCdpTargetForApp selects matching WebApp page target over unrelated tabs and workers', () => {
  const targets = [
    {
      targetId: 'TAB_NEWTAB',
      type: 'page',
      title: 'Hi0 New Tab',
      url: 'http://127.0.0.1:8081/browser/t/t0',
    },
    {
      targetId: 'SW_HOPP',
      type: 'service_worker',
      title: 'Hoppscotch SW',
      url: 'https://hoppscotch.io/sw.js',
    },
    {
      targetId: 'TAB_HOPP',
      type: 'page',
      title: 'Hoppscotch • Open source API development ecosystem',
      url: 'https://hoppscotch.io/',
    },
    {
      targetId: 'TAB_DRAW',
      type: 'page',
      title: '你画我猜',
      url: 'http://127.0.0.1:8081/apps/draw-guess',
    },
  ];

  const hoppRoute = resolveCdpRoute(undefined, {
    appId: 'chrome-hoppscotch.io__-Default',
    title: 'Hoppscotch',
  });
  assert.equal(hoppRoute.useCdp, true);
  const pickedHopp = selectCdpTargetForApp(targets, {
    win: { appId: 'chrome-hoppscotch.io__-Default', title: 'Hoppscotch' },
  });
  assert.equal(pickedHopp?.targetId, 'TAB_HOPP');

  // Direct URL must match path (/apps/draw-guess), not /browser/t/t0
  const drawRoute = resolveCdpRoute('http://127.0.0.1:8081/apps/draw-guess');
  assert.equal(drawRoute.useCdp, true);
  const pickedDraw = selectCdpTargetForApp(targets, {
    app: 'http://127.0.0.1:8081/apps/draw-guess',
  });
  assert.equal(pickedDraw?.targetId, 'TAB_DRAW');
});

test('MCP runtime routes multi-port Electron CDP and WebApp targets across observe/act/type/pointer/wait', async () => {
  const arbiter = new InputArbiter();
  const cdpCalls: Array<{ method: string; targetId?: string; cdpPort?: number }> = [];
  const targetQueries: Array<number | undefined> = [];

  const vm = makeBaseVm({
    async cdpTargets(cdpPort?: number) {
      targetQueries.push(cdpPort);
      if (cdpPort === 9230) {
        return [
          {
            targetId: 'VSCODE_MAIN',
            type: 'page',
            title: 'workspace - Visual Studio Code',
            url: 'vscode-file://vscode-app/workbench.html',
          },
        ];
      }
      if (cdpPort === 9231) {
        return [
          {
            targetId: 'OBSIDIAN_MAIN',
            type: 'page',
            title: 'Vault - Obsidian',
            url: 'app://obsidian.md/index.html',
          },
        ];
      }
      return [
        {
          targetId: 'TAB_HOME',
          type: 'page',
          title: 'Hi0 New Tab',
          url: 'http://127.0.0.1:8081/browser/t/t0',
        },
        {
          targetId: 'TAB_HOPP',
          type: 'page',
          title: 'Hoppscotch',
          url: 'https://hoppscotch.io/',
        },
      ];
    },
    async cdpCommand<T>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      cdpPort?: number,
    ) {
      cdpCalls.push({ method, targetId, cdpPort });
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: targetId ?? 'DEFAULT',
            result: {
              result: {
                value: {
                  x: 42,
                  y: 24,
                  inViewport: true,
                  hitMatches: true,
                  viewport: { width: 1024, height: 680 },
                },
              },
            } as T,
          };
        }
        if (expr.includes('hasSelector')) {
          return {
            ok: true,
            targetId: targetId ?? 'DEFAULT',
            result: {
              result: {
                value: {
                  url: 'vscode-file://vscode-app/workbench.html',
                  title: 'VS Code',
                  bodyText: 'Explorer Ready',
                  hasSelector: true,
                },
              },
            } as T,
          };
        }
        if (expr.includes('window.__hi0Refs')) {
          return {
            ok: true,
            targetId:
              targetId ??
              (cdpPort === 9230 ? 'VSCODE_MAIN' : cdpPort === 9231 ? 'OBSIDIAN_MAIN' : 'TAB_HOPP'),
            result: {
              result: {
                value: {
                  url:
                    cdpPort === 9230
                      ? 'vscode-file://vscode-app/workbench.html'
                      : 'https://hoppscotch.io/',
                  title: cdpPort === 9230 ? 'Visual Studio Code' : 'Hoppscotch',
                  viewport: { width: 1024, height: 680 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Run',
                      text: 'Run',
                      inViewport: true,
                      x: 42,
                      y: 24,
                      width: 64,
                      height: 28,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: targetId ?? 'DEFAULT',
          result: {
            result: {
              value: {
                url: 'https://hoppscotch.io/',
                title: 'Hoppscotch',
                width: 1024,
                height: 680,
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'DEFAULT', result: {} as T };
    },
  });

  const fakeShadow = {
    async ensureConnected() {
      return null;
    },
    windows() {
      return [
        {
          key: 'c1s1',
          conn: 1,
          surface: 1,
          appId: 'com.microsoft.VSCode',
          title: 'workspace - Visual Studio Code',
          x: 128,
          y: 36,
          originX: 128,
          originY: 36,
          width: 1024,
          height: 680,
          z: 2,
          focused: true,
          maximized: false,
          minimized: false,
        },
        {
          key: 'c2s1',
          conn: 2,
          surface: 1,
          appId: 'chrome-hoppscotch.io__-Default',
          title: 'Hoppscotch',
          x: 128,
          y: 36,
          originX: 128,
          originY: 36,
          width: 1024,
          height: 680,
          z: 1,
          focused: false,
          maximized: false,
          minimized: false,
        },
      ];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      const wins = this.windows();
      if (q.windowId) return wins.find((w) => w.key === q.windowId);
      return wins[0];
    },
    async windowAction(q: { windowId?: string }) {
      return this.findWindow(q) ?? this.windows()[0];
    },
  };

  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow as unknown as Parameters<typeof createMcpRuntime>[0]['shadow'],
  });

  // 1. ui_observe with explicit cdpPort=9230 persists cdpPort on snapshot
  const obsVs = await runtime.executeTool('ui_observe', { app: 'vscode', cdpPort: 9230 });
  assert.equal(obsVs.ok, true);
  const vsData = obsVs.data as { channel: string; cdpPort?: number; nodes: Array<{ ref: string }> };
  assert.equal(vsData.channel, 'cdp');
  assert.equal(vsData.cdpPort, 9230);
  const vsRef = vsData.nodes[0].ref;

  // 2. ui_act with VS Code ref routes click to port 9230 automatically
  cdpCalls.length = 0;
  const actVs = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: vsRef,
    returnDelta: false,
  });
  assert.equal(actVs.ok, true);
  assert.equal((actVs.data as { cdpPort?: number }).cdpPort, 9230);
  assert.ok(cdpCalls.length > 0 && cdpCalls.every((c) => c.cdpPort === 9230));

  // 3. ui_observe on Hoppscotch WebApp auto-resolves TAB_HOPP (not TAB_HOME)
  cdpCalls.length = 0;
  const obsHopp = await runtime.executeTool('ui_observe', { windowId: 'c2s1' });
  assert.equal(obsHopp.ok, true);
  assert.equal((obsHopp.data as { targetId?: string; cdpPort?: number }).targetId, 'TAB_HOPP');
  assert.equal((obsHopp.data as { cdpPort?: number }).cdpPort, undefined);
  assert.equal(cdpCalls[0]?.targetId, 'TAB_HOPP');
  assert.equal(cdpCalls[0]?.cdpPort, undefined);

  // 4. ui_type / ui_pointer / ui_wait route to explicit cdpPort=9230
  cdpCalls.length = 0;
  const typeVs = await runtime.executeTool('ui_type', {
    app: 'vscode',
    cdpPort: 9230,
    text: 'const x = 1;',
  });
  assert.equal(typeVs.ok, true);
  assert.equal((typeVs.data as { channel: string; cdpPort?: number }).channel, 'cdp');
  assert.equal((typeVs.data as { cdpPort?: number }).cdpPort, 9230);
  assert.ok(cdpCalls.some((c) => c.method === 'Input.insertText' && c.cdpPort === 9230));

  // 4b. ui_type with explicit channel='cdp' + cdpPort + windowId still resolves cdpPort and WebApp targetId
  cdpCalls.length = 0;
  const typeVsByWin = await runtime.executeTool('ui_type', {
    windowId: 'c1s1',
    channel: 'cdp',
    cdpPort: 9230,
    text: 'by-win',
  });
  assert.equal(typeVsByWin.ok, true);
  assert.equal((typeVsByWin.data as { cdpPort?: number }).cdpPort, 9230);
  assert.ok(cdpCalls.some((c) => c.method === 'Input.insertText' && c.cdpPort === 9230));

  cdpCalls.length = 0;
  const typeHoppByWin = await runtime.executeTool('ui_type', {
    windowId: 'c2s1',
    channel: 'cdp',
    text: 'GET /health',
  });
  assert.equal(typeHoppByWin.ok, true);
  assert.equal((typeHoppByWin.data as { targetId?: string }).targetId, 'TAB_HOPP');
  assert.ok(cdpCalls.some((c) => c.method === 'Input.insertText' && c.targetId === 'TAB_HOPP'));

  // 4c. Chromium navigation via app_window must NOT invalidate explicit cdpPort=9230 snapshot refs
  const navChrom = await runtime.executeTool('app_window', {
    action: 'navigate',
    url: 'https://example.org',
  });
  assert.equal(navChrom.ok, true);
  cdpCalls.length = 0;
  const actVsAfterChromNav = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: vsRef,
    returnDelta: false,
  });
  assert.equal(actVsAfterChromNav.ok, true);
  assert.ok(cdpCalls.length > 0 && cdpCalls.every((c) => c.cdpPort === 9230));

  // 4d. Invalid explicit cdpPort returns ACTION_BLOCKED across tools (never silently falls back)
  for (const [toolName, args] of [
    ['ui_observe', { cdpPort: 80 }],
    ['ui_act', { action: 'click', x: 10, y: 10, cdpPort: 70000 }],
    ['ui_type', { text: 'x', cdpPort: '9230' }],
    ['ui_pointer', { action: 'click', x: 10, y: 10, cdpPort: 80 }],
    ['ui_screenshot', { cdpPort: 80 }],
    ['ui_wait', { text: 'x', cdpPort: 80 }],
    ['app_window', { action: 'list', cdpPort: 80 }],
  ] as const) {
    const badRes = await runtime.executeTool(toolName, args as Record<string, unknown>);
    assert.equal(badRes.ok, false, `Expected ${toolName} to reject invalid cdpPort`);
    assert.equal(badRes.error?.code, 'ACTION_BLOCKED');
  }

  cdpCalls.length = 0;
  const ptrVs = await runtime.executeTool('ui_pointer', {
    action: 'click',
    cdpPort: 9230,
    x: 50,
    y: 60,
  });
  assert.equal(ptrVs.ok, true);
  assert.ok(cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.cdpPort === 9230));

  cdpCalls.length = 0;
  const waitVs = await runtime.executeTool('ui_wait', {
    app: 'vscode',
    cdpPort: 9230,
    text: 'Explorer Ready',
    timeoutMs: 500,
  });
  assert.equal(waitVs.ok, true);
  assert.ok(cdpCalls.some((c) => c.method === 'Runtime.evaluate' && c.cdpPort === 9230));
  assert.ok(targetQueries.includes(9230));
});

test('AppleContainerVmDriver forwards optional cdpPort to /cdp/targets and /cdp/command', async () => {
  const seenRequests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
      seenRequests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if ((req.url ?? '').startsWith('/cdp/targets')) {
        res.end(
          JSON.stringify({
            ok: true,
            targets: [
              { targetId: 'E1', type: 'page', title: 'VS Code', url: 'vscode-file://workbench' },
            ],
          }),
        );
      } else {
        res.end(
          JSON.stringify({ ok: true, targetId: 'E1', sessionId: null, result: { value: 42 } }),
        );
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    const driver = new AppleContainerVmDriver({ launcherPort: addr.port });
    const targets = await driver.cdpTargets(9230);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].targetId, 'E1');

    const cmd = await driver.cdpCommand('Runtime.evaluate', { expression: '1+1' }, 'E1', 9230);
    assert.equal(cmd.ok, true);

    assert.equal(seenRequests[0].url, '/cdp/targets?port=9230');
    assert.equal(seenRequests[1].url, '/cdp/command');
    assert.equal(seenRequests[1].body?.cdpPort, 9230);

    await assert.rejects(() => driver.cdpTargets(80), /Invalid cdpPort/);
    await assert.rejects(
      () => driver.cdpCommand('Runtime.evaluate', {}, undefined, 70000),
      /Invalid cdpPort/,
    );
  } finally {
    server.close();
  }
});

test('resolveAtspiWindowOrigin fuses geometry origin and CSD surface origin accurately', () => {
  // No CSD shadow margin (origin === x/y): returns geometry origin
  assert.deepEqual(
    resolveAtspiWindowOrigin(
      { x: 128, y: 36, originX: 128, originY: 36, width: 1024, height: 680 },
      { x: 0, y: 0, width: 1024, height: 680 },
    ),
    { x: 128, y: 36 },
  );
  // With CSD shadow margin where AT-SPI frame bounds include shadow margins -> uses originX/originY
  assert.deepEqual(
    resolveAtspiWindowOrigin(
      { x: 128, y: 36, originX: 102, originY: 13, width: 1024, height: 680 },
      { x: 0, y: 0, width: 1076, height: 726 },
    ),
    { x: 102, y: 13 },
  );
  // With CSD shadow margin where AT-SPI frame bounds match geometry box -> uses x/y
  assert.deepEqual(
    resolveAtspiWindowOrigin(
      { x: 128, y: 36, originX: 102, originY: 13, width: 1024, height: 680 },
      { x: 0, y: 0, width: 1024, height: 680 },
    ),
    { x: 128, y: 36 },
  );
});

test('guest_launcher.py AT-SPI matching and fallback work cleanly', () => {
  const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(resolve(repoRoot, 'container'))})
import guest_launcher as gl
from hi0_guest import atspi_bridge

# 1. AT-SPI app matching, reverse-DNS last segment, version suffixes, aliases
assert atspi_bridge._atspi_app_matches("org.gimp.GIMP", "gimp-3.0")
assert atspi_bridge._atspi_app_matches("gimp-3.0", "org.gimp.GIMP")
assert atspi_bridge._atspi_app_matches("libreoffice-writer", "soffice.bin")
assert atspi_bridge._atspi_app_matches("libreoffice-calc", "soffice.bin")
assert atspi_bridge._atspi_app_matches("org.gnome.TwentyFortyEight", "gnome-2048")
assert atspi_bridge._atspi_app_matches("twentyfortyeight", "gnome-2048")
assert atspi_bridge._atspi_app_matches("dbeaver", "java")
assert atspi_bridge._atspi_app_matches("DBeaver", "SWT")
assert atspi_bridge._atspi_app_matches("aisleriot", "sol")
assert atspi_bridge._atspi_app_matches("sol", "aisleriot")
assert not atspi_bridge._atspi_app_matches("aisleriot", "console")
assert not atspi_bridge._atspi_app_matches("nautilus", "gnome-text-editor")

# 4. AT-SPI title matching (dashes/whitespace normalization + bidirectional)
assert atspi_bridge._atspi_title_matches("Untitled 1 — LibreOffice Writer", "Untitled 1 - LibreOffice Writer")
assert atspi_bridge._atspi_title_matches("Calculator", "GNOME Calculator")
assert atspi_bridge._atspi_title_matches("GNOME Calculator", "Calculator")

# 5. AtspiBridge.observe: pid matching + primary visible window fallback when title mismatches
class FakeState:
    def __init__(self, nick): self.value_nick = nick
class FakeStateSet:
    def __init__(self, nicks): self._nicks = nicks
    def get_states(self): return [FakeState(n) for n in self._nicks]
class FakeExt:
    def __init__(self, x, y, w, h):
        self.x, self.y, self.width, self.height = x, y, w, h
class FakeComp:
    def __init__(self, ext): self._ext = ext
class FakeNode:
    def __init__(self, name, role, children=None, states=None, pid=None, ext=None):
        self._name = name
        self._role = role
        self._children = children or []
        self._states = states or ["showing", "visible"]
        self._pid = pid
        self._comp = FakeComp(ext) if ext else None
    def get_name(self): return self._name
    def get_role_name(self): return self._role
    def get_description(self): return ""
    def get_child_count(self): return len(self._children)
    def get_child_at_index(self, i): return self._children[i]
    def get_component_iface(self): return self._comp
    def get_text_iface(self): return None
    def get_action_iface(self): return None
    def get_state_set(self): return FakeStateSet(self._states)
    def get_process_id(self): return self._pid

btn = FakeNode("Save", "push button", states=["showing", "visible", "focusable"])
hidden_win = FakeNode("Hidden Helper", "frame", children=[], states=[], ext=FakeExt(0, 0, 0, 0))
primary_win = FakeNode("Actual AT-SPI Title", "frame", children=[btn], states=["showing", "visible", "active"], ext=FakeExt(0, 0, 844, 680))
soffice_app = FakeNode("soffice.bin", "application", children=[hidden_win, primary_win], pid=4321)
desktop = FakeNode("main", "desktop frame", children=[soffice_app])

class FakeAtspi:
    class CoordType:
        WINDOW = 1
        SCREEN = 0
    class Component:
        @staticmethod
        def get_extents(comp, _coord): return comp._ext
    @staticmethod
    def get_desktop(_idx): return desktop

bridge = gl.AtspiBridge()
bridge._atspi = FakeAtspi
# App matches via alias (libreoffice-writer -> soffice.bin), Wayland title totally differs -> falls back to primary_win!
obs_fallback = bridge.observe(app_filter="libreoffice-writer", window_title="Completely Different Wayland Title")
assert obs_fallback["appName"] == "soffice.bin"
assert obs_fallback["windowTitle"] == "Actual AT-SPI Title"
assert obs_fallback["windowBounds"] == {"x": 0, "y": 0, "width": 844, "height": 680}
assert any(n["name"] == "Save" for n in obs_fallback["nodes"])

# Multi-window priority with empty window_title picks active visible primary_win over hidden 0x0 child 0!
obs_multi = bridge.observe(app_filter="libreoffice-writer", window_title=None)
assert obs_multi["windowTitle"] == "Actual AT-SPI Title"
assert obs_multi["windowBounds"] == {"x": 0, "y": 0, "width": 844, "height": 680}

# Optional pid matching finds the app even with empty/unknown app_filter
obs_pid = bridge.observe(app_filter="unknown-name", pid=4321)
assert obs_pid["appName"] == "soffice.bin"
assert any(n["name"] == "Save" for n in obs_pid["nodes"])

# Modal dialog priority: showing modal dialog wins over background main frame
modal_btn = FakeNode("Discard", "push button", states=["showing", "visible", "focusable"])
modal_dlg = FakeNode("", "dialog", children=[modal_btn], states=["showing", "visible", "modal"], ext=FakeExt(0, 0, 420, 180))
app_with_modal = FakeNode("audacity", "application", children=[primary_win, modal_dlg], pid=5555)
desktop._children.append(app_with_modal)
obs_modal = bridge.observe(app_filter="audacity", window_title="Save changes?")
assert obs_modal["windowBounds"] == {"x": 0, "y": 0, "width": 420, "height": 180}
assert any(n["name"] == "Discard" for n in obs_modal["nodes"])

# Deep-tree query pushdown: finds matching node beyond max_nodes=3 filler buttons
fillers = [FakeNode(f"Tool{i}", "push button", states=["showing", "visible"]) for i in range(15)]
deep_target = FakeNode("StrokeStyle", "push button", states=["showing", "visible"])
deep_win = FakeNode("Inkscape", "frame", children=[*fillers, deep_target], states=["showing", "visible", "active"], ext=FakeExt(0, 0, 844, 680))
deep_app = FakeNode("org.inkscape.Inkscape", "application", children=[deep_win], pid=6666)
desktop._children.append(deep_app)
obs_q = bridge.observe(app_filter="inkscape", max_nodes=3, query="strokestyle")
assert len(obs_q["nodes"]) == 1 and obs_q["nodes"][0]["name"] == "StrokeStyle"

# GTK4/Wayland INT32_MIN sentinel rect (-2147483648) must be sanitized to None instead of leaking bogus coordinates
unmapped_node = FakeNode("Trace Bitmap", "push button", states=["showing", "visible"], ext=FakeExt(-2147483648, -2147483648, 1, 1))
assert bridge._safe_rect(unmapped_node, FakeAtspi.CoordType.WINDOW) is None

print("PYTHON_4TIER_OK")
`;
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
  const out = execFileSync(pythonBin, ['-c', pyScript], { encoding: 'utf8', timeout: 15_000 });
  assert.ok(out.includes('PYTHON_4TIER_OK'));
});

test('server autoYieldOnAgentTask reclaims AGENT_CONTROL on ui_observe so immediate ui_act never hits STALE_EPOCH', async () => {
  const vm = makeBaseVm({
    async cdpTargets() {
      return [{ targetId: 'T1', type: 'page', title: 'Page', url: 'https://example.org' }];
    },
    async cdpCommand<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  x: 50,
                  y: 40,
                  inViewport: true,
                  hitMatches: true,
                  viewport: { width: 1024, height: 680 },
                },
              },
            } as T,
          };
        }
        if (expr.includes('window.__hi0Refs')) {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  url: 'https://example.org',
                  title: 'Example',
                  viewport: { width: 1024, height: 680 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Go',
                      text: 'Go',
                      inViewport: true,
                      x: 50,
                      y: 40,
                      width: 60,
                      height: 28,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: 'T1',
          result: {
            result: {
              value: { url: 'https://example.org', title: 'Example', width: 1024, height: 680 },
            },
          } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
    autoYieldOnAgentTask: true,
    vm,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    void authHeaders;
    const callTool = async (
      tool: Parameters<typeof hub.runMcpTool>[0],
      input: Record<string, unknown>,
    ) => {
      return (await hub.runMcpTool(tool, input, { trustedInternalAdmin: true })) as {
        ok: boolean;
        epoch: number;
        controlState: string;
        data?: Record<string, unknown>;
        error?: { code: string };
      };
    };

    const obs = await callTool('ui_observe', { targetId: 'T1' });
    assert.equal(obs.ok, true);
    assert.equal(obs.controlState, 'AGENT_CONTROL');
    const ref = ((obs.data?.nodes as Array<{ ref: string }>) ?? [])[0]?.ref;
    assert.ok(ref);

    // Immediately acting on the fresh ref must NOT trigger STALE_EPOCH
    const act = await callTool('ui_act', { action: 'click', ref, returnDelta: false });
    assert.equal(act.ok, true, `Expected ui_act ok, got error: ${JSON.stringify(act.error)}`);
    assert.equal(act.epoch, obs.epoch);
  } finally {
    await hub.close();
  }
});

test('server autoYieldOnAgentTask automatically yields back to unlocked Idle after external agent finishes', async () => {
  const vm = makeBaseVm();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
    autoYieldOnAgentTask: true,
    externalAgentIdleYieldMs: 60,
    vm,
  });

  try {
    const body = (await hub.runMcpTool('app_list', {}, { trustedInternalAdmin: true })) as {
      ok: boolean;
      controlState: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.controlState, 'AGENT_CONTROL');
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');

    // After the idle grace window expires, hub smoothly returns to unlocked HUMAN_TAKEOVER (Idle)
    await new Promise((r) => setTimeout(r, 140));
    const snap = hub.arbiter.getSnapshot();
    assert.equal(snap.state, 'HUMAN_TAKEOVER');
    assert.equal(snap.locked, false);
    assert.equal(snap.idleYielded, true);
  } finally {
    await hub.close();
  }
});

test('computeExternalAgentIdleYieldMs holds AGENT_CONTROL across thinking pauses and yields promptly after outputs', () => {
  // Discovery probes hold AGENT_CONTROL (20s) while the model composes its script
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_search',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      callSucceeded: true,
    }),
    20_000,
  );
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'app_list',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      callSucceeded: true,
    }),
    20_000,
  );
  // Normal intermediate hi0_execute steps stay calmly on the Agent Stage across 15-25s LLM pauses (30s)
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      callSucceeded: true,
    }),
    30_000,
  );
  // Trailing verification calls on a turn that already delivered outputs, exposed a dev port, or took a screenshot yield promptly (5s)
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      callSucceeded: true,
      turnHasOutputs: true,
    }),
    5_000,
  );
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      exposedDevPortCount: 1,
      callSucceeded: true,
    }),
    5_000,
  );
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_screenshot',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 0,
      callSucceeded: true,
    }),
    5_000,
  );
  // Failed execution keeps a bounded 25s window for retry instead of trapping the user for minutes
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 1,
      callSucceeded: false,
    }),
    25_000,
  );
  // Unfinished declared plan keeps 25s window even after an intermediate delivery
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: true,
      deliveredOutputsCount: 1,
      callSucceeded: true,
    }),
    25_000,
  );
  // Successful delivery with no unfinished plan yields promptly in 5s
  assert.equal(
    computeExternalAgentIdleYieldMs({
      tool: 'hi0_execute',
      hasUnfinishedPlan: false,
      deliveredOutputsCount: 1,
      callSucceeded: true,
    }),
    5_000,
  );
});

test('idle yield between ui_observe and ui_act preserves epoch, while real human takeover still invalidates stale refs', async () => {
  const mouseEvents: Array<{ type: string; x: number; y: number }> = [];
  const vm = makeBaseVm({
    async cdpTargets() {
      return [{ targetId: 'T1', type: 'page', title: 'RabbitMQ', url: 'http://127.0.0.1:15672/' }];
    },
    async cdpCommand<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'Input.dispatchMouseEvent') {
        mouseEvents.push({
          type: String(params?.type ?? ''),
          x: Number(params?.x ?? 0),
          y: Number(params?.y ?? 0),
        });
        return { ok: true, targetId: 'T1', result: {} as T };
      }
      if (method === 'Page.captureScreenshot') {
        return {
          ok: true,
          targetId: 'T1',
          result: { data: Buffer.from('png').toString('base64') } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('devicePixelRatio')) {
          return {
            ok: true,
            targetId: 'T1',
            result: { result: { value: { width: 1280, height: 800, dpr: 1 } } } as T,
          };
        }
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  x: 240,
                  y: 480,
                  inViewport: true,
                  hitMatches: true,
                  viewport: { width: 1280, height: 800 },
                },
              },
            } as T,
          };
        }
        if (expr.includes('window.__hi0Refs')) {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  url: 'http://127.0.0.1:15672/',
                  title: 'RabbitMQ Management',
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      tag: 'canvas',
                      role: 'chart',
                      name: 'Message rates canvas',
                      text: '',
                      inViewport: true,
                      x: 240,
                      y: 480,
                      left: 60,
                      top: 440,
                      width: 360,
                      height: 80,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: 'T1',
          result: {
            result: {
              value: {
                url: 'http://127.0.0.1:15672/',
                title: 'RabbitMQ Management',
                width: 1280,
                height: 800,
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
    autoYieldOnAgentTask: true,
    externalAgentIdleYieldMs: 40,
    vm,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    void authHeaders;
    const callTool = async (
      tool: Parameters<typeof hub.runMcpTool>[0],
      input: Record<string, unknown>,
    ) => {
      return (await hub.runMcpTool(tool, input, { trustedInternalAdmin: true })) as {
        ok: boolean;
        epoch: number;
        controlState: string;
        data?: Record<string, unknown>;
        error?: { code: string };
      };
    };

    // 1. Observe page -> get @e ref
    const obs = await callTool('ui_observe', { targetId: 'T1' });
    assert.equal(obs.ok, true);
    const ref = ((obs.data?.nodes as Array<{ ref: string }>) ?? [])[0]?.ref;
    assert.ok(ref);

    // 2. Simulate LLM thinking longer than externalAgentIdleYieldMs -> hub enters unlocked idle
    await new Promise((r) => setTimeout(r, 90));
    const actRes = await fetch(`${hub.url}/api/activity?limit=5`, { headers: authHeaders });
    const actBody = (await actRes.json()) as {
      ok: boolean;
      controlState: string;
      locked: boolean;
      idle: boolean;
      control: { canDriveGui: boolean };
    };
    assert.equal(actBody.ok, true);
    assert.equal(actBody.locked, false);
    assert.equal(actBody.idle, true);
    assert.equal(actBody.control.canDriveGui, true);

    // 3. Agent resumes with ui_act(hover, ref) -> must NOT hit STALE_EPOCH, and dispatches multi-step hover!
    const hover = await callTool('ui_act', { action: 'hover', ref, returnDelta: false });
    assert.equal(
      hover.ok,
      true,
      `Expected hover ok after idle yield, got: ${JSON.stringify(hover.error)}`,
    );
    assert.equal(hover.epoch, obs.epoch);
    assert.ok(
      mouseEvents.filter((m) => m.type === 'mouseMoved').length >= 3,
      'Expected multi-step smooth hover',
    );

    // 4. Screenshot returns coordinateSpace + viewport metadata
    const shot = await callTool('ui_screenshot', { scope: 'cdp', targetId: 'T1' });
    assert.equal(shot.ok, true);
    assert.equal(shot.data?.coordinateSpace, 'cdp_viewport');
    assert.deepEqual(shot.data?.viewport, { width: 1280, height: 800 });

    // 5. Real human takeover + handback MUST still bump epoch and reject old refs!
    hub.arbiter.takeover('local-console', { locked: true });
    hub.arbiter.handback('local-console');
    const stale = await callTool('ui_act', { action: 'hover', ref, returnDelta: false });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, 'STALE_EPOCH');
  } finally {
    await hub.close();
  }
});

test('runtime matches chromium chrome-* tabs, prefers focused window, falls back to CDP screenshot, sanitizes INT32_MIN AT-SPI bounds, and reports windowDelta', async () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  let mockWindows: Array<{
    key: string;
    conn: number;
    surface: number;
    appId: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    z: number;
    focused: boolean;
    maximized: boolean;
    minimized: boolean;
    hidden: boolean;
  }> = [
    {
      key: 'c10s1',
      conn: 10,
      surface: 1,
      appId: 'chrome-127.0.0.1__browser_t_t7-Default',
      title: 'Sales Dashboard',
      x: 128,
      y: 36,
      width: 1024,
      height: 680,
      z: 1,
      focused: false,
      maximized: false,
      minimized: false,
      hidden: false,
    },
    {
      key: 'c20s1',
      conn: 20,
      surface: 1,
      appId: 'org.inkscape.Inkscape',
      title: 'logo.svg - Inkscape',
      x: 128,
      y: 36,
      width: 1024,
      height: 680,
      z: 2,
      focused: false,
      maximized: false,
      minimized: false,
      hidden: false,
    },
    {
      key: 'c20s2',
      conn: 20,
      surface: 2,
      appId: 'org.inkscape.Inkscape',
      title: 'XML Editor - logo.svg',
      x: 218,
      y: 36,
      width: 844,
      height: 680,
      z: 3,
      focused: true,
      maximized: false,
      minimized: false,
      hidden: false,
    },
  ];

  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return mockWindows;
    },
    findWindow(q: { windowId?: string; app?: string }) {
      if (q.windowId) return mockWindows.find((w) => w.key === q.windowId);
      if (q.app)
        return mockWindows.find((w) => w.appId.toLowerCase().includes(q.app!.toLowerCase()));
      return mockWindows.find((w) => w.focused) ?? mockWindows[0];
    },
    async windowAction(q: { windowId?: string }, _action: string) {
      return mockWindows.find((w) => w.key === q.windowId) ?? mockWindows[0];
    },
    async pointerAction(params: { action: string; key?: string }) {
      if (params.action === 'key' && params.key === 'ControlLeft+KeyF') {
        mockWindows = [
          ...mockWindows.map((w) => ({ ...w, focused: false })),
          {
            key: 'c20s3',
            conn: 20,
            surface: 3,
            appId: 'org.inkscape.Inkscape',
            title: 'Find/Replace',
            x: 300,
            y: 120,
            width: 420,
            height: 240,
            z: 4,
            focused: true,
            maximized: false,
            minimized: false,
            hidden: false,
          },
        ];
      }
    },
    async screenshotPng(winRef?: string) {
      return {
        png: Buffer.from(`PNG:${winRef ?? 'desktop'}`),
        width: 1024,
        height: 680,
      };
    },
  } as unknown as ShadowCompositor;

  const vm = makeBaseVm({
    async cdpTargets() {
      return [
        { targetId: 'T1', type: 'page', title: 'Sales Dashboard', url: 'http://127.0.0.1:8501' },
      ];
    },
    async cdpCommand<T>(method: string) {
      if (method === 'Page.captureScreenshot') {
        return {
          ok: true,
          targetId: 'T1',
          result: { data: Buffer.from('CDP_PNG').toString('base64') } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: 'T1',
          result: { result: { value: { width: 1100, height: 720, dpr: 2 } } } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
    async atspiObserve() {
      return {
        ok: true,
        appName: 'org.inkscape.Inkscape',
        windowTitle: 'XML Editor - logo.svg',
        windowBounds: { x: 0, y: 0, width: 844, height: 680 },
        nodes: [
          {
            role: 'button',
            name: 'Trace Bitmap',
            description: '',
            text: '',
            actions: ['click'],
            states: [],
            path: [1, 0, 54, 0, 23],
            bounds: { x: -2147483648, y: -2147483648, width: 1, height: 1 },
            screenBounds: null,
          },
          {
            role: 'label',
            name: 'Unmapped Label',
            description: '',
            text: 'Unmapped',
            actions: [],
            states: [],
            path: [1, 0, 55],
            bounds: { x: -2147483648, y: -2147483648, width: 1, height: 1 },
            screenBounds: null,
          },
        ],
      };
    },
    async atspiAct() {
      return { ok: true, method: 'atspi_do_action', actionName: 'click' };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow });

  // 1. ui_screenshot({ app: "chromium" }) matches chrome-127.0.0.1__browser_t_t7-Default
  const chromShot = await runtime.executeTool('ui_screenshot', { app: 'chromium' });
  assert.equal(chromShot.ok, true);
  assert.equal((chromShot.data as { windowId?: string })?.windowId, 'c10s1');

  // 2. ui_screenshot({ app: "inkscape" }) prefers the FOCUSED XML Editor window (c20s2) over background c20s1
  const inkShot = await runtime.executeTool('ui_screenshot', { app: 'inkscape' });
  assert.equal(inkShot.ok, true);
  assert.equal((inkShot.data as { windowId?: string })?.windowId, 'c20s2');

  // 3. AT-SPI2 INT32_MIN sentinel bounds are sanitized: no -2147483519 coordinates, actionable node stays inViewport: true
  const obs = await runtime.executeTool('ui_observe', { app: 'inkscape' });
  assert.equal(obs.ok, true);
  const obsNodes = (
    obs.data as { nodes: Array<{ name: string; x?: number; y?: number; inViewport: boolean }> }
  ).nodes;
  const traceBtn = obsNodes.find((n) => n.name === 'Trace Bitmap');
  const unmappedLbl = obsNodes.find((n) => n.name === 'Unmapped Label');
  assert.ok(traceBtn);
  assert.equal(traceBtn.x, undefined);
  assert.equal(traceBtn.y, undefined);
  assert.equal(traceBtn.inViewport, true);
  assert.equal(unmappedLbl?.inViewport, false);

  // 4. Compositor ui_act(press) reports windowDelta.opened when Find/Replace maps
  const pressRes = await runtime.executeTool('ui_act', {
    action: 'press',
    key: 'ControlLeft+KeyF',
    app: 'inkscape',
    channel: 'compositor',
  });
  assert.equal(pressRes.ok, true);
  const delta = (
    pressRes.data as { windowDelta?: { opened?: Array<{ windowId: string; title: string }> } }
  )?.windowDelta;
  assert.equal(delta?.opened?.[0]?.windowId, 'c20s3');
  assert.equal(delta?.opened?.[0]?.title, 'Find/Replace');

  // 5. When no Chromium compositor window exists, implicit ui_screenshot({ app: "chromium" }) falls back cleanly to CDP!
  mockWindows = mockWindows.filter((w) => !w.appId.startsWith('chrome-'));
  const fallbackShot = await runtime.executeTool('ui_screenshot', { app: 'chromium' });
  assert.equal(fallbackShot.ok, true);
  assert.equal((fallbackShot.data as { scope?: string; coordinateSpace?: string })?.scope, 'cdp');
  assert.equal(
    (fallbackShot.data as { coordinateSpace?: string })?.coordinateSpace,
    'cdp_viewport',
  );
});

test('ui_pointer emits rich drag, stroke, and click highlights with start/end trajectory', async () => {
  const arbiter = new InputArbiter();
  const win = {
    key: 'c30s1',
    conn: 30,
    surface: 1,
    appId: 'chromium',
    title: 'Excalidraw',
    x: 100,
    y: 40,
    width: 900,
    height: 600,
    z: 1,
    focused: true,
    maximized: false,
    minimized: false,
    hidden: false,
  };
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [win];
    },
    findWindow() {
      return win;
    },
    async pointerAction() {},
    async pointerStroke(strokes: Array<Array<{ x: number; y: number }>>) {
      return { strokeCount: strokes.length, pointCount: strokes.flat().length, eventCount: 10 };
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({ arbiter, vm: makeBaseVm(), shadow: fakeShadow });
  const highlights: Array<Record<string, unknown>> = [];

  // 1. Drag from window-local (80, 120) -> (260, 240) translates to desktop (180, 160) -> (360, 280)
  const dragRes = await runtime.executeTool(
    'ui_pointer',
    {
      action: 'drag',
      coordinateSpace: 'window',
      windowId: 'c30s1',
      x: 80,
      y: 120,
      endX: 260,
      endY: 240,
    },
    { onHighlight: (h) => highlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(dragRes.ok, true);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].kind, 'drag');
  assert.deepEqual(highlights[0].from, { x: 180, y: 160 });
  assert.deepEqual(highlights[0].to, { x: 360, y: 280 });
  assert.ok(Number(highlights[0].width) >= 180);
  assert.ok(Number(highlights[0].height) >= 120);
  assert.ok(Number(highlights[0].durationMs) >= 260);

  // 2. Stroke emits kind='stroke' with sampled points & durationMs
  const strokeRes = await runtime.executeTool(
    'ui_pointer',
    {
      action: 'stroke',
      coordinateSpace: 'window',
      windowId: 'c30s1',
      points: [
        { x: 10, y: 20 },
        { x: 60, y: 30 },
        { x: 110, y: 25 },
      ],
    },
    { onHighlight: (h) => highlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(strokeRes.ok, true);
  assert.equal(highlights.length, 2);
  assert.equal(highlights[1].kind, 'stroke');
  assert.deepEqual(highlights[1].from, { x: 110, y: 60 });
  assert.deepEqual(highlights[1].to, { x: 210, y: 65 });
  assert.equal((highlights[1].points as unknown[]).length, 3);

  // 3. Click emits kind='click' with exact target point
  const clickRes = await runtime.executeTool(
    'ui_pointer',
    { action: 'click', x: 420, y: 310 },
    { onHighlight: (h) => highlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(clickRes.ok, true);
  assert.equal(highlights.length, 3);
  assert.equal(highlights[2].kind, 'click');
  assert.deepEqual(highlights[2].to, { x: 420, y: 310 });
});

test('CDP ui_pointer without app focuses Chromium over a focused GTK file chooser, and classifyFloatingDialogs floats domain-appId dialogs', async () => {
  // 1. classifyFloatingDialogs recognizes domain-like GTK dialogs alongside Chromium as floating
  const classified = classifyFloatingDialogs(
    [
      {
        key: 'c1s1',
        conn: 1,
        width: 1024,
        height: 680,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'chrome-127.0.0.1__browser_t_t1-Default',
        title: 'Excalidraw',
      },
      {
        key: 'c2s1',
        conn: 2,
        width: 720,
        height: 520,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'excalidraw.com',
        title: 'Choose Files',
      },
    ],
    ['c1s1'],
  );
  assert.equal(classified.floatingKeys.has('c2s1'), true);
  assert.equal(classified.floatingKeys.has('c1s1'), false);

  // 1b. LibreOffice Writer opening compact (~780x560) on the same Wayland conn as Calc stays a primary strip window
  const loClassified = classifyFloatingDialogs(
    [
      {
        key: 'c5s1',
        conn: 5,
        width: 1024,
        height: 680,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'libreoffice-calc',
        title: 'WeeklySales.xlsx — LibreOffice Calc',
      },
      {
        key: 'c5s2',
        conn: 5,
        width: 780,
        height: 560,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'libreoffice-writer',
        title: 'Report.docx — LibreOffice Writer',
      },
      {
        key: 'c5s3',
        conn: 5,
        width: 520,
        height: 360,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'soffice',
        title: 'Confirm File Format',
      },
    ],
    ['c5s1'],
  );
  assert.equal(loClassified.floatingKeys.has('c5s1'), false);
  assert.equal(loClassified.floatingKeys.has('c5s2'), false);
  assert.equal(loClassified.floatingKeys.has('c5s3'), true);

  // 2. ui_pointer(drag, channel="cdp") without `app` focuses Chromium, never the focused GTK dialog
  const wins = [
    {
      key: 'c1s1',
      conn: 1,
      appId: 'chrome-127.0.0.1__browser_t_t1-Default',
      title: 'Excalidraw',
      x: 128,
      y: 36,
      width: 1024,
      height: 680,
      focused: false,
      minimized: false,
      maximized: false,
      hidden: false,
      z: 1,
    },
    {
      key: 'c2s1',
      conn: 2,
      appId: 'excalidraw.com',
      title: 'Open Files',
      x: 280,
      y: 120,
      width: 720,
      height: 520,
      focused: true,
      minimized: false,
      maximized: false,
      hidden: false,
      z: 2,
    },
  ];
  let activeFocusKey: string | null = 'c2s1';
  const focusedActions: string[] = [];
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return wins;
    },
    getActiveFocusKey() {
      return activeFocusKey;
    },
    findWindow(match: { windowId?: string; app?: string }) {
      if (match.windowId) return wins.find((w) => w.key === match.windowId);
      if (match.app) {
        const needle = match.app.toLowerCase();
        return wins.find((w) => w.appId.toLowerCase().includes(needle));
      }
      return wins.find((w) => w.focused) ?? wins[0];
    },
    async windowAction(match: { windowId?: string }, action: string) {
      if (action === 'focus' && match.windowId) {
        focusedActions.push(match.windowId);
        activeFocusKey = match.windowId;
        for (const w of wins) w.focused = w.key === match.windowId;
        return wins.find((w) => w.key === match.windowId) ?? null;
      }
      return null;
    },
  };
  const vm = makeBaseVm({
    async cdpTargets() {
      return [
        {
          targetId: 'EXCAL1',
          type: 'page',
          title: 'Excalidraw',
          url: 'https://excalidraw.com/',
          tabId: 't1',
          appId: 'chrome-127.0.0.1__browser_t_t1-Default',
        },
      ];
    },
    async cdpCommand<T>() {
      return { ok: true, result: {} as T };
    },
  });
  const arbiter = new InputArbiter();
  const highlights: Array<Record<string, unknown>> = [];
  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow as never,
  });
  const res = await runtime.executeTool(
    'ui_pointer',
    { action: 'drag', channel: 'cdp', x: 100, y: 120, endX: 280, endY: 220 },
    { onHighlight: (h) => highlights.push(h as unknown as Record<string, unknown>) },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(focusedActions, ['c1s1']);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].windowKey, 'c1s1');
  assert.deepEqual(highlights[0].from, { x: 228, y: 156 });
  assert.deepEqual(highlights[0].to, { x: 408, y: 256 });
});

test('ui_type(app="chromium") routes to Host Browser CDP even when no Wayland chromium window exists', async () => {
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const fakeShadow = {
    ensureConnected: async () => undefined,
    listWindows: () => [],
    findWindow: () => undefined,
  };
  const fakeHostBrowser = {
    shouldRouteDefaultCdp: () => true,
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      running: true,
      available: true,
      executablePath: '/mock/chrome',
      tabs: [
        { targetId: 'HB1', title: 'Excalidraw', url: 'https://excalidraw.com/', active: true },
      ],
      activeTargetId: 'HB1',
      viewport: { width: 1280, height: 800, dpr: 2 },
    }),
    cdpTargets: async () => [
      { targetId: 'HB1', type: 'page', title: 'Excalidraw', url: 'https://excalidraw.com/' },
    ],
    cdpCommand: async (method: string, params?: Record<string, unknown>) => {
      cdpCalls.push({ method, params });
      return { ok: true, targetId: 'HB1', result: {} };
    },
    cdpBatch: async () => ({ ok: true, results: [] }),
  };
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: makeBaseVm(),
    shadow: fakeShadow as never,
    hostBrowser: fakeHostBrowser as never,
  });

  const res = await runtime.executeTool('ui_type', {
    app: 'chromium',
    text: '#1971c2',
    submit: true,
  });
  assert.equal(
    res.ok,
    true,
    `Expected ui_type(app="chromium") to succeed via Host Browser CDP, got: ${JSON.stringify(res)}`,
  );
  assert.equal((res.data as { channel?: string } | undefined)?.channel, 'cdp');
  assert.ok(
    cdpCalls.some((c) => c.method === 'Input.insertText' && c.params?.text === '#1971c2'),
    `Expected Input.insertText call with "#1971c2", got: ${JSON.stringify(cdpCalls)}`,
  );
});

test('ui_pointer(app="chromium") implicitly routes to Host Browser CDP when no Wayland window exists and attaches Blink edit commands on shortcuts', async () => {
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const fakeShadow = {
    ensureConnected: async () => undefined,
    listWindows: () => [],
    windows: () => [],
    findWindow: () => undefined,
  };
  const fakeHostBrowser = {
    shouldRouteDefaultCdp: () => true,
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      running: true,
      available: true,
      executablePath: '/mock/chrome',
      tabs: [
        { targetId: 'HB1', title: 'Excalidraw', url: 'https://excalidraw.com/', active: true },
      ],
      activeTargetId: 'HB1',
      viewport: { width: 1280, height: 800, dpr: 2 },
    }),
    cdpTargets: async () => [
      { targetId: 'HB1', type: 'page', title: 'Excalidraw', url: 'https://excalidraw.com/' },
    ],
    cdpCommand: async (method: string, params?: Record<string, unknown>) => {
      cdpCalls.push({ method, params });
      return { ok: true, targetId: 'HB1', result: {} };
    },
    cdpBatch: async (cmds: Array<{ method: string; params?: Record<string, unknown> }>) => {
      for (const cmd of cmds) cdpCalls.push(cmd);
      return { ok: true, results: cmds.map(() => ({ ok: true, result: {} })) };
    },
  };
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: makeBaseVm(),
    shadow: fakeShadow as never,
    hostBrowser: fakeHostBrowser as never,
  });

  // 1. Click without explicit channel="cdp" routes to Host Browser CDP
  const clickRes = await runtime.executeTool('ui_pointer', {
    action: 'click',
    app: 'chromium',
    x: 420,
    y: 310,
  });
  assert.equal(
    clickRes.ok,
    true,
    `Expected ui_pointer click to route to Host Browser CDP: ${JSON.stringify(clickRes)}`,
  );
  assert.equal((clickRes.data as { channel?: string } | undefined)?.channel, 'cdp');
  assert.ok(
    cdpCalls.some(
      (c) =>
        c.method === 'Input.dispatchMouseEvent' &&
        c.params?.type === 'mousePressed' &&
        c.params?.x === 420 &&
        c.params?.y === 310,
    ),
  );

  // 2. Meta+v key chord dispatches commands: ['Paste'] on keyDown and omits commands on keyUp
  cdpCalls.length = 0;
  const pasteRes = await runtime.executeTool('ui_pointer', {
    action: 'key',
    app: 'chromium',
    key: 'Meta+v',
  });
  assert.equal(pasteRes.ok, true);
  assert.equal((pasteRes.data as { channel?: string } | undefined)?.channel, 'cdp');
  const keyDown = cdpCalls.find(
    (c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown',
  );
  const keyUp = cdpCalls.find(
    (c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp',
  );
  assert.deepEqual(keyDown?.params?.commands, ['Paste']);
  assert.equal(keyUp?.params?.commands, undefined);

  // 3. When a Wayland Chromium window DOES exist, auto channel keeps Wayland compositor routing
  const compositorActions: Array<Record<string, unknown>> = [];
  const wlWin = {
    key: 'c1s1',
    appId: 'chromium',
    title: 'Wayland Chromium',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    focused: true,
    minimized: false,
  };
  const waylandShadow = {
    ensureConnected: async () => undefined,
    listWindows: () => [wlWin],
    windows: () => [wlWin],
    findWindow: () => wlWin,
    windowAction: async () => wlWin,
    pointerAction: async (evt: Record<string, unknown>) => {
      compositorActions.push(evt);
    },
  };
  const waylandRuntime = createMcpRuntime({
    arbiter: new InputArbiter(),
    vm: makeBaseVm(),
    shadow: waylandShadow as never,
    hostBrowser: fakeHostBrowser as never,
  });
  const wlClick = await waylandRuntime.executeTool('ui_pointer', {
    action: 'click',
    app: 'chromium',
    x: 200,
    y: 150,
  });
  assert.equal(wlClick.ok, true);
  assert.equal((wlClick.data as { channel?: string } | undefined)?.channel, 'compositor');
  assert.equal(compositorActions.length, 1);
});
