import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyTargetedFileEdits,
  validateEditedFileSyntax,
} from '../src/file-edit.ts';
import { cropRgbaImage, encodeJPEG } from '../src/image-codec.ts';
import {
  HI0_BEHAVIOR_CHARTER,
  McpBehaviorGovernor,
  isBareSleepWaitInput,
} from '../src/mcp-behavior.ts';
import {
  createMcpRuntime,
  InputArbiter,
  type McpVmController,
  type ShadowCompositor,
} from '../src/index.ts';
import { createHubServer } from '../src/server.ts';

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  return {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp',
        apps: [
          {
            id: 'gimp',
            title: 'GIMP',
            kind: 'catalog',
            installed: true,
            preinstalled: false,
            running: false,
            pid: null,
          },
          {
            id: 'chromium',
            title: 'Chromium',
            kind: 'builtin',
            installed: true,
            preinstalled: true,
            running: true,
            pid: 101,
          },
        ],
      };
    },
    async ensureRunning() {
      return await this.status();
    },
    async launchApp(app: string) {
      return { ok: true, app, pid: 4242 };
    },
    async installApp(app: string) {
      return { ok: true, app };
    },
    async reset() {
      return await this.status();
    },
    ...overrides,
  };
}

test('McpBehaviorGovernor tracks scorecard metrics, progressive disclosure, and anti-pattern guards', () => {
  const gov = new McpBehaviorGovernor();
  const baseCtx = {
    sessionKey: 'sess-alpha',
    client: 'claude-code',
    userId: 'claude-code',
    installedApps: [
      {
        id: 'gimp',
        title: 'GIMP',
        kind: 'catalog' as const,
        installed: true,
        preinstalled: false,
        running: false,
        pid: null,
      },
    ],
    viewport: { width: 1280, height: 800 },
    enableShaping: true,
  };

  const okRes = (data: Record<string, unknown>) => ({
    ok: true as const,
    epoch: 1,
    controlState: 'AGENT_CONTROL' as const,
    data,
    disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
  });

  // Turn 1: app_launch("gimp") should attach both one-time bootManifest and JIT appCheatsheet
  const r1 = gov.afterCall(
    baseCtx,
    'app_launch',
    { app: 'gimp' },
    okRes({ ok: true, app: 'gimp' }),
    { reqAt: 1000, resAt: 1120 },
  );
  const d1 = r1.data as Record<string, unknown>;
  assert.ok(d1.bootManifest, 'First turn should attach compact bootManifest');
  assert.ok(
    typeof d1.appCheatsheet === 'string' && d1.appCheatsheet.includes('GIMP'),
    'First app_launch of verified app should attach JIT appCheatsheet',
  );

  // Turn 2: second launch of gimp should NOT re-inject bootManifest or appCheatsheet
  const r2 = gov.afterCall(
    baseCtx,
    'app_launch',
    { app: 'gimp' },
    okRes({ ok: true, app: 'gimp' }),
    { reqAt: 2120, resAt: 2200 },
  );
  const d2 = r2.data as Record<string, unknown>;
  assert.equal(d2.bootManifest, undefined);
  assert.equal(d2.appCheatsheet, undefined);

  // Consecutive bare sleeps: #1 & #2 allowed (with rate-limited hint), #3 blocked unless force=true
  assert.equal(isBareSleepWaitInput({ ms: 500 }), true);
  assert.equal(isBareSleepWaitInput({ ms: 500, text: 'Ready' }), false);

  assert.equal(gov.beforeCall(baseCtx, 'ui_wait', { ms: 500 }, 4200).blocked, false);
  const w1 = gov.afterCall(baseCtx, 'ui_wait', { ms: 500 }, okRes({ waitedMs: 500 }), {
    reqAt: 4200,
    resAt: 4700,
  });
  assert.ok(typeof (w1.data as Record<string, unknown>).efficiencyHint === 'string');

  assert.equal(gov.beforeCall(baseCtx, 'ui_wait', { ms: 500 }, 6700).blocked, false);
  gov.afterCall(baseCtx, 'ui_wait', { ms: 500 }, okRes({ waitedMs: 500 }), {
    reqAt: 6700,
    resAt: 7200,
  });

  const guard3 = gov.beforeCall(baseCtx, 'ui_wait', { ms: 500 }, 11_200);
  assert.equal(guard3.blocked, true);
  assert.equal(guard3.antiPattern, 'bare_sleep');
  assert.equal(gov.beforeCall(baseCtx, 'ui_wait', { ms: 500, force: true }, 11_200).blocked, false);

  // Record a later slow gap to verify slowdownRatio (SD) calculation
  gov.afterCall(baseCtx, 'ui_observe', { app: 'gimp' }, okRes({ channel: 'atspi', totalNodes: 10 }), {
    reqAt: 15_200,
    resAt: 15_350,
  });

  const card = gov.getScorecard('sess-alpha');
  assert.ok(card);
  assert.equal(card.steps, 5);
  assert.equal(card.antiPatternCounts.bare_sleep, 2);
  assert.equal(card.hardBlocksIssued, 1);
  assert.ok(card.llmThinkMs > card.toolExecMs, 'LLM gaps should exceed tool exec in this trace');
  assert.ok(card.slowdownRatio !== null && card.slowdownRatio > 1, 'SD should reflect growing LLM gap');
});

test('workspace_files supports atomic multi-edit, fuzzy trailing-space match, JSON syntax guard, and >=8KB overwrite guard', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-edit-test-'));
  try {
    const arbiter = new InputArbiter();
    const runtime = createMcpRuntime({
      arbiter,
      vm: makeBaseVm(),
      workspaceDir: tmp,
    });

    // 1. Writing a new >=8KB file succeeds cleanly
    const bigBody = `${'const line = "hello world";\n'.repeat(400)}export const version = 1;\n`;
    assert.ok(Buffer.byteLength(bigBody, 'utf8') > 8192);
    const createRes = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: '/workspace/app.js',
      content: bigBody,
    });
    assert.equal(createRes.ok, true);

    // 2. Full rewrite of existing >=8KB file without forceOverwrite is blocked with edit hint
    const blockedOverwrite = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: '/workspace/app.js',
      content: `${bigBody}// tweaked\n`,
    });
    assert.equal(blockedOverwrite.ok, false);
    assert.equal(blockedOverwrite.error?.code, 'ACTION_BLOCKED');
    assert.equal(blockedOverwrite.error?.details?.reasonCode, 'FULL_REWRITE_GUARD');
    assert.ok(blockedOverwrite.error?.hint?.includes('action: "edit"'));

    // 3. Targeted edit succeeds and updates file without rewriting everything
    const editRes = await runtime.executeTool('workspace_files', {
      action: 'edit',
      path: '/workspace/app.js',
      edits: [{ oldText: 'export const version = 1;', newText: 'export const version = 2;' }],
    });
    assert.equal(editRes.ok, true);
    assert.equal((editRes.data as { appliedEdits: number }).appliedEdits, 1);
    assert.ok(readFileSync(join(tmp, 'app.js'), 'utf8').includes('export const version = 2;'));

    // 4. forceOverwrite=true escape hatch works when explicitly requested
    const forced = await runtime.executeTool('workspace_files', {
      action: 'write',
      path: '/workspace/app.js',
      content: bigBody,
      forceOverwrite: true,
    });
    assert.equal(forced.ok, true);
    assert.equal((forced.data as { overwroteLargeFile?: boolean }).overwroteLargeFile, true);

    // 5. Fuzzy trailing-whitespace match and JSON syntax validation
    const fuzzy = applyTargetedFileEdits('function foo() {  \n  return 1;\n}\n', [
      { oldText: 'function foo() {\n  return 1;\n}', newText: 'function foo() {\n  return 2;\n}' },
    ]);
    assert.equal(fuzzy.ok, true);
    assert.equal(fuzzy.fuzzyMatches, 1);
    assert.ok(fuzzy.content?.includes('return 2;'));

    writeFileSync(join(tmp, 'cfg.json'), '{"a": 1}\n', 'utf8');
    const badJsonEdit = await runtime.executeTool('workspace_files', {
      action: 'edit',
      path: '/workspace/cfg.json',
      oldText: '"a": 1',
      newText: '"a": ',
    });
    assert.equal(badJsonEdit.ok, false);
    assert.ok(badJsonEdit.error?.message.includes('Invalid JSON'));
    assert.equal(readFileSync(join(tmp, 'cfg.json'), 'utf8'), '{"a": 1}\n');
    assert.ok(validateEditedFileSyntax('test.json', '{bad}') !== null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ui_act supports direct query click, batch wait/window/stopOnWindowChange, autoObserve on new dialog, and app_launch layout', async () => {
  const arbiter = new InputArbiter();
  const windowActionCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const atspiActCalls: Array<{ path: number[]; action: string }> = [];

  const mainWin = {
    key: 'c1s1',
    conn: 1,
    surface: 1,
    appId: 'gimp',
    title: 'GIMP',
    x: 100,
    y: 40,
    width: 900,
    height: 680,
    z: 1,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  };
  let dialogOpen = false;
  const dialogWin = {
    key: 'c1s2',
    conn: 1,
    surface: 2,
    appId: 'gimp',
    title: 'Export Image',
    x: 320,
    y: 160,
    width: 560,
    height: 420,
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
      return dialogOpen ? [mainWin, dialogWin] : [mainWin];
    },
    findWindow(q: { windowId?: string; app?: string }) {
      const list = dialogOpen ? [mainWin, dialogWin] : [mainWin];
      if (q.windowId) return list.find((w) => w.key === q.windowId);
      if (q.app) return list.find((w) => w.appId.includes(q.app!));
      return list[list.length - 1];
    },
    arrangeStrip() {},
    async waitForWindowChange() {
      return dialogOpen;
    },
    async waitForFrameSettle() {
      return true;
    },
    async windowAction(
      _q: { windowId?: string; app?: string },
      action: string,
      params: Record<string, unknown> = {},
    ) {
      windowActionCalls.push({ action, params });
      if (action === 'bounds' && params.layout === 'maximize') {
        mainWin.maximized = true;
        mainWin.x = 0;
        mainWin.y = 0;
        mainWin.width = 1280;
        mainWin.height = 800;
      }
      return mainWin;
    },
    async pointerAction() {
      dialogOpen = true;
    },
    async screenshotPng() {
      return { png: Buffer.from('fake-png'), width: 1280, height: 800 };
    },
  } as unknown as ShadowCompositor;

  const vm = makeBaseVm({
    async atspiObserve(params) {
      if (dialogOpen || params?.windowTitle === 'Export Image') {
        return {
          ok: true,
          appName: 'gimp',
          windowTitle: 'Export Image',
          windowBounds: { x: 0, y: 0, width: 560, height: 420 },
          nodes: [
            {
              path: [0, 1, 0],
              role: 'push button',
              name: 'Confirm Export',
              description: '',
              text: '',
              actions: ['click'],
              states: ['showing', 'visible', 'enabled'],
              bounds: { x: 420, y: 360, width: 100, height: 32 },
              screenBounds: null,
            },
          ],
        };
      }
      return {
        ok: true,
        appName: 'gimp',
        windowTitle: 'GIMP',
        windowBounds: { x: 0, y: 0, width: 900, height: 680 },
        nodes: [
          {
            path: [0, 0, 5],
            role: 'menu item',
            name: 'Export As',
            description: '',
            text: '',
            actions: ['click'],
            states: ['showing', 'visible', 'enabled'],
            bounds: { x: 40, y: 80, width: 120, height: 24 },
            screenBounds: null,
          },
        ],
      };
    },
    async atspiAct(params) {
      atspiActCalls.push({ path: params.path, action: params.action });
      dialogOpen = true;
      return { ok: true, method: 'atspi_do_action', actionName: 'click' };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow });

  // 1. app_launch with one-turn layout="maximize"
  const launched = await runtime.executeTool('app_launch', {
    app: 'gimp',
    layout: 'maximize',
  });
  assert.equal(launched.ok, true);
  assert.ok(
    windowActionCalls.some((c) => c.action === 'bounds' && c.params.layout === 'maximize'),
    'app_launch should apply requested layout in one turn',
  );

  // 2. Direct ui_act(query="Export As") locates ref, clicks via AT-SPI, and auto-observes new Export dialog
  const clicked = await runtime.executeTool('ui_act', {
    action: 'click',
    app: 'gimp',
    query: 'Export As',
  });
  assert.equal(clicked.ok, true);
  assert.equal(atspiActCalls.length, 1);
  const clickData = clicked.data as {
    matchedQuery?: string;
    windowDelta?: { opened?: Array<{ windowId: string }> };
    autoObserve?: { title?: string; nodes?: Array<{ name?: string }> };
  };
  assert.equal(clickData.matchedQuery, 'Export As');
  assert.equal(clickData.windowDelta?.opened?.[0]?.windowId, 'c1s2');
  assert.ok(
    clickData.autoObserve?.nodes?.some((n) => n.name === 'Confirm Export'),
    'Opening a dialog should auto-attach semantic nodes of the new dialog',
  );

  // 3. Batch supports mixed wait + window steps and stopOnWindowChange
  dialogOpen = false;
  const batchRes = await runtime.executeTool('ui_act', {
    action: 'batch',
    app: 'gimp',
    stepDelayMs: 0,
    stopOnWindowChange: true,
    steps: [
      { action: 'wait', ms: 10 },
      { action: 'click', channel: 'compositor', x: 200, y: 200 },
      { action: 'press', key: 'Enter' }, // Should be skipped because click opened dialogWin
    ],
  });
  assert.equal(batchRes.ok, true);
  const batchData = batchRes.data as {
    completedSteps: number;
    totalSteps: number;
    stoppedEarly?: boolean;
    stoppedReason?: string;
  };
  assert.equal(batchData.completedSteps, 2);
  assert.equal(batchData.totalSteps, 3);
  assert.equal(batchData.stoppedEarly, true);
  assert.equal(batchData.stoppedReason, 'window_opened');
});

test('encodeJPEG and cropRgbaImage produce compact valid JPEGs and exact region crops', () => {
  const width = 320;
  const height = 200;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = (x * 3) & 255;
      data[i + 1] = (y * 2) & 255;
      data[i + 2] = 160;
      data[i + 3] = 255;
    }
  }
  const jpeg = encodeJPEG({ width, height, data }, 82);
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8); // SOI
  assert.equal(jpeg[jpeg.length - 2], 0xff);
  assert.equal(jpeg[jpeg.length - 1], 0xd9); // EOI
  assert.ok(jpeg.length < width * height, `JPEG (${jpeg.length}B) should be dramatically smaller than raw RGBA`);

  const cropped = cropRgbaImage({ width, height, data }, { x: 50, y: 40, width: 100, height: 80 });
  assert.deepEqual(cropped.applied, { x: 50, y: 40, width: 100, height: 80 });
  assert.equal(cropped.image.width, 100);
  assert.equal(cropped.image.height, 80);
  assert.equal(cropped.image.data.length, 100 * 80 * 4);
  // First pixel of crop must match pixel (50, 40) of source
  const srcIdx = (40 * width + 50) * 4;
  assert.equal(cropped.image.data[0], data[srcIdx]);
  assert.equal(cropped.image.data[1], data[srcIdx + 1]);
  assert.equal(cropped.image.data[2], data[srcIdx + 2]);
});

test('Hub /mcp injects HI0_BEHAVIOR_CHARTER and exposes /api/mcp/scorecard telemetry', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-scorecard-hub-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
    demoMode: true,
    vm: makeBaseVm(),
  });
  try {
    const initRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'claude-code', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);
    const initJson = (await initRes.json()) as { result: { instructions: string } };
    assert.ok(
      initJson.result.instructions.includes('Hi0 Efficiency Model'),
      'initialize.instructions should include HI0_BEHAVIOR_CHARTER',
    );
    assert.ok(HI0_BEHAVIOR_CHARTER.includes('workspace_files(action="edit")'));

    // Execute a tool call via /mcp
    const callRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'app_list', arguments: {} },
      }),
    });
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text?: string }> };
    };
    const parsedToolRes = JSON.parse(callJson.result.content[0].text ?? '{}') as {
      ok: boolean;
      data?: { bootManifest?: { viewport?: string } };
    };
    assert.equal(parsedToolRes.ok, true);
    assert.equal(parsedToolRes.data?.bootManifest?.viewport, '1280x800');

    // Fetch scorecard via HTTP API
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const scRes = await fetch(`${hub.url}/api/mcp/scorecard?session=${encodeURIComponent(sessionId!)}`, {
      headers: authHeaders,
    });
    assert.equal(scRes.status, 200);
    const scJson = (await scRes.json()) as {
      ok: boolean;
      scorecard: { steps: number; sessionKey: string; channelMix: { meta: number } };
    };
    assert.equal(scJson.ok, true);
    assert.equal(scJson.scorecard.sessionKey, sessionId);
    assert.equal(scJson.scorecard.steps, 1);
    assert.equal(scJson.scorecard.channelMix.meta, 1);

    // Reset scorecard cleanly
    const delRes = await fetch(`${hub.url}/api/mcp/scorecard?session=${encodeURIComponent(sessionId!)}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${hub.url}/api/mcp/scorecard?session=${encodeURIComponent(sessionId!)}`, {
      headers: authHeaders,
    });
    assert.equal(afterDel.status, 404);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
