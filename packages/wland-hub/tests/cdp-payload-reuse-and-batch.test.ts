import assert from 'node:assert/strict';
import test from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import {
  CDP_POST_ACTION_SETTLE_HELPER_KEY,
  OBSERVE_HELPER_KEY,
  PAGE_SUMMARY_EXPRESSION,
  SCROLL_REF_INTO_VIEW_HELPER_KEY,
  VISUAL_POINT_GROUND_HELPER_KEY,
} from '../src/runtime/cdp-dom-engine.js';
import {
  CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY,
  DETECT_DOM_SECRET_FIELD_HELPER_KEY,
} from '../src/ui-commitment-guard.js';
import type { CdpBatchCommand } from '../src/vm-driver.js';

interface HarnessOptions {
  scrollMeta?: Record<string, unknown>;
  visualGroundResult?: Record<string, unknown> | null | 'throw';
  pageSummary?: Record<string, unknown>;
  viewportEval?: { width: number; height: number };
  secretProtected?: boolean;
  observeNodes?: Array<Record<string, unknown>>;
  observeTextSample?: string;
}

function createCdpHarness(opts: HarnessOptions = {}) {
  const evalLog: string[] = [];
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const batchCalls: Array<readonly CdpBatchCommand[]> = [];
  let observeCallsArgs: unknown[] = [];

  const vm: McpVmController = {
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      firewallActive: true,
      blockedCidrs: [],
      workspaceDir: '/workspace',
      apps: [],
    }),
    ensureRunning: async () => vm.status(),
    launchApp: async (app) => ({ ok: true, app, pid: 100 }),
    reset: async () => vm.status(),
    cdpTargets: async () => [
      { targetId: 'tab-1', type: 'page', title: 'Test Page', url: 'https://example.com/start', attached: true },
    ],
    cdpBatch: async (commands) => {
      batchCalls.push(commands);
      return {
        ok: true,
        targetId: 'tab-1',
        results: commands.map(() => ({})),
      };
    },
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: 'tab-1',
          result: { frameTree: { frame: { id: 'frame-main' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        return {
          ok: true,
          targetId: 'tab-1',
          result: { executionContextId: 101 } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        evalLog.push(expr);

        // OBSERVE_HELPER_KEY
        if (expr.includes(OBSERVE_HELPER_KEY)) {
          const warmMatch = expr.match(/\?f\((.*)\):\{/s);
          const coldMatch = expr.match(/\)\)\(([^()]*)\)$/s);
          const rawArgs = warmMatch?.[1] ?? coldMatch?.[1];
          if (rawArgs !== undefined) {
            observeCallsArgs = JSON.parse(`[${rawArgs}]`);
          }
          const includeTextSample = observeCallsArgs[3] !== false;
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: {
                  url: 'https://example.com/start',
                  title: 'Test Page',
                  ...(includeTextSample ? { textSample: opts.observeTextSample ?? 'Body text sample' } : {}),
                  viewport: { width: 1280, height: 800 },
                  nodes: opts.observeNodes ?? [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Primary Button',
                      text: 'Primary Button',
                      inViewport: true,
                      x: 140,
                      y: 90,
                      width: 120,
                      height: 36,
                    },
                    {
                      tag: 'input',
                      role: 'textbox',
                      name: 'Search Box',
                      text: '',
                      inputType: 'text',
                      inViewport: true,
                      x: 240,
                      y: 160,
                      width: 220,
                      height: 36,
                    },
                  ],
                },
              },
            } as T,
          };
        }

        // VISUAL_POINT_GROUND_HELPER_KEY
        if (expr.includes(VISUAL_POINT_GROUND_HELPER_KEY)) {
          if (opts.visualGroundResult === 'throw') {
            throw new Error('simulated grounding failure');
          }
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: opts.visualGroundResult ?? null,
              },
            } as T,
          };
        }

        // SCROLL_REF_INTO_VIEW_HELPER_KEY
        if (expr.includes(SCROLL_REF_INTO_VIEW_HELPER_KEY)) {
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: opts.scrollMeta ?? {
                  x: 140,
                  y: 90,
                  inViewport: true,
                  hitMatches: true,
                  viewport: { width: 1280, height: 800 },
                  isCombobox: false,
                  hitProtected: false,
                  url: 'https://example.com/start',
                  title: 'Test Page',
                },
              },
            } as T,
          };
        }

        // CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY or DETECT_DOM_SECRET_FIELD_HELPER_KEY
        if (
          expr.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY) ||
          expr.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)
        ) {
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: opts.secretProtected ? { protected: true, kind: 'password' } : { protected: false },
              },
            } as T,
          };
        }

        // CDP_POST_ACTION_SETTLE_HELPER_KEY
        if (expr.includes(CDP_POST_ACTION_SETTLE_HELPER_KEY)) {
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: {
                  url: 'https://example.com/after',
                  title: 'After Page',
                  width: 1280,
                  height: 800,
                },
              },
            } as T,
          };
        }

        // PAGE_SUMMARY_EXPRESSION
        if (expr.includes(PAGE_SUMMARY_EXPRESSION)) {
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: opts.pageSummary ?? {
                  url: 'https://example.com/start',
                  title: 'Test Page',
                  width: 1280,
                  height: 800,
                },
              },
            } as T,
          };
        }

        // Viewport fallback evalPage
        if (expr.includes('window.innerWidth') && expr.includes('window.innerHeight')) {
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: opts.viewportEval ?? { width: 1280, height: 800 },
              },
            } as T,
          };
        }

        return { ok: true, targetId: 'tab-1', result: { result: { value: null } } as T };
      }
      return { ok: true, targetId: 'tab-1', result: {} as T };
    },
  };

  const runtime = createMcpRuntime({ arbiter: new InputArbiter(), vm });
  return {
    runtime,
    evalLog,
    cdpCalls,
    batchCalls,
    getLastObserveArgs: () => observeCallsArgs,
    clearLogs: () => {
      evalLog.length = 0;
      cdpCalls.length = 0;
      batchCalls.length = 0;
    },
  };
}

test('ref-based click, dblclick, and hover reuse scrolledRefMeta url/title and skip PAGE_SUMMARY_EXPRESSION', async () => {
  const h = createCdpHarness();
  const obs = await h.runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(obs.ok, true);
  const btnRef = (obs.data as { nodes: Array<{ ref: string; name: string }> }).nodes[0].ref;

  for (const action of ['click', 'dblclick', 'hover'] as const) {
    h.clearLogs();
    const res = await h.runtime.executeTool('ui_act', {
      targetId: 'tab-1',
      action,
      ref: btnRef,
    });
    assert.equal(res.ok, true, `Expected ${action} to succeed`);
    assert.equal(
      h.evalLog.some((e) => e.includes(SCROLL_REF_INTO_VIEW_HELPER_KEY)),
      true,
      `Expected ${action} to invoke SCROLL_REF_INTO_VIEW_HELPER_KEY`,
    );
    assert.equal(
      h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)),
      false,
      `Expected ${action} to skip PAGE_SUMMARY_EXPRESSION when scrolledRefMeta.url is present`,
    );
    assert.equal(res.delta?.urlChanged, 'https://example.com/after');
    assert.equal(res.delta?.titleChanged, 'After Page');
  }
});

test('coordinate click and dblclick reuse width/height from PAGE_SUMMARY_EXPRESSION without a second viewport eval', async () => {
  const h = createCdpHarness({
    pageSummary: { url: 'https://example.com/start', title: 'Test Page', width: 1000, height: 600 },
  });

  // Out-of-bounds click rejected using PAGE_SUMMARY_EXPRESSION bounds
  for (const action of ['click', 'dblclick'] as const) {
    h.clearLogs();
    const oob = await h.runtime.executeTool('ui_act', {
      targetId: 'tab-1',
      action,
      x: 1200,
      y: 300,
    });
    assert.equal(oob.ok, false);
    assert.equal(oob.error?.code, 'ACTION_BLOCKED');
    assert.match(oob.error?.message ?? '', /outside CDP viewport \(1000x600\)/);
    assert.equal(
      h.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length,
      1,
      `Expected one PAGE_SUMMARY_EXPRESSION eval for ${action}`,
    );
    assert.equal(
      h.evalLog.filter(
        (e) =>
          !e.includes(PAGE_SUMMARY_EXPRESSION) &&
          !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) &&
          e.includes('window.innerWidth'),
      ).length,
      0,
      `Expected zero fallback viewport evals for ${action} when PAGE_SUMMARY_EXPRESSION returned positive bounds`,
    );
  }

  // In-bounds click succeeds with zero fallback viewport evals
  h.clearLogs();
  const okClick = await h.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'click',
    x: 400,
    y: 300,
  });
  assert.equal(okClick.ok, true);
  assert.equal(
    h.evalLog.filter(
      (e) => !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) && e.includes('window.innerWidth || 0'),
    ).length,
    0,
  );
});

test('coordinate click and dblclick fall back to viewport eval when returnDelta=false or PAGE_SUMMARY lacks dimensions', async () => {
  // Case 1: returnDelta === false
  const h1 = createCdpHarness({ viewportEval: { width: 800, height: 600 } });
  for (const action of ['click', 'dblclick'] as const) {
    h1.clearLogs();
    const res = await h1.runtime.executeTool('ui_act', {
      targetId: 'tab-1',
      action,
      x: 950,
      y: 200,
      returnDelta: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'ACTION_BLOCKED');
    assert.match(res.error?.message ?? '', /outside CDP viewport \(800x600\)/);
    assert.equal(h1.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 0);
    assert.equal(
      h1.evalLog.filter(
        (e) => !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) && e.includes('window.innerWidth'),
      ).length,
      1,
    );
  }

  // Case 2: PAGE_SUMMARY returns zero/missing dimensions
  const h2 = createCdpHarness({
    pageSummary: { url: 'https://example.com/start', title: 'Test Page', width: 0, height: 0 },
    viewportEval: { width: 900, height: 500 },
  });
  const res2 = await h2.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'click',
    x: 950,
    y: 200,
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.error?.code, 'ACTION_BLOCKED');
  assert.match(res2.error?.message ?? '', /outside CDP viewport \(900x500\)/);
  assert.equal(h2.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  assert.equal(
    h2.evalLog.filter(
      (e) =>
        !e.includes(PAGE_SUMMARY_EXPRESSION) &&
        !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) &&
        e.includes('window.innerWidth'),
    ).length,
    1,
  );
});

test('query-based ui_act passes includeTextSample=false to ui_observe while default json ui_observe keeps textSample', async () => {
  const h = createCdpHarness({ observeTextSample: 'Visible page body text' });

  // Default ui_observe in json format still includes textSample
  const defaultObs = await h.runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(defaultObs.ok, true);
  assert.equal(h.getLastObserveArgs()[3], true);
  assert.equal((defaultObs.data as { textSample?: string }).textSample, 'Visible page body text');

  // Explicit includeTextSample: false omits textSample
  const noTextObs = await h.runtime.executeTool('ui_observe', {
    targetId: 'tab-1',
    includeTextSample: false,
  });
  assert.equal(noTextObs.ok, true);
  assert.equal(h.getLastObserveArgs()[3], false);
  assert.equal((noTextObs.data as { textSample?: string }).textSample, undefined);

  // Query-based ui_act passes includeTextSample=false and still resolves the ref & skips PAGE_SUMMARY
  h.clearLogs();
  const actRes = await h.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'click',
    query: 'Primary Button',
  });
  assert.equal(actRes.ok, true);
  assert.equal(h.getLastObserveArgs()[3], false);
  assert.equal((actRes.data as { matchedQuery?: string }).matchedQuery, 'Primary Button');
  assert.equal(h.evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)), false);
});

test('ui_type with clear:true uses single atomic CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY call and preserves keyboard clear + protection', async () => {
  // Unprotected field with clear: true
  const h = createCdpHarness({ secretProtected: false });
  const res = await h.runtime.executeTool('ui_type', {
    targetId: 'tab-1',
    text: 'hello',
    clear: true,
    submit: true,
  });
  assert.equal(res.ok, true);
  assert.equal(
    h.evalLog.filter((e) => e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)).length,
    1,
    'Expected exactly one CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY evaluation',
  );
  assert.equal(
    h.evalLog.some((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)),
    false,
    'Expected no separate DETECT_DOM_SECRET_FIELD_HELPER_KEY call when clear:true',
  );
  assert.equal(
    h.evalLog.some((e) => e.includes("el.value = ''") && !e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)),
    false,
    'Expected no separate uncached evalPage clear call',
  );
  assert.equal(h.batchCalls.length, 1);
  const batchedMethods = h.batchCalls[0].map((c) => c.method);
  assert.ok(batchedMethods.includes('Input.insertText'));
  // Control+A + Backspace + Enter key events remain in the batch
  const keyEvents = h.batchCalls[0].filter((c) => c.method === 'Input.dispatchKeyEvent');
  assert.ok(keyEvents.some((c) => c.params?.key === 'Backspace'));
  assert.ok(keyEvents.some((c) => c.params?.key === 'Enter'));

  // Protected field with clear: true is blocked before any key dispatch
  const hSecret = createCdpHarness({ secretProtected: true });
  const blocked = await hSecret.runtime.executeTool('ui_type', {
    targetId: 'tab-1',
    text: 'hunter2',
    clear: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.code, 'ACTION_BLOCKED');
  assert.equal(
    hSecret.evalLog.filter((e) => e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)).length,
    1,
  );
  assert.equal(hSecret.batchCalls.length, 0);

  // Without clear: true, keeps DETECT_DOM_SECRET_FIELD_HELPER_KEY
  const hNoClear = createCdpHarness({ secretProtected: false });
  const resNoClear = await hNoClear.runtime.executeTool('ui_type', {
    targetId: 'tab-1',
    text: 'append',
  });
  assert.equal(resNoClear.ok, true);
  assert.equal(
    hNoClear.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length,
    1,
  );
  assert.equal(
    hNoClear.evalLog.some((e) => e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)),
    false,
  );
});

test('ui_act fill and type with submit:true batch Input.insertText and Enter in a single cdpBatchOrSequential call', async () => {
  const h = createCdpHarness();
  const obs = await h.runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(obs.ok, true);
  const inputRef = (obs.data as { nodes: Array<{ ref: string; name: string }> }).nodes[1].ref;

  // fill with submit: true
  h.clearLogs();
  const fillRes = await h.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    ref: inputRef,
    text: 'search term',
    submit: true,
  });
  assert.equal(fillRes.ok, true);
  // Batch 0 is click to focus, Batch 1 is insertText + Enter
  assert.equal(h.batchCalls.length, 2);
  const fillSubmitBatch = h.batchCalls[1];
  assert.equal(fillSubmitBatch[0].method, 'Input.insertText');
  assert.deepEqual(fillSubmitBatch[0].params, { text: 'search term' });
  assert.ok(fillSubmitBatch.slice(1).some((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.key === 'Enter'));
  assert.equal(
    h.cdpCalls.some((c) => c.method === 'Input.insertText'),
    false,
    'Expected Input.insertText to go through cdpBatch instead of sequential cdpCommand',
  );

  // type with submit: true
  h.clearLogs();
  const typeRes = await h.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'type',
    text: 'hello world',
    submit: true,
  });
  assert.equal(typeRes.ok, true);
  assert.equal(h.batchCalls.length, 1);
  const typeSubmitBatch = h.batchCalls[0];
  assert.equal(typeSubmitBatch[0].method, 'Input.insertText');
  assert.deepEqual(typeSubmitBatch[0].params, { text: 'hello world' });
  assert.ok(typeSubmitBatch.slice(1).some((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.key === 'Enter'));
  assert.equal(
    h.cdpCalls.some((c) => c.method === 'Input.insertText'),
    false,
  );
});

test('coordinate click, dblclick, and hover reuse VISUAL_POINT_GROUND_EXPRESSION metadata and skip PAGE_SUMMARY and viewport evals', async () => {
  const groundCases: Array<{ label: string; result: Record<string, unknown> }> = [
    {
      label: 'control',
      result: {
        kind: 'control',
        tag: 'button',
        role: 'button',
        name: 'Continue',
        cx: 300,
        cy: 200,
        left: 240,
        top: 182,
        width: 120,
        height: 36,
        inside: true,
        hitProtected: false,
        url: 'https://example.com/start',
        title: 'Test Page',
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      label: 'canvas',
      result: {
        kind: 'canvas',
        tag: 'canvas',
        inside: true,
        hitProtected: false,
        url: 'https://example.com/start',
        title: 'Test Page',
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      label: 'miss',
      result: {
        kind: 'miss',
        hitProtected: false,
        url: 'https://example.com/start',
        title: 'Test Page',
        viewport: { width: 1280, height: 800 },
      },
    },
  ];

  for (const gc of groundCases) {
    const h = createCdpHarness({ visualGroundResult: gc.result });
    for (const returnDelta of [true, false] as const) {
      for (const action of ['click', 'dblclick', 'hover'] as const) {
        h.clearLogs();
        const res = await h.runtime.executeTool('ui_act', {
          targetId: 'tab-1',
          action,
          x: 300,
          y: 200,
          returnDelta,
        });
        assert.equal(res.ok, true, `Expected ${action} (${gc.label}, returnDelta=${returnDelta}) to succeed`);
        assert.equal(
          h.evalLog.filter((e) => e.includes(VISUAL_POINT_GROUND_HELPER_KEY)).length,
          1,
          `Expected 1 VISUAL_POINT_GROUND_HELPER_KEY eval for ${action} (${gc.label})`,
        );
        assert.equal(
          h.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length,
          0,
          `Expected 0 PAGE_SUMMARY_EXPRESSION evals for ${action} (${gc.label}, returnDelta=${returnDelta})`,
        );
        assert.equal(
          h.evalLog.filter(
            (e) => !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) && e.includes('window.innerWidth || 0'),
          ).length,
          0,
          `Expected 0 standalone viewport evals for ${action} (${gc.label}, returnDelta=${returnDelta})`,
        );
        if (returnDelta) {
          assert.equal(res.delta?.urlChanged, 'https://example.com/after');
          assert.equal(res.delta?.titleChanged, 'After Page');
        }
      }
    }
  }
});

test('out-of-bounds coordinate click and dblclick fail with ACTION_BLOCKED using VISUAL_POINT_GROUND_EXPRESSION viewport', async () => {
  const h = createCdpHarness({
    visualGroundResult: {
      kind: 'miss',
      hitProtected: false,
      url: 'https://example.com/start',
      title: 'Test Page',
      viewport: { width: 1024, height: 640 },
    },
  });

  for (const returnDelta of [true, false] as const) {
    for (const action of ['click', 'dblclick'] as const) {
      h.clearLogs();
      const res = await h.runtime.executeTool('ui_act', {
        targetId: 'tab-1',
        action,
        x: 1200,
        y: 300,
        returnDelta,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'ACTION_BLOCKED');
      assert.match(res.error?.message ?? '', /outside CDP viewport \(1024x640\)/);
      assert.equal(h.evalLog.filter((e) => e.includes(VISUAL_POINT_GROUND_HELPER_KEY)).length, 1);
      assert.equal(h.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 0);
      assert.equal(
        h.evalLog.filter(
          (e) => !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) && e.includes('window.innerWidth || 0'),
        ).length,
        0,
      );
      assert.equal(h.batchCalls.length, 0);
    }
  }
});

test('coordinate fill reuses VISUAL_POINT_GROUND_EXPRESSION metadata and hitProtected, skipping PAGE_SUMMARY and DETECT_DOM_SECRET_FIELD', async () => {
  // Unprotected control fill
  const hControl = createCdpHarness({
    visualGroundResult: {
      kind: 'control',
      tag: 'input',
      role: 'textbox',
      name: 'Search',
      inputType: 'text',
      cx: 240,
      cy: 160,
      left: 130,
      top: 142,
      width: 220,
      height: 36,
      inside: true,
      hitProtected: false,
      url: 'https://example.com/start',
      title: 'Test Page',
      viewport: { width: 1280, height: 800 },
    },
  });
  const fillOk = await hControl.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    x: 240,
    y: 160,
    text: 'hello',
  });
  assert.equal(fillOk.ok, true);
  assert.equal(hControl.evalLog.filter((e) => e.includes(VISUAL_POINT_GROUND_HELPER_KEY)).length, 1);
  assert.equal(hControl.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 0);
  assert.equal(hControl.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length, 0);
  assert.equal(hControl.evalLog.filter((e) => e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)).length, 1);
  assert.equal(fillOk.delta?.urlChanged, 'https://example.com/after');
  assert.equal(fillOk.delta?.titleChanged, 'After Page');

  // Oversized password/payment-card input where grounding returns kind: 'miss' with hitProtected: true
  const hOversizedSecret = createCdpHarness({
    visualGroundResult: {
      kind: 'miss',
      hitProtected: true,
      url: 'https://example.com/login',
      title: 'Login',
      viewport: { width: 1280, height: 800 },
    },
  });
  const blocked = await hOversizedSecret.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    x: 320,
    y: 220,
    text: 's3cr3t',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.code, 'ACTION_BLOCKED');
  assert.equal(hOversizedSecret.evalLog.filter((e) => e.includes(VISUAL_POINT_GROUND_HELPER_KEY)).length, 1);
  assert.equal(hOversizedSecret.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 0);
  assert.equal(hOversizedSecret.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length, 0);
  assert.equal(hOversizedSecret.evalLog.filter((e) => e.includes(CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_HELPER_KEY)).length, 0);
  assert.equal(hOversizedSecret.batchCalls.length, 0);
  assert.equal(hOversizedSecret.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent'), false);
  assert.equal(hOversizedSecret.cdpCalls.some((c) => c.method === 'Input.insertText'), false);
});

test('coordinate ui_act falls back cleanly when grounding fails, snapToSemantic is false, or viewport dimensions are zero', async () => {
  // 1. Grounding throws on fill -> falls back to PAGE_SUMMARY and DETECT_DOM_SECRET_FIELD
  const hThrow = createCdpHarness({ visualGroundResult: 'throw', secretProtected: true });
  const resThrow = await hThrow.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    x: 200,
    y: 150,
    text: 'secret',
  });
  assert.equal(resThrow.ok, false);
  assert.equal(resThrow.error?.code, 'ACTION_BLOCKED');
  assert.equal(hThrow.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  assert.equal(hThrow.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length, 1);

  // 2. snapToSemantic: false -> skips VISUAL_POINT_GROUND and falls back to PAGE_SUMMARY + DETECT_DOM_SECRET_FIELD
  const hNoSnap = createCdpHarness({
    visualGroundResult: {
      kind: 'control',
      hitProtected: false,
      url: 'https://example.com/start',
      title: 'Test Page',
      viewport: { width: 1280, height: 800 },
    },
    secretProtected: false,
  });
  const resNoSnap = await hNoSnap.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    x: 200,
    y: 150,
    text: 'plain',
    snapToSemantic: false,
  });
  assert.equal(resNoSnap.ok, true);
  assert.equal(hNoSnap.evalLog.filter((e) => e.includes(VISUAL_POINT_GROUND_HELPER_KEY)).length, 0);
  assert.equal(hNoSnap.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  assert.equal(hNoSnap.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length, 1);

  // 3. Grounding returns zero viewport dimensions -> falls back to standalone viewport eval
  const hZeroVp = createCdpHarness({
    visualGroundResult: {
      kind: 'miss',
      hitProtected: false,
      url: 'https://example.com/start',
      title: 'Test Page',
      viewport: { width: 0, height: 0 },
    },
    viewportEval: { width: 800, height: 600 },
  });
  const resZeroVp = await hZeroVp.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'click',
    x: 900,
    y: 200,
  });
  assert.equal(resZeroVp.ok, false);
  assert.equal(resZeroVp.error?.code, 'ACTION_BLOCKED');
  assert.match(resZeroVp.error?.message ?? '', /outside CDP viewport \(800x600\)/);
  assert.equal(hZeroVp.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 0);
  assert.equal(
    hZeroVp.evalLog.filter(
      (e) => !e.includes(VISUAL_POINT_GROUND_HELPER_KEY) && e.includes('window.innerWidth || 0'),
    ).length,
    1,
  );
});
