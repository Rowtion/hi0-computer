import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  type HostBrowserLike,
  type HostBrowserRuntimeBridge,
} from '../src/host-browser-routes.js';
import { InputArbiter } from '../src/index.js';
import {
  createMcpRuntime,
  isAllowedNavigationUrl,
  validateWaitSelector,
  type McpVmController,
} from '../src/mcp-runtime.js';
import {
  buildObserveHelperKey,
  CDP_NAVIGATE_SETTLE_EXPRESSION,
  CDP_NAVIGATE_SETTLE_HELPER_KEY,
  CDP_POST_ACTION_SETTLE_EXPRESSION,
  CDP_POST_ACTION_SETTLE_HELPER_KEY,
  CDP_WAIT_CONDITION_EXPRESSION,
  CDP_WAIT_CONDITION_HELPER_KEY,
  OBSERVE_EXPRESSION,
  OBSERVE_HELPER_KEY,
  SCROLL_REF_INTO_VIEW_EXPRESSION,
  SCROLL_REF_INTO_VIEW_HELPER_KEY,
  SENSITIVE_RECTS_PROBE_EXPRESSION,
  SENSITIVE_RECTS_PROBE_HELPER_KEY,
} from '../src/runtime/cdp-dom-engine.js';
import { createGuiSnapshotStore } from '../src/runtime/gui-snapshot-store.js';
import {
  buildCdpHelperKey,
  buildDetectDomSecretFieldExpr,
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
  DETECT_DOM_SECRET_FIELD_EXPRESSION,
  DETECT_DOM_SECRET_FIELD_HELPER_KEY,
} from '../src/ui-commitment-guard.js';
import { AppleContainerVmDriver, type CdpBatchCommand } from '../src/vm-driver.js';

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  const baseStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  return {
    status: async () => baseStatus,
    ensureRunning: async () => baseStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 100 }),
    reset: async () => baseStatus,
    ...overrides,
  };
}

test('isAllowedNavigationUrl enforces strict scheme, host, userinfo, and /workspace file bounds', () => {
  assert.equal(isAllowedNavigationUrl('https://example.com/path?q=1'), true);
  assert.equal(isAllowedNavigationUrl('http://127.0.0.1:3000/app'), true);
  assert.equal(isAllowedNavigationUrl('about:blank'), true);
  assert.equal(isAllowedNavigationUrl('ABOUT:BLANK'), true);
  assert.equal(isAllowedNavigationUrl('file:///workspace/out/report.html'), true);
  assert.equal(isAllowedNavigationUrl('file://localhost/workspace/index.html'), true);

  // Blocked dangerous schemes, userinfo spoofing, traversal, and control chars
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'about:srcdoc',
    'about:config',
    'https://github.com@evil.example/login',
    'http://user:pass@example.com/',
    'https://',
    'https://example.com/\r\nInjected: 1',
    'file:///etc/passwd',
    'file:///workspace/../etc/passwd',
    'file://evil.example/workspace/report.html',
    'file:///workspace/a%00b.html',
  ]) {
    assert.equal(isAllowedNavigationUrl(bad), false, `Expected rejected URL: ${JSON.stringify(bad)}`);
  }
});

test('evalPage executes inside cached CDP Isolated JS World, evicts on navigate/epoch, and self-heals stale context', async () => {
  const arbiter = new InputArbiter();
  let createWorldCalls = 0;
  let nextContextId = 100;
  let failStaleOnce = false;
  const evalContexts: Array<number | undefined> = [];

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-1', type: 'page', title: 'App', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-1',
          result: { frameTree: { frame: { id: 'frame-main' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        createWorldCalls += 1;
        assert.equal(params?.frameId, 'frame-main');
        assert.equal(params?.worldName, 'hi0_isolated');
        nextContextId += 1;
        return {
          ok: true,
          targetId: targetId ?? 'tab-1',
          result: { executionContextId: nextContextId } as T,
        };
      }
      if (method === 'Page.navigate') {
        return { ok: true, targetId: targetId ?? 'tab-1', result: {} as T };
      }
      if (method === 'Runtime.evaluate') {
        const ctxId = typeof params?.contextId === 'number' ? params.contextId : undefined;
        evalContexts.push(ctxId);
        if (failStaleOnce) {
          failStaleOnce = false;
          return {
            ok: false,
            targetId: targetId ?? 'tab-1',
            error: 'Cannot find context with specified id',
          };
        }
        const expr = String(params?.expression ?? '');
        if (expr.includes('window.__hi0Refs') || expr.includes(OBSERVE_HELPER_KEY)) {
          return {
            ok: true,
            targetId: targetId ?? 'tab-1',
            result: {
              result: {
                value: {
                  url: 'https://example.com',
                  title: 'App',
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Submit',
                      text: 'Submit',
                      inViewport: true,
                      x: 120,
                      y: 80,
                      width: 90,
                      height: 36,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: targetId ?? 'tab-1',
          result: {
            result: {
              value: {
                url: 'https://example.com/next',
                title: 'Next',
                width: 1280,
                height: 800,
                matched: true,
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-1', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. Two consecutive evaluations reuse the same cached isolated contextId (101)
  const o1 = await runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  const o2 = await runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(o1.ok, true);
  assert.equal(o2.ok, true);
  assert.equal(createWorldCalls, 1);
  assert.deepEqual(evalContexts, [101, 101]);

  // 2. Navigation invalidates cached isolated world so settle evaluation creates a new world (102)
  const nav = await runtime.executeTool('app_window', {
    action: 'navigate',
    targetId: 'tab-1',
    url: 'https://example.com/next',
  });
  assert.equal(nav.ok, true);
  assert.equal(createWorldCalls, 2);
  assert.equal(evalContexts[evalContexts.length - 1], 102);

  // 3. Stale execution context triggers single automatic recovery to fresh isolated world (103)
  failStaleOnce = true;
  const waitRes = await runtime.executeTool('ui_wait', {
    targetId: 'tab-1',
    text: 'Ready',
    timeoutMs: 500,
  });
  assert.equal(waitRes.ok, true);
  assert.equal(createWorldCalls, 3);
  assert.deepEqual(evalContexts.slice(-2), [102, 103]);

  // 4. Epoch increment (human takeover -> handback) forces fresh isolated world (104)
  arbiter.takeover('human-1');
  arbiter.handback('human-1');
  const o3 = await runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(o3.ok, true);
  assert.equal(createWorldCalls, 4);
  assert.equal(evalContexts[evalContexts.length - 1], 104);
});

test('dispatchCdpClick, dispatchCdpKey, and fast CDP strokes pipeline via single cdpBatch RTT', async () => {
  const arbiter = new InputArbiter();
  const batchCalls: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string; cdpPort?: number }> = [];
  const singleMouseOrKeyCalls: string[] = [];

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-fast', type: 'page', title: 'Canvas', url: 'https://excalidraw.com', attached: true },
    ],
    cdpCommand: async <T>(method: string) => {
      if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent') {
        singleMouseOrKeyCalls.push(method);
      }
      return { ok: true, targetId: 'tab-fast', result: {} as T };
    },
    cdpBatch: async (commands, targetId, cdpPort) => {
      batchCalls.push({ commands, targetId, cdpPort });
      return {
        ok: true,
        targetId: targetId ?? 'tab-fast',
        results: commands.map(() => ({})),
      };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. Click pipelines 3 mouse events in 1 batch call
  const clickRes = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'tab-fast',
    x: 240,
    y: 180,
  });
  assert.equal(clickRes.ok, true);
  assert.equal(batchCalls.length, 1);
  assert.deepEqual(
    batchCalls[0].commands.map((c) => c.params?.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased'],
  );

  // 2. Key press pipelines keyDown + keyUp in 1 batch call
  const keyRes = await runtime.executeTool('ui_pointer', {
    action: 'key',
    channel: 'cdp',
    targetId: 'tab-fast',
    key: 'Enter',
  });
  assert.equal(keyRes.ok, true);
  assert.equal(batchCalls.length, 2);
  assert.deepEqual(
    batchCalls[1].commands.map((c) => c.params?.type),
    ['keyDown', 'keyUp'],
  );

  // 3. Fast stroke (stepDelayMs=0) pipelines entire stroke in batches (<= 32 commands each)
  const strokeRes = await runtime.executeTool('ui_pointer', {
    action: 'stroke',
    channel: 'cdp',
    targetId: 'tab-fast',
    stepDelayMs: 0,
    points: [
      { x: 100, y: 100 },
      { x: 200, y: 100 },
      { x: 200, y: 200 },
    ],
  });
  assert.equal(strokeRes.ok, true);
  assert.ok(batchCalls.length >= 3);
  assert.ok(batchCalls.every((b) => b.commands.length <= 32));
  assert.equal(singleMouseOrKeyCalls.length, 0);
});

test('ui_wait uses event-driven MutationObserver expression and bounded snapshot cache evicts oldest scopes', async () => {
  const arbiter = new InputArbiter();
  const waitExprs: string[] = [];

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 't0', type: 'page', title: 'Page', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('MutationObserver')) {
          waitExprs.push(expr);
          return {
            ok: true,
            targetId: targetId ?? 't0',
            result: { result: { value: { matched: true, url: 'https://example.com/done', title: 'Done' } } } as T,
          };
        }
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: targetId ?? 't0',
            result: {
              result: {
                value: { x: 50, y: 50, inViewport: true, hitMatches: true, viewport: { width: 1280, height: 800 } },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: targetId ?? 't0',
          result: {
            result: {
              value: {
                url: 'https://example.com',
                title: 'Page',
                viewport: { width: 1280, height: 800 },
                nodes: [
                  {
                    tag: 'button',
                    role: 'button',
                    name: 'Go',
                    text: 'Go',
                    inViewport: true,
                    x: 50,
                    y: 50,
                    width: 60,
                    height: 30,
                  },
                ],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 't0', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // Event-driven wait uses MutationObserver and returns immediately
  const started = Date.now();
  const waitRes = await runtime.executeTool('ui_wait', {
    targetId: 't0',
    text: 'Loaded',
    timeoutMs: 1000,
  });
  assert.equal(waitRes.ok, true);
  assert.ok(Date.now() - started < 150);
  assert.equal(waitExprs.length, 1);

  // Observing 72 distinct target scopes evicts earliest snapshots past MAX_SNAPSHOTS (64)
  const firstObs = await runtime.executeTool('ui_observe', { targetId: 'scope-0' });
  assert.equal(firstObs.ok, true);
  const firstRef = (firstObs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;

  let lastRef = firstRef;
  for (let i = 1; i <= 70; i += 1) {
    const obs = await runtime.executeTool('ui_observe', { targetId: `scope-${i}` });
    assert.equal(obs.ok, true);
    lastRef = (obs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;
  }

  const evictedClick = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: firstRef,
    returnDelta: false,
  });
  assert.equal(evictedClick.ok, false);
  assert.equal(evictedClick.error?.code, 'STALE_REF');

  const freshClick = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: lastRef,
    returnDelta: false,
  });
  assert.equal(freshClick.ok, true);
});

test('AppleContainerVmDriver.cdpBatch forwards commands, targetId, and optional cdpPort to /cdp/batch', async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      seen.push({ url: req.url ?? '/', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, targetId: 'T9', sessionId: 'S1', results: [{}, {}] }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const driver = new AppleContainerVmDriver({ launcherPort: port });
    const out = await driver.cdpBatch(
      [
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'Enter' } },
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'Enter' } },
      ],
      'T9',
      9230,
    );
    assert.equal(out.ok, true);
    assert.equal(out.results?.length, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/cdp/batch');
    assert.equal(seen[0].body.targetId, 'T9');
    assert.equal(seen[0].body.cdpPort, 9230);
    assert.equal((seen[0].body.commands as unknown[]).length, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('validateWaitSelector blocks value-attribute password-oracle selectors and allows safe selectors', () => {
  const blocked = [
    '[value]',
    'input[value^="a"]',
    'input[type="password"][value*="sec" i]',
    'input[VALUE="123"]',
    '[\\76 alue^="a"]',
    '[v\\61 lue="secret"]',
    '[\\value]',
    '[\\v\\61 l\\75 e]',
    '[*|value^="x"]',
    '[|value="y"]',
    'input[/*comment*/value^="z"]',
    'input[*/*x*/|value^="a"]',
    'input[/*a*/v/*b*/alue="x"]',
    'input[value/*x*/|="s"]',
    'input[a="/*"][*/*x*/|value^="s"]',
    'input[a="\\\\"][value^="s"]',
    'input[/*unterminated',
    'div\x00span',
    'a'.repeat(600),
  ];
  for (const sel of blocked) {
    const res = validateWaitSelector(sel);
    assert.equal(res.ok, false, `Expected selector to be blocked: ${sel}`);
  }

  const allowed = [
    '',
    '[role="dialog"] button',
    'input[name="email"]',
    '[data-value="ok"]',
    '[aria-label="[value]"]',
    '[title="show [value]"]',
    'input[data-x="/*"]',
    'input[data-x="/*value*/"]',
    '.btn-primary > span',
  ];
  for (const sel of allowed) {
    const res = validateWaitSelector(sel);
    assert.equal(res.ok, true, `Expected selector to be allowed: ${sel}`);
  }
});

test('ui_wait blocks value-attribute selector before CDP target resolution and fast-fails on invalid CSS syntax', async () => {
  const arbiter = new InputArbiter();
  let cdpCalls = 0;
  let targetCalls = 0;
  const vm = makeBaseVm({
    cdpTargets: async () => {
      targetCalls += 1;
      return [{ targetId: 't0', type: 'page', title: 'Login', url: 'https://example.com', attached: true }];
    },
    cdpCommand: async <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      cdpCalls += 1;
      if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('invalidSelector')) {
        return {
          ok: true,
          targetId: targetId ?? 't0',
          result: {
            result: {
              value: {
                matched: false,
                invalidSelector: true,
                error: "Failed to execute 'querySelector' on 'Document'",
                url: 'https://example.com',
                title: 'Login',
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 't0', result: {} as T };
    },
  });
  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. Password-oracle selector (including comment-split bypass) rejected before cdpTargets OR cdpCommand
  const blockedRes = await runtime.executeTool('ui_wait', {
    selector: 'input[*/*x*/|value^="a"]',
    timeoutMs: 2000,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.error?.code, 'ACTION_BLOCKED');
  assert.equal(targetCalls, 0);
  assert.equal(cdpCalls, 0);

  // 2. Malformed CSS selector fails immediately without waiting for timeout
  const started = Date.now();
  const syntaxRes = await runtime.executeTool('ui_wait', {
    targetId: 't0',
    selector: 'div[[[',
    timeoutMs: 3000,
  });
  assert.equal(syntaxRes.ok, false);
  assert.equal(syntaxRes.error?.code, 'ACTION_BLOCKED');
  assert.ok(Date.now() - started < 500);
});

test('ui_act refuses mutated AT-SPI and CDP refs with STALE_REF and surfaces AT-SPI modal/offscreen metadata', async () => {
  const arbiter = new InputArbiter();
  const seenAtspiActParams: Array<Record<string, unknown>> = [];
  let cdpMouseCalls = 0;

  const vm = makeBaseVm({
    atspiObserve: async () => ({
      ok: true,
      appName: 'soffice.bin',
      windowTitle: 'Confirm Save',
      windowBounds: { x: 0, y: 0, width: 400, height: 240 },
      modalBlocking: true,
      modalTitle: 'Confirm Save',
      offscreenSkipped: 14,
      nodes: [
        {
          path: [0, 1, 0],
          role: 'push button',
          name: 'Cancel',
          description: '',
          text: '',
          actions: ['click'],
          states: ['showing', 'visible', 'enabled'],
          bounds: { x: 40, y: 160, width: 80, height: 32 },
          screenBounds: null,
        },
      ],
    }),
    atspiAct: async (params) => {
      seenAtspiActParams.push(params as unknown as Record<string, unknown>);
      return {
        ok: false,
        stale: true,
        errorCode: 'ELEMENT_MISMATCH',
        error: "AT-SPI node name changed (expected 'Cancel', got 'Delete All'); re-observe required.",
        expectedName: 'Cancel',
        actualName: 'Delete All',
      };
    },
    cdpCommand: async <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Input.dispatchMouseEvent') {
        cdpMouseCalls += 1;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: targetId ?? 't0',
            result: {
              result: {
                value: {
                  mismatch: true,
                  expectedRole: 'button',
                  actualRole: 'button',
                  expectedName: 'Cancel',
                  actualName: 'Delete',
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: targetId ?? 't0',
          result: {
            result: {
              value: {
                url: 'https://example.com',
                title: 'Dialog',
                viewport: { width: 1280, height: 800 },
                nodes: [
                  {
                    nodeId: 'n1',
                    tag: 'button',
                    role: 'button',
                    name: 'Cancel',
                    text: 'Cancel',
                    inViewport: true,
                    x: 100,
                    y: 100,
                    width: 80,
                    height: 32,
                  },
                ],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 't0', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. AT-SPI observe surfaces modalBlocking + modalTitle + offscreenSkipped in compact header
  const atspiObs = await runtime.executeTool('ui_observe', {
    channel: 'atspi',
    app: 'libreoffice',
    format: 'compact',
  });
  assert.equal(atspiObs.ok, true);
  const obsData = atspiObs.data as {
    modalBlocking?: boolean;
    modalTitle?: string;
    offscreenSkipped?: number;
    snapshotText?: string;
  };
  assert.equal(obsData.modalBlocking, true);
  assert.equal(obsData.modalTitle, 'Confirm Save');
  assert.equal(obsData.offscreenSkipped, 14);
  assert.match(obsData.snapshotText ?? '', /modalBlocking=true\("Confirm Save"\)/);
  assert.match(obsData.snapshotText ?? '', /offscreenSkipped=14/);

  const refMatch = (obsData.snapshotText ?? '').match(/@e\d+:s\d+:n\d+/);
  assert.ok(refMatch);
  const atspiActRes = await runtime.executeTool('ui_act', {
    action: 'click',
    ref: refMatch[0],
  });
  assert.equal(atspiActRes.ok, false);
  assert.equal(atspiActRes.error?.code, 'STALE_REF');
  assert.equal(seenAtspiActParams[0]?.expectedRole, 'push button');
  assert.equal(seenAtspiActParams[0]?.expectedName, 'Cancel');

  // 2. CDP ui_act refuses mutated button label with STALE_REF on BOTH click and dblclick with 0 mouse clicks
  const cdpObs = await runtime.executeTool('ui_observe', { targetId: 't0' });
  assert.equal(cdpObs.ok, true);
  const cdpRef = (cdpObs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;
  for (const actName of ['click', 'dblclick'] as const) {
    const cdpActRes = await runtime.executeTool('ui_act', {
      action: actName,
      ref: cdpRef,
      returnDelta: false,
    });
    assert.equal(cdpActRes.ok, false, `Expected STALE_REF for CDP ${actName}`);
    assert.equal(cdpActRes.error?.code, 'STALE_REF');
  }
  assert.equal(cdpMouseCalls, 0);

  // 3. AT-SPI stale=true WITHOUT ELEMENT_MISMATCH (e.g. expired/vanished path) MUST fail closed
  //    with STALE_REF and NEVER fall through to blind compositor clicks
  let compositorClicks = 0;
  const fakeShadow = {
    ensureConnected: async () => true,
    windows: () => [],
    findWindow: () => undefined,
    pointerAction: async () => {
      compositorClicks += 1;
      return { ok: true };
    },
  } as unknown as Parameters<typeof createMcpRuntime>[0]['shadow'];

  const expiredVm = makeBaseVm({
    atspiObserve: async () => ({
      ok: true,
      appName: 'nautilus',
      windowTitle: 'Files',
      windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      nodes: [
        {
          path: [0, 1, 2],
          role: 'push button',
          name: 'Delete',
          description: '',
          text: '',
          actions: ['click'],
          states: ['showing', 'visible', 'enabled'],
          bounds: { x: 40, y: 80, width: 80, height: 32 },
          screenBounds: null,
        },
      ],
    }),
    atspiAct: async () => ({
      ok: false,
      stale: true,
      error: 'AT-SPI node path expired',
    }),
  });
  const expiredRuntime = createMcpRuntime({ arbiter: new InputArbiter(), vm: expiredVm, shadow: fakeShadow });
  const expObs = await expiredRuntime.executeTool('ui_observe', { channel: 'atspi', app: 'nautilus' });
  assert.equal(expObs.ok, true);
  const expRef = (expObs.data as { nodes: Array<{ ref: string }> }).nodes[0].ref;
  const expClick = await expiredRuntime.executeTool('ui_act', { action: 'click', ref: expRef });
  assert.equal(expClick.ok, false);
  assert.equal(expClick.error?.code, 'STALE_REF');
  assert.equal(compositorClicks, 0);
});

test('SCROLL_REF_INTO_VIEW_EXPRESSION shares identical accessible name resolution with OBSERVE_EXPRESSION', async () => {
  // Both expressions embed the shared DOM identity helpers (placeholder + clean name->id fallback)
  assert.ok(OBSERVE_EXPRESSION.includes('const resolveAccessibleName ='));
  assert.ok(SCROLL_REF_INTO_VIEW_EXPRESSION.includes('const resolveAccessibleName ='));

  // Execute SCROLL_REF_INTO_VIEW_EXPRESSION in-process with a minimal DOM stub verifying
  // that a button with only a placeholder/id fallback does NOT trigger a false mismatch
  const fakeButton = {
    isConnected: true,
    tagName: 'BUTTON',
    id: 'btn-save',
    innerText: '',
    textContent: '',
    getAttribute: (attr: string) => (attr === 'name' ? '   ' : attr === 'placeholder' ? 'Save Draft' : null),
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 100, height: 32, right: 120, bottom: 52 }),
    contains: () => false,
  };
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    __hi0Refs: { s1: { n1: fakeButton } },
    getComputedStyle: () => ({ opacity: '1', pointerEvents: 'auto' }),
    scrollBy: () => {},
  };
  const fakeDocument = {
    getElementById: () => null,
    querySelector: () => null,
    elementFromPoint: () => fakeButton,
  };
  const runScroll = new Function(
    'window',
    'document',
    'requestAnimationFrame',
    'CSS',
    `return (${SCROLL_REF_INTO_VIEW_EXPRESSION});`,
  )(
    fakeWindow,
    fakeDocument,
    (cb: () => void) => cb(),
    { escape: (s: string) => s },
  ) as (snapId: string, nodeId: string, expectedRole: string, expectedName: string) => Promise<Record<string, unknown>>;

  const okRes = await runScroll('s1', 'n1', 'button', 'Save Draft');
  assert.equal(okRes.mismatch, undefined);
  assert.equal(okRes.inViewport, true);

  const badRes = await runScroll('s1', 'n1', 'button', 'Delete Forever');
  assert.equal(badRes.mismatch, true);
  assert.equal(badRes.actualName, 'Save Draft');
});

test('resolveUseHostBrowserForCdp short-circuits tracked host targets and falls back for untracked, VM, and destroyed targets', async () => {
  const arbiter = new InputArbiter();
  const trackedHostTargets = new Set<string>(['host-tracked-1']);
  let liveHostTargets: Array<{ targetId: string; type: string; title: string; url: string; attached: boolean }> = [
    { targetId: 'host-tracked-1', type: 'page', title: 'Tracked', url: 'https://example.com', attached: true },
    { targetId: 'host-new-popup', type: 'page', title: 'Popup', url: 'https://example.com/popup', attached: false },
  ];
  const vmTargetsList = [
    { targetId: 'vm-target-1', type: 'page', title: 'VM App', url: 'http://127.0.0.1:8080', attached: true },
  ];

  let hostCdpTargetsCalls = 0;
  let vmCdpTargetsCalls = 0;
  const hostCommandTargets: string[] = [];
  const hostBatchTargets: string[] = [];
  const vmCommandTargets: string[] = [];
  const vmBatchTargets: string[] = [];

  const hostBrowser: HostBrowserRuntimeBridge = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => true,
    hasTrackedTarget: (targetId: string) => trackedHostTargets.has(targetId),
    cdpTargets: async () => {
      hostCdpTargetsCalls += 1;
      return liveHostTargets;
    },
    cdpCommand: async <T = unknown>(_method: string, _params?: Record<string, unknown>, targetId?: string) => {
      hostCommandTargets.push(targetId ?? '');
      return { ok: true, targetId: targetId ?? 'host-tracked-1', result: {} as T };
    },
    cdpBatch: async (commands, targetId) => {
      hostBatchTargets.push(targetId ?? '');
      return {
        ok: true,
        targetId: targetId ?? 'host-tracked-1',
        results: commands.map(() => ({})),
      };
    },
  };

  const vm = makeBaseVm({
    cdpTargets: async () => {
      vmCdpTargetsCalls += 1;
      return vmTargetsList;
    },
    cdpCommand: async <T = unknown>(_method: string, _params?: Record<string, unknown>, targetId?: string) => {
      vmCommandTargets.push(targetId ?? '');
      return { ok: true, targetId: targetId ?? 'vm-target-1', result: {} as T };
    },
    cdpBatch: async (commands, targetId) => {
      vmBatchTargets.push(targetId ?? '');
      return {
        ok: true,
        targetId: targetId ?? 'vm-target-1',
        results: commands.map(() => ({})),
      };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm, hostBrowser });

  // 1. Tracked host target skips hostBrowser.cdpTargets() and vm.cdpTargets()
  const trackedClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'host-tracked-1',
    x: 120,
    y: 80,
  });
  assert.equal(trackedClick.ok, true);
  assert.equal(hostCdpTargetsCalls, 0);
  assert.equal(vmCdpTargetsCalls, 0);
  assert.deepEqual(hostBatchTargets, ['host-tracked-1']);
  assert.deepEqual(vmBatchTargets, []);

  // 2. Untracked newly created host target misses hasTrackedTarget and falls back to hostBrowser.cdpTargets()
  hostCdpTargetsCalls = 0;
  vmCdpTargetsCalls = 0;
  const popupClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'host-new-popup',
    x: 50,
    y: 50,
  });
  assert.equal(popupClick.ok, true);
  assert.ok(hostCdpTargetsCalls >= 1);
  assert.equal(vmCdpTargetsCalls, 0);
  assert.deepEqual(hostBatchTargets, ['host-tracked-1', 'host-new-popup']);

  // 3. VM target misses hasTrackedTarget, falls back to hostBrowser.cdpTargets() then vm.cdpTargets(), and routes to VM
  hostCdpTargetsCalls = 0;
  vmCdpTargetsCalls = 0;
  const vmClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'vm-target-1',
    x: 90,
    y: 90,
  });
  assert.equal(vmClick.ok, true);
  assert.ok(hostCdpTargetsCalls >= 1);
  assert.ok(vmCdpTargetsCalls >= 1);
  assert.deepEqual(vmBatchTargets, ['vm-target-1']);

  // 4. Destroyed host target misses the tracked cache and triggers live fallback
  hostCdpTargetsCalls = 0;
  vmCdpTargetsCalls = 0;
  trackedHostTargets.delete('host-tracked-1');
  liveHostTargets = liveHostTargets.filter((t) => t.targetId !== 'host-tracked-1');
  const destroyedClick = await runtime.executeTool('ui_pointer', {
    action: 'click',
    channel: 'cdp',
    targetId: 'host-tracked-1',
    x: 120,
    y: 80,
  });
  assert.equal(destroyedClick.ok, true);
  assert.ok(hostCdpTargetsCalls >= 1);
  assert.ok(vmCdpTargetsCalls >= 1);
  assert.equal(vmCommandTargets.length, 0);
  assert.equal(hostCommandTargets.length, 0);
});

test('HostBrowserManager.hasTrackedTarget and runtimeBridge enforce running, closing, offscreen, and destroy lifecycle', () => {
  const manager = new HostBrowserManager({
    profileDir: '/tmp/hi0-has-tracked-test',
    downloadsDir: '/tmp/hi0-has-tracked-downloads',
  });
  const internal = manager as unknown as {
    isRunning: () => boolean;
    tabs: Map<string, { targetId: string; title: string; url: string; canGoBack: boolean; canGoForward: boolean }>;
    targetToSession: Map<string, string>;
    closingTargets: Set<string>;
    offscreenProbeTargets: Set<string>;
    handleCdpEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  };

  let running = false;
  internal.isRunning = () => running;

  // Idle manager always returns false
  internal.tabs.set('tab-1', {
    targetId: 'tab-1',
    title: 'Example',
    url: 'https://example.com',
    canGoBack: false,
    canGoForward: false,
  });
  assert.equal(manager.hasTrackedTarget('tab-1'), false);
  assert.equal(manager.hasTrackedTarget(''), false);

  // Running manager recognizes tracked tab and attached session target
  running = true;
  assert.equal(manager.hasTrackedTarget('tab-1'), true);
  assert.equal(manager.hasTrackedTarget(''), false);
  assert.equal(manager.hasTrackedTarget('unknown-tab'), false);

  internal.targetToSession.set('session-only-tab', 'sid-1');
  assert.equal(manager.hasTrackedTarget('session-only-tab'), true);

  // Closing and offscreen probe targets are excluded even if present in maps
  internal.closingTargets.add('tab-1');
  assert.equal(manager.hasTrackedTarget('tab-1'), false);
  internal.closingTargets.delete('tab-1');
  assert.equal(manager.hasTrackedTarget('tab-1'), true);

  internal.offscreenProbeTargets.add('session-only-tab');
  assert.equal(manager.hasTrackedTarget('session-only-tab'), false);
  internal.offscreenProbeTargets.delete('session-only-tab');

  // Target.targetDestroyed removes target from tracked maps
  internal.handleCdpEvent('Target.targetDestroyed', { targetId: 'tab-1' });
  assert.equal(manager.hasTrackedTarget('tab-1'), false);

  // runtimeBridge forwards hasTrackedTarget when enabled & running, and returns false when disabled/stopped
  const baseControllerDeps = {
    hostBrowser: manager as unknown as HostBrowserLike,
    canForwardInput: () => true,
    shadowClientId: 'shadow-test',
    isValidShadowAuthToken: () => true,
    readJsonBody: async () => ({}),
    sendJson: () => {},
  };
  const controller = createHostBrowserRouteController(baseControllerDeps);
  const bridge = controller.getRuntimeBridge();
  assert.equal(bridge.hasTrackedTarget?.('session-only-tab'), true);
  assert.equal(bridge.hasTrackedTarget?.('tab-1'), false);

  running = false;
  assert.equal(bridge.hasTrackedTarget?.('session-only-tab'), false);

  const disabledController = createHostBrowserRouteController({
    ...baseControllerDeps,
    disabled: true,
  });
  running = true;
  assert.equal(disabledController.getRuntimeBridge().hasTrackedTarget?.('session-only-tab'), false);
});

test('OBSERVE_EXPRESSION gates collectRedactedBodyText and textSample on includeTextSample while preserving empty-page fallback', () => {
  const createObserveHarness = (opts: { interactiveNodes: boolean; bodyText: string }) => {
    let bodyWalkCalls = 0;

    const fakeButton = {
      tagName: 'BUTTON',
      id: 'btn-ok',
      innerText: 'Continue',
      textContent: 'Continue',
      getAttribute: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 20, top: 20, width: 100, height: 32, right: 120, bottom: 52 }),
      children: [],
    };

    const fakeBody: Record<string, unknown> = {
      nodeType: 1,
      tagName: 'BODY',
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }),
    };
    const fakeTextNode = {
      nodeType: 3,
      nodeValue: opts.bodyText,
      nextSibling: null,
      parentNode: fakeBody,
    };
    Object.defineProperty(fakeBody, 'firstChild', {
      get() {
        bodyWalkCalls += 1;
        return fakeTextNode;
      },
    });

    const fakeWindow = {
      innerWidth: 1280,
      innerHeight: 800,
      __hi0Refs: {} as Record<string, Record<string, unknown>>,
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    };

    const fakeDocument = {
      title: 'Test Page',
      body: fakeBody,
      documentElement: fakeBody,
      querySelectorAll: (sel: string) => {
        if (sel === '*') return [];
        return opts.interactiveNodes ? [fakeButton] : [];
      },
      querySelector: () => null,
      getElementById: () => null,
    };

    const runObserve = new Function(
      'window',
      'document',
      'location',
      'Node',
      'NodeFilter',
      'CSS',
      `return (${OBSERVE_EXPRESSION});`,
    )(
      fakeWindow,
      fakeDocument,
      { href: 'https://example.com/test', pathname: '/test' },
      { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      { SHOW_TEXT: 4, SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
      { escape: (s: string) => s },
    ) as (
      snapId: string,
      maxNodes: number,
      rawQuery: string,
      includeTextSample?: boolean,
    ) => {
      url: string;
      title: string;
      textSample?: string;
      nodes: Array<{ role: string; name: string; text: string }>;
    };

    return { runObserve, getBodyWalkCalls: () => bodyWalkCalls };
  };

  // 1. Default 3-argument call collects body text and returns textSample
  const defaultHarness = createObserveHarness({ interactiveNodes: true, bodyText: 'Visible page body content' });
  const defaultRes = defaultHarness.runObserve('s1', 60, '');
  assert.equal(defaultHarness.getBodyWalkCalls(), 1);
  assert.equal(defaultRes.textSample, 'Visible page body content');
  assert.equal(defaultRes.nodes.length, 1);

  // 2. Explicit includeTextSample = true collects body text and returns textSample
  const explicitTrueHarness = createObserveHarness({ interactiveNodes: true, bodyText: 'Explicit full sample' });
  const explicitTrueRes = explicitTrueHarness.runObserve('s2', 60, '', true);
  assert.equal(explicitTrueHarness.getBodyWalkCalls(), 1);
  assert.equal(explicitTrueRes.textSample, 'Explicit full sample');
  assert.equal(explicitTrueRes.nodes.length, 1);

  // 3. includeTextSample = false with interactive nodes skips body traversal and omits textSample
  const compactWithNodes = createObserveHarness({ interactiveNodes: true, bodyText: 'Should not be walked' });
  const compactWithNodesRes = compactWithNodes.runObserve('s3', 60, '', false);
  assert.equal(compactWithNodes.getBodyWalkCalls(), 0);
  assert.equal('textSample' in compactWithNodesRes, false);
  assert.equal(compactWithNodesRes.nodes.length, 1);
  assert.equal(compactWithNodesRes.nodes[0].name, 'Continue');

  // 4. includeTextSample = false with zero interactive nodes still builds fallback document node, but omits textSample
  const longBody = 'A'.repeat(600);
  const compactEmpty = createObserveHarness({ interactiveNodes: false, bodyText: longBody });
  const compactEmptyRes = compactEmpty.runObserve('s4', 60, '', false);
  assert.equal(compactEmpty.getBodyWalkCalls(), 1);
  assert.equal('textSample' in compactEmptyRes, false);
  assert.equal(compactEmptyRes.nodes.length, 1);
  assert.equal(compactEmptyRes.nodes[0].role, 'document');
  assert.equal(compactEmptyRes.nodes[0].text.length, 400);
  assert.equal(compactEmptyRes.nodes[0].text, 'A'.repeat(400));
});

test('OBSERVE_EXPRESSION collectRedactedBodyText iterative traversal preserves tag skipping, redaction, shadowRoot, iframe, cap, and deep nesting parity', () => {
  interface MockDomNode {
    nodeType: number;
    tagName?: string;
    nodeValue?: string;
    attrs?: Record<string, string>;
    firstChild: MockDomNode | null;
    nextSibling: MockDomNode | null;
    parentNode: MockDomNode | null;
    shadowRoot?: MockDomNode;
    contentDocument?: { body?: MockDomNode; documentElement?: MockDomNode };
    hasAttribute: (name: string) => boolean;
    getAttribute: (name: string) => string | null;
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number; right: number; bottom: number };
  }

  const makeEl = (
    tagName: string,
    opts: {
      attrs?: Record<string, string>;
      children?: MockDomNode[];
      shadowRoot?: MockDomNode;
      contentDocument?: { body?: MockDomNode; documentElement?: MockDomNode };
      throwOnContentDocument?: boolean;
    } = {},
  ): MockDomNode => {
    const attrs = opts.attrs ?? {};
    const el: MockDomNode = {
      nodeType: 1,
      tagName,
      attrs,
      firstChild: null,
      nextSibling: null,
      parentNode: null,
      shadowRoot: opts.shadowRoot,
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
      getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }),
    };
    if (opts.throwOnContentDocument) {
      Object.defineProperty(el, 'contentDocument', {
        get() {
          throw new Error('SecurityError: blocked cross-origin frame');
        },
      });
    } else if (opts.contentDocument) {
      el.contentDocument = opts.contentDocument;
    }
    const children = opts.children ?? [];
    for (let i = 0; i < children.length; i += 1) {
      children[i].parentNode = el;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
    el.firstChild = children[0] ?? null;
    return el;
  };

  const makeText = (value: string): MockDomNode => ({
    nodeType: 3,
    nodeValue: value,
    firstChild: null,
    nextSibling: null,
    parentNode: null,
    hasAttribute: () => false,
    getAttribute: () => null,
  });

  const makeComment = (value: string): MockDomNode => ({
    nodeType: 8,
    nodeValue: value,
    firstChild: null,
    nextSibling: null,
    parentNode: null,
    hasAttribute: () => false,
    getAttribute: () => null,
  });

  const makeShadowRoot = (children: MockDomNode[]): MockDomNode => {
    const root: MockDomNode = {
      nodeType: 11,
      firstChild: null,
      nextSibling: null,
      parentNode: null,
      hasAttribute: () => false,
      getAttribute: () => null,
    };
    for (let i = 0; i < children.length; i += 1) {
      children[i].parentNode = root;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
    root.firstChild = children[0] ?? null;
    return root;
  };

  const runOnBody = (body: MockDomNode) => {
    const fakeWindow = {
      innerWidth: 1280,
      innerHeight: 800,
      __hi0Refs: {} as Record<string, Record<string, unknown>>,
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    };
    const fakeDocument = {
      title: 'Parity Test',
      body,
      documentElement: body,
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
    };
    const runObserve = new Function(
      'window',
      'document',
      'location',
      'Node',
      'NodeFilter',
      'CSS',
      `return (${OBSERVE_EXPRESSION});`,
    )(
      fakeWindow,
      fakeDocument,
      { href: 'https://example.com/parity', pathname: '/parity' },
      { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      { SHOW_TEXT: 4, SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
      { escape: (s: string) => s },
    ) as (snapId: string, maxNodes: number, rawQuery: string, includeTextSample?: boolean) => { textSample?: string };
    return runObserve('parity', 60, '', true).textSample ?? '';
  };

  // 1. Tag skipping, secret redaction, shadowRoot, same-origin iframe, cross-origin iframe, whitespace & comments
  const shadow = makeShadowRoot([
    makeEl('SPAN', { children: [makeText('  Shadow   Text  ')] }),
    makeEl('DIV', { attrs: { 'data-hi0-secret': '' }, children: [makeText('SHADOW_SECRET')] }),
  ]);
  const secretHostShadow = makeShadowRoot([makeText('HOST_SECRET_SHADOW')]);
  const iframeBody = makeEl('BODY', {
    children: [
      makeText('Iframe Visible'),
      makeEl('SCRIPT', { children: [makeText('iframeScript()')] }),
      makeEl('DIV', { attrs: { 'data-secret': 'true' }, children: [makeText('IFRAME_SECRET')] }),
    ],
  });

  const body = makeEl('BODY', {
    children: [
      makeText('  Hello\n\tWorld  '),
      makeComment('ignored comment'),
      makeEl('SCRIPT', { children: [makeText('const secret = 1;')] }),
      makeEl('STYLE', { children: [makeText('.hidden { display: none; }')] }),
      makeEl('NOSCRIPT', { children: [makeText('Enable JS')] }),
      makeEl('TEMPLATE', { children: [makeText('Template text')] }),
      makeEl('DIV', { attrs: { 'data-hi0-secret': '' }, children: [makeEl('SPAN', { children: [makeText('TOP_SECRET_1')] })] }),
      makeEl('DIV', { attrs: { 'data-secret': 'true' }, children: [makeText('TOP_SECRET_2')] }),
      makeEl('DIV', { attrs: { 'data-secret': 'false' }, children: [makeText('AllowedAttr')] }),
      makeEl('DIV', { attrs: { 'data-hi0-secret': '' }, shadowRoot: secretHostShadow, children: [makeText('HOST_SECRET_LIGHT')] }),
      makeEl('DIV', { shadowRoot: shadow, children: [makeText('Slotted Light')] }),
      makeEl('IFRAME', { contentDocument: { body: iframeBody } }),
      makeEl('IFRAME', { throwOnContentDocument: true }),
      makeText('   '),
      makeEl('P', { children: [makeText('After Cross Origin')] }),
    ],
  });

  assert.equal(
    runOnBody(body),
    'Hello World AllowedAttr Shadow Text Slotted Light Iframe Visible After Cross Origin',
  );

  // 2. 4200-character early-exit cap stops visiting subsequent sibling nodes
  let visitedAfterCap = 0;
  const chunk = 'X'.repeat(1000);
  const tailText = makeText('SHOULD_NOT_BE_VISITED');
  Object.defineProperty(tailText, 'nodeValue', {
    get() {
      visitedAfterCap += 1;
      return 'SHOULD_NOT_BE_VISITED';
    },
  });
  const cappedBody = makeEl('BODY', {
    children: [
      makeText(chunk),
      makeText(chunk),
      makeText(chunk),
      makeText(chunk),
      makeText('Y'.repeat(300)),
      tailText,
    ],
  });
  const cappedSample = runOnBody(cappedBody);
  assert.equal(cappedSample.length, 4000);
  assert.equal(visitedAfterCap, 0);

  // 3. Deeply nested light DOM (5000 levels) completes iteratively without stack overflow
  let deepNode: MockDomNode = makeText('Deep Leaf Text');
  for (let i = 0; i < 5000; i += 1) {
    deepNode = makeEl('DIV', { children: [deepNode] });
  }
  const deepBody = makeEl('BODY', { children: [deepNode, makeText('Trailing Sibling')] });
  assert.equal(runOnBody(deepBody), 'Deep Leaf Text Trailing Sibling');
});

test('ui_observe passes includeTextSample=false in compact mode and preserves redacted textSample in full mode', async () => {
  const arbiter = new InputArbiter();
  const seenExpressions: string[] = [];

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-obs', type: 'page', title: 'App', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        seenExpressions.push(expr);
        const includeTextSample = !expr.endsWith(', false)');
        return {
          ok: true,
          targetId: targetId ?? 'tab-obs',
          result: {
            result: {
              value: {
                url: 'https://example.com',
                title: 'App',
                ...(includeTextSample ? { textSample: 'Token: sk-1234567890abcdef1234567890abcdef' } : {}),
                viewport: { width: 1280, height: 800 },
                nodes: [
                  {
                    tag: 'button',
                    role: 'button',
                    name: 'Save',
                    text: 'Save',
                    inViewport: true,
                    x: 100,
                    y: 60,
                    width: 80,
                    height: 32,
                  },
                ],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-obs', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  const compactRes = await runtime.executeTool('ui_observe', {
    targetId: 'tab-obs',
    format: 'compact',
  });
  assert.equal(compactRes.ok, true);
  assert.ok(seenExpressions[0]?.endsWith(', false)'), `Expected compact observe to pass false, got: ${seenExpressions[0]?.slice(-40)}`);
  assert.equal('textSample' in (compactRes.data as Record<string, unknown>), false);

  const fullRes = await runtime.executeTool('ui_observe', {
    targetId: 'tab-obs',
  });
  assert.equal(fullRes.ok, true);
  assert.ok(seenExpressions[1]?.endsWith(', true)'), `Expected full observe to pass true, got: ${seenExpressions[1]?.slice(-40)}`);
  const fullData = fullRes.data as { textSample?: string };
  assert.ok(fullData.textSample);
  assert.equal(fullData.textSample?.includes('sk-1234567890abcdef1234567890abcdef'), false);
});

type FakeTextNode = {
  nodeValue: string;
  parentElement: FakeDomEl | null;
};

type FakeDomEl = {
  tagName: string;
  id: string;
  textContent: string;
  children: unknown[];
  parentElement: FakeDomEl | null;
  ownerDocument: FakeDomRoot;
  shadowRoot?: FakeDomRoot;
  contentDocument?: FakeDomRoot;
  href?: string;
  value?: string;
  labels?: FakeDomEl[];
  firstElementChild?: FakeDomEl | null;
  closest?: (sel: string) => FakeDomEl | null;
  querySelector?: (sel: string) => FakeDomEl | null;
  querySelectorAll?: (sel: string) => FakeDomEl[];
  previousElementSibling?: FakeDomEl | null;
  getAttribute: (attr: string) => string | null;
  hasAttribute: (attr: string) => boolean;
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getRootNode: () => FakeDomRoot;
  readonly innerText: string;
};

type FakeWalkRoot = {
  textContent: string | null;
  textNodes?: FakeTextNode[];
  firstChild?: { nodeType: number; nodeValue?: string; nextSibling?: unknown; parentNode?: unknown } | null;
  getBoundingClientRect?: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
};

type FakeDomRoot = {
  defaultView?: {
    getComputedStyle: (el: FakeDomEl) => Record<string, string | undefined>;
  };
  ownerDocument?: FakeDomRoot;
  host?: FakeDomEl;
  title?: string;
  body?: FakeWalkRoot | null;
  documentElement?: FakeWalkRoot | null;
  textContent?: string | null;
  textNodes?: FakeTextNode[];
  starQueryCount: number;
  containerQueryCount: number;
  treeWalkerCount: number;
  querySelector: (sel: string) => FakeDomEl | null;
  querySelectorAll: (sel: string) => FakeDomEl[];
  getElementById: (id: string) => FakeDomEl | null;
  createTreeWalker?: (root: FakeWalkRoot, whatToShow?: number) => { nextNode: () => FakeTextNode | null };
};

function makeFakeEl(opts: {
  tagName: string;
  id?: string;
  textContent: string;
  innerText?: string;
  attrs?: Record<string, string>;
  href?: string;
  value?: string;
  labels?: FakeDomEl[];
  onLabelsRead?: () => void;
  firstElementChild?: FakeDomEl | null;
  closest?: (sel: string) => FakeDomEl | null;
  querySelector?: (sel: string) => FakeDomEl | null;
  querySelectorAll?: (sel: string) => FakeDomEl[];
  previousElementSibling?: FakeDomEl | null;
  onInnerTextRead?: () => void;
  onRectRead?: () => void;
  childrenCount?: number;
  parentElement?: FakeDomEl | null;
  rect?: { left: number; top: number; width: number; height: number };
  ownerDocument: FakeDomRoot;
  rootNode?: FakeDomRoot;
  shadowRoot?: FakeDomRoot;
  contentDocument?: FakeDomRoot;
}): FakeDomEl {
  const rect = opts.rect ?? { left: 10, top: 20, width: 100, height: 30 };
  const innerTextVal = opts.innerText ?? opts.textContent;
  const attrs = opts.attrs ?? {};
  const el: FakeDomEl = {
    tagName: opts.tagName.toUpperCase(),
    id: opts.id ?? '',
    textContent: opts.textContent,
    children: Array.from({ length: opts.childrenCount ?? 0 }),
    parentElement: opts.parentElement ?? null,
    ownerDocument: opts.ownerDocument,
    ...(opts.shadowRoot ? { shadowRoot: opts.shadowRoot } : {}),
    ...(opts.contentDocument ? { contentDocument: opts.contentDocument } : {}),
    ...(opts.href !== undefined ? { href: opts.href } : {}),
    ...(opts.value !== undefined ? { value: opts.value } : {}),
    ...(!opts.onLabelsRead && opts.labels !== undefined ? { labels: opts.labels } : {}),
    ...(opts.firstElementChild !== undefined ? { firstElementChild: opts.firstElementChild } : {}),
    ...(opts.closest !== undefined ? { closest: opts.closest } : {}),
    ...(opts.querySelector !== undefined ? { querySelector: opts.querySelector } : {}),
    ...(opts.querySelectorAll !== undefined ? { querySelectorAll: opts.querySelectorAll } : {}),
    ...(opts.previousElementSibling !== undefined ? { previousElementSibling: opts.previousElementSibling } : {}),
    getAttribute: (attr: string) => (Object.prototype.hasOwnProperty.call(attrs, attr) ? attrs[attr] : null),
    hasAttribute: (attr: string) => Object.prototype.hasOwnProperty.call(attrs, attr),
    getBoundingClientRect: () => {
      opts.onRectRead?.();
      return {
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height,
      };
    },
    getRootNode: () => opts.rootNode ?? opts.ownerDocument,
    get innerText() {
      opts.onInnerTextRead?.();
      return innerTextVal;
    },
  };
  if (opts.onLabelsRead) {
    Object.defineProperty(el, 'labels', {
      enumerable: true,
      configurable: true,
      get() {
        opts.onLabelsRead?.();
        return opts.labels ?? [];
      },
    });
  }
  return el;
}

function makeFakeRoot(opts: {
  interactive?: FakeDomEl[];
  extraCandidates?: FakeDomEl[];
  allElements?: FakeDomEl[];
  labels?: FakeDomEl[];
  slots?: FakeDomEl[];
  host?: FakeDomEl;
  ownerDocument?: FakeDomRoot;
  body?: FakeWalkRoot | null;
  documentElement?: FakeWalkRoot | null;
  textContent?: string | null;
  textNodes?: FakeTextNode[];
  enableTreeWalker?: boolean;
  styleFor?: (el: FakeDomEl) => Record<string, string | undefined>;
}): FakeDomRoot {
  const root: FakeDomRoot = {
    title: 'Test Page',
    ...(opts.ownerDocument ? { ownerDocument: opts.ownerDocument } : {}),
    ...(opts.host ? { host: opts.host } : {}),
    body: opts.body ?? null,
    documentElement: opts.documentElement ?? null,
    ...(opts.textContent !== undefined ? { textContent: opts.textContent } : {}),
    ...(opts.textNodes !== undefined ? { textNodes: opts.textNodes } : {}),
    starQueryCount: 0,
    containerQueryCount: 0,
    treeWalkerCount: 0,
    defaultView: {
      getComputedStyle: (el: FakeDomEl) =>
        opts.styleFor?.(el) ?? { display: 'block', visibility: 'visible', opacity: '1' },
    },
    querySelector: () => null,
    getElementById: () => null,
    querySelectorAll: (sel: string) => {
      if (sel === '*') {
        root.starQueryCount += 1;
        return opts.allElements ?? [];
      }
      if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
        root.containerQueryCount += 1;
        return opts.extraCandidates ?? [];
      }
      if (sel === 'label') {
        return opts.labels ?? [];
      }
      if (sel === 'slot') {
        return opts.slots ?? [];
      }
      return opts.interactive ?? [];
    },
  };
  if (opts.enableTreeWalker || opts.textNodes !== undefined || opts.body?.textNodes !== undefined) {
    root.createTreeWalker = (walkRoot: FakeWalkRoot, whatToShow?: number) => {
      if (whatToShow === 4) {
        root.treeWalkerCount += 1;
      }
      const nodes = walkRoot?.textNodes ?? [];
      let idx = 0;
      return {
        nextNode: () => (idx < nodes.length ? nodes[idx++] : null),
      };
    };
  }
  return root;
}

function runObserveInProcess(
  fakeDoc: FakeDomRoot,
  fakeWindow: Record<string, unknown>,
  snapId: string,
  maxNodes: number,
  rawQuery?: string,
  includeTextSample = true,
): {
  nodes: Array<{
    tag: string;
    role: string;
    name?: string;
    text: string;
    value?: string;
    href?: string;
    redacted?: boolean;
    x: number;
    y: number;
  }>;
  [k: string]: unknown;
} {
  const fn = new Function(
    'window',
    'document',
    'location',
    'CSS',
    'NodeFilter',
    'Node',
    `return (${OBSERVE_EXPRESSION});`,
  )(
    fakeWindow,
    fakeDoc,
    { href: 'https://example.test/shop', pathname: '/shop' },
    { escape: (s: string) => s },
    { SHOW_TEXT: 4, SHOW_ELEMENT: 1, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
    { ELEMENT_NODE: 1 },
  ) as (
    snapId: string,
    maxNodes: number,
    rawQuery?: string,
    includeTextSample?: boolean,
  ) => {
    nodes: Array<{
      tag: string;
      role: string;
      name?: string;
      text: string;
      value?: string;
      href?: string;
      redacted?: boolean;
      x: number;
      y: number;
    }>;
  };
  return fn(snapId, maxNodes, rawQuery, includeTextSample);
}

test('OBSERVE_EXPRESSION reuses pass-one traversal roots and skips innerText on non-matching candidates', () => {
  let nonMatchingInnerTextReads = 0;
  let deepChildrenInnerTextReads = 0;
  let matchingInnerTextReads = 0;

  const iframeDoc = makeFakeRoot({});
  const shadowRoot = makeFakeRoot({});
  const topDoc = makeFakeRoot({
    styleFor: (el) =>
      el.tagName === 'IFRAME'
        ? {
            display: 'block',
            visibility: 'visible',
            borderLeftWidth: '2px',
            paddingLeft: '4px',
            borderTopWidth: '3px',
            paddingTop: '5px',
          }
        : { display: 'block', visibility: 'visible', opacity: '1' },
  });

  // Top document elements
  const checkoutBtn = makeFakeEl({
    tagName: 'button',
    textContent: 'Proceed to Checkout',
    rect: { left: 10, top: 10, width: 120, height: 30 },
    ownerDocument: topDoc,
  });
  const nonMatchLight1 = makeFakeEl({
    tagName: 'p',
    textContent: 'Standard catalog description',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const nonMatchLight2 = makeFakeEl({
    tagName: 'span',
    textContent: 'In Stock',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const tooManyChildren = makeFakeEl({
    tagName: 'div',
    textContent: 'Checkout wrapper with 3 children',
    childrenCount: 3,
    onInnerTextRead: () => {
      deepChildrenInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const tooLongMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Checkout '.repeat(30),
    ownerDocument: topDoc,
  });
  const lightMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Express Checkout available',
    onInnerTextRead: () => {
      matchingInnerTextReads += 1;
    },
    rect: { left: 20, top: 60, width: 200, height: 24 },
    ownerDocument: topDoc,
  });

  // Shadow DOM elements
  const shadowNonMatch = makeFakeEl({
    tagName: 'span',
    textContent: 'Shadow unrelated text',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
    rootNode: shadowRoot,
  });
  const shadowMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Shadow Checkout Banner',
    onInnerTextRead: () => {
      matchingInnerTextReads += 1;
    },
    rect: { left: 30, top: 100, width: 180, height: 24 },
    ownerDocument: topDoc,
    rootNode: shadowRoot,
  });

  // Same-origin iframe elements
  const iframeNonMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Iframe unrelated footer',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: iframeDoc,
  });
  const iframeMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Iframe Checkout Notice',
    onInnerTextRead: () => {
      matchingInnerTextReads += 1;
    },
    rect: { left: 10, top: 20, width: 100, height: 20 },
    ownerDocument: iframeDoc,
  });

  const shadowHost = makeFakeEl({
    tagName: 'div',
    textContent: '',
    ownerDocument: topDoc,
    shadowRoot,
  });
  const iframeEl = makeFakeEl({
    tagName: 'iframe',
    textContent: '',
    rect: { left: 100, top: 200, width: 300, height: 150 },
    ownerDocument: topDoc,
    contentDocument: iframeDoc,
  });

  // Wire query responses
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return [checkoutBtn, nonMatchLight1, nonMatchLight2, tooManyChildren, tooLongMatch, lightMatch, shadowHost, iframeEl];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [nonMatchLight1, nonMatchLight2, tooManyChildren, tooLongMatch, lightMatch];
    }
    return [checkoutBtn];
  };
  shadowRoot.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      shadowRoot.starQueryCount += 1;
      return [shadowNonMatch, shadowMatch];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [shadowNonMatch, shadowMatch];
    }
    return [];
  };
  iframeDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      iframeDoc.starQueryCount += 1;
      return [iframeNonMatch, iframeMatch];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [iframeNonMatch, iframeMatch];
    }
    return [];
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  const result = runObserveInProcess(topDoc, fakeWindow, 'snap-q1', 60, 'Checkout');

  // querySelectorAll('*') must run at most once per visited root
  assert.equal(topDoc.starQueryCount, 1);
  assert.equal(shadowRoot.starQueryCount, 1);
  assert.equal(iframeDoc.starQueryCount, 1);

  // innerText must NEVER be read on non-matching candidates or >2 children candidates
  assert.equal(nonMatchingInnerTextReads, 0);
  assert.equal(deepChildrenInnerTextReads, 0);
  assert.ok(matchingInnerTextReads > 0);

  // Verify exact node results across light DOM, shadow DOM, and iframe with frame offset
  assert.deepEqual(
    result.nodes.map((n) => ({ tag: n.tag, text: n.text, x: n.x, y: n.y })),
    [
      { tag: 'button', text: 'Proceed to Checkout', x: 70, y: 25 },
      { tag: 'p', text: 'Express Checkout available', x: 120, y: 72 },
      { tag: 'p', text: 'Shadow Checkout Banner', x: 120, y: 112 },
      // iframe offset: left(100)+border(2)+pad(4)=106, top(200)+border(3)+pad(5)=208
      // element center: x = 106 + 10 + 100/2 = 166, y = 208 + 20 + 20/2 = 238
      { tag: 'p', text: 'Iframe Checkout Notice', x: 166, y: 238 },
    ],
  );

  // Verify window.__hi0Refs registration
  const refs = (fakeWindow.__hi0Refs as Record<string, Record<string, unknown>>)['snap-q1'];
  assert.equal(Object.keys(refs).length, 4);
  assert.equal(refs.n4, iframeMatch);
});

test('OBSERVE_EXPRESSION matches multi-word queries across <br>/inline children and enforces 12-match cap', () => {
  let partialTokenInnerTextReads = 0;
  let beyondCapInnerTextReads = 0;

  const topDoc = makeFakeRoot({});
  const brSplitParagraph = makeFakeEl({
    tagName: 'p',
    // <p>Checkout<br>Summary</p>: textContent has no whitespace between tokens, innerText has newline
    textContent: 'CheckoutSummary',
    innerText: 'Checkout\nSummary',
    childrenCount: 1,
    ownerDocument: topDoc,
  });
  const inlineChildrenDiv = makeFakeEl({
    tagName: 'div',
    // <div><span>Checkout</span><span>Summary</span></div>
    textContent: 'CheckoutSummary',
    innerText: 'Checkout Summary',
    childrenCount: 2,
    ownerDocument: topDoc,
  });
  const partialTokenOnly = makeFakeEl({
    tagName: 'p',
    textContent: 'Checkout details only',
    onInnerTextRead: () => {
      partialTokenInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });

  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return [brSplitParagraph, inlineChildrenDiv, partialTokenOnly];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [brSplitParagraph, inlineChildrenDiv, partialTokenOnly];
    }
    return [];
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  const multiWordRes = runObserveInProcess(topDoc, fakeWindow, 'snap-mw', 60, 'Checkout Summary');
  assert.equal(topDoc.starQueryCount, 1);
  assert.equal(partialTokenInnerTextReads, 0);
  assert.deepEqual(
    multiWordRes.nodes.map((n) => ({ tag: n.tag, text: n.text })),
    [
      { tag: 'p', text: 'Checkout Summary' },
      { tag: 'div', text: 'Checkout Summary' },
    ],
  );

  // Verify 12-match cap stops extra candidate scanning and innerText reads after 12 matches
  const capDoc = makeFakeRoot({});
  const manyMatches = Array.from({ length: 15 }, (_, idx) =>
    makeFakeEl({
      tagName: 'p',
      textContent: `Checkout item ${idx + 1}`,
      onInnerTextRead: () => {
        if (idx >= 12) beyondCapInnerTextReads += 1;
      },
      ownerDocument: capDoc,
    }),
  );
  capDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      capDoc.starQueryCount += 1;
      return manyMatches;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return manyMatches;
    }
    return [];
  };

  const capRes = runObserveInProcess(capDoc, fakeWindow, 'snap-cap', 60, 'Checkout');
  assert.equal(capDoc.starQueryCount, 1);
  assert.equal(capRes.nodes.length, 12);
  assert.equal(beyondCapInnerTextReads, 0);
});

test('OBSERVE_EXPRESSION uses scope text pre-check and leaf-container selector across light DOM, shadow DOM, and iframes', () => {
  let nonMatchingInnerTextReads = 0;

  const topDoc = makeFakeRoot({
    textContent: null, // Matches real browser Document.textContent === null
    enableTreeWalker: true,
    styleFor: (el) =>
      el.tagName === 'IFRAME'
        ? {
            display: 'block',
            visibility: 'visible',
            borderLeftWidth: '2px',
            paddingLeft: '4px',
            borderTopWidth: '3px',
            paddingTop: '5px',
          }
        : { display: 'block', visibility: 'visible', opacity: '1' },
  });
  const unmatchedShadowRoot = makeFakeRoot({
    ownerDocument: topDoc,
    textContent: 'Unrelated shadow footer without target token',
  });
  const matchedShadowRoot = makeFakeRoot({
    ownerDocument: topDoc,
    textContent: 'Shadow unrelated text Shadow Checkout Banner',
  });
  const iframeDoc = makeFakeRoot({
    textContent: null,
    enableTreeWalker: true,
  });

  const checkoutBtn = makeFakeEl({
    tagName: 'button',
    textContent: 'Proceed to Checkout',
    rect: { left: 10, top: 10, width: 120, height: 30 },
    ownerDocument: topDoc,
  });
  const lightNonMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Standard catalog description',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const lightMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Express Checkout available',
    rect: { left: 20, top: 60, width: 200, height: 24 },
    ownerDocument: topDoc,
  });
  const scriptEl = makeFakeEl({
    tagName: 'script',
    textContent: 'window.__checkout = "Express Checkout";',
    ownerDocument: topDoc,
  });
  const styleEl = makeFakeEl({
    tagName: 'style',
    textContent: '.checkout { content: "Checkout"; }',
    ownerDocument: topDoc,
  });

  const unmatchedShadowP = makeFakeEl({
    tagName: 'p',
    textContent: 'Unrelated shadow footer without target token',
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
    rootNode: unmatchedShadowRoot,
  });
  unmatchedShadowRoot.textNodes = [{ nodeValue: unmatchedShadowP.textContent, parentElement: unmatchedShadowP }];

  const matchedShadowP = makeFakeEl({
    tagName: 'p',
    textContent: 'Shadow Checkout Banner',
    rect: { left: 30, top: 100, width: 180, height: 24 },
    ownerDocument: topDoc,
    rootNode: matchedShadowRoot,
  });
  matchedShadowRoot.textNodes = [{ nodeValue: matchedShadowP.textContent, parentElement: matchedShadowP }];

  const iframeMatch = makeFakeEl({
    tagName: 'p',
    textContent: 'Iframe Checkout Notice',
    rect: { left: 10, top: 20, width: 100, height: 20 },
    ownerDocument: iframeDoc,
  });
  iframeDoc.body = {
    textContent: 'Iframe unrelated footer Iframe Checkout Notice',
    textNodes: [{ nodeValue: iframeMatch.textContent, parentElement: iframeMatch }],
  };

  const unmatchedShadowHost = makeFakeEl({
    tagName: 'div',
    textContent: '',
    ownerDocument: topDoc,
    shadowRoot: unmatchedShadowRoot,
  });
  const matchedShadowHost = makeFakeEl({
    tagName: 'div',
    textContent: '',
    ownerDocument: topDoc,
    shadowRoot: matchedShadowRoot,
  });
  const iframeEl = makeFakeEl({
    tagName: 'iframe',
    textContent: '',
    rect: { left: 100, top: 200, width: 300, height: 150 },
    ownerDocument: topDoc,
    contentDocument: iframeDoc,
  });

  topDoc.body = {
    textContent: 'Proceed to Checkout Standard catalog description Express Checkout available',
    firstChild: {
      nodeType: 3,
      nodeValue: 'Proceed to Checkout Standard catalog description Express Checkout available',
      nextSibling: null,
      parentNode: null,
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 }),
    textNodes: [
      { nodeValue: checkoutBtn.textContent, parentElement: checkoutBtn },
      { nodeValue: lightNonMatch.textContent, parentElement: lightNonMatch },
      { nodeValue: scriptEl.textContent, parentElement: scriptEl },
      { nodeValue: styleEl.textContent, parentElement: styleEl },
      { nodeValue: lightMatch.textContent, parentElement: lightMatch },
    ],
  };

  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return [checkoutBtn, lightNonMatch, lightMatch, scriptEl, styleEl, unmatchedShadowHost, matchedShadowHost, iframeEl];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      topDoc.containerQueryCount += 1;
      return [lightNonMatch, lightMatch, unmatchedShadowHost, matchedShadowHost];
    }
    return [checkoutBtn];
  };
  unmatchedShadowRoot.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      unmatchedShadowRoot.starQueryCount += 1;
      return [unmatchedShadowP];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      unmatchedShadowRoot.containerQueryCount += 1;
      return [unmatchedShadowP];
    }
    return [];
  };
  matchedShadowRoot.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      matchedShadowRoot.starQueryCount += 1;
      return [matchedShadowP];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      matchedShadowRoot.containerQueryCount += 1;
      return [matchedShadowP];
    }
    return [];
  };
  iframeDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      iframeDoc.starQueryCount += 1;
      return [iframeMatch];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      iframeDoc.containerQueryCount += 1;
      return [iframeMatch];
    }
    return [];
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  // Unmatched query must skip every scope via pre-check without invoking TreeWalker or container querySelectorAll
  const missRes = runObserveInProcess(topDoc, fakeWindow, 'snap-tw-miss', 60, 'NonexistentToken', false);
  assert.equal(topDoc.treeWalkerCount, 0);
  assert.equal(iframeDoc.treeWalkerCount, 0);
  assert.equal(topDoc.containerQueryCount, 0);
  assert.equal(unmatchedShadowRoot.containerQueryCount, 0);
  assert.equal(matchedShadowRoot.containerQueryCount, 0);
  assert.equal(iframeDoc.containerQueryCount, 0);
  assert.equal(missRes.nodes.length, 1);
  assert.equal(missRes.nodes[0].role, 'document');

  // Matched query scans leaf containers once per matched scope without invoking SHOW_TEXT TreeWalker,
  // skipping unmatchedShadowRoot via scope pre-check and reading zero innerText on non-matching candidates.
  const hitRes = runObserveInProcess(topDoc, fakeWindow, 'snap-tw-hit', 60, 'Checkout');
  assert.equal(topDoc.treeWalkerCount, 0);
  assert.equal(iframeDoc.treeWalkerCount, 0);
  assert.equal(topDoc.containerQueryCount, 1);
  assert.equal(unmatchedShadowRoot.containerQueryCount, 0);
  assert.equal(matchedShadowRoot.containerQueryCount, 1);
  assert.equal(iframeDoc.containerQueryCount, 1);
  assert.equal(nonMatchingInnerTextReads, 0);
  assert.deepEqual(
    hitRes.nodes.map((n) => ({ tag: n.tag, text: n.text, x: n.x, y: n.y })),
    [
      { tag: 'button', text: 'Proceed to Checkout', x: 70, y: 25 },
      { tag: 'p', text: 'Express Checkout available', x: 120, y: 72 },
      { tag: 'p', text: 'Shadow Checkout Banner', x: 120, y: 112 },
      { tag: 'p', text: 'Iframe Checkout Notice', x: 166, y: 238 },
    ],
  );
});

test('OBSERVE_EXPRESSION leaf-container selector handles multi-word <br>/inline children, SCRIPT wrapper exclusion, regex metacharacters, and 12-match cap', () => {
  let beyondCapInnerTextReads = 0;
  let childCountSkipInnerTextReads = 0;

  const topDoc = makeFakeRoot({ textContent: null, enableTreeWalker: true });

  // <p>Checkout<br>Summary</p>
  const brParagraph = makeFakeEl({
    tagName: 'p',
    textContent: 'CheckoutSummary',
    innerText: 'Checkout\nSummary',
    childrenCount: 1,
    ownerDocument: topDoc,
  });

  // <div><span>Checkout</span><span>Summary</span></div>
  const inlineDiv = makeFakeEl({
    tagName: 'div',
    textContent: 'CheckoutSummary',
    innerText: 'Checkout Summary',
    childrenCount: 2,
    ownerDocument: topDoc,
  });
  const spanCheckout = makeFakeEl({
    tagName: 'span',
    textContent: 'Checkout',
    parentElement: inlineDiv,
    ownerDocument: topDoc,
  });
  const spanSummary = makeFakeEl({
    tagName: 'span',
    textContent: 'Summary',
    parentElement: inlineDiv,
    ownerDocument: topDoc,
  });

  // <div><script>const s = "Checkout Summary";</script></div> must not match via empty innerText fallback
  const scriptWrapper = makeFakeEl({
    tagName: 'div',
    textContent: 'const s = "Checkout Summary";',
    innerText: '',
    childrenCount: 1,
    ownerDocument: topDoc,
  });
  const nestedScript = makeFakeEl({
    tagName: 'script',
    textContent: 'const s = "Checkout Summary";',
    parentElement: scriptWrapper,
    ownerDocument: topDoc,
  });

  // Element with childElementCount > 2 must skip before innerText read even if children array is empty
  const deepChildCountDiv = Object.assign(
    makeFakeEl({
      tagName: 'div',
      textContent: 'Checkout Summary wrapper',
      childrenCount: 0,
      onInnerTextRead: () => {
        childCountSkipInnerTextReads += 1;
      },
      ownerDocument: topDoc,
    }),
    { childElementCount: 3 },
  );

  topDoc.body = {
    textContent: 'CheckoutSummary CheckoutSummary const s = "Checkout Summary"; Checkout Summary wrapper',
    textNodes: [
      { nodeValue: 'Checkout', parentElement: brParagraph },
      { nodeValue: 'Summary', parentElement: brParagraph },
      { nodeValue: 'Checkout', parentElement: spanCheckout },
      { nodeValue: 'Summary', parentElement: spanSummary },
      { nodeValue: 'const s = "Checkout Summary";', parentElement: nestedScript },
    ],
  };
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return [brParagraph, inlineDiv, spanCheckout, spanSummary, scriptWrapper, nestedScript, deepChildCountDiv];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      topDoc.containerQueryCount += 1;
      return [brParagraph, inlineDiv, spanCheckout, spanSummary, scriptWrapper, deepChildCountDiv];
    }
    return [];
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  const multiWordRes = runObserveInProcess(topDoc, fakeWindow, 'snap-tw-mw', 60, 'Checkout Summary');
  assert.equal(topDoc.treeWalkerCount, 0);
  assert.equal(topDoc.containerQueryCount, 1);
  assert.equal(childCountSkipInnerTextReads, 0);
  assert.deepEqual(
    multiWordRes.nodes.map((n) => ({ tag: n.tag, text: n.text })),
    [
      { tag: 'p', text: 'Checkout Summary' },
      { tag: 'div', text: 'Checkout Summary' },
    ],
  );

  // Verify regex metacharacters in anchorToken are properly escaped
  const regexDoc = makeFakeRoot({ textContent: null });
  const regexExact = makeFakeEl({
    tagName: 'span',
    textContent: 'Price (USD) $19.99 [sale]+',
    ownerDocument: regexDoc,
  });
  const regexFalsePositive = makeFakeEl({
    tagName: 'span',
    textContent: 'Price (USD) $19X99 [sale]+',
    ownerDocument: regexDoc,
  });
  regexDoc.body = {
    textContent: `${regexExact.textContent} ${regexFalsePositive.textContent}`,
  };
  regexDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') return [regexExact, regexFalsePositive];
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') return [regexExact, regexFalsePositive];
    return [];
  };
  const regexRes = runObserveInProcess(regexDoc, fakeWindow, 'snap-regex', 60, 'Price (USD) $19.99 [sale]+');
  assert.deepEqual(
    regexRes.nodes.map((n) => n.text),
    ['Price (USD) $19.99 [sale]+'],
  );

  // Verify 12-match cap stops candidate scanning and innerText reads after 12 matches
  const capDoc = makeFakeRoot({ textContent: null, enableTreeWalker: true });
  const manyMatches = Array.from({ length: 15 }, (_, idx) =>
    makeFakeEl({
      tagName: 'p',
      textContent: `Checkout item ${idx + 1}`,
      onInnerTextRead: () => {
        if (idx >= 12) beyondCapInnerTextReads += 1;
      },
      ownerDocument: capDoc,
    }),
  );
  capDoc.body = {
    textContent: manyMatches.map((el) => el.textContent).join(' '),
    textNodes: manyMatches.map((el) => ({ nodeValue: el.textContent, parentElement: el })),
  };
  capDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      capDoc.starQueryCount += 1;
      return manyMatches;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      capDoc.containerQueryCount += 1;
      return manyMatches;
    }
    return [];
  };

  const capRes = runObserveInProcess(capDoc, fakeWindow, 'snap-tw-cap', 60, 'Checkout');
  assert.equal(capDoc.treeWalkerCount, 0);
  assert.equal(capDoc.containerQueryCount, 1);
  assert.equal(capRes.nodes.length, 12);
  assert.equal(beyondCapInnerTextReads, 0);
});

test('regression: OBSERVE_EXPRESSION query extra-match block does not reintroduce SHOW_TEXT TreeWalker or splitHost scans', () => {
  const startIdx = OBSERVE_EXPRESSION.indexOf('const { entries, scopes } = deepQueryAllWithScopes(document, selector);');
  const endIdx = OBSERVE_EXPRESSION.indexOf('const reg = (window.__hi0Refs = window.__hi0Refs || {});');
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'expected query extra-match block in OBSERVE_EXPRESSION');
  const extraMatchBlock = OBSERVE_EXPRESSION.slice(startIdx, endIdx);

  assert.equal(extraMatchBlock.includes('createTreeWalker'), false, 'extra-match block must not use TreeWalker');
  assert.equal(extraMatchBlock.includes('SHOW_TEXT'), false, 'extra-match block must not use NodeFilter.SHOW_TEXT');
  assert.equal(extraMatchBlock.includes('splitHost'), false, 'extra-match block must not scan splitHost.textContent');
  assert.ok(extraMatchBlock.includes('new RegExp('), 'extra-match block should precompile an anchor RegExp');
  assert.ok(
    extraMatchBlock.includes("scope.root.querySelectorAll('p,span,div,li,td,th,label,h4,h5,h6')"),
    'extra-match block should scan leaf containers via querySelectorAll',
  );
});

test('buildObserveHelperKey is deterministic and versions on expression changes', () => {
  assert.match(OBSERVE_HELPER_KEY, /^__hi0Observe_[0-9a-f]{12}$/);
  assert.equal(buildObserveHelperKey(OBSERVE_EXPRESSION), OBSERVE_HELPER_KEY);
  const nextKey = buildObserveHelperKey(`${OBSERVE_EXPRESSION}\n// v2`);
  assert.match(nextKey, /^__hi0Observe_[0-9a-f]{12}$/);
  assert.notEqual(nextKey, OBSERVE_HELPER_KEY);
});

test('gui-snapshot-store tracks installedHelpers per isolated world and clears on invalidation', () => {
  const arbiter = new InputArbiter();
  const store = createGuiSnapshotStore({ arbiter, getShadowWindowKeys: () => [] });
  const helpers = new Set<string>();
  store.recordIsolatedWorld('pipe:tab-1', { contextId: 101, epoch: 1, installedHelpers: helpers });
  store.recordIsolatedWorld('pipe:default', { contextId: 101, epoch: 1, installedHelpers: helpers });

  helpers.add(OBSERVE_HELPER_KEY);
  assert.equal(store.isolatedWorlds.get('pipe:tab-1')?.installedHelpers.has(OBSERVE_HELPER_KEY), true);
  assert.equal(store.isolatedWorlds.get('pipe:default')?.installedHelpers.has(OBSERVE_HELPER_KEY), true);

  store.invalidateIsolatedWorlds('tab-1');
  assert.equal(store.isolatedWorlds.has('pipe:tab-1'), false);
  assert.equal(store.isolatedWorlds.has('pipe:default'), false);
});

test('ui_observe caches versioned helper lazily per isolated world, recovers on missing helper or destroyed context, and never pollutes main world', async () => {
  const arbiter = new InputArbiter();
  let createWorldCalls = 0;
  let nextContextId = 200;
  let failStaleContextOnce = false;
  let failCreateWorld = false;
  const evalLog: Array<{ contextId?: number; expression: string }> = [];
  const worldContexts = new Map<number, Record<string, unknown>>();

  const makeObserveSandbox = () => {
    const fakeBtn = {
      tagName: 'BUTTON',
      id: 'btn-ok',
      innerText: 'Continue',
      textContent: 'Continue',
      children: [],
      hasAttribute: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 42, width: 100, height: 32 }),
      closest: () => null,
      getRootNode: () => fakeDoc,
      ownerDocument: null as unknown,
      contains: () => false,
    };
    const fakeDoc: Record<string, unknown> = {
      title: 'Cached Helper Test',
      body: { innerText: 'Continue' },
      querySelectorAll: (sel: string) => (sel === '*' ? [fakeBtn] : [fakeBtn]),
      querySelector: () => null,
      getElementById: () => null,
      elementFromPoint: () => fakeBtn,
    };
    fakeBtn.ownerDocument = fakeDoc;
    const fakeWin: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: () => ({ visibility: 'visible', display: 'inline-block', opacity: '1', pointerEvents: 'auto' }),
    };
    fakeDoc.defaultView = fakeWin;
    const sandbox: Record<string, unknown> = {
      window: fakeWin,
      document: fakeDoc,
      location: { href: 'https://example.com/app' },
      CSS: { escape: (s: string) => s },
    };
    createContext(sandbox);
    return sandbox;
  };

  const mainWorldSandbox = makeObserveSandbox();

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-cache', type: 'page', title: 'Cached Helper Test', url: 'https://example.com/app', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-cache',
          result: { frameTree: { frame: { id: 'frame-1' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        if (failCreateWorld) {
          return { ok: false, targetId: targetId ?? 'tab-cache', error: 'Isolated world unavailable' };
        }
        createWorldCalls += 1;
        nextContextId += 1;
        worldContexts.set(nextContextId, makeObserveSandbox());
        return {
          ok: true,
          targetId: targetId ?? 'tab-cache',
          result: { executionContextId: nextContextId } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        const ctxId = typeof params?.contextId === 'number' ? params.contextId : undefined;
        const expression = String(params?.expression ?? '');
        evalLog.push({ contextId: ctxId, expression });
        if (failStaleContextOnce) {
          failStaleContextOnce = false;
          return {
            ok: false,
            targetId: targetId ?? 'tab-cache',
            error: 'Execution context was destroyed.',
          };
        }
        const sandbox = ctxId !== undefined ? worldContexts.get(ctxId) : mainWorldSandbox;
        assert.ok(sandbox, `Expected sandbox for contextId=${String(ctxId)}`);
        const value = runInContext(expression, sandbox);
        return {
          ok: true,
          targetId: targetId ?? 'tab-cache',
          result: { result: { value } } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-cache', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. Cold call installs helper and executes in a single Runtime.evaluate
  const r1 = await runtime.executeTool('ui_observe', {});
  assert.equal(r1.ok, true);
  assert.equal(createWorldCalls, 1);
  assert.equal(evalLog.length, 1);
  assert.equal(evalLog[0].contextId, 201);
  assert.ok(evalLog[0].expression.includes(OBSERVE_HELPER_KEY));
  assert.ok(evalLog[0].expression.includes('window.__hi0Refs'));
  assert.equal(typeof worldContexts.get(201)?.[OBSERVE_HELPER_KEY], 'function');
  assert.equal(mainWorldSandbox[OBSERVE_HELPER_KEY], undefined);

  // 2. Warm call (even with omitted targetId using default alias) sends compact invocation (< 120 bytes)
  const r2 = await runtime.executeTool('ui_observe', {});
  assert.equal(r2.ok, true);
  assert.equal(createWorldCalls, 1);
  assert.equal(evalLog.length, 2);
  assert.equal(evalLog[1].contextId, 201);
  assert.ok(evalLog[1].expression.includes(OBSERVE_HELPER_KEY));
  assert.equal(evalLog[1].expression.includes('deepQueryAllWithOffsets'), false);
  assert.ok(
    Buffer.byteLength(evalLog[1].expression, 'utf8') < 120,
    `Expected warm payload < 120 bytes, got ${Buffer.byteLength(evalLog[1].expression, 'utf8')}: ${evalLog[1].expression}`,
  );
  // Only the latest snapshot key remains in window.__hi0Refs
  const refsAfterR2 = (worldContexts.get(201)?.window as { __hi0Refs?: Record<string, unknown> })?.__hi0Refs ?? {};
  assert.deepEqual(Object.keys(refsAfterR2), ['s2']);

  // 3. Deleting globalThis[OBSERVE_HELPER_KEY] triggers missing-helper sentinel -> invalidates world & reinstalls
  runInContext(`delete globalThis.${OBSERVE_HELPER_KEY}`, worldContexts.get(201)!);
  const r3 = await runtime.executeTool('ui_observe', { targetId: 'tab-cache' });
  assert.equal(r3.ok, true);
  assert.equal(createWorldCalls, 2);
  assert.equal(evalLog.length, 4);
  assert.equal(evalLog[2].contextId, 201); // warm attempt returned sentinel
  assert.equal(evalLog[3].contextId, 202); // cold reinstall on fresh world
  assert.ok(evalLog[3].expression.includes('window.__hi0Refs'));
  assert.equal(typeof worldContexts.get(202)?.[OBSERVE_HELPER_KEY], 'function');

  // 4. Destroyed execution context on warm call invalidates world, reinstalls helper, and succeeds
  failStaleContextOnce = true;
  const r4 = await runtime.executeTool('ui_observe', { targetId: 'tab-cache' });
  assert.equal(r4.ok, true);
  assert.equal(createWorldCalls, 3);
  assert.equal(evalLog.length, 6);
  assert.equal(evalLog[4].contextId, 202); // warm attempt hit destroyed context
  assert.equal(evalLog[5].contextId, 203); // cold reinstall on fresh world

  // 5. Main-world fallback (no isolated world) must NOT pollute globalThis
  arbiter.takeover('human-fallback-check');
  arbiter.handback('human-fallback-check');
  failCreateWorld = true;
  const r5 = await runtime.executeTool('ui_observe', { targetId: 'tab-cache' });
  assert.equal(r5.ok, true);
  assert.equal(evalLog[evalLog.length - 1].contextId, undefined);
  assert.equal(mainWorldSandbox[OBSERVE_HELPER_KEY], undefined);
});

test('SENSITIVE_RECTS_PROBE_EXPRESSION filters non-sensitive inputs before layout reads and avoids querySelectorAll("*")', () => {
  type MockElement = {
    tagName: string;
    id: string;
    attrs: Record<string, string>;
    ownerDocument: MockRoot;
    shadowRoot?: MockRoot;
    contentDocument?: MockRoot;
    hasAttribute: (name: string) => boolean;
    getAttribute: (name: string) => string | null;
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  };
  type MockRoot = {
    ownerDocument: MockRoot | null;
    defaultView?: {
      getComputedStyle: (el: MockElement) => Record<string, string>;
    };
    querySelectorAll: (selector: string) => MockElement[];
    createTreeWalker?: (root: MockRoot, whatToShow: number) => { nextNode: () => MockElement | null };
  };

  const styleReads: string[] = [];
  const rectReads: string[] = [];
  const selectorsQueried: string[] = [];

  const makeMockEl = (opts: {
    label: string;
    tagName: string;
    id?: string;
    attrs?: Record<string, string>;
    rect?: { left: number; top: number; width: number; height: number };
    ownerDocument: MockRoot;
    shadowRoot?: MockRoot;
    contentDocument?: MockRoot;
  }): MockElement => {
    const attrs = opts.attrs ?? {};
    const rect = opts.rect ?? { left: 10, top: 20, width: 120, height: 30 };
    return {
      tagName: opts.tagName,
      id: opts.id ?? '',
      attrs,
      ownerDocument: opts.ownerDocument,
      shadowRoot: opts.shadowRoot,
      contentDocument: opts.contentDocument,
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
      getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      getBoundingClientRect: () => {
        rectReads.push(opts.label);
        return rect;
      },
    };
  };

  const makeWalker = (nodes: MockElement[]) => {
    let idx = 0;
    return {
      nextNode: () => (idx < nodes.length ? nodes[idx++] : null),
    };
  };

  const topDoc: MockRoot = {
    ownerDocument: null,
    querySelectorAll: () => [],
  };

  const topWin = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    scrollX: 15,
    scrollY: 40,
    getComputedStyle: (el: MockElement) => {
      styleReads.push(el.id || el.attrs.name || el.tagName);
      return { display: 'block', visibility: 'visible', borderLeftWidth: '2px', paddingLeft: '3px', borderTopWidth: '4px', paddingTop: '5px' };
    },
  };
  topDoc.defaultView = topWin;

  const ordinaryInputs: MockElement[] = [];
  for (let i = 0; i < 250; i++) {
    ordinaryInputs.push(
      makeMockEl({
        label: `checkbox-${i}`,
        tagName: 'INPUT',
        id: `cb-${i}`,
        attrs: { type: 'checkbox' },
        ownerDocument: topDoc,
      }),
    );
  }
  for (let i = 0; i < 20; i++) {
    ordinaryInputs.push(
      makeMockEl({
        label: `text-${i}`,
        tagName: 'INPUT',
        id: `txt-${i}`,
        attrs: { type: 'text', name: `field_${i}`, placeholder: `Enter value ${i}` },
        ownerDocument: topDoc,
      }),
    );
  }
  // Non-editable input with data-hi0-secret must still be excluded before layout reads
  const secretCheckbox = makeMockEl({
    label: 'secret-checkbox',
    tagName: 'INPUT',
    id: 'secret-cb',
    attrs: { type: 'checkbox', 'data-hi0-secret': '' },
    ownerDocument: topDoc,
  });
  // Single sensitive password field in top document
  const passwordInput = makeMockEl({
    label: 'password-input',
    tagName: 'INPUT',
    id: 'user-pw',
    attrs: { type: 'password' },
    rect: { left: 100, top: 200, width: 180, height: 24 },
    ownerDocument: topDoc,
  });

  const allTopMatched = [...ordinaryInputs, secretCheckbox, passwordInput];
  topDoc.querySelectorAll = (sel: string) => {
    selectorsQueried.push(sel);
    assert.notEqual(sel, '*', 'Probe must not call querySelectorAll("*")');
    return allTopMatched;
  };
  topDoc.createTreeWalker = (_root, whatToShow) => {
    assert.equal(whatToShow, 1);
    return makeWalker(allTopMatched);
  };

  const sandbox: Record<string, unknown> = {
    window: topWin,
    document: topDoc,
    NodeFilter: { SHOW_ELEMENT: 1 },
  };
  createContext(sandbox);

  const res = runInContext(`(${SENSITIVE_RECTS_PROBE_EXPRESSION})(false)`, sandbox) as {
    width: number;
    height: number;
    dpr: number;
    sensitiveRects: Array<{ x: number; y: number; width: number; height: number }>;
  };

  assert.equal(res.width, 1280);
  assert.equal(res.height, 800);
  assert.equal(res.dpr, 2);
  assert.deepEqual(structuredClone(res.sensitiveRects), [{ x: 200, y: 400, width: 360, height: 48 }]);
  assert.deepEqual(styleReads, ['user-pw']);
  assert.deepEqual(rectReads, ['password-input']);
  assert.equal(selectorsQueried.length, 1);
  assert.ok(selectorsQueried[0].includes(':not([type="checkbox" i])'));

  // Verify Shadow DOM, same-origin iframe (with frame defaultView), non-input data-secret, autocomplete, and fullPage offsets
  const iframeStyleReads: string[] = [];
  const iframeDoc: MockRoot = {
    ownerDocument: null,
    defaultView: {
      getComputedStyle: (el: MockElement) => {
        iframeStyleReads.push(el.id || el.attrs.name || el.tagName);
        return { display: 'inline-block', visibility: 'visible' };
      },
    },
    querySelectorAll: () => [],
  };
  const iframeSecret = makeMockEl({
    label: 'iframe-otp',
    tagName: 'INPUT',
    id: 'otp-field',
    attrs: { type: 'text', autocomplete: 'section-auth one-time-code' },
    rect: { left: 10, top: 20, width: 80, height: 22 },
    ownerDocument: iframeDoc,
  });
  iframeDoc.querySelectorAll = (sel: string) => {
    assert.notEqual(sel, '*');
    return [iframeSecret];
  };
  iframeDoc.createTreeWalker = () => makeWalker([iframeSecret]);

  const shadowRoot: MockRoot = {
    ownerDocument: topDoc,
    querySelectorAll: () => [],
  };
  const shadowSecretDiv = makeMockEl({
    label: 'shadow-secret-div',
    tagName: 'DIV',
    id: 'token-box',
    attrs: { 'data-secret': 'TRUE' },
    rect: { left: 5, top: 8, width: 90, height: 18 },
    ownerDocument: topDoc,
  });
  shadowRoot.querySelectorAll = (sel: string) => {
    assert.notEqual(sel, '*');
    return [shadowSecretDiv];
  };

  const shadowHost = makeMockEl({
    label: 'shadow-host',
    tagName: 'DIV',
    id: 'host',
    ownerDocument: topDoc,
    shadowRoot,
  });
  const iframeEl = makeMockEl({
    label: 'nested-iframe',
    tagName: 'IFRAME',
    id: 'frame-1',
    rect: { left: 50, top: 60, width: 300, height: 200 },
    ownerDocument: topDoc,
    contentDocument: iframeDoc,
  });

  const nestedDoc: MockRoot = {
    ownerDocument: null,
    defaultView: topWin,
    querySelectorAll: (sel: string) => {
      assert.notEqual(sel, '*');
      return [];
    },
    createTreeWalker: (root) => {
      if (root === shadowRoot) return makeWalker([shadowSecretDiv]);
      return makeWalker([shadowHost, iframeEl]);
    },
  };
  shadowRoot.ownerDocument = nestedDoc;
  shadowHost.ownerDocument = nestedDoc;
  iframeEl.ownerDocument = nestedDoc;
  shadowSecretDiv.ownerDocument = nestedDoc;

  const nestedSandbox: Record<string, unknown> = {
    window: topWin,
    document: nestedDoc,
    NodeFilter: { SHOW_ELEMENT: 1 },
  };
  createContext(nestedSandbox);

  const nestedRes = runInContext(`(${SENSITIVE_RECTS_PROBE_EXPRESSION})(true)`, nestedSandbox) as {
    sensitiveRects: Array<{ x: number; y: number; width: number; height: number }>;
  };

  // Shadow div: (5 + 0 + 15)*2 = 40, (8 + 0 + 40)*2 = 96, 90*2 = 180, 18*2 = 36
  // Iframe input: frame offset = (50 + 2 + 3 = 55, 60 + 4 + 5 = 69)
  //   x = (10 + 55 + 15)*2 = 160, y = (20 + 69 + 40)*2 = 258, w = 160, h = 44
  assert.deepEqual(structuredClone(nestedRes.sensitiveRects), [
    { x: 40, y: 96, width: 180, height: 36 },
    { x: 160, y: 258, width: 160, height: 44 },
  ]);
  assert.deepEqual(iframeStyleReads, ['otp-field']);
});

test('OBSERVE_EXPRESSION pre-filters non-matching interactive elements before layout, style, and innerText reads', () => {
  let nonMatchingRectReads = 0;
  let nonMatchingStyleReads = 0;
  let nonMatchingInnerTextReads = 0;
  let matchingRectReads = 0;
  let matchingStyleReads = 0;
  let matchingInnerTextReads = 0;

  const matchingEls = new Set<FakeDomEl>();
  const topDoc = makeFakeRoot({
    styleFor: (el) => {
      if (matchingEls.has(el)) {
        matchingStyleReads += 1;
      } else {
        nonMatchingStyleReads += 1;
      }
      return { display: 'block', visibility: 'visible', opacity: '1' };
    },
  });

  const nonMatchingBtn = makeFakeEl({
    tagName: 'button',
    textContent: 'Cancel Request',
    onRectRead: () => {
      nonMatchingRectReads += 1;
    },
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const nonMatchingLink = makeFakeEl({
    tagName: 'a',
    href: 'https://example.test/help',
    textContent: 'Help Center',
    onRectRead: () => {
      nonMatchingRectReads += 1;
    },
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const nonMatchingInput = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'text', placeholder: 'Search catalog', name: 'q' },
    textContent: '',
    onRectRead: () => {
      nonMatchingRectReads += 1;
    },
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const nonMatchingHeading = makeFakeEl({
    tagName: 'h2',
    textContent: 'Product Overview',
    onRectRead: () => {
      nonMatchingRectReads += 1;
    },
    onInnerTextRead: () => {
      nonMatchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  const matchingBtn = makeFakeEl({
    tagName: 'button',
    textContent: 'Submit Order',
    rect: { left: 40, top: 80, width: 140, height: 36 },
    onRectRead: () => {
      matchingRectReads += 1;
    },
    onInnerTextRead: () => {
      matchingInnerTextReads += 1;
    },
    ownerDocument: topDoc,
  });
  matchingEls.add(matchingBtn);

  const interactive = [nonMatchingBtn, nonMatchingLink, nonMatchingInput, nonMatchingHeading, matchingBtn];
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return interactive;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [];
    }
    return interactive;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  const res = runObserveInProcess(topDoc, fakeWindow, 'snap-pf-1', 60, 'Submit Order');
  assert.equal(nonMatchingRectReads, 0);
  assert.equal(nonMatchingStyleReads, 0);
  assert.equal(nonMatchingInnerTextReads, 0);
  assert.ok(matchingRectReads > 0);
  assert.ok(matchingStyleReads > 0);
  assert.ok(matchingInnerTextReads > 0);

  assert.deepEqual(
    res.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name, text: n.text })),
    [{ tag: 'button', role: 'button', name: 'Submit Order', text: 'Submit Order' }],
  );
  const refs = (fakeWindow.__hi0Refs as Record<string, Record<string, unknown>>)['snap-pf-1'];
  assert.deepEqual(Object.keys(refs), ['n1']);
  assert.equal(refs.n1, matchingBtn);
});

test('OBSERVE_EXPRESSION query pre-filter preserves parity for implicit roles, multi-word queries, indirect labels, canvas/svg, and [redacted]', () => {
  const topDoc = makeFakeRoot({});
  const byId = new Map<string, FakeDomEl>();
  topDoc.getElementById = (id: string) => byId.get(id) ?? null;

  // Implicit roles: link, heading, button (submit input)
  const docLink = makeFakeEl({
    tagName: 'a',
    href: 'https://example.test/billing/invoices',
    attrs: { href: 'https://example.test/billing/invoices' },
    textContent: 'API Guide',
    ownerDocument: topDoc,
  });
  const revHeading = makeFakeEl({
    tagName: 'h2',
    textContent: 'Quarterly Revenue',
    ownerDocument: topDoc,
  });
  const submitInput = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'submit' },
    value: 'Save Draft',
    textContent: '',
    ownerDocument: topDoc,
  });

  // Multi-word across newlines and field boundaries
  const multilineBtn = makeFakeEl({
    tagName: 'button',
    textContent: 'Deploy\n  Production',
    innerText: 'Deploy\nProduction',
    ownerDocument: topDoc,
  });

  // Indirect labels: aria-labelledby, <label for> (el.labels), wrapping <label> (el.closest('label'))
  const labelledByRef = makeFakeEl({
    tagName: 'span',
    id: 'lbl-account',
    textContent: 'Account Number',
    ownerDocument: topDoc,
  });
  byId.set('lbl-account', labelledByRef);
  const ariaLabelledInput = makeFakeEl({
    tagName: 'input',
    id: 'acc-input',
    attrs: { type: 'text', 'aria-labelledby': 'lbl-account' },
    textContent: '',
    ownerDocument: topDoc,
  });

  const forLabelEl = makeFakeEl({
    tagName: 'label',
    textContent: 'Accept Terms',
    ownerDocument: topDoc,
  });
  const forLabelCheckbox = makeFakeEl({
    tagName: 'input',
    id: 'terms-chk',
    attrs: { type: 'checkbox' },
    labels: [forLabelEl],
    textContent: '',
    ownerDocument: topDoc,
  });

  const wrapLabelCheckbox = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'checkbox' },
    closest: (sel: string) => (sel === 'label' ? wrapLabelEl : null),
    textContent: '',
    ownerDocument: topDoc,
  });
  const wrapLabelEl = makeFakeEl({
    tagName: 'label',
    textContent: 'Remember Device',
    querySelectorAll: (sel: string) => (sel === '*' ? [wrapLabelCheckbox] : []),
    ownerDocument: topDoc,
  });

  // Canvas and SVG nodes named via container heading
  const canvasHeading = makeFakeEl({
    tagName: 'h3',
    textContent: 'Revenue Trend',
    ownerDocument: topDoc,
  });
  const canvasContainer = makeFakeEl({
    tagName: 'div',
    textContent: '',
    querySelector: () => canvasHeading,
    ownerDocument: topDoc,
  });
  const chartCanvas = makeFakeEl({
    tagName: 'canvas',
    textContent: '',
    rect: { left: 20, top: 200, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? canvasContainer : null),
    ownerDocument: topDoc,
  });

  const svgHeading = makeFakeEl({
    tagName: 'h3',
    textContent: 'Latency Breakdown',
    ownerDocument: topDoc,
  });
  const svgContainer = makeFakeEl({
    tagName: 'div',
    textContent: '',
    querySelector: () => svgHeading,
    ownerDocument: topDoc,
  });
  const chartSvg = makeFakeEl({
    tagName: 'svg',
    textContent: '',
    rect: { left: 300, top: 200, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? svgContainer : null),
    ownerDocument: topDoc,
  });

  // Sensitive / password input for [redacted] queries
  const passwordInput = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'password', name: 'user_password', placeholder: 'Password' },
    value: 'SuperSecret123',
    textContent: '',
    ownerDocument: topDoc,
  });

  const interactive = [
    docLink,
    revHeading,
    submitInput,
    multilineBtn,
    ariaLabelledInput,
    forLabelCheckbox,
    wrapLabelCheckbox,
    chartCanvas,
    chartSvg,
    passwordInput,
  ];
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return interactive;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [];
    }
    if (sel === 'label') {
      return [wrapLabelEl];
    }
    if (sel === 'slot') {
      return [];
    }
    return interactive;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  // Implicit role queries
  const linkRes = runObserveInProcess(topDoc, fakeWindow, 's-link', 60, 'link api guide');
  assert.deepEqual(linkRes.nodes.map((n) => n.name), ['API Guide']);

  const hrefBoundaryRes = runObserveInProcess(topDoc, fakeWindow, 's-href', 60, 'api guide https://example.test/billing');
  assert.deepEqual(hrefBoundaryRes.nodes.map((n) => n.href), ['https://example.test/billing/invoices']);

  const headingRes = runObserveInProcess(topDoc, fakeWindow, 's-h2', 60, 'heading quarterly');
  assert.deepEqual(headingRes.nodes.map((n) => n.name), ['Quarterly Revenue']);

  const buttonRes = runObserveInProcess(topDoc, fakeWindow, 's-btn', 60, 'button save draft');
  assert.deepEqual(buttonRes.nodes.map((n) => n.name), ['Save Draft']);

  // Multi-word across newlines and role+name boundary
  const multiLineRes = runObserveInProcess(topDoc, fakeWindow, 's-ml', 60, 'button deploy production');
  assert.deepEqual(multiLineRes.nodes.map((n) => n.name), ['Deploy Production']);

  // Indirect labels
  const labelledByRes = runObserveInProcess(topDoc, fakeWindow, 's-lb', 60, 'account number');
  assert.deepEqual(labelledByRes.nodes.map((n) => n.name), ['Account Number']);

  const forLabelRes = runObserveInProcess(topDoc, fakeWindow, 's-for', 60, 'checkbox accept terms');
  assert.deepEqual(forLabelRes.nodes.map((n) => n.name), ['Accept Terms']);

  const wrapLabelRes = runObserveInProcess(topDoc, fakeWindow, 's-wrap', 60, 'remember device');
  assert.deepEqual(wrapLabelRes.nodes.map((n) => n.name), ['Remember Device']);

  // Canvas & SVG
  const canvasRes = runObserveInProcess(topDoc, fakeWindow, 's-canvas', 60, 'revenue trend canvas');
  assert.deepEqual(canvasRes.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name })), [
    { tag: 'canvas', role: 'chart', name: 'Revenue Trend canvas' },
  ]);

  const svgRes = runObserveInProcess(topDoc, fakeWindow, 's-svg', 60, 'latency breakdown svg');
  assert.deepEqual(svgRes.nodes.map((n) => ({ tag: n.tag, role: n.role, name: n.name })), [
    { tag: 'svg', role: 'chart', name: 'Latency Breakdown svg' },
  ]);

  // [redacted] queries match sensitive field while raw secret does not
  const redactedRes = runObserveInProcess(topDoc, fakeWindow, 's-red', 60, '[redacted]');
  assert.deepEqual(redactedRes.nodes.map((n) => ({ tag: n.tag, value: n.value, redacted: n.redacted })), [
    { tag: 'input', value: '[redacted]', redacted: true },
  ]);

  const multiWordRedactedRes = runObserveInProcess(topDoc, fakeWindow, 's-red2', 60, 'password [redacted]');
  assert.deepEqual(multiWordRedactedRes.nodes.map((n) => ({ tag: n.tag, value: n.value, redacted: n.redacted })), [
    { tag: 'input', value: '[redacted]', redacted: true },
  ]);

  const rawSecretRes = runObserveInProcess(topDoc, fakeWindow, 's-sec', 60, 'SuperSecret123');
  assert.equal(rawSecretRes.nodes.length, 0);
});

test('OBSERVE_EXPRESSION pre-filter short-circuits label and slot DOM queries on non-matching entries while preserving whitespace aria-label fallback and shadow slots', () => {
  const topDoc = makeFakeRoot({});

  let ariaLabelledLabelsReads = 0;
  let ariaLabelledClosestCalls = 0;
  let ariaLabelledSlotQueries = 0;
  let ariaLabelledRectReads = 0;

  const ariaLabelledBtn = makeFakeEl({
    tagName: 'button',
    attrs: { 'aria-label': 'Export CSV' },
    textContent: 'Export',
    firstElementChild: null,
    labels: [
      makeFakeEl({
        tagName: 'label',
        textContent: 'Hidden Label Text',
        ownerDocument: topDoc,
      }),
    ],
    onLabelsRead: () => {
      ariaLabelledLabelsReads += 1;
    },
    closest: (sel: string) => {
      if (sel === 'label') ariaLabelledClosestCalls += 1;
      return null;
    },
    querySelector: (sel: string) => {
      if (sel === 'slot') ariaLabelledSlotQueries += 1;
      return null;
    },
    onRectRead: () => {
      ariaLabelledRectReads += 1;
    },
    ownerDocument: topDoc,
  });

  // Leaf element without aria-label: still skips querySelector('slot') when firstElementChild is null
  let leafSlotQueries = 0;
  let leafRectReads = 0;
  const leafLink = makeFakeEl({
    tagName: 'a',
    href: 'https://example.test/docs',
    attrs: { href: 'https://example.test/docs' },
    textContent: 'Documentation',
    firstElementChild: null,
    querySelector: (sel: string) => {
      if (sel === 'slot') leafSlotQueries += 1;
      return null;
    },
    onRectRead: () => {
      leafRectReads += 1;
    },
    ownerDocument: topDoc,
  });

  // Whitespace-only aria-label must NOT short-circuit el.labels or el.closest('label')
  let wsForLabelsReads = 0;
  const wsForLabelEl = makeFakeEl({
    tagName: 'label',
    textContent: 'Billing Address',
    ownerDocument: topDoc,
  });
  const wsForLabelInput = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'text', 'aria-label': '   \t\n ' },
    textContent: '',
    firstElementChild: null,
    labels: [wsForLabelEl],
    onLabelsRead: () => {
      wsForLabelsReads += 1;
    },
    ownerDocument: topDoc,
  });

  let wsWrapClosestCalls = 0;
  const wsWrapCheckbox = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'checkbox', 'aria-label': '   ' },
    textContent: '',
    firstElementChild: null,
    closest: (sel: string) => {
      if (sel === 'label') {
        wsWrapClosestCalls += 1;
        return wsWrapLabelEl;
      }
      return null;
    },
    ownerDocument: topDoc,
  });
  const wsWrapLabelEl = makeFakeEl({
    tagName: 'label',
    textContent: 'Enable Notifications',
    querySelectorAll: (sel: string) => (sel === '*' ? [wsWrapCheckbox] : []),
    ownerDocument: topDoc,
  });

  // Shadow-DOM slotted descendant must bypass pre-filter via slotAncestors without per-candidate querySelector('slot')
  let lightSlotQueries = 0;
  const slottedBtn = makeFakeEl({
    tagName: 'button',
    textContent: '',
    innerText: 'Slotted Confirm',
    querySelector: (sel: string) => {
      if (sel === 'slot') {
        lightSlotQueries += 1;
        return slotChild;
      }
      return null;
    },
    ownerDocument: topDoc,
  });
  const slotChild = makeFakeEl({
    tagName: 'slot',
    textContent: '',
    parentElement: slottedBtn,
    ownerDocument: topDoc,
  });
  slottedBtn.firstElementChild = slotChild;
  const slottedShadowRoot = makeFakeRoot({
    ownerDocument: topDoc,
    interactive: [slottedBtn],
    allElements: [slottedBtn, slotChild],
    slots: [slotChild],
  });
  const slottedShadowHost = makeFakeEl({
    tagName: 'div',
    textContent: '',
    shadowRoot: slottedShadowRoot,
    ownerDocument: topDoc,
  });
  slottedShadowRoot.host = slottedShadowHost;

  // Shadow-DOM host with slotted shadowRoot must bypass pre-filter via shadowRootsWithSlots
  let shadowSlotQueries = 0;
  const shadowSlotEl = makeFakeEl({
    tagName: 'slot',
    textContent: '',
    ownerDocument: topDoc,
  });
  const shadowRoot = makeFakeRoot({
    ownerDocument: topDoc,
    slots: [shadowSlotEl],
  });
  shadowRoot.querySelector = (sel: string) => {
    if (sel === 'slot') {
      shadowSlotQueries += 1;
      return shadowSlotEl;
    }
    return null;
  };
  const shadowHostBtn = makeFakeEl({
    tagName: 'button',
    attrs: { 'aria-label': 'Host Action' },
    textContent: '',
    innerText: 'Projected Shadow Action',
    firstElementChild: null,
    shadowRoot,
    ownerDocument: topDoc,
  });
  shadowRoot.host = shadowHostBtn;

  const interactive = [
    ariaLabelledBtn,
    leafLink,
    wsForLabelInput,
    wsWrapCheckbox,
    shadowHostBtn,
  ];
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return [...interactive, slottedShadowHost];
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [];
    }
    if (sel === 'label') {
      return [wsWrapLabelEl];
    }
    if (sel === 'slot') {
      return [];
    }
    return interactive;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  // Non-matching query: aria-labelled leaf skips labels, closest('label'), querySelector('slot'), and rect reads
  const missRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-miss', 60, 'NonExistentQuery');
  assert.equal(missRes.nodes.length, 0);
  assert.equal(ariaLabelledLabelsReads, 0);
  assert.equal(ariaLabelledClosestCalls, 0);
  assert.equal(ariaLabelledSlotQueries, 0);
  assert.equal(ariaLabelledRectReads, 0);
  assert.equal(leafSlotQueries, 0);
  assert.equal(leafRectReads, 0);
  assert.ok(wsForLabelsReads > 0);
  assert.ok(wsWrapClosestCalls > 0);
  assert.equal(lightSlotQueries, 0);
  assert.equal(shadowSlotQueries, 0);

  // Matching aria-label succeeds without consulting overridden label text
  ariaLabelledLabelsReads = 0;
  ariaLabelledClosestCalls = 0;
  ariaLabelledSlotQueries = 0;
  const ariaMatch = runObserveInProcess(topDoc, fakeWindow, 's-sc-aria', 60, 'button export csv');
  assert.deepEqual(ariaMatch.nodes.map((n) => n.name), ['Export CSV']);
  assert.equal(ariaLabelledLabelsReads, 0);
  assert.equal(ariaLabelledClosestCalls, 0);
  assert.equal(ariaLabelledSlotQueries, 0);

  // Overridden <label> text does not match when non-empty aria-label takes precedence
  const overriddenLabelRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-overridden', 60, 'Hidden Label Text');
  assert.equal(overriddenLabelRes.nodes.length, 0);

  // Whitespace-only aria-label falls back to el.labels and el.closest('label')
  const wsForRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-ws-for', 60, 'billing address');
  assert.deepEqual(wsForRes.nodes.map((n) => n.name), ['Billing Address']);

  const wsWrapRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-ws-wrap', 60, 'checkbox enable notifications');
  assert.deepEqual(wsWrapRes.nodes.map((n) => n.name), ['Enable Notifications']);

  // Light-DOM and shadow-DOM slotted buttons bypass pre-filter and match innerText
  const lightSlotRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-light-slot', 60, 'slotted confirm');
  assert.deepEqual(lightSlotRes.nodes.map((n) => n.text), ['Slotted Confirm']);

  const shadowSlotRes = runObserveInProcess(topDoc, fakeWindow, 's-sc-shadow-slot', 60, 'projected shadow action');
  assert.deepEqual(shadowSlotRes.nodes.map((n) => n.text), ['Projected Shadow Action']);
});

test('OBSERVE_EXPRESSION concatenated quickHay preserves multi-token boundary matches across fields', () => {
  const topDoc = makeFakeRoot({});

  const multiFieldInput = makeFakeEl({
    tagName: 'input',
    id: 'promo-id',
    attrs: {
      type: 'text',
      'aria-label': 'Coupon',
      placeholder: 'EnterCode',
      title: 'DiscountField',
      name: 'voucher_field',
    },
    value: 'SAVE20',
    textContent: '',
    firstElementChild: null,
    ownerDocument: topDoc,
  });

  const multiFieldLink = makeFakeEl({
    tagName: 'a',
    id: 'invoice-link',
    href: 'https://example.test/orders/42',
    attrs: {
      href: '/orders/42',
      title: 'OrderSummary',
    },
    textContent: 'DownloadPDF',
    firstElementChild: null,
    ownerDocument: topDoc,
  });

  const interactive = [multiFieldInput, multiFieldLink];
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return interactive;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') {
      return [];
    }
    return interactive;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  // Multi-token across role + aria-label + value + name
  const inputMatch = runObserveInProcess(topDoc, fakeWindow, 's-qh-1', 60, 'input coupon save20 voucher_field');
  assert.deepEqual(inputMatch.nodes.map((n) => ({ name: n.name, value: n.value })), [
    { name: 'Coupon', value: 'SAVE20' },
  ]);

  // Multi-token across role + title + textContent + href
  const linkMatch = runObserveInProcess(
    topDoc,
    fakeWindow,
    's-qh-2',
    60,
    'link ordersummary downloadpdf https://example.test/orders/42',
  );
  assert.deepEqual(linkMatch.nodes.map((n) => ({ name: n.name, text: n.text, href: n.href })), [
    { name: 'OrderSummary', text: 'DownloadPDF', href: 'https://example.test/orders/42' },
  ]);

  // Adjacent fields must be space-separated so boundary concatenation does not create false tokens
  const gluedTokens = runObserveInProcess(topDoc, fakeWindow, 's-qh-3', 60, 'inputcoupon');
  assert.equal(gluedTokens.nodes.length, 0);
});

test('all migrated CDP helper keys are deterministic, distinct, version on source changes, and preserve thin wrappers', () => {
  const entries = [
    { prefix: '__hi0Observe', key: OBSERVE_HELPER_KEY, expr: OBSERVE_EXPRESSION },
    { prefix: '__hi0ScrollRef', key: SCROLL_REF_INTO_VIEW_HELPER_KEY, expr: SCROLL_REF_INTO_VIEW_EXPRESSION },
    { prefix: '__hi0SensitiveRects', key: SENSITIVE_RECTS_PROBE_HELPER_KEY, expr: SENSITIVE_RECTS_PROBE_EXPRESSION },
    { prefix: '__hi0WaitCond', key: CDP_WAIT_CONDITION_HELPER_KEY, expr: CDP_WAIT_CONDITION_EXPRESSION },
    { prefix: '__hi0PostSettle', key: CDP_POST_ACTION_SETTLE_HELPER_KEY, expr: CDP_POST_ACTION_SETTLE_EXPRESSION },
    { prefix: '__hi0NavSettle', key: CDP_NAVIGATE_SETTLE_HELPER_KEY, expr: CDP_NAVIGATE_SETTLE_EXPRESSION },
    { prefix: '__hi0DetectSecret', key: DETECT_DOM_SECRET_FIELD_HELPER_KEY, expr: DETECT_DOM_SECRET_FIELD_EXPRESSION },
    {
      prefix: '__hi0ClearSecret',
      key: CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
      expr: CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION,
    },
  ];

  const seenKeys = new Set<string>();
  for (const { prefix, key, expr } of entries) {
    assert.match(key, new RegExp(`^${prefix}_[0-9a-f]{12}$`));
    assert.equal(buildCdpHelperKey(prefix, expr), key);
    const mutated = buildCdpHelperKey(prefix, `${expr}\n// bump`);
    assert.match(mutated, new RegExp(`^${prefix}_[0-9a-f]{12}$`));
    assert.notEqual(mutated, key);
    assert.equal(seenKeys.has(key), false, `Duplicate helper key: ${key}`);
    seenKeys.add(key);
  }

  // Thin wrapper compatibility checks
  assert.equal(
    buildDetectDomSecretFieldExpr(),
    `(${DETECT_DOM_SECRET_FIELD_EXPRESSION})(null)`,
  );
  assert.equal(
    buildDetectDomSecretFieldExpr({ x: 12.6, y: 34.2 }),
    `(${DETECT_DOM_SECRET_FIELD_EXPRESSION})({ x: 13, y: 34 })`,
  );
});

test('hot CDP scripts (ui_act, ui_type, ui_screenshot, ui_wait, ui_navigate) cache lazily per isolated world, recover on deletion/destruction, and isolate main world', async () => {
  const arbiter = new InputArbiter();
  let createWorldCalls = 0;
  let nextContextId = 400;
  let failStaleContextOnce = false;
  let failCreateWorld = false;
  const evalLog: Array<{ contextId?: number; expression: string }> = [];
  const worldContexts = new Map<number, Record<string, unknown>>();
  // Minimal valid 1x1 transparent PNG (base64)
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const makeRichSandbox = () => {
    const fakeInput: Record<string, unknown> = {
      tagName: 'INPUT',
      id: 'email-input',
      type: 'text',
      value: 'old-value',
      isConnected: true,
      innerText: '',
      textContent: '',
      children: [],
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === 'type' ? 'text' : name === 'name' ? 'email' : null),
      getBoundingClientRect: () => ({ left: 20, top: 20, right: 220, bottom: 52, width: 200, height: 32 }),
      closest: () => null,
      getRootNode: () => fakeDoc,
      ownerDocument: null as unknown,
      contains: () => false,
      scrollIntoView: () => {},
      dispatchEvent: () => true,
    };
    const fakeDoc: Record<string, unknown> = {
      title: 'Hot Scripts Cache Test',
      readyState: 'complete',
      activeElement: fakeInput,
      body: { innerText: 'Ready Dashboard' },
      documentElement: {},
      querySelectorAll: (sel: string) => (sel === '*' || sel.includes('input') ? [fakeInput] : [fakeInput]),
      querySelector: (sel: string) => (sel === '#ready' ? fakeInput : null),
      getElementById: () => null,
      elementFromPoint: () => fakeInput,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    fakeInput.ownerDocument = fakeDoc;
    const fakeWin: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1,
      scrollX: 0,
      scrollY: 0,
      location: { href: 'https://example.com/app' },
      getComputedStyle: () => ({ visibility: 'visible', display: 'inline-block', opacity: '1', pointerEvents: 'auto' }),
      addEventListener: () => {},
      removeEventListener: () => {},
      scrollBy: () => {},
    };
    fakeDoc.defaultView = fakeWin;
    const sandbox: Record<string, unknown> = {
      window: fakeWin,
      document: fakeDoc,
      location: fakeWin.location,
      CSS: { escape: (s: string) => s },
      Event: class FakeEvent {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    createContext(sandbox);
    return sandbox;
  };

  const mainWorldSandbox = makeRichSandbox();

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-hot', type: 'page', title: 'Hot Scripts Cache Test', url: 'https://example.com/app', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-hot',
          result: { frameTree: { frame: { id: 'frame-hot' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        if (failCreateWorld) {
          return { ok: false, targetId: targetId ?? 'tab-hot', error: 'Isolated world unavailable' };
        }
        createWorldCalls += 1;
        nextContextId += 1;
        worldContexts.set(nextContextId, makeRichSandbox());
        return {
          ok: true,
          targetId: targetId ?? 'tab-hot',
          result: { executionContextId: nextContextId } as T,
        };
      }
      if (method === 'Page.captureScreenshot') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-hot',
          result: { data: tinyPngBase64 } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        const ctxId = typeof params?.contextId === 'number' ? params.contextId : undefined;
        const expression = String(params?.expression ?? '');
        evalLog.push({ contextId: ctxId, expression });
        if (failStaleContextOnce) {
          failStaleContextOnce = false;
          return {
            ok: false,
            targetId: targetId ?? 'tab-hot',
            error: 'Execution context was destroyed.',
          };
        }
        const sandbox = ctxId !== undefined ? worldContexts.get(ctxId) : mainWorldSandbox;
        assert.ok(sandbox, `Expected sandbox for contextId=${String(ctxId)}`);
        const value = await runInContext(expression, sandbox);
        return {
          ok: true,
          targetId: targetId ?? 'tab-hot',
          result: { result: { value } } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-hot', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // Helper to assert warm call payload is compact (< 160 bytes) and omits source body
  const assertWarmCall = (helperKey: string, bodyMarker: string, calls: Array<{ contextId?: number; expression: string }>) => {
    const matching = calls.filter((c) => c.expression.includes(helperKey));
    assert.ok(matching.length >= 1, `Expected at least 1 call for ${helperKey}`);
    const last = matching[matching.length - 1];
    assert.equal(last.expression.includes(bodyMarker), false, `Warm call for ${helperKey} must omit helper body`);
    assert.ok(
      Buffer.byteLength(last.expression, 'utf8') < 160,
      `Expected warm payload < 160 bytes for ${helperKey}, got ${Buffer.byteLength(last.expression, 'utf8')}: ${last.expression}`,
    );
  };

  // 1. Observe to get a valid CDP ref (@e1) on isolated world 401
  const obs = await runtime.executeTool('ui_observe', { targetId: 'tab-hot' });
  assert.equal(obs.ok, true);
  assert.equal(createWorldCalls, 1);
  const ref = ((obs.data as { nodes?: Array<{ ref?: string }> })?.nodes?.[0]?.ref) as string;
  assert.ok(ref, 'Expected observed ref');

  // 2. ui_act fill (cold install + warm reuse for SCROLL_REF_INTO_VIEW, CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD, CDP_POST_ACTION_SETTLE)
  const act1 = await runtime.executeTool('ui_act', { action: 'fill', ref, text: 'a@b.com', targetId: 'tab-hot' });
  assert.equal(act1.ok, true);
  const w401 = worldContexts.get(401)!;
  assert.equal(typeof w401[SCROLL_REF_INTO_VIEW_HELPER_KEY], 'function');
  assert.equal(typeof w401[CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY], 'function');
  assert.equal(typeof w401[CDP_POST_ACTION_SETTLE_HELPER_KEY], 'function');

  const logBeforeAct2 = evalLog.length;
  const act2 = await runtime.executeTool('ui_act', { action: 'fill', ref, text: 'c@d.com', targetId: 'tab-hot' });
  assert.equal(act2.ok, true);
  const act2Calls = evalLog.slice(logBeforeAct2);
  assertWarmCall(SCROLL_REF_INTO_VIEW_HELPER_KEY, 'getAncestorFrames', act2Calls);
  assertWarmCall(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY, 'classifyDomSecretElement', act2Calls);
  assertWarmCall(CDP_POST_ACTION_SETTLE_HELPER_KEY, 'isComboboxFill', act2Calls);

  // 3. ui_act fill by coordinates (cold + warm for DETECT_DOM_SECRET_FIELD with coords)
  const fillCoord1 = await runtime.executeTool('ui_act', { action: 'fill', x: 50, y: 30, text: 'hi', targetId: 'tab-hot' });
  assert.equal(fillCoord1.ok, true);
  assert.equal(typeof w401[DETECT_DOM_SECRET_FIELD_HELPER_KEY], 'function');

  const logBeforeFillCoord2 = evalLog.length;
  const fillCoord2 = await runtime.executeTool('ui_act', { action: 'fill', x: 50, y: 30, text: 'yo', targetId: 'tab-hot' });
  assert.equal(fillCoord2.ok, true);
  assertWarmCall(DETECT_DOM_SECRET_FIELD_HELPER_KEY, 'classifyDomSecretElement', evalLog.slice(logBeforeFillCoord2));

  // 4. ui_type (already warm for DETECT_DOM_SECRET_FIELD on same isolated world)
  const logBeforeType = evalLog.length;
  const typeRes = await runtime.executeTool('ui_type', { text: 'hello', targetId: 'tab-hot' });
  assert.equal(typeRes.ok, true);
  assertWarmCall(DETECT_DOM_SECRET_FIELD_HELPER_KEY, 'classifyDomSecretElement', evalLog.slice(logBeforeType));

  // 5. ui_screenshot (cold + warm for SENSITIVE_RECTS_PROBE)
  const shot1 = await runtime.executeTool('ui_screenshot', { targetId: 'tab-hot', format: 'jpeg' });
  assert.equal(shot1.ok, true);
  assert.equal(typeof w401[SENSITIVE_RECTS_PROBE_HELPER_KEY], 'function');

  const logBeforeShot2 = evalLog.length;
  const shot2 = await runtime.executeTool('ui_screenshot', { targetId: 'tab-hot', format: 'png' });
  assert.equal(shot2.ok, true);
  assertWarmCall(SENSITIVE_RECTS_PROBE_HELPER_KEY, 'devicePixelRatio', evalLog.slice(logBeforeShot2));

  // 6. ui_wait (cold + warm for CDP_WAIT_CONDITION)
  const wait1 = await runtime.executeTool('ui_wait', { targetId: 'tab-hot', text: 'Ready Dashboard', timeoutMs: 500 });
  assert.equal(wait1.ok, true);
  assert.equal(typeof w401[CDP_WAIT_CONDITION_HELPER_KEY], 'function');

  const logBeforeWait2 = evalLog.length;
  const wait2 = await runtime.executeTool('ui_wait', { targetId: 'tab-hot', selector: '#ready', timeoutMs: 500 });
  assert.equal(wait2.ok, true);
  assertWarmCall(CDP_WAIT_CONDITION_HELPER_KEY, 'collectNestedRoots', evalLog.slice(logBeforeWait2));

  // 7. Missing-helper sentinel recovery on a migrated helper (SENSITIVE_RECTS_PROBE)
  runInContext(`delete globalThis.${SENSITIVE_RECTS_PROBE_HELPER_KEY}`, w401);
  const worldsBeforeDelete = createWorldCalls;
  const shotRecover = await runtime.executeTool('ui_screenshot', { targetId: 'tab-hot', format: 'jpeg' });
  assert.equal(shotRecover.ok, true);
  assert.equal(createWorldCalls, worldsBeforeDelete + 1);
  assert.equal(typeof worldContexts.get(nextContextId)?.[SENSITIVE_RECTS_PROBE_HELPER_KEY], 'function');

  // 8. Destroyed execution context recovery on a migrated helper (CDP_WAIT_CONDITION)
  const waitInstall = await runtime.executeTool('ui_wait', { targetId: 'tab-hot', text: 'Ready Dashboard', timeoutMs: 500 });
  assert.equal(waitInstall.ok, true);
  const worldsBeforeDestroy = createWorldCalls;
  failStaleContextOnce = true;
  const waitRecover = await runtime.executeTool('ui_wait', { targetId: 'tab-hot', text: 'Ready Dashboard', timeoutMs: 500 });
  assert.equal(waitRecover.ok, true);
  assert.equal(createWorldCalls, worldsBeforeDestroy + 1);
  assert.equal(typeof worldContexts.get(nextContextId)?.[CDP_WAIT_CONDITION_HELPER_KEY], 'function');

  // 9. app_window navigate installs CDP_NAVIGATE_SETTLE_HELPER_KEY on the post-navigation isolated world
  const navRes = await runtime.executeTool('app_window', {
    action: 'navigate',
    url: 'https://example.com/next',
    targetId: 'tab-hot',
  });
  assert.equal(navRes.ok, true);
  assert.equal(typeof worldContexts.get(nextContextId)?.[CDP_NAVIGATE_SETTLE_HELPER_KEY], 'function');

  // 10. Main-world fallback must NOT install any migrated helper on main-world globalThis
  arbiter.takeover('main-world-isolation-check');
  arbiter.handback('main-world-isolation-check');
  failCreateWorld = true;
  const fbShot = await runtime.executeTool('ui_screenshot', { targetId: 'tab-hot', format: 'jpeg' });
  assert.equal(fbShot.ok, true);
  const fbWait = await runtime.executeTool('ui_wait', { targetId: 'tab-hot', text: 'Ready Dashboard', timeoutMs: 500 });
  assert.equal(fbWait.ok, true);
  const fbType = await runtime.executeTool('ui_type', { text: 'ok', targetId: 'tab-hot' });
  assert.equal(fbType.ok, true);
  const fbFill = await runtime.executeTool('ui_act', { action: 'fill', x: 50, y: 30, text: 'ok', targetId: 'tab-hot' });
  assert.equal(fbFill.ok, true);
  const fbNav = await runtime.executeTool('app_window', {
    action: 'navigate',
    url: 'https://example.com/final',
    targetId: 'tab-hot',
  });
  assert.equal(fbNav.ok, true);

  for (const key of [
    OBSERVE_HELPER_KEY,
    SCROLL_REF_INTO_VIEW_HELPER_KEY,
    SENSITIVE_RECTS_PROBE_HELPER_KEY,
    CDP_WAIT_CONDITION_HELPER_KEY,
    CDP_POST_ACTION_SETTLE_HELPER_KEY,
    CDP_NAVIGATE_SETTLE_HELPER_KEY,
    DETECT_DOM_SECRET_FIELD_HELPER_KEY,
    CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
  ]) {
    assert.equal(mainWorldSandbox[key], undefined, `Main-world globalThis must not contain ${key}`);
  }
});

test('regression: mcp-runtime routes all migrated hot CDP scripts through evalPageHelper instead of raw evalPage', () => {
  const src = readFileSync(new URL('../src/mcp-runtime.ts', import.meta.url), 'utf8');
  const migratedSymbols = [
    'SCROLL_REF_INTO_VIEW_EXPRESSION',
    'SENSITIVE_RECTS_PROBE_EXPRESSION',
    'CDP_WAIT_CONDITION_EXPRESSION',
    'CDP_POST_ACTION_SETTLE_EXPRESSION',
    'CDP_NAVIGATE_SETTLE_EXPRESSION',
    'DETECT_DOM_SECRET_FIELD_EXPRESSION',
    'CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION',
    'buildDetectDomSecretFieldExpr',
  ];

  // Extract balanced-parenthesis argument spans for every raw `evalPage(` / `evalPage<...>(...)` call
  const callHeaderRe = /\bevalPage(?:<[^>;]*>)?\s*\(/g;
  let headerMatch: RegExpExecArray | null;
  while ((headerMatch = callHeaderRe.exec(src)) !== null) {
    const startIdx = headerMatch.index;
    // Skip declaration site (`async function evalPage` / `const evalPage =`)
    const prefixBefore = src.slice(Math.max(0, startIdx - 24), startIdx);
    if (/\bfunction\s+$/.test(prefixBefore)) continue;
    let depth = 1;
    let pos = startIdx + headerMatch[0].length;
    while (pos < src.length && depth > 0) {
      const ch = src[pos];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      pos += 1;
    }
    const snippet = src.slice(startIdx, pos);
    for (const sym of migratedSymbols) {
      assert.equal(
        snippet.includes(sym),
        false,
        `Migrated CDP helper "${sym}" reverted to raw evalPage: ${snippet.slice(0, 140)}`,
      );
    }
  }
});

test('ui_type batches clear, multi-line text, and submit into one cdpBatch call and slices above MAX_CDP_BATCH_SLICE', async () => {
  const arbiter = new InputArbiter();
  const batchCalls: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string; cdpPort?: number }> = [];
  const singleInputCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const evalExprs: string[] = [];

  const summarize = (cmd: CdpBatchCommand): string => {
    if (cmd.method === 'Input.insertText') {
      return `insertText:${String(cmd.params?.text ?? '')}`;
    }
    if (cmd.method === 'Input.dispatchKeyEvent') {
      const mod = typeof cmd.params?.modifiers === 'number' ? `+m${cmd.params.modifiers}` : '';
      return `key:${String(cmd.params?.type ?? '')}:${String(cmd.params?.key ?? '')}${mod}`;
    }
    return cmd.method;
  };

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-type', type: 'page', title: 'Editor', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
        singleInputCalls.push({ method, params });
      }
      if (method === 'Runtime.evaluate') {
        evalExprs.push(String(params?.expression ?? ''));
        return {
          ok: true,
          targetId: targetId ?? 'tab-type',
          result: { result: { value: { protected: false } } } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-type', result: {} as T };
    },
    cdpBatch: async (commands, targetId, cdpPort) => {
      batchCalls.push({ commands, targetId, cdpPort });
      return {
        ok: true,
        targetId: targetId ?? 'tab-type',
        results: commands.map(() => ({})),
      };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });

  // 1. clear + multi-line (with CRLF + blank line) + submit pipelines into 1 cdpBatch call
  const multiRes = await runtime.executeTool('ui_type', {
    channel: 'cdp',
    targetId: 'tab-type',
    clear: true,
    text: 'hello\r\nworld\n\nlast',
    submit: true,
  });
  assert.equal(multiRes.ok, true);
  assert.equal(batchCalls.length, 1);
  assert.equal(batchCalls[0].targetId, 'tab-type');
  assert.equal(singleInputCalls.length, 0);
  assert.equal(evalExprs.length, 1); // atomic secret-field check + DOM clear helper
  assert.deepEqual(batchCalls[0].commands.map(summarize), [
    'key:keyDown:a+m2',
    'key:keyUp:a+m2',
    'key:keyDown:Backspace',
    'key:keyUp:Backspace',
    'insertText:hello',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
    'insertText:world',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
    'insertText:last',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
  ]);
  assert.deepEqual(batchCalls[0].commands[0].params?.commands, ['SelectAll']);

  // 2. Large multi-line input (> 32 commands) slices at MAX_CDP_BATCH_SLICE while preserving FIFO order
  const prevBatchCount = batchCalls.length;
  const manyLines = Array.from({ length: 15 }, (_, idx) => `line-${idx + 1}`);
  const largeRes = await runtime.executeTool('ui_type', {
    channel: 'cdp',
    targetId: 'tab-type',
    clear: true,
    text: manyLines.join('\n'),
    submit: true,
  });
  assert.equal(largeRes.ok, true);
  assert.equal(singleInputCalls.length, 0);

  const largeSlices = batchCalls.slice(prevBatchCount);
  // 4 (clear) + 15 (insertText) + 14*2 (line-break Enter) + 2 (submit Enter) = 49 commands -> [32, 17]
  assert.deepEqual(
    largeSlices.map((s) => s.commands.length),
    [32, 17],
  );
  const expectedLargeOrder: string[] = [
    'key:keyDown:a+m2',
    'key:keyUp:a+m2',
    'key:keyDown:Backspace',
    'key:keyUp:Backspace',
  ];
  for (let i = 0; i < manyLines.length; i += 1) {
    expectedLargeOrder.push(`insertText:${manyLines[i]}`);
    if (i < manyLines.length - 1) {
      expectedLargeOrder.push('key:keyDown:Enter', 'key:keyUp:Enter');
    }
  }
  expectedLargeOrder.push('key:keyDown:Enter', 'key:keyUp:Enter');
  assert.deepEqual(
    largeSlices.flatMap((s) => s.commands.map(summarize)),
    expectedLargeOrder,
  );

  // 3. Empty text with clear=false and submit=false skips cdpBatch completely
  const countBeforeEmpty = batchCalls.length;
  const emptyRes = await runtime.executeTool('ui_type', {
    channel: 'cdp',
    targetId: 'tab-type',
    clear: false,
    text: '',
    submit: false,
  });
  assert.equal(emptyRes.ok, true);
  assert.equal(batchCalls.length, countBeforeEmpty);
  assert.equal(singleInputCalls.length, 0);
});

test('ui_type falls back to sequential cdpCommand dispatch in exact order when cdpBatch is absent', async () => {
  const arbiter = new InputArbiter();
  const inputCalls: string[] = [];

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-seq', type: 'page', title: 'Editor', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Input.insertText') {
        inputCalls.push(`insertText:${String(params?.text ?? '')}`);
      } else if (method === 'Input.dispatchKeyEvent') {
        const mod = typeof params?.modifiers === 'number' ? `+m${params.modifiers}` : '';
        inputCalls.push(`key:${String(params?.type ?? '')}:${String(params?.key ?? '')}${mod}`);
      } else if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: targetId ?? 'tab-seq',
          result: { result: { value: { protected: false } } } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'tab-seq', result: {} as T };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });
  const res = await runtime.executeTool('ui_type', {
    channel: 'cdp',
    targetId: 'tab-seq',
    clear: true,
    text: 'first\nsecond',
    submit: true,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(inputCalls, [
    'key:keyDown:a+m2',
    'key:keyUp:a+m2',
    'key:keyDown:Backspace',
    'key:keyUp:Backspace',
    'insertText:first',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
    'insertText:second',
    'key:keyDown:Enter',
    'key:keyUp:Enter',
  ]);
});

test('cdp-dom-engine resolveAccessibleName names icon-only SVG close buttons inside modal dialogs', () => {
  const topDoc = makeFakeRoot({
    styleFor: () => ({ display: 'flex', visibility: 'visible', opacity: '1' }),
  });
  const dialogHeading = { innerText: 'Welcome to 2048', textContent: 'Welcome to 2048' };
  const dialogEl = {
    getBoundingClientRect: () => ({
      left: 400,
      top: 150,
      right: 880,
      bottom: 520,
      width: 480,
      height: 370,
    }),
    querySelector: (sel: string) => (sel.includes('h1') ? dialogHeading : null),
  };
  const svgEl = {
    getAttribute: (name: string) => (name === 'class' ? 'lucide lucide-x' : null),
    querySelector: () => null,
  };
  const closeBtn = Object.assign(
    makeFakeEl({
      tagName: 'button',
      textContent: '',
      rect: { left: 836, top: 164, width: 32, height: 32 },
      ownerDocument: topDoc,
    }),
    {
      querySelector: (sel: string) => (sel === 'svg' ? svgEl : null),
      closest: (sel: string) => (sel.includes('dialog') ? dialogEl : null),
    },
  );
  topDoc.querySelectorAll = (sel: string) =>
    sel === '*' || sel.includes('button') ? [closeBtn] : [];

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };
  const observed = runObserveInProcess(topDoc, fakeWindow, 'snap-icon-dialog', 20);
  assert.equal(observed.nodes.length, 1);
  assert.equal(observed.nodes[0]?.role, 'button');
  assert.match(
    observed.nodes[0]?.name ?? '',
    /close icon button in "Welcome to 2048"/i,
    'Unlabeled SVG close button inside modal dialog must receive an actionable accessible name',
  );
});

test('OBSERVE_EXPRESSION scope-indexed slot/label sets and explicit-size SVG fast-path preserve parity across Shadow DOM slots, label-wrapped controls, and SVG charts', () => {
  let lightSlotQueryAllCalls = 0;
  let lightLabelQueryAllCalls = 0;
  const topDoc = makeFakeRoot({});

  // 1. Shadow DOM <slot> button (nested span -> slot inside shadow root) + shadow host
  const shadowInnerBtn = makeFakeEl({
    tagName: 'button',
    textContent: '',
    innerText: 'Deploy Release',
    rect: { left: 20, top: 20, width: 120, height: 32 },
    ownerDocument: topDoc,
  });
  const shadowSpan = makeFakeEl({
    tagName: 'span',
    textContent: '',
    parentElement: shadowInnerBtn,
    ownerDocument: topDoc,
  });
  const shadowSlotA = makeFakeEl({
    tagName: 'slot',
    textContent: '',
    parentElement: shadowSpan,
    ownerDocument: topDoc,
  });
  const shadowSlotB = makeFakeEl({
    tagName: 'slot',
    textContent: '',
    parentElement: shadowSpan,
    ownerDocument: topDoc,
  });
  const shadowRoot = makeFakeRoot({
    ownerDocument: topDoc,
    interactive: [shadowInnerBtn],
    allElements: [shadowInnerBtn, shadowSpan, shadowSlotA, shadowSlotB],
    slots: [shadowSlotA, shadowSlotB],
  });
  const shadowHostEl = makeFakeEl({
    tagName: 'div',
    attrs: { role: 'button' },
    textContent: '',
    innerText: 'Host Projected Action',
    rect: { left: 20, top: 60, width: 140, height: 32 },
    shadowRoot,
    ownerDocument: topDoc,
  });
  shadowRoot.host = shadowHostEl;

  // 2. Wrapping <label> around native checkbox AND custom ARIA widget (no .labels property)
  const nativeCheckbox = makeFakeEl({
    tagName: 'input',
    attrs: { type: 'checkbox' },
    textContent: '',
    rect: { left: 20, top: 100, width: 18, height: 18 },
    closest: (sel: string) => (sel === 'label' ? nativeWrapLabel : null),
    ownerDocument: topDoc,
  });
  const nativeWrapLabel = makeFakeEl({
    tagName: 'label',
    textContent: 'Enable Auto Backup',
    querySelectorAll: (sel: string) => (sel === '*' ? [nativeCheckbox] : []),
    ownerDocument: topDoc,
  });

  const customAriaSwitch = makeFakeEl({
    tagName: 'div',
    attrs: { role: 'switch', 'aria-checked': 'true' },
    textContent: '',
    rect: { left: 20, top: 130, width: 40, height: 22 },
    closest: (sel: string) => (sel === 'label' ? customAriaWrapLabel : null),
    ownerDocument: topDoc,
  });
  const customAriaWrapLabel = makeFakeEl({
    tagName: 'label',
    textContent: 'Dark Mode Toggle',
    querySelectorAll: (sel: string) => (sel === '*' ? [customAriaSwitch] : []),
    ownerDocument: topDoc,
  });

  // 3. Small explicit-size <svg> icons: must skip before getBoundingClientRect()
  let smallSvgRectReads = 0;
  const smallSvgNumeric = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '16', height: '16' },
    textContent: '',
    rect: { left: 10, top: 10, width: 16, height: 16 },
    onRectRead: () => {
      smallSvgRectReads += 1;
    },
    ownerDocument: topDoc,
  });
  const smallSvgPx = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '24px', height: '24px' },
    textContent: '',
    rect: { left: 30, top: 10, width: 24, height: 24 },
    onRectRead: () => {
      smallSvgRectReads += 1;
    },
    ownerDocument: topDoc,
  });
  const smallSvgShortHeight = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '120', height: '40' },
    textContent: '',
    rect: { left: 60, top: 10, width: 120, height: 40 },
    onRectRead: () => {
      smallSvgRectReads += 1;
    },
    ownerDocument: topDoc,
  });

  // 4. CSS-sized, percentage, viewport, inline-style, and large explicit-size <svg> charts: must bypass & match
  const makeChartContainer = (title: string) => {
    const heading = makeFakeEl({ tagName: 'h3', textContent: title, ownerDocument: topDoc });
    return makeFakeEl({
      tagName: 'div',
      textContent: '',
      querySelector: () => heading,
      ownerDocument: topDoc,
    });
  };
  const cssContainer = makeChartContainer('CSS Revenue Chart');
  const cssSizedSvg = makeFakeEl({
    tagName: 'svg',
    attrs: { class: 'chart-svg' },
    textContent: '',
    rect: { left: 20, top: 200, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? cssContainer : null),
    ownerDocument: topDoc,
  });
  const pctContainer = makeChartContainer('Percent Throughput Chart');
  const pctSvg = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '100%', height: '200' },
    textContent: '',
    rect: { left: 280, top: 200, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? pctContainer : null),
    ownerDocument: topDoc,
  });
  const vwContainer = makeChartContainer('Viewport Latency Chart');
  const vwSvg = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '25vw', height: '15vh' },
    textContent: '',
    rect: { left: 540, top: 200, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? vwContainer : null),
    ownerDocument: topDoc,
  });
  const inlineStyleContainer = makeChartContainer('Inline Styled Chart');
  const inlineStyleSvg = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '16', height: '16', style: 'width: 240px; height: 120px;' },
    textContent: '',
    rect: { left: 20, top: 340, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? inlineStyleContainer : null),
    ownerDocument: topDoc,
  });
  const largeContainer = makeChartContainer('Large Explicit Chart');
  const largeExplicitSvg = makeFakeEl({
    tagName: 'svg',
    attrs: { width: '240', height: '120' },
    textContent: '',
    rect: { left: 280, top: 340, width: 240, height: 120 },
    closest: (sel: string) => (sel.includes('chart') ? largeContainer : null),
    ownerDocument: topDoc,
  });

  const interactive = [
    shadowHostEl,
    nativeCheckbox,
    customAriaSwitch,
    smallSvgNumeric,
    smallSvgPx,
    smallSvgShortHeight,
    cssSizedSvg,
    pctSvg,
    vwSvg,
    inlineStyleSvg,
    largeExplicitSvg,
  ];
  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') {
      topDoc.starQueryCount += 1;
      return interactive;
    }
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6') return [];
    if (sel === 'label') {
      lightLabelQueryAllCalls += 1;
      return [nativeWrapLabel, customAriaWrapLabel];
    }
    if (sel === 'slot') {
      lightSlotQueryAllCalls += 1;
      return [];
    }
    return interactive;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  // Unqueried observe pays zero extra cost: no label or slot scope queries and zero small-SVG rect reads
  const unqueried = runObserveInProcess(topDoc, fakeWindow, 's-unq', 60, '');
  assert.ok(unqueried.nodes.length > 0);
  assert.equal(smallSvgRectReads, 0);
  assert.equal(lightLabelQueryAllCalls, 0);
  assert.equal(lightSlotQueryAllCalls, 0);

  // Queried observe: small explicit-size SVGs never trigger getBoundingClientRect(), and light DOM never queries 'slot'
  smallSvgRectReads = 0;
  const shadowBtnRes = runObserveInProcess(topDoc, fakeWindow, 's-sh-btn', 60, 'deploy release');
  assert.deepEqual(shadowBtnRes.nodes.map((n) => n.text), ['Deploy Release']);
  assert.equal(smallSvgRectReads, 0);
  assert.equal(lightSlotQueryAllCalls, 0);
  assert.equal(lightLabelQueryAllCalls, 1);

  const shadowHostRes = runObserveInProcess(topDoc, fakeWindow, 's-sh-host', 60, 'host projected action');
  assert.deepEqual(shadowHostRes.nodes.map((n) => n.text), ['Host Projected Action']);

  const nativeChkRes = runObserveInProcess(topDoc, fakeWindow, 's-nat-chk', 60, 'enable auto backup');
  assert.deepEqual(nativeChkRes.nodes.map((n) => n.name), ['Enable Auto Backup']);

  const customAriaRes = runObserveInProcess(topDoc, fakeWindow, 's-aria-sw', 60, 'dark mode toggle');
  assert.deepEqual(customAriaRes.nodes.map((n) => ({ role: n.role, name: n.name })), [
    { role: 'switch', name: 'Dark Mode Toggle' },
  ]);

  const cssSvgRes = runObserveInProcess(topDoc, fakeWindow, 's-css-svg', 60, 'css revenue chart');
  assert.deepEqual(cssSvgRes.nodes.map((n) => n.name), ['CSS Revenue Chart svg']);

  const pctSvgRes = runObserveInProcess(topDoc, fakeWindow, 's-pct-svg', 60, 'percent throughput chart');
  assert.deepEqual(pctSvgRes.nodes.map((n) => n.name), ['Percent Throughput Chart svg']);

  const vwSvgRes = runObserveInProcess(topDoc, fakeWindow, 's-vw-svg', 60, 'viewport latency chart');
  assert.deepEqual(vwSvgRes.nodes.map((n) => n.name), ['Viewport Latency Chart svg']);

  const inlineSvgRes = runObserveInProcess(topDoc, fakeWindow, 's-inl-svg', 60, 'inline styled chart');
  assert.deepEqual(inlineSvgRes.nodes.map((n) => n.name), ['Inline Styled Chart svg']);

  const largeSvgRes = runObserveInProcess(topDoc, fakeWindow, 's-lrg-svg', 60, 'large explicit chart');
  assert.deepEqual(largeSvgRes.nodes.map((n) => n.name), ['Large Explicit Chart svg']);
  assert.equal(smallSvgRectReads, 0);
});

test('regression: queried OBSERVE_EXPRESSION performs zero per-candidate closest(label), querySelector(slot), or small-SVG rect reads', () => {
  const topDoc = makeFakeRoot({});
  let candidateClosestCalls = 0;
  let candidateSlotQueries = 0;
  let shadowRootSlotQueryCalls = 0;
  let smallSvgRectReads = 0;

  const emptyShadow = makeFakeRoot({ ownerDocument: topDoc, slots: [] });
  emptyShadow.querySelector = (sel: string) => {
    if (sel === 'slot') shadowRootSlotQueryCalls += 1;
    return null;
  };

  const childSpan = makeFakeEl({ tagName: 'span', textContent: 'Row', ownerDocument: topDoc });
  const candidates: FakeDomEl[] = [];
  for (let i = 0; i < 40; i += 1) {
    const btn = makeFakeEl({
      tagName: 'button',
      textContent: `Row Action ${i}`,
      firstElementChild: childSpan,
      closest: (sel: string) => {
        if (sel === 'label') candidateClosestCalls += 1;
        return null;
      },
      querySelector: (sel: string) => {
        if (sel === 'slot') candidateSlotQueries += 1;
        return null;
      },
      ...(i === 0 ? { shadowRoot: emptyShadow } : {}),
      ownerDocument: topDoc,
    });
    if (i === 0) emptyShadow.host = btn;
    candidates.push(btn);

    const icon = makeFakeEl({
      tagName: 'svg',
      attrs: { width: '18', height: '18' },
      textContent: '',
      rect: { left: 0, top: 0, width: 18, height: 18 },
      onRectRead: () => {
        smallSvgRectReads += 1;
      },
      ownerDocument: topDoc,
    });
    candidates.push(icon);
  }

  topDoc.querySelectorAll = (sel: string) => {
    if (sel === '*') return candidates;
    if (sel === 'p,span,div,li,td,th,label,h4,h5,h6' || sel === 'label' || sel === 'slot') return [];
    return candidates;
  };

  const fakeWindow: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: topDoc.defaultView!.getComputedStyle,
  };

  const res = runObserveInProcess(topDoc, fakeWindow, 's-reg-zero', 60, 'NonMatchingTarget');
  assert.equal(res.nodes.length, 0);
  assert.equal(candidateClosestCalls, 0, 'Pre-filter must not call per-candidate el.closest("label")');
  assert.equal(candidateSlotQueries, 0, 'Pre-filter must not call per-candidate el.querySelector("slot")');
  assert.equal(shadowRootSlotQueryCalls, 0, 'Pre-filter must not call per-candidate el.shadowRoot.querySelector("slot")');
  assert.equal(smallSvgRectReads, 0, 'Pre-filter must not call getBoundingClientRect() on small explicit-size <svg> icons');

  // Source-level guardrail on the pre-filter block in OBSERVE_EXPRESSION
  const pfStart = OBSERVE_EXPRESSION.indexOf('const bypassPreFilter =');
  const pfEnd = OBSERVE_EXPRESSION.indexOf('const rawRect = el.getBoundingClientRect();');
  assert.ok(pfStart >= 0 && pfEnd > pfStart, 'expected pre-filter block in OBSERVE_EXPRESSION');
  const preFilterBlock = OBSERVE_EXPRESSION.slice(pfStart, pfEnd);
  assert.equal(preFilterBlock.includes("el.closest('label')"), false);
  assert.equal(preFilterBlock.includes("el.querySelector('slot')"), false);
  assert.equal(preFilterBlock.includes("el.shadowRoot.querySelector('slot')"), false);
  assert.ok(preFilterBlock.includes('labelDescendants.has(el)'));
  assert.ok(preFilterBlock.includes('slotAncestors.has(el)'));
  assert.ok(preFilterBlock.includes('shadowRootsWithSlots.has(el.shadowRoot)'));
});

test('regression: unfiltered OBSERVE_EXPRESSION skips small explicit-size <svg> rect reads while preserving charts', () => {
  const topDoc = makeFakeRoot({});
  let smallSvgRectReads = 0, nextTop = 10;
  const mkSvg = (attrs: Record<string, string>, w: number, h: number, track = false) =>
    makeFakeEl({ tagName: 'svg', attrs, textContent: '', rect: { left: 10, top: (nextTop += 140), width: w, height: h }, ...(track ? { onRectRead: () => { smallSvgRectReads += 1; } } : {}), ownerDocument: topDoc });
  const candidates = [
    mkSvg({ width: '16', height: '16' }, 16, 16, true), mkSvg({ width: '24px', height: '24px' }, 24, 24, true), mkSvg({ width: '120', height: '40' }, 120, 40, true),
    mkSvg({ width: '240', height: '120', 'aria-label': 'Large Chart' }, 240, 120),
    mkSvg({ 'aria-label': 'CSS Chart' }, 240, 120),
    mkSvg({ width: '100%', height: '200', 'aria-label': 'Pct Chart' }, 240, 120),
    mkSvg({ width: '16', height: '16', style: 'width: 240px; height: 120px;', 'aria-label': 'Inline Style Chart' }, 240, 120),
  ];
  topDoc.querySelectorAll = (sel: string) => (sel === '*' || sel === 'p,span,div,li,td,th,label,h4,h5,h6' || sel === 'label' || sel === 'slot' ? [] : candidates);
  const res = runObserveInProcess(topDoc, { innerWidth: 1280, innerHeight: 800, getComputedStyle: topDoc.defaultView!.getComputedStyle }, 's-unq-svg', 60, '');
  assert.equal(smallSvgRectReads, 0);
  assert.deepEqual(res.nodes.map((n) => n.name), ['Large Chart', 'CSS Chart', 'Pct Chart', 'Inline Style Chart']);
  assert.ok(OBSERVE_EXPRESSION.indexOf("if (tag === 'svg' && !el.hasAttribute('style'))") < OBSERVE_EXPRESSION.indexOf('if (queryNeedle) {\n      inputType ='));
});
