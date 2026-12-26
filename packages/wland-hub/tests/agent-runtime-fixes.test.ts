import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime, parseCdpKeyCombo, type McpVmController } from '../src/mcp-runtime.js';
import {
  classifyFloatingDialogs,
  computeCenteredDialogRect,
  normalizeKeyChordSequence,
  normalizeKeyCombo,
  pixelsToWheelDetents,
  type ShadowCompositor,
} from '../src/shadow-compositor.js';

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
        apps: [
          {
            id: 'chromium',
            title: 'Chromium',
            kind: 'builtin',
            installed: true,
            preinstalled: true,
            running: true,
            pid: 206,
          },
        ],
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

test('P0 stale ref: older snapshot ref is rejected after a newer ui_observe or navigate', async () => {
  const arbiter = new InputArbiter();

  const vm = makeBaseVm({
    async cdpTargets() {
      return [{ targetId: 'T1', type: 'page', title: 'Form', url: 'https://example.org/form' }];
    },
    async cdpCommand<T>(method: string) {
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: 'T1',
          result: {
            result: {
              value: {
                url: 'https://example.org/form',
                title: 'Form',
                textSample: 'Customer name',
                viewport: { width: 1100, height: 600 },
                nodes: [
                  {
                    tag: 'button',
                    role: 'button',
                    name: 'Submit',
                    text: 'Submit',
                    inViewport: true,
                    x: 100,
                    y: 200,
                    width: 80,
                    height: 32,
                  },
                ],
              },
            },
          } as T,
        };
      }
      if (method === 'Page.navigate') {
        return { ok: true, targetId: 'T1', result: {} as T };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  const obs1 = await runtime.executeTool('ui_observe', { targetId: 'T1' });
  assert.equal(obs1.ok, true);
  const data1 = obs1.data as {
    snapshotId: string;
    coordinateSpace: string;
    textSample: string;
    nodes: Array<{ ref: string }>;
  };
  assert.equal(data1.coordinateSpace, 'viewport');
  assert.equal(data1.textSample, 'Customer name');
  const staleRef = data1.nodes[0].ref;

  // Second observe supersedes s1 -> s2
  const obs2 = await runtime.executeTool('ui_observe', { targetId: 'T1' });
  assert.equal(obs2.ok, true);
  const data2 = obs2.data as { snapshotId: string; nodes: Array<{ ref: string }> };
  assert.notEqual(data2.snapshotId, data1.snapshotId);

  const actStale = await runtime.executeTool('ui_act', { action: 'click', ref: staleRef });
  assert.equal(actStale.ok, false);
  assert.equal(actStale.error?.code, 'STALE_REF');

  // Navigate via app_window also invalidates s2 ref
  const navRes = await runtime.executeTool('app_window', {
    action: 'navigate',
    targetId: 'T1',
    url: 'https://example.org/post',
  });
  assert.equal(navRes.ok, true);

  const actAfterNav = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: data2.nodes[0].ref,
  });
  assert.equal(actAfterNav.ok, false);
  assert.equal(actAfterNav.error?.code, 'STALE_REF');
});

test('P0 off-viewport click refuses ok:true instead of silent miss', async () => {
  const arbiter = new InputArbiter();

  const vm = makeBaseVm({
    async cdpCommand<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('window.__hi0Refs') && expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  x: 100,
                  y: 650,
                  inViewport: false,
                  hitMatches: false,
                  viewport: { width: 1100, height: 593 },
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
                url: 'https://example.org/form',
                title: 'Form',
                viewport: { width: 1100, height: 593 },
                nodes: [
                  {
                    tag: 'button',
                    role: 'button',
                    name: 'Submit',
                    text: 'Submit',
                    inViewport: false,
                    x: 100,
                    y: 650,
                    width: 80,
                    height: 32,
                  },
                ],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });
  const obs = await runtime.executeTool('ui_observe', { targetId: 'T1' });
  const ref = (obs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;

  const clickRes = await runtime.executeTool('ui_act', { action: 'click', ref });
  assert.equal(clickRes.ok, false);
  assert.equal(clickRes.error?.code, 'ACTION_BLOCKED');
});

test('P2 saveAs normalizes /workspace/out/... without duplicating out/out/, and HUMAN_IN_CONTROL includes hint', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-saveas-'));
  try {
    const arbiter = new InputArbiter();

    const vm = makeBaseVm({
      async cdpCommand<T>(method: string) {
        if (method === 'Page.captureScreenshot') {
          return {
            ok: true,
            targetId: 'T1',
            result: { data: Buffer.from('fake-png-bytes').toString('base64') } as T,
          };
        }
        return { ok: true, targetId: 'T1', result: {} as T };
      },
    });
    const runtime = createMcpRuntime({ arbiter, vm, workspaceDir: tmp });

    // In HUMAN_TAKEOVER, error includes actionable hint
    arbiter.takeover('human-1');
    const blocked = await runtime.executeTool('app_list');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'HUMAN_IN_CONTROL');
    assert.ok(blocked.error?.hint && blocked.error.hint.includes('AGENT_CONTROL'));

    arbiter.handback('human-1');

    // Absolute /workspace/out/foo.png writes to <tmp>/out/foo.png (not out/out/foo.png)
    const shotAbs = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      saveAs: '/workspace/out/foo.png',
    });
    assert.equal(shotAbs.ok, true);
    assert.equal((shotAbs.data as { savedPath: string }).savedPath, '/workspace/out/foo.png');
    assert.equal(existsSync(join(tmp, 'out', 'foo.png')), true);
    assert.equal(existsSync(join(tmp, 'out', 'out', 'foo.png')), false);
    assert.equal(readFileSync(join(tmp, 'out', 'foo.png'), 'utf8'), 'fake-png-bytes');

    // Relative nested path still saves under <tmp>/out/nested/bar.png
    const shotRel = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      saveAs: 'nested/bar.png',
    });
    assert.equal(shotRel.ok, true);
    assert.equal((shotRel.data as { savedPath: string }).savedPath, '/workspace/out/nested/bar.png');
    assert.equal(existsSync(join(tmp, 'out', 'nested', 'bar.png')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1/P2 app_list probes real channels (no cdp when cdpTargets=[]) and reconciles dead chromium', async () => {
  const arbiter = new InputArbiter();

  const fakeShadow = {
    async ensureConnected() {
      return null;
    },
    windows() {
      return [
        {
          key: 'win-1',
          conn: 1,
          surface: 1,
          appId: 'chromium',
          title: 'Chromium',
          x: 0,
          y: 0,
          width: 1100,
          height: 700,
          z: 1,
          focused: true,
          maximized: false,
          minimized: false,
        },
        {
          key: 'win-off',
          conn: 1,
          surface: 2,
          appId: 'chromium',
          title: 'Profile error',
          x: 2822,
          y: -23,
          width: 400,
          height: 200,
          z: 0,
          focused: false,
          maximized: false,
          minimized: false,
        },
      ];
    },
  };

  const vm = makeBaseVm({
    async cdpTargets() {
      return []; // No live CDP pipe!
    },
    async atspiApps() {
      return [];
    },
  });

  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow as unknown as Parameters<typeof createMcpRuntime>[0]['shadow'],
  });

  const listRes = await runtime.executeTool('app_list');
  assert.equal(listRes.ok, true);
  const wins = (
    listRes.data as {
      windows: Array<{ windowId: string; channels: string[]; offscreen: boolean; partiallyOffscreen: boolean }>;
    }
  ).windows;
  assert.deepEqual(wins[0].channels, ['compositor']);
  assert.equal(wins[0].offscreen, false);
  assert.equal(wins[0].partiallyOffscreen, false);
  assert.equal(wins[1].offscreen, true);
  assert.equal(wins[1].partiallyOffscreen, true);
});

test('T2 AT-SPI: uses post-focus window coords, never silently fakes compositor on channel=atspi, and drag echoes endX/endY', async () => {
  const arbiter = new InputArbiter();
  let winX = 1086;

  const fakeShadow = {
    async ensureConnected() {
      return null;
    },
    windows() {
      return [
        {
          key: 'win-nautilus',
          conn: 1,
          surface: 1,
          appId: 'org.gnome.Nautilus',
          title: 'workspace',
          x: winX,
          y: 52,
          width: 844,
          height: 680,
          z: 1,
          focused: winX === 218,
          maximized: false,
          minimized: false,
        },
        {
          key: 'win-partial',
          conn: 1,
          surface: 2,
          appId: 'chromium',
          title: 'Partial',
          x: -650,
          y: 52,
          width: 844,
          height: 680,
          z: 0,
          focused: false,
          maximized: false,
          minimized: false,
        },
      ];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      return this.windows().find((w) => (q.windowId ? w.key === q.windowId : true));
    },
    async windowAction(_q: { windowId?: string; app?: string }, action: string) {
      if (action === 'focus') winX = 218;
      return this.windows()[0];
    },
    async pointerAction() {
      return undefined;
    },
  };

  let atspiShouldFail = false;
  const vm = makeBaseVm({
    async atspiObserve() {
      return {
        ok: true,
        appName: 'org.gnome.Nautilus',
        windowTitle: 'workspace',
        windowBounds: { x: 0, y: 0, width: 844, height: 680 },
        nodes: [
          {
            path: [2, 0, 1],
            role: 'button',
            name: 'Back',
            description: '',
            text: '',
            actions: ['click'],
            states: ['showing', 'visible'],
            bounds: { x: 20, y: 10, width: 40, height: 32 },
            screenBounds: null,
          },
        ],
      };
    },
    async atspiAct() {
      if (atspiShouldFail) {
        return { ok: false, fallbackNeeded: true, error: 'No AT-SPI action' };
      }
      return { ok: true, method: 'atspi_do_action', actionName: 'click' };
    },
  });

  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow as unknown as Parameters<typeof createMcpRuntime>[0]['shadow'],
  });

  // Partially offscreen window at x=-650 (width=844 -> only 194px visible = 23% < 50%) must be offscreen:true
  const listRes = await runtime.executeTool('app_list');
  const partialWin = (
    listRes.data as { windows: Array<{ windowId: string; offscreen: boolean }> }
  ).windows.find((w) => w.windowId === 'win-partial')!;
  assert.equal(partialWin.offscreen, true);

  // ui_observe focuses Nautilus (x: 1086 -> 218) BEFORE fusing node coords: 218 + 20 + 20 = 258
  const obs = await runtime.executeTool('ui_observe', {
    channel: 'atspi',
    windowId: 'win-nautilus',
  });
  assert.equal(obs.ok, true);
  const obsData = obs.data as {
    bboxAnchor: string;
    windowOrigin: { x: number; y: number };
    nodes: Array<{ ref: string; x: number; y: number; inViewport: boolean }>;
  };
  assert.equal(obsData.bboxAnchor, 'center');
  assert.equal(obsData.windowOrigin.x, 218);
  assert.equal(obsData.nodes[0].x, 258);
  assert.equal(obsData.nodes[0].inViewport, true);

  // True AT-SPI act returns channel: 'atspi' and actionUsed
  const okAct = await runtime.executeTool('ui_act', {
    action: 'click',
    channel: 'atspi',
    ref: obsData.nodes[0].ref,
  });
  assert.equal(okAct.ok, true);
  assert.equal((okAct.data as { channel: string; method: string; actionUsed: string }).channel, 'atspi');
  assert.equal((okAct.data as { method: string }).method, 'atspi_do_action');
  assert.equal((okAct.data as { actionUsed: string }).actionUsed, 'click');

  // Strict channel='atspi' must fail with SEMANTIC_UNAVAILABLE instead of silently running compositor
  atspiShouldFail = true;
  const strictFail = await runtime.executeTool('ui_act', {
    action: 'click',
    channel: 'atspi',
    ref: obsData.nodes[0].ref,
  });
  assert.equal(strictFail.ok, false);
  assert.equal(strictFail.error?.code, 'SEMANTIC_UNAVAILABLE');

  // Auto channel degrades cleanly and marks degradedFrom: 'atspi'
  const autoDegrade = await runtime.executeTool('ui_act', {
    action: 'click',
    channel: 'auto',
    ref: obsData.nodes[0].ref,
  });
  assert.equal(autoDegrade.ok, true);
  assert.equal((autoDegrade.data as { channel: string; degradedFrom?: string }).channel, 'compositor');
  assert.equal((autoDegrade.data as { degradedFrom?: string }).degradedFrom, 'atspi');

  // ui_pointer drag echoes endX/endY
  const dragRes = await runtime.executeTool('ui_pointer', {
    action: 'drag',
    x: 100,
    y: 200,
    endX: 320,
    endY: 420,
  });
  assert.equal(dragRes.ok, true);
  assert.equal((dragRes.data as { endX: number; endY: number }).endX, 320);
  assert.equal((dragRes.data as { endX: number; endY: number }).endY, 420);
});

test('Batch 1 (#0 + #6): unlocked temporary takeover allows non-GUI tools while locked blocks all, and app_list includes resources', async () => {
  const arbiter = new InputArbiter();
  assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
  assert.equal(arbiter.getSnapshot().locked, false);

  // Temporary takeover (locked=false, !idleYielded): non-GUI tools continue working; GUI observation & mutating tools are blocked (runtime-v1.md §1)
  arbiter.takeover('local-console', { locked: false });
  assert.equal(arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
  assert.equal(arbiter.getSnapshot().locked, false);
  assert.equal(arbiter.guardMcpTool('shell_exec'), null);
  assert.equal(arbiter.guardMcpTool('app_list'), null);
  assert.equal(arbiter.guardMcpTool('workspace_files'), null);
  assert.equal(arbiter.guardMcpTool('ui_observe')?.error?.code, 'HUMAN_IN_CONTROL');
  assert.equal(arbiter.guardMcpTool('ui_screenshot')?.error?.code, 'HUMAN_IN_CONTROL');
  assert.equal(arbiter.guardMcpTool('hi0_screenshot')?.error?.code, 'HUMAN_IN_CONTROL');
  const guiBlocked = arbiter.guardMcpTool('ui_act');
  assert.ok(guiBlocked);
  assert.equal(guiBlocked.error?.code, 'HUMAN_IN_CONTROL');

  // Auto-yielded idle desktop (idleYield=true): GUI observation remains permitted
  arbiter.takeover('local-console', { locked: false, idleYield: true });
  assert.equal(arbiter.guardMcpTool('ui_observe'), null);

  // Strict lock (locked=true): blocks ALL tools including shell_exec
  arbiter.takeover('local-console', { locked: true });
  assert.equal(arbiter.getSnapshot().locked, true);
  const shellBlocked = arbiter.guardMcpTool('shell_exec');
  assert.ok(shellBlocked);
  assert.equal(shellBlocked.error?.code, 'HUMAN_IN_CONTROL');

  // Handback restores AGENT_CONTROL and clears locked flag
  arbiter.handback('local-console');
  assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
  assert.equal(arbiter.getSnapshot().locked, false);

  // Resource profile propagates into app_list
  const fakeShadow = {
    async ensureConnected() {
      return null;
    },
    windows() {
      return [];
    },
  };
  const vm = makeBaseVm({
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp/hi0-test',
        apps: [],
        resources: {
          cpuCores: 4,
          memoryTotalMb: 4096,
          memoryAvailableMb: 2850,
          diskTotalGb: 64,
          diskFreeGb: 48.5,
        },
      };
    },
  });
  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow as unknown as Parameters<typeof createMcpRuntime>[0]['shadow'],
  });
  const listRes = await runtime.executeTool('app_list');
  assert.equal(listRes.ok, true);
  const resources = (listRes.data as { resources?: { cpuCores: number; memoryTotalMb: number; diskFreeGb: number } })
    .resources;
  assert.deepEqual(resources, {
    cpuCores: 4,
    memoryTotalMb: 4096,
    memoryAvailableMb: 2850,
    diskTotalGb: 64,
    diskFreeGb: 48.5,
  });
});

test('Batch 2: hub serves system preferences, theme sync, env inspector, and sandboxed space fs routes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHubServer } = await import('../src/server.js');

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-batch2-'));
  const wsDir = join(tmp, 'workspace');
  let syncedTheme: string | null = null;
  let lastQuota: { cpus?: number; memoryGb?: number } | null = null;

  const hub = await createHubServer({
    port: 0,
    baseDataDir: tmp,
    workspaceDir: wsDir,
    vm: {
      ...makeBaseVm({}),
      async setTheme(mode: 'light' | 'dark') {
        syncedTheme = mode;
        return { ok: true, theme: mode };
      },
      async getEnvironment() {
        return {
          ok: true,
          python: { executable: '/usr/bin/python3', version: '3.13.0', pipAvailable: true, uvAvailable: false, venvs: [], packages: [{ name: 'numpy', version: '2.1.0', source: 'system' }] },
          cliTools: [{ name: 'python3', installed: true, path: '/usr/bin/python3', version: 'Python 3.13.0' }],
          services: [],
          systemPackageCount: 412,
        };
      },
      setResourceQuota(q) {
        lastQuota = q;
      },
    },
  });

  try {
    const base = hub.url;
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Theme sync
    const tRes = await fetch(`${base}/api/system/theme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ theme: 'light' }),
    });
    assert.equal(tRes.status, 200);
    assert.equal(syncedTheme, 'light');

    // Environment inspector
    const envRes = await fetch(`${base}/api/system/env`, { headers: authHeaders });
    const envJson = (await envRes.json()) as { ok: boolean; python: { packages: Array<{ name: string }> } };
    assert.equal(envJson.ok, true);
    assert.equal(envJson.python.packages[0].name, 'numpy');

    // Preferences & Resource Quotas persistence + accurate restartRequired dirty-state
    const { computeDynamicResourceQuota } = await import('../src/vm-driver.js');
    assert.deepEqual(computeDynamicResourceQuota(8, 8), { cpuCores: 6, memoryGb: 4 });
    assert.deepEqual(computeDynamicResourceQuota(8, 16), { cpuCores: 6, memoryGb: 10 });
    assert.deepEqual(computeDynamicResourceQuota(12, 32), { cpuCores: 10, memoryGb: 21 });
    assert.deepEqual(computeDynamicResourceQuota(16, 64), { cpuCores: 14, memoryGb: 42 });

    const pInit = await fetch(`${base}/api/system/preferences`, { headers: authHeaders });
    const pInitJson = (await pInit.json()) as {
      ok: boolean;
      preferences: { resourceQuota: { cpuCores: number; memoryGb: number } };
      restartRequired: boolean;
    };
    assert.equal(pInitJson.ok, true);
    assert.equal(pInitJson.restartRequired, false);
    const origCpu = pInitJson.preferences.resourceQuota.cpuCores;
    const origMem = pInitJson.preferences.resourceQuota.memoryGb;

    const pRes = await fetch(`${base}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ language: 'en-US', resourceQuota: { cpuCores: origCpu === 2 ? 4 : 2, memoryGb: origMem } }),
    });
    const pJson = (await pRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      preferences: { language: string; resourceQuota: { cpuCores: number; memoryGb: number } };
    };
    assert.equal(pJson.ok, true);
    // Legacy region-tagged 'en-US' is canonicalized to BCP 47 'en'
    assert.equal(pJson.preferences.language, 'en');
    assert.equal(pJson.restartRequired, true);
    assert.deepEqual(lastQuota, { cpus: origCpu === 2 ? 4 : 2, memoryGb: origMem });

    // Switching back to the currently-applied container quota must clear restartRequired immediately
    const pRevert = await fetch(`${base}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ language: 'en-US', resourceQuota: { cpuCores: origCpu, memoryGb: origMem } }),
    });
    const pRevertJson = (await pRevert.json()) as { ok: boolean; restartRequired: boolean };
    assert.equal(pRevertJson.ok, true);
    assert.equal(pRevertJson.restartRequired, false);

    // Live GET /api/space/text reads workspace text & blocks path escape, while retired FS mutation routes 404
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(wsDir, 'notes'), { recursive: true });
    writeFileSync(join(wsDir, 'notes', 'hello.md'), '# Hi0 Batch 2', 'utf8');

    const rd = await fetch(`${base}/api/space/text?path=notes/hello.md`, { headers: authHeaders });
    const rdJson = (await rd.json()) as { ok: boolean; content: string };
    assert.equal(rdJson.content, '# Hi0 Batch 2');

    // Path escape must return 403
    const esc = await fetch(`${base}/api/space/text?path=../../etc/passwd`, { headers: authHeaders });
    assert.equal(esc.status, 403);

    const retiredMk = await fetch(`${base}/api/space/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ path: 'notes' }),
    });
    assert.equal(retiredMk.status, 404);

    const retiredPut = await fetch(`${base}/api/space/text`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ path: 'notes/hello.md', content: '# Hi0 Batch 2' }),
    });
    assert.equal(retiredPut.status, 404);

    const retiredLs = await fetch(`${base}/api/space/ls?path=notes`, { headers: authHeaders });
    assert.equal(retiredLs.status, 404);

    const retiredDel = await fetch(`${base}/api/space/entry?path=notes/hello.md`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(retiredDel.status, 404);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 3 universal OS primitives: ui_pointer stroke, app_list control, workspace_files write/mkdir/copy, shell_exec background jobs & spill, ui_observe query', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-b3-primitives-'));
  try {
    const arbiter = new InputArbiter();
    const dispatchedMouseEvents: Array<Record<string, unknown>> = [];
    let cancelledSignal = false;
    let resolveBgJob!: (res: { exitCode: number; stdout: string; stderr: string; cwd: string; user: 'guiuser' }) => void;

    const vm = makeBaseVm({
      async cdpCommand<T>(method: string, params?: Record<string, unknown>) {
        if (method === 'Input.dispatchMouseEvent') {
          dispatchedMouseEvents.push(params ?? {});
          return { ok: true, targetId: 'T1', result: {} as T };
        }
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            targetId: 'T1',
            result: {
              result: {
                value: {
                  url: 'http://127.0.0.1:8081/apps/draw-guess',
                  title: '你画我猜',
                  viewport: { width: 1000, height: 700 },
                  nodes: [
                    { tag: 'canvas', role: 'img', name: '画板画布', text: '', inViewport: true, x: 400, y: 340, width: 600, height: 420 },
                    { tag: 'button', role: 'button', name: '颜色 红色', text: '', inViewport: true, x: 120, y: 650, width: 24, height: 24 },
                    { tag: 'button', role: 'button', name: '隐藏按钮', text: 'hidden', inViewport: false, x: 120, y: 900, width: 40, height: 20 },
                  ],
                },
              },
            } as T,
          };
        }
        return { ok: true, targetId: 'T1', result: {} as T };
      },
      async execShell(command, opts) {
        if (command.includes('LONG_JOB')) {
          return new Promise((resolve) => {
            resolveBgJob = resolve;
            opts?.onChunk?.('stdout', 'step 1/2\n');
            opts?.signal?.addEventListener('abort', () => {
              cancelledSignal = true;
              resolve({ exitCode: 130, stdout: 'step 1/2\n', stderr: 'Job cancelled', cwd: '/workspace', user: 'guiuser' });
            });
          });
        }
        if (command.includes('BIG_STDOUT')) {
          return {
            exitCode: 0,
            stdout: 'A'.repeat(90_000),
            stderr: '',
            cwd: '/workspace',
            user: 'guiuser',
          };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', cwd: '/workspace', user: 'guiuser' };
      },
    });

    const runtime = createMcpRuntime({ arbiter, vm, workspaceDir: tmp });

    // 1. app_list includes live control snapshot
    const listRes = await runtime.executeTool('app_list', {});
    assert.equal(listRes.ok, true);
    const listData = listRes.data as { control: { state: string; locked: boolean } };
    assert.equal(listData.control.state, 'AGENT_CONTROL');
    assert.equal(listData.control.locked, false);

    // 2. ui_observe supports query + includeOffscreen=false
    const obsFiltered = await runtime.executeTool('ui_observe', {
      targetId: 'T1',
      query: '红色',
      includeOffscreen: false,
    });
    assert.equal(obsFiltered.ok, true);
    const obsData = obsFiltered.data as { totalNodes: number; nodes: Array<{ name: string }> };
    assert.equal(obsData.totalNodes, 3);
    assert.equal(obsData.nodes.length, 1);
    assert.equal(obsData.nodes[0].name, '颜色 红色');

    const obsVisibleOnly = await runtime.executeTool('ui_observe', {
      targetId: 'T1',
      includeOffscreen: false,
    });
    assert.equal((obsVisibleOnly.data as { nodes: unknown[] }).nodes.length, 2);

    // 3. ui_pointer action='stroke' dispatches multi-stroke interpolated mouse events on CDP
    const strokeRes = await runtime.executeTool('ui_pointer', {
      action: 'stroke',
      targetId: 'T1',
      stepDelayMs: 0,
      strokes: [
        [{ x: 100, y: 100 }, { x: 200, y: 150 }],
        [{ x: 250, y: 100 }, { x: 250, y: 200 }],
      ],
    });
    assert.equal(strokeRes.ok, true);
    const strokeData = strokeRes.data as { strokeCount: number; pointCount: number; eventCount: number };
    assert.equal(strokeData.strokeCount, 2);
    assert.equal(strokeData.pointCount, 4);
    assert.ok(strokeData.eventCount > 10);
    assert.equal(dispatchedMouseEvents.filter((e) => e.type === 'mousePressed').length, 2);
    assert.equal(dispatchedMouseEvents.filter((e) => e.type === 'mouseReleased').length, 2);

    // Empty stroke rejected
    const badStroke = await runtime.executeTool('ui_pointer', { action: 'stroke', points: [] });
    assert.equal(badStroke.ok, false);

    // 4. workspace_files write / mkdir / copy + traversal escape guard
    const mkRes = await runtime.executeTool('workspace_files', { action: 'mkdir', path: 'out/charts' });
    assert.equal(mkRes.ok, true);
    const wrRes = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: 'out/charts/summary.md',
      content: '# WGCNA Summary\n',
    });
    assert.equal(wrRes.ok, true);
    const cpRes = await runtime.executeTool('workspace_files', {
      action: 'copy',
      path: 'out/charts/summary.md',
      destPath: 'out/charts/summary-copy.md',
    });
    assert.equal(cpRes.ok, true);
    const rdRes = await runtime.executeTool('workspace_files', {
      action: 'read',
      path: 'out/charts/summary-copy.md',
    });
    assert.equal((rdRes.data as { content: string }).content, '# WGCNA Summary\n');

    const escRes = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: '../../escape.txt',
      content: 'nope',
    });
    assert.equal(escRes.ok, false);

    // 5. shell_exec background job lifecycle + cancel + sync stdout spill > 64KB
    const bgStart = await runtime.executeTool('shell_exec', {
      command: 'LONG_JOB',
      background: true,
    });
    assert.equal(bgStart.ok, true);
    const bgJobId = (bgStart.data as { jobId: string; status: string }).jobId;
    assert.equal((bgStart.data as { status: string }).status, 'running');

    const bgLog = await runtime.executeTool('shell_exec', { jobAction: 'log', jobId: bgJobId });
    assert.equal(bgLog.ok, true);
    assert.ok((bgLog.data as { stdout: string }).stdout.includes('step 1/2'));

    const bgList = await runtime.executeTool('shell_exec', { jobAction: 'list' });
    assert.equal((bgList.data as { jobs: unknown[] }).jobs.length, 1);

    const bgCancel = await runtime.executeTool('shell_exec', { jobAction: 'cancel', jobId: bgJobId });
    assert.equal(bgCancel.ok, true);
    assert.equal((bgCancel.data as { status: string }).status, 'cancelled');
    assert.equal(cancelledSignal, true);
    void resolveBgJob;

    const spillRes = await runtime.executeTool('shell_exec', { command: 'BIG_STDOUT' });
    assert.equal(spillRes.ok, true);
    const spillData = spillRes.data as { stdoutTruncated: boolean; logPath: string; stdout: string };
    assert.equal(spillData.stdoutTruncated, true);
    assert.ok(spillData.logPath.startsWith('/workspace/out/logs/'));
    assert.ok(spillData.stdout.length < 40_000);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 3: removed Store/Capability/Install endpoints return 404 and MCP exposes sudo/uv guidance', async () => {
  const { createHubServer } = await import('../src/server.js');
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-b3-store-'));
  const baseVm = makeBaseVm({
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: tmp,
        apps: [],
      };
    },
  });
  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: tmp,
    workspaceDir: tmp,
    vm: baseVm,
  });
  try {
    const base = `http://127.0.0.1:${hub.port}`;
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Removed store, capability-pack, and app-install endpoints return 404
    assert.equal((await fetch(`${base}/api/store/catalog`, { headers: authHeaders })).status, 404);
    assert.equal(
      (
        await fetch(`${base}/api/store/install`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ itemId: 'app-gimp' }),
        })
      ).status,
      404,
    );
    assert.equal((await fetch(`${base}/api/store/export`, { headers: authHeaders })).status, 404);
    assert.equal((await fetch(`${base}/api/capabilities`, { headers: authHeaders })).status, 404);
    assert.equal(
      (
        await fetch(`${base}/api/apps/install`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ app: 'gimp' }),
        })
      ).status,
      404,
    );

    // Register agent user first (unregistered external agents are rejected)
    const cursorRes = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'cursor', displayName: 'Grok Build' }),
    });
    const cursorJson = (await cursorRes.json()) as { ok: boolean; token?: string };
    assert.ok(cursorJson.token);
    const cursorAuth = { Authorization: `Bearer ${cursorJson.token}` };

    // MCP HTTP exposes hi0://space/overview and workflow prompts, while store/guide resources are removed
    const initRes = await fetch(`${base}/mcp?user=cursor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cursorAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'cursor' } },
      }),
    });
    const initJson = (await initRes.json()) as {
      result: { capabilities: { tools?: unknown; resources?: unknown; prompts?: unknown } };
    };
    assert.ok(initJson.result.capabilities.resources);
    assert.ok(initJson.result.capabilities.prompts);

    const removedStoreRes = await fetch(`${base}/mcp?user=cursor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cursorAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'hi0://store/catalog' },
      }),
    });
    const removedStoreJson = (await removedStoreRes.json()) as { error?: { code: number } };
    assert.equal(removedStoreJson.error?.code, -32002);

    const removedGuideRes = await fetch(`${base}/mcp?user=cursor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cursorAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'hi0://apps/gimp/guide' },
      }),
    });
    const removedGuideJson = (await removedGuideRes.json()) as { error?: { code: number } };
    assert.equal(removedGuideJson.error?.code, -32002);

    const overviewRes = await fetch(`${base}/mcp?user=cursor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cursorAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'hi0://space/overview' },
      }),
    });
    const overviewJson = (await overviewRes.json()) as {
      result: { contents: Array<{ uri: string; text: string }> };
    };
    assert.match(overviewJson.result.contents[0].text, /sudo apt-get/i);

    const promptRes = await fetch(`${base}/mcp?user=cursor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cursorAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'prompts/get',
        params: { name: 'hi0-computer-workflow' },
      }),
    });
    const promptJson = (await promptRes.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    assert.match(promptJson.result.messages[0].content.text, /sudo apt-get/i);
    assert.equal(promptJson.result.messages[0].content.text.includes('installIfMissing'), false);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ui_observe compacts duplicate text/internal fields and filters noisy GTK AT-SPI actions', async () => {
  const arbiter = new InputArbiter();
  const vm = makeBaseVm({
    atspiObserve: async () => ({
      ok: true,
      appName: 'gnome-text-editor',
      windowTitle: 'Notes',
      windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      nodes: [
        {
          role: 'frame',
          name: 'Notes',
          description: '',
          text: 'Notes',
          actions: ['settings.spellcheck', 'win.close-current-page', 'window.minimize', 'default.activate', 'click'],
          states: [],
          path: [0, 1],
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          screenBounds: null,
        },
      ],
    }),
  });
  const runtime = createMcpRuntime({ arbiter, vm });
  const res = await runtime.executeTool('ui_observe', { channel: 'atspi', app: 'gnome-text-editor' });
  assert.equal(res.ok, true);
  const data = res.data as { nodes: Array<Record<string, unknown>> };
  assert.equal(data.nodes.length, 1);
  const node = data.nodes[0];
  assert.equal(node.name, 'Notes');
  assert.equal('text' in node, false);
  assert.equal('channel' in node, false);
  assert.equal('atspiPath' in node, false);
  assert.deepEqual(node.actions, ['click']);
});

test('BaseHttpGuestVmDriver.launchApp launches chromium via /launch (never dead /browser/tabs/new)', async () => {
  const { createServer } = await import('node:http');
  const { AppleContainerVmDriver } = await import('../dist/vm-driver.js');
  const seenPaths: string[] = [];
  const srv = createServer((req, res) => {
    seenPaths.push(req.url ?? '');
    if (req.url === '/launch') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'chromium', pid: 222 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const vm = new AppleContainerVmDriver({ launcherPort: port });
    const res = await vm.launchApp('chromium', ['https://example.com']);
    assert.equal(res.ok, true);
    assert.deepEqual(seenPaths, ['/launch']);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('classifyFloatingDialogs keeps modal dialogs off the strip and centered over their parent', () => {
  const { primaryByConn, floatingKeys } = classifyFloatingDialogs(
    [
      { key: 'c6s26', conn: 6, width: 1024, height: 680, minW: 400, minH: 300, maxW: 0, maxH: 0 },
      { key: 'c6s59', conn: 6, width: 460, height: 220, minW: 460, minH: 220, maxW: 460, maxH: 220 },
      { key: 'c37s28', conn: 37, width: 1024, height: 680, minW: 0, minH: 0, maxW: 0, maxH: 0 },
      { key: 'c37s32', conn: 37, width: 640, height: 420, minW: 0, minH: 0, maxW: 0, maxH: 0 },
    ],
    ['c6s26', 'c37s28'],
  );
  assert.equal(primaryByConn.get(6), 'c6s26');
  assert.equal(primaryByConn.get(37), 'c37s28');
  assert.equal(floatingKeys.has('c6s59'), true);
  assert.equal(floatingKeys.has('c37s32'), true);
  assert.equal(floatingKeys.has('c6s26'), false);
  assert.equal(floatingKeys.has('c37s28'), false);

  const rect = computeCenteredDialogRect(460, 220, { width: 1280, height: 800 });
  assert.equal(rect.width, 460);
  assert.equal(rect.height, 220);
  assert.equal(rect.x, 410);
  assert.ok(rect.x >= 16 && rect.x + rect.width <= 1264);
  assert.ok(rect.y >= 36 && rect.y + rect.height <= 752);
});

test('parseCdpKeyCombo parses modifier chords and emits exact CDP modifiers bitmask', () => {
  const ctrlH = parseCdpKeyCombo('Ctrl+H');
  assert.equal(ctrlH.key, 'h');
  assert.equal(ctrlH.code, 'KeyH');
  assert.equal(ctrlH.keyCode, 72);
  assert.equal(ctrlH.modifiers, 2);

  const ctrlShiftP = parseCdpKeyCombo('ctrl+shift+p');
  assert.equal(ctrlShiftP.key, 'P');
  assert.equal(ctrlShiftP.code, 'KeyP');
  assert.equal(ctrlShiftP.modifiers, 10);

  const altF4 = parseCdpKeyCombo('Alt+F4');
  assert.equal(altF4.key, 'F4');
  assert.equal(altF4.code, 'F4');
  assert.equal(altF4.keyCode, 115);
  assert.equal(altF4.modifiers, 1);

  const enter = parseCdpKeyCombo('Return');
  assert.equal(enter.key, 'Enter');
  assert.equal(enter.modifiers, 0);
});

test('ui_act auto-routes coordinate clicks to compositor when focused desktop window is a native non-CDP app', async () => {
  const arbiter = new InputArbiter();
  const pointerCalls: Array<Record<string, unknown>> = [];
  let cdpCalled = false;
  const fakeWin = {
    key: 'c37s28',
    conn: 37,
    surface: 28,
    appId: 'org.gimp.GIMP',
    title: 'photo.png - GIMP',
    x: 128,
    y: 36,
    originX: 128,
    originY: 36,
    width: 1024,
    height: 680,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [fakeWin];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      if (q.windowId === fakeWin.key || (q.app && q.app.toLowerCase().includes('gimp'))) return fakeWin;
      return undefined;
    },
    async windowAction() {
      return fakeWin;
    },
    async pointerAction(p: Record<string, unknown>) {
      pointerCalls.push(p);
    },
  } as unknown as ShadowCompositor;

  const vm = makeBaseVm({
    async cdpCommand() {
      cdpCalled = true;
      return { ok: true, result: {} as never };
    },
  });
  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow });
  const res = await runtime.executeTool('ui_act', { action: 'click', x: 302, y: 66 });
  assert.equal(res.ok, true);
  assert.equal(cdpCalled, false);
  assert.equal((res.data as { channel?: string }).channel, 'compositor');
  assert.equal(pointerCalls.length, 1);
  assert.equal(pointerCalls[0].action, 'click');
  assert.equal(pointerCalls[0].x, 302);
  assert.equal(pointerCalls[0].y, 66);
});

test('ui_observe degrades Electron CDP connection refused to AT-SPI2 and marks unmapped nodes inViewport=false', async () => {
  const arbiter = new InputArbiter();
  const vm = makeBaseVm({
    async cdpTargets() {
      throw new Error('[Errno 111] Connection refused');
    },
    async atspiObserve() {
      return {
        ok: true,
        appName: 'code',
        windowTitle: 'Open Folder',
        windowBounds: { x: 0, y: 0, width: 640, height: 420 },
        nodes: [
          {
            path: [0, 0, 1],
            role: 'push button',
            name: 'OK',
            description: '',
            text: '',
            actions: ['click'],
            states: ['showing', 'visible', 'enabled'],
            bounds: { x: 520, y: 360, width: 80, height: 32 },
            screenBounds: null,
          },
          {
            path: [0, 0, 2],
            role: 'menu item',
            name: 'Collapsed Item',
            description: '',
            text: '',
            actions: ['click'],
            states: ['enabled'],
            bounds: null,
            screenBounds: null,
          },
        ],
      };
    },
  });
  const runtime = createMcpRuntime({ arbiter, vm });
  const res = await runtime.executeTool('ui_observe', { app: 'vscode' });
  assert.equal(res.ok, true);
  const data = res.data as { channel: string; nodes: Array<{ name: string; inViewport?: boolean }> };
  assert.equal(data.channel, 'atspi');
  const okBtn = data.nodes.find((n) => n.name === 'OK');
  const hidden = data.nodes.find((n) => n.name === 'Collapsed Item');
  assert.equal(okBtn?.inViewport, true);
  assert.equal(hidden?.inViewport, false);
});

test('normalizeKeyCombo maps punctuation and function key aliases for Wayland shortcuts', () => {
  assert.deepEqual(normalizeKeyCombo('ctrl+grave'), ['ControlLeft', 'Backquote']);
  assert.deepEqual(normalizeKeyCombo('ctrl+,'), ['ControlLeft', 'Comma']);
  assert.deepEqual(normalizeKeyCombo('ctrl+/'), ['ControlLeft', 'Slash']);
  assert.deepEqual(normalizeKeyCombo('ctrl+bracketleft'), ['ControlLeft', 'BracketLeft']);
  assert.deepEqual(normalizeKeyCombo('alt+f4'), ['AltLeft', 'F4']);
});

test('ui_act(hover) on AT-SPI ref moves real Wayland pointer and ui_pointer(key) focuses window & emits windowDelta', async () => {
  const arbiter = new InputArbiter();
  const pointerCalls: Array<Record<string, unknown>> = [];
  const focusCalls: string[] = [];
  let dialogOpen = false;

  const mainWin = {
    key: 'c8s26',
    conn: 8,
    surface: 26,
    appId: 'libreoffice-writer',
    title: 'Doc.docx - LibreOffice Writer',
    x: 128,
    y: 36,
    originX: 128,
    originY: 36,
    width: 1024,
    height: 680,
    z: 1,
    focused: false,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  const modalWin = {
    key: 'c8s56',
    conn: 8,
    surface: 56,
    appId: 'libreoffice-writer',
    title: 'Confirm File Format',
    x: 410,
    y: 260,
    originX: 410,
    originY: 260,
    width: 460,
    height: 220,
    z: 2,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };

  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return dialogOpen ? [{ ...mainWin, focused: false }, modalWin] : [mainWin];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      const wins = dialogOpen ? [{ ...mainWin, focused: false }, modalWin] : [mainWin];
      if (q.windowId) return wins.find((w) => w.key === q.windowId);
      return wins[0];
    },
    async windowAction(q: { windowId?: string }, action: string) {
      if (action === 'focus' && q.windowId) {
        focusCalls.push(q.windowId);
        mainWin.focused = true;
      }
      return mainWin;
    },
    async pointerAction(p: Record<string, unknown>) {
      pointerCalls.push(p);
      if (p.action === 'key' && p.key === 'ctrl+s') {
        dialogOpen = true;
      }
    },
  } as unknown as ShadowCompositor;

  let atspiActCalled = false;
  const vm = makeBaseVm({
    async atspiObserve() {
      return {
        ok: true,
        appName: 'soffice',
        windowTitle: mainWin.title,
        windowBounds: { x: 0, y: 0, width: 1024, height: 680 },
        nodes: [
          {
            path: [0, 0, 5],
            role: 'menu',
            name: 'Convert',
            description: '',
            text: '',
            actions: ['click'],
            states: ['showing', 'visible', 'enabled'],
            bounds: { x: 200, y: 120, width: 100, height: 24 },
            screenBounds: null,
          },
        ],
      };
    },
    async atspiAct() {
      atspiActCalled = true;
      return { ok: true, method: 'atspi_grab_focus' };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow });
  const obs = await runtime.executeTool('ui_observe', { windowId: 'c8s26' });
  assert.equal(obs.ok, true);
  const ref = (obs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;

  // Hover on AT-SPI ref must dispatch smooth compositor pointer move, NOT atspi_grab_focus
  const hov = await runtime.executeTool('ui_act', { action: 'hover', ref });
  assert.equal(hov.ok, true);
  assert.equal(atspiActCalled, false);
  assert.equal((hov.data as { channel?: string }).channel, 'compositor');
  assert.ok(pointerCalls.some((p) => p.action === 'move' && p.x === 378 && p.y === 168));

  // ui_pointer(key) with windowId focuses the window if unfocused and reports newly opened modal in windowDelta
  mainWin.focused = false;
  const ptr = await runtime.executeTool('ui_pointer', { action: 'key', key: 'ctrl+s', windowId: 'c8s26' });
  assert.equal(ptr.ok, true);
  assert.ok(focusCalls.includes('c8s26'));
  const delta = (ptr.data as { windowDelta?: { opened?: Array<{ windowId: string; title: string }> } }).windowDelta;
  assert.equal(delta?.opened?.[0]?.windowId, 'c8s56');
  assert.equal(delta?.opened?.[0]?.title, 'Confirm File Format');
});

test('ui_observe retries transient Electron CDP Connection refused during cold start', async () => {
  const arbiter = new InputArbiter();
  let attempts = 0;
  const vm = makeBaseVm({
    async cdpTargets() {
      return [{ targetId: 'VS1', type: 'page', title: 'VS Code', url: 'vscode-file://workbench' }];
    },
    async cdpCommand<T>(method: string) {
      if (method === 'Runtime.evaluate') {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('[Errno 111] Connection refused');
        }
        return {
          ok: true,
          targetId: 'VS1',
          result: {
            result: {
              value: {
                url: 'vscode-file://workbench',
                title: 'VS Code',
                viewport: { width: 1024, height: 680 },
                nodes: [
                  { tag: 'div', role: 'treeitem', name: 'data1', text: 'data1', inViewport: true, x: 80, y: 120, width: 120, height: 22 },
                ],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: 'VS1', result: {} as T };
    },
  });
  const runtime = createMcpRuntime({ arbiter, vm });
  const obs = await runtime.executeTool('ui_observe', { channel: 'cdp', cdpPort: 9230, query: 'data1' });
  assert.equal(obs.ok, true);
  assert.equal(attempts, 2);
  assert.equal((obs.data as { channel: string; nodes: unknown[] }).channel, 'cdp');
  assert.equal((obs.data as { nodes: unknown[] }).nodes.length, 1);
});

test('normalizeKeyChordSequence supports X11 keysyms and multi-chord sequences; ui_act compositor supports dblclick', async () => {
  // X11 keysym aliases commonly emitted by Linux desktop agents
  assert.deepEqual(normalizeKeyCombo('Page_Down'), ['PageDown']);
  assert.deepEqual(normalizeKeyCombo('Next'), ['PageDown']);
  assert.deepEqual(normalizeKeyCombo('Page_Up'), ['PageUp']);
  assert.deepEqual(normalizeKeyCombo('Prior'), ['PageUp']);
  assert.deepEqual(normalizeKeyCombo('Back_Space'), ['Backspace']);
  assert.deepEqual(normalizeKeyCombo('KP_Enter'), ['Enter']);

  // Multi-chord shortcuts (e.g. VS Code "ctrl+k ctrl+s") vs padded single chord ("Ctrl + S")
  assert.deepEqual(normalizeKeyChordSequence('ctrl+k ctrl+s'), [
    ['ControlLeft', 'KeyK'],
    ['ControlLeft', 'KeyS'],
  ]);
  assert.deepEqual(normalizeKeyChordSequence('Ctrl + Shift + P'), [
    ['ControlLeft', 'ShiftLeft', 'KeyP'],
  ]);
  assert.deepEqual(normalizeKeyChordSequence(' '), [['Space']]);

  // ui_act(dblclick) on native Wayland window routes cleanly to compositor dblclick
  const arbiter = new InputArbiter();
  const pointerCalls: Array<Record<string, unknown>> = [];
  const win = {
    key: 'c12s73',
    conn: 12,
    surface: 73,
    appId: 'libreoffice-impress',
    title: 'slide.pptx',
    x: 128,
    y: 40,
    originX: 128,
    originY: 40,
    width: 1024,
    height: 680,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [win];
    },
    findWindow(q: { windowId?: string }) {
      return q.windowId === win.key ? win : win;
    },
    async windowAction() {
      return win;
    },
    async pointerAction(p: Record<string, unknown>) {
      pointerCalls.push(p);
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({ arbiter, vm: makeBaseVm(), shadow: fakeShadow });
  const res = await runtime.executeTool('ui_act', {
    action: 'dblclick',
    x: 428,
    y: 165,
    windowId: 'c12s73',
  });
  assert.equal(res.ok, true);
  assert.ok(pointerCalls.some((p) => p.action === 'dblclick' && p.x === 428 && p.y === 165));
});

test('pixelsToWheelDetents converts pixel deltas to Wayland detents; coordinateSpace="window", ui_type clear/submit, and includeScreenshot work end-to-end', async () => {
  // 1. Scroll unit conversion: 120px = 1 detent, default 240px = 2 detents, clamped at ±20
  assert.equal(pixelsToWheelDetents(0), 0);
  assert.equal(pixelsToWheelDetents(120), 1);
  assert.equal(pixelsToWheelDetents(240), 2);
  assert.equal(pixelsToWheelDetents(-360), -3);
  assert.equal(pixelsToWheelDetents(10_000), 20);
  assert.equal(pixelsToWheelDetents(-10_000), -20);

  const arbiter = new InputArbiter();
  const pointerCalls: Array<Record<string, unknown>> = [];
  const strokeCalls: Array<Array<Array<{ x: number; y: number }>>> = [];
  const typedTexts: string[] = [];
  const focusCalls: string[] = [];
  let shotCount = 0;

  const win = {
    key: 'c18s26',
    conn: 18,
    surface: 26,
    appId: 'libreoffice-impress',
    title: 'deck.pptx',
    x: 128,
    y: 40,
    originX: 128,
    originY: 40,
    width: 1024,
    height: 680,
    z: 1,
    focused: false,
    minimized: false,
    maximized: false,
    hidden: false,
  };

  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [win];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      if (q.windowId && q.windowId !== win.key) return undefined;
      return win;
    },
    async windowAction(q: { windowId?: string }, action: string) {
      if (action === 'focus' && q.windowId === win.key) {
        focusCalls.push(q.windowId);
        win.focused = true;
      }
      return win;
    },
    async pointerAction(p: Record<string, unknown>) {
      pointerCalls.push(p);
    },
    async pointerStroke(strokes: Array<Array<{ x: number; y: number }>>) {
      strokeCalls.push(strokes);
      return { strokeCount: strokes.length, pointCount: strokes[0]?.length ?? 0, eventCount: 4 };
    },
    async typeText(text: string) {
      typedTexts.push(text);
      return { method: 'text_input' };
    },
    async screenshotPng(winRef?: string) {
      shotCount += 1;
      return {
        png: Buffer.from('fake-png-bytes'),
        width: winRef ? win.width : 1280,
        height: winRef ? win.height : 800,
      };
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({ arbiter, vm: makeBaseVm(), shadow: fakeShadow });

  // 2. ui_screenshot(scope="window") returns explicit coordinateHint
  const shot = await runtime.executeTool('ui_screenshot', { scope: 'window', windowId: 'c18s26' });
  assert.equal(shot.ok, true);
  const shotData = shot.data as { coordinateSpace: string; coordinateHint?: string };
  assert.equal(shotData.coordinateSpace, 'window_pixels');
  assert.ok(shotData.coordinateHint?.includes('coordinateSpace="window"'));

  // 3. ui_pointer with coordinateSpace="window" focuses unfocused window and translates (100, 50) -> (228, 90)
  const ptrClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    windowId: 'c18s26',
    coordinateSpace: 'window',
    x: 100,
    y: 50,
    includeScreenshot: 'window',
  });
  assert.equal(ptrClick.ok, true);
  assert.ok(focusCalls.includes('c18s26'));
  assert.ok(pointerCalls.some((p) => p.action === 'click' && p.x === 228 && p.y === 90));
  const ptrData = ptrClick.data as { x: number; y: number; mimeType?: string; dataBase64?: string; screenshotScope?: string };
  assert.equal(ptrData.x, 228);
  assert.equal(ptrData.y, 90);
  assert.equal(ptrData.mimeType, 'image/png');
  assert.equal(ptrData.screenshotScope, 'window');
  assert.ok(typeof ptrData.dataBase64 === 'string' && ptrData.dataBase64.length > 0);

  // 4. ui_pointer(stroke) with coordinateSpace="window" translates all polyline points
  const ptrStroke = await runtime.executeTool('ui_pointer', {
    action: 'stroke',
    windowId: 'c18s26',
    coordinateSpace: 'window',
    points: [
      { x: 10, y: 20 },
      { x: 50, y: 60 },
    ],
  });
  assert.equal(ptrStroke.ok, true);
  assert.deepEqual(strokeCalls[0], [[{ x: 138, y: 60 }, { x: 178, y: 100 }]]);

  // 5. ui_type(clear=true) sends Ctrl+A + Backspace before typing and honors submit=true
  void shotCount;
  pointerCalls.length = 0;
  const typeRes = await runtime.executeTool('ui_type', {
    windowId: 'c18s26',
    text: 'hello',
    clear: true,
    submit: true,
  });
  assert.equal(typeRes.ok, true);
  assert.equal(pointerCalls[0]?.key, 'ControlLeft+KeyA');
  assert.equal(pointerCalls[1]?.key, 'Backspace');
  assert.equal((typeRes.data as { pressEnter?: boolean; submit?: boolean }).pressEnter, true);
  assert.equal((typeRes.data as { pressEnter?: boolean; submit?: boolean }).submit, true);
  assert.ok(typedTexts.includes('hello'));
});

test('classifyFloatingDialogs floats wide wizards and GTK file choosers while raw desktop ui_act clicks avoid windowAction focus teleport', async () => {
  const { primaryByConn, floatingKeys } = classifyFloatingDialogs(
    [
      {
        key: 'c4s26',
        conn: 4,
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
        key: 'c4s51',
        conn: 4,
        width: 1024,
        height: 680,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'libreoffice-writer',
        title: 'Untitled 1 — LibreOffice Writer',
      },
      {
        key: 'c4s61',
        conn: 4,
        width: 1052,
        height: 453,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'soffice',
        title: 'Chart Type',
      },
      {
        key: 'c4s66',
        conn: 4,
        width: 844,
        height: 680,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        appId: 'soffice',
        title: 'Save',
      },
    ],
    ['c4s26', 'c4s51'],
  );

  assert.equal(primaryByConn.get(4), 'c4s26');
  // Second document window (Writer) stays on the strip, while Chart Wizard & Save dialog float!
  assert.equal(floatingKeys.has('c4s51'), false);
  assert.equal(floatingKeys.has('c4s61'), true);
  assert.equal(floatingKeys.has('c4s66'), true);

  // Raw desktop coordinate click without windowId must NOT call windowAction('focus')
  const arbiter = new InputArbiter();
  const focusCalls: string[] = [];
  const pointerCalls: Array<Record<string, unknown>> = [];
  const parentWin = {
    key: 'c4s26',
    conn: 4,
    surface: 26,
    appId: 'libreoffice-calc',
    title: 'WeeklySales.xlsx',
    x: 128,
    y: 36,
    originX: 128,
    originY: 36,
    width: 1024,
    height: 680,
    z: 1,
    focused: false,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [parentWin];
    },
    findWindow() {
      return parentWin;
    },
    async windowAction(q: { windowId?: string }, action: string) {
      if (action === 'focus' && q.windowId) focusCalls.push(q.windowId);
      return parentWin;
    },
    async pointerAction(p: Record<string, unknown>) {
      pointerCalls.push(p);
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({ arbiter, vm: makeBaseVm(), shadow: fakeShadow });
  const res = await runtime.executeTool('ui_act', { action: 'click', x: 140, y: 148 });
  assert.equal(res.ok, true);
  assert.equal(focusCalls.length, 0);
  assert.ok(pointerCalls.some((p) => p.action === 'click' && p.x === 140 && p.y === 148));
});

test('QA regression: app_window close routes CDP targetId passed via windowId and never closes unrelated Wayland window on miss', async () => {
  const arbiter = new InputArbiter();
  const closedCdpTargets: string[] = [];
  const closedWaylandKeys: string[] = [];
  const footWin = {
    key: 'c22s3',
    conn: 22,
    surface: 3,
    appId: 'foot',
    title: 'foot',
    x: 644,
    y: 36,
    originX: 644,
    originY: 36,
    width: 627,
    height: 636,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  const fakeShadow = {
    async ensureConnected() {
      return {};
    },
    windows() {
      return [footWin];
    },
    findWindow() {
      return footWin;
    },
    async windowAction(q: { windowId?: string }, action: string) {
      if (action === 'close') closedWaylandKeys.push(q.windowId ?? 'focused');
      return footWin;
    },
  } as unknown as ShadowCompositor;

  const vm = makeBaseVm({
    async cdpTargets() {
      return [
        {
          targetId: '35B55AE99C49D24E6DC68259DC3EB829',
          type: 'page',
          title: 'Hacker News',
          url: 'https://news.ycombinator.com/',
        },
      ];
    },
    async cdpCommand<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'Target.closeTarget' && typeof params?.targetId === 'string') {
        closedCdpTargets.push(params.targetId);
        return { ok: true, result: { success: true } as T };
      }
      return { ok: true, result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow });

  // 1. Passing a CDP targetId via windowId closes that browser tab and leaves Wayland foot untouched
  const cdpClose = await runtime.executeTool('app_window', {
    action: 'close',
    windowId: '35B55AE99C49D24E6DC68259DC3EB829',
  });
  assert.equal(cdpClose.ok, true);
  assert.deepEqual(closedCdpTargets, ['35B55AE99C49D24E6DC68259DC3EB829']);
  assert.deepEqual(closedWaylandKeys, []);

  // 2. Passing a nonexistent windowId returns WINDOW_NOT_FOUND instead of killing focused foot
  const missClose = await runtime.executeTool('app_window', {
    action: 'close',
    windowId: 'NONEXISTENT_ID_12345',
  });
  assert.equal(missClose.ok, false);
  assert.equal(missClose.error?.code, 'WINDOW_NOT_FOUND');
  assert.deepEqual(closedWaylandKeys, []);
});

test('QA regression: classifyStepForPhase infers write/edit action from workspace_files summary instead of mislabeling as Read', async () => {
  const { classifyStepForPhase } = await import('../src/trace-phases.js');
  const classified = classifyStepForPhase(
    {
      tool: 'workspace_files',
      summary: 'write_file hn-top3.md',
      status: 'ok',
      outputTail: '',
    },
    { content: '# Top 3' },
  );
  assert.equal(classified.kind, 'edit');
  assert.equal(classified.singleTitle, 'Wrote hn-top3.md');
});

test('QA regression: ActivitySessionTracker reuses generated sessionId/traceId on nested hi0_execute RPCs instead of spawning duplicate orphan running sessions', async () => {
  const { ActivitySessionTracker } = await import('../src/activity.js');
  const tracker = new ActivitySessionTracker();

  // 1. Stateless external MCP call starts without sessionId -> tracker generates traceId and uses it as sessionId
  const meta = tracker.peekLiveMeta({
    userId: 'qa-external-agent',
    client: 'qa-external-agent',
    title: 'Verify safe window close',
  });
  assert.equal(meta.sessionId, meta.traceId);

  // 2. Nested RPC / step completion passes back `sessionId: meta.sessionId` -> MUST resolve the same session, never fork a second orphan
  const recorded = tracker.recordCompletedActivity({
    actionId: 'act_qa_1',
    sessionId: meta.sessionId,
    userId: 'qa-external-agent',
    client: 'qa-external-agent',
    tier: 'T0',
    tool: 'hi0_execute',
    summary: 'Verify safe window close',
    status: 'ok',
    outputTail: '',
    startedAt: Date.now() - 20,
    finishedAt: Date.now(),
    elapsedMs: 20,
  });
  assert.equal(recorded.traceId, meta.traceId);

  const recent = tracker.listRecentSessions(10);
  assert.equal(recent.length, 1);
  assert.equal(recent[0]!.sessionId, meta.sessionId);
  assert.equal(recent[0]!.status, 'ok');
});
