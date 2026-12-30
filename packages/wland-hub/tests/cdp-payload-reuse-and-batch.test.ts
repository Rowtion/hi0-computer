import assert from 'node:assert/strict';
import test from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import {
  BATCH_ASSERT_PROBE_EXPRESSION,
  BATCH_ASSERT_PROBE_HELPER_KEY,
  CDP_POST_ACTION_SETTLE_HELPER_KEY,
  OBSERVE_HELPER_KEY,
  PAGE_SUMMARY_EXPRESSION,
  SCROLL_REF_INTO_VIEW_HELPER_KEY,
  VISUAL_POINT_GROUND_HELPER_KEY,
} from '../src/runtime/cdp-dom-engine.js';
import { executeActionBatch } from '../src/runtime/tier1-action-batch.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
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
  batchProbeResponse?: (args: Record<string, unknown>) => Record<string, unknown>;
}

function createCdpHarness(opts: HarnessOptions = {}) {
  const evalLog: string[] = [];
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const batchCalls: Array<readonly CdpBatchCommand[]> = [];
  let observeCallsArgs: unknown[] = [];
  const batchProbeArgsLog: Array<Record<string, unknown>> = [];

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

        // BATCH_ASSERT_PROBE_HELPER_KEY
        if (expr.includes(BATCH_ASSERT_PROBE_HELPER_KEY)) {
          const warmMatch = expr.match(/\?f\((.*)\):\{/s);
          const coldMatch = expr.match(/\)\)\((.*)\)$/s);
          const rawArgs = warmMatch?.[1] ?? coldMatch?.[1];
          const parsedArg =
            rawArgs !== undefined ? (JSON.parse(`[${rawArgs}]`)[0] as Record<string, unknown>) : {};
          batchProbeArgsLog.push(parsedArg ?? {});
          const probeValue = opts.batchProbeResponse
            ? opts.batchProbeResponse(parsedArg ?? {})
            : {
                ...(parsedArg?.needUrl ? { url: 'https://example.com/start' } : {}),
                ...(parsedArg?.needTitle ? { title: 'Test Page' } : {}),
                ...(parsedArg?.ref ? { refPresent: true } : {}),
              };
          return {
            ok: true,
            targetId: 'tab-1',
            result: {
              result: {
                value: probeValue,
              },
            } as T,
          };
        }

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

  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({ arbiter, vm });
  return {
    arbiter,
    runtime,
    evalLog,
    cdpCalls,
    batchCalls,
    batchProbeArgsLog,
    getLastObserveArgs: () => observeCallsArgs,
    clearLogs: () => {
      evalLog.length = 0;
      cdpCalls.length = 0;
      batchCalls.length = 0;
      batchProbeArgsLog.length = 0;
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
    submit: true,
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
  // 1. Grounding throws on submit fill -> falls back to PAGE_SUMMARY and DETECT_DOM_SECRET_FIELD
  const hThrow = createCdpHarness({ visualGroundResult: 'throw', secretProtected: true });
  const resThrow = await hThrow.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'fill',
    x: 200,
    y: 150,
    text: 'secret',
    submit: true,
  });
  assert.equal(resThrow.ok, false);
  assert.equal(resThrow.error?.code, 'ACTION_BLOCKED');
  assert.equal(hThrow.evalLog.filter((e) => e.includes(PAGE_SUMMARY_EXPRESSION)).length, 1);
  assert.equal(hThrow.evalLog.filter((e) => e.includes(DETECT_DOM_SECRET_FIELD_HELPER_KEY)).length, 1);

  // 2. snapToSemantic: false on submit fill -> skips VISUAL_POINT_GROUND and falls back to PAGE_SUMMARY + DETECT_DOM_SECRET_FIELD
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
    submit: true,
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

test('5-step asserted batch uses BATCH_ASSERT_PROBE_HELPER_KEY instead of OBSERVE_HELPER_KEY and preserves pre-batch @e refs', async () => {
  // Ensure BATCH_ASSERT_PROBE_EXPRESSION parses cleanly as JS
  const compiled = new Function(`return (${BATCH_ASSERT_PROBE_EXPRESSION});`)();
  assert.equal(typeof compiled, 'function');

  const h = createCdpHarness();
  const obs = await h.runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(obs.ok, true);
  const obsNodes = (obs.data as { nodes: Array<{ ref: string; name: string }> }).nodes;
  const btnRef = obsNodes[0]!.ref;
  const inputRef = obsNodes[1]!.ref;

  h.clearLogs();
  const batchRes = await executeActionBatch({
    sessionId: 'sess-batch-5step',
    probeUiState: (assertion) => h.runtime.probeBatchUiState(assertion, { sessionId: 'sess-batch-5step' }),
    steps: [
      {
        id: 'step_1',
        action: 'click',
        params: { targetId: 'tab-1', ref: btnRef },
        assertBefore: { urlIncludes: 'example.com/start', requireRefPresent: btnRef },
      },
      {
        id: 'step_2',
        action: 'fill',
        params: { targetId: 'tab-1', ref: inputRef, text: 'hello' },
        assertBefore: { titleIncludes: 'Test Page', requireRefPresent: inputRef },
      },
      {
        id: 'step_3',
        action: 'type',
        params: { targetId: 'tab-1', text: ' world' },
        assertBefore: { requireNoActiveDialog: true },
      },
      {
        id: 'step_4',
        action: 'click',
        params: { targetId: 'tab-1', ref: btnRef },
        assertBefore: {
          urlIncludes: '/start',
          titleIncludes: 'Test',
          requireNoActiveDialog: true,
          requireRefPresent: btnRef,
        },
      },
      {
        id: 'step_5',
        action: 'click',
        params: { targetId: 'tab-1', ref: inputRef },
        assertBefore: { requireRefPresent: inputRef },
      },
    ],
    executeStep: async (step) => {
      const toolName = step.action === 'type' ? 'ui_type' : 'ui_act';
      const payload =
        toolName === 'ui_act' ? { action: step.action, ...step.params } : { ...step.params };
      const res = await h.runtime.executeTool(toolName, payload);
      return {
        ok: res.ok,
        ...(res.error ? { error: `${res.error.code}: ${res.error.message}` } : {}),
      };
    },
  });

  assert.equal(batchRes.ok, true, JSON.stringify(batchRes));
  assert.equal(batchRes.aborted, false);
  assert.equal(batchRes.completedSteps, 5);
  assert.equal(
    h.evalLog.filter((e) => e.includes(BATCH_ASSERT_PROBE_HELPER_KEY)).length,
    5,
    'Expected 5 BATCH_ASSERT_PROBE_HELPER_KEY evaluations for 5 asserted steps',
  );
  assert.equal(
    h.evalLog.filter((e) => e.includes(OBSERVE_HELPER_KEY)).length,
    0,
    'Expected zero OBSERVE_HELPER_KEY evaluations during asserted batch',
  );

  // Verify each probe requested only the predicates declared on that step
  assert.deepEqual(Object.keys(h.batchProbeArgsLog[0]!).sort(), ['needUrl', 'ref']);
  assert.deepEqual(Object.keys(h.batchProbeArgsLog[1]!).sort(), ['needTitle', 'ref']);
  assert.deepEqual(Object.keys(h.batchProbeArgsLog[2]!).sort(), ['needDialog']);
  assert.deepEqual(
    Object.keys(h.batchProbeArgsLog[3]!).sort(),
    ['needDialog', 'needTitle', 'needUrl', 'ref'],
  );
  assert.deepEqual(Object.keys(h.batchProbeArgsLog[4]!).sort(), ['ref']);

  // Pre-batch @e ref remains valid after the entire batch (no snapshot invalidation / STALE_REF)
  const postAct = await h.runtime.executeTool('ui_act', {
    targetId: 'tab-1',
    action: 'click',
    ref: btnRef,
  });
  assert.equal(postAct.ok, true, 'Expected pre-batch ref to remain valid after asserted batch');
});

test('probeBatchUiState enforces all assertBefore failure modes (url, title, DOM dialog, pending JS dialog, AT-SPI modal, ref, frameDigest)', async () => {
  // 1. url_mismatch, title_mismatch, DOM unexpected_active_dialog, disconnected DOM ref
  let probeOverride: Record<string, unknown> = {};
  const h = createCdpHarness({
    batchProbeResponse: () => probeOverride,
  });
  const obs = await h.runtime.executeTool('ui_observe', { targetId: 'tab-1' });
  assert.equal(obs.ok, true);
  const btnRef = (obs.data as { nodes: Array<{ ref: string }> }).nodes[0]!.ref;

  // url_mismatch
  probeOverride = { url: 'https://other.example/login' };
  const urlFail = await executeActionBatch({
    sessionId: 'sess-fail-url',
    probeUiState: (a) => h.runtime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { urlIncludes: '/checkout' } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(urlFail.aborted, true);
  assert.equal(urlFail.abortReason, 'url_mismatch:expected_substring=/checkout');

  // title_mismatch
  probeOverride = { title: 'Login Page' };
  const titleFail = await executeActionBatch({
    sessionId: 'sess-fail-title',
    probeUiState: (a) => h.runtime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { titleIncludes: 'Dashboard' } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(titleFail.aborted, true);
  assert.equal(titleFail.abortReason, 'title_mismatch:expected_substring=Dashboard');

  // DOM activeDialog
  probeOverride = { activeDialog: 'Confirm Deletion' };
  const dlgFail = await executeActionBatch({
    sessionId: 'sess-fail-dlg',
    probeUiState: (a) => h.runtime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireNoActiveDialog: true } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(dlgFail.aborted, true);
  assert.equal(dlgFail.abortReason, 'unexpected_active_dialog:Confirm Deletion');

  // DOM ref disconnected / hidden (refPresent: false)
  probeOverride = { refPresent: false };
  const domMissingRef = await executeActionBatch({
    sessionId: 'sess-fail-dom-ref',
    probeUiState: (a) => h.runtime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireRefPresent: btnRef } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(domMissingRef.aborted, true);
  assert.equal(domMissingRef.abortReason, `missing_ref:${btnRef}`);

  // Hub-side invalid/stale ref short-circuits without any CDP evaluation
  h.clearLogs();
  const staleHubRef = await executeActionBatch({
    sessionId: 'sess-fail-hub-ref',
    probeUiState: (a) => h.runtime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireRefPresent: '@e99_s99_n1' } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(staleHubRef.aborted, true);
  assert.equal(staleHubRef.abortReason, 'missing_ref:@e99_s99_n1');
  assert.equal(h.evalLog.length, 0, 'Expected hub-invalid ref to short-circuit with zero CDP evals');

  // 2. Pending unhandled browser JavaScript dialog via hostBrowser.getDialogLogs
  let hostCdpCalls = 0;
  const hostBrowserWithPendingDialog = {
    isAvailable: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    getActiveTabId: () => 'hb-tab-1',
    shouldRouteDefaultCdp: () => true,
    shouldPreferForDesktopScreenshot: () => true,
    markWaylandActive: () => {},
    launchApp: async () => null,
    cdpTargets: async () => [
      { targetId: 'hb-tab-1', type: 'page', title: 'Host Page', url: 'https://host.test', attached: true },
    ],
    cdpCommand: async () => {
      hostCdpCalls += 1;
      return { ok: true, targetId: 'hb-tab-1', result: {} };
    },
    cdpBatch: async () => ({ ok: true, targetId: 'hb-tab-1', results: [] }),
    getDialogLogs: () => ({
      ok: true as const,
      targetId: 'hb-tab-1',
      entries: [
        {
          seq: 1,
          ts: Date.now(),
          targetId: 'hb-tab-1',
          type: 'confirm' as const,
          message: 'Leave this page?',
          handled: false,
          action: 'dismiss' as const,
        },
      ],
      lastSeq: 1,
      policy: { action: 'dismiss' as const },
    }),
    getLatestScreencastJpeg: () => ({
      buffer: Buffer.from('frame'),
      updatedAt: Date.now(),
      live: true,
      targetId: 'hb-tab-1',
      seq: 5,
      hash: 'digest-abc123',
    }),
  } as unknown as HostBrowserRuntimeBridge;

  const hbRuntime = createMcpRuntime({
    arbiter: new InputArbiter(),
    hostBrowser: hostBrowserWithPendingDialog,
  });

  const jsDlgFail = await executeActionBatch({
    sessionId: 'sess-fail-js-dlg',
    probeUiState: (a) => hbRuntime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireNoActiveDialog: true } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(jsDlgFail.aborted, true);
  assert.equal(jsDlgFail.abortReason, 'unexpected_active_dialog:Leave this page?');
  assert.equal(hostCdpCalls, 0, 'Pending JS dialog check must not invoke CDP Runtime.evaluate');

  // 3. requireFrameDigest pass and fail
  const digestOk = await executeActionBatch({
    sessionId: 'sess-digest-ok',
    probeUiState: (a) => hbRuntime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireFrameDigest: 'digest-abc123' } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(digestOk.ok, true);
  assert.equal(digestOk.aborted, false);

  const digestFail = await executeActionBatch({
    sessionId: 'sess-digest-fail',
    probeUiState: (a) => hbRuntime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireFrameDigest: 'digest-old' } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(digestFail.aborted, true);
  assert.equal(digestFail.abortReason, 'frame_digest_mutated:expected=digest-old');

  // 4. AT-SPI modalBlocking detection without mutating snapshots
  const atspiVm: McpVmController = {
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
    ensureRunning: async () => atspiVm.status(),
    launchApp: async (app) => ({ ok: true, app, pid: 100 }),
    reset: async () => atspiVm.status(),
    atspiObserve: async () => ({
      ok: true,
      appName: 'gedit',
      windowTitle: 'Untitled',
      windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      modalBlocking: true,
      modalTitle: 'Save changes?',
      nodes: [],
    }),
  };
  const fakeShadow = {
    isConnected: () => true,
    windows: () => [
      {
        key: 'win-gedit',
        conn: 1,
        appId: 'org.gnome.gedit',
        title: 'Untitled',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        focused: true,
        minimized: false,
      },
    ],
    findWindow: () => ({
      key: 'win-gedit',
      conn: 1,
      appId: 'org.gnome.gedit',
      title: 'Untitled',
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      focused: true,
      minimized: false,
    }),
  } as unknown as ShadowCompositor;

  const atspiRuntime = createMcpRuntime({
    arbiter: new InputArbiter(),
    vm: atspiVm,
    shadow: fakeShadow,
  });
  const atspiDlgFail = await executeActionBatch({
    sessionId: 'sess-atspi-modal',
    probeUiState: (a) => atspiRuntime.probeBatchUiState(a),
    steps: [{ id: 's1', action: 'click', params: {}, assertBefore: { requireNoActiveDialog: true } }],
    executeStep: async () => ({ ok: true }),
  });
  assert.equal(atspiDlgFail.aborted, true);
  assert.equal(atspiDlgFail.abortReason, 'unexpected_active_dialog:Save changes?');
});

test('probeBatchUiState never cold-launches host browser when no tab or desktop window is open', async () => {
  let cdpCalled = false;
  let launchCalled = false;
  const idleHostBrowser = {
    isAvailable: () => true,
    isRunning: () => false,
    getActiveSurface: () => 'wayland',
    shouldRouteDefaultCdp: () => true,
    shouldPreferForDesktopScreenshot: () => false,
    markWaylandActive: () => {},
    launchApp: async () => {
      launchCalled = true;
      return null;
    },
    cdpTargets: async () => [],
    cdpCommand: async () => {
      cdpCalled = true;
      return { ok: true, result: {} };
    },
    cdpBatch: async () => ({ ok: true, results: [] }),
  } as unknown as HostBrowserRuntimeBridge;

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    hostBrowser: idleHostBrowser,
  });

  const state = await runtime.probeBatchUiState({
    urlIncludes: 'https://example.com',
    requireNoActiveDialog: true,
  });
  assert.equal(launchCalled, false);
  assert.equal(cdpCalled, false);
  assert.equal(state.url, undefined);
});
