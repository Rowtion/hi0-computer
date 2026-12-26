import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  createLiveReflexActuators,
  type LiveReflexHostBrowserLike,
  type LiveReflexVmLike,
} from '../src/managed-live-reflex.js';
import type { CdpBatchCommand, CdpBatchResult, CdpCommandResult } from '../src/vm-driver.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProbeValue(overrides: Record<string, unknown> = {}) {
  return {
    __hi0InteractiveProbe: true,
    readyState: 'complete',
    stateSig: 'stable-state',
    url: 'https://example.com/app',
    title: 'Example App',
    viewportW: 1280,
    viewportH: 800,
    scrollY: 0,
    scrollX: 0,
    activeText: '',
    textDigest: 'stable-state',
    ...overrides,
  };
}

interface MockCdpRecorder {
  commands: Array<{ method: string; params?: Record<string, unknown>; targetId?: string }>;
  batches: Array<{ commands: CdpBatchCommand[]; targetId?: string }>;
  hostBrowser: LiveReflexHostBrowserLike;
}

function createMockHostBrowser(options: {
  includeCdpBatch: boolean;
  includeActivateTab?: boolean;
  cdpRttMs?: number;
  batchOk?: boolean;
  finalCommandOk?: boolean;
  probeStateSig?: string;
  clickTextCoords?: { cx: number; cy: number; matchedText?: string };
  hitElement?: { tag: string; text: string } | null;
}): MockCdpRecorder {
  const commands: MockCdpRecorder['commands'] = [];
  const batches: MockCdpRecorder['batches'] = [];
  const rttMs = options.cdpRttMs ?? 0;
  const activeTabId = 'tab-active';

  const cdpCommand = async <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
  ): Promise<CdpCommandResult<T>> => {
    commands.push({ method, params, targetId });
    if (rttMs > 0 && (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent')) {
      await sleep(rttMs);
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('document.elementFromPoint') && expr.includes('closest(')) {
        return {
          ok: true,
          result: { result: { value: options.hitElement ?? { tag: 'button', text: 'Play' } } } as T,
        };
      }
      if (expr.includes('const primarySelector =')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                found: true,
                matchedText: options.clickTextCoords?.matchedText ?? 'Start Game',
                prevUrl: 'https://example.com/app',
                cx: options.clickTextCoords?.cx ?? 420,
                cy: options.clickTextCoords?.cy ?? 260,
              },
            },
          } as T,
        };
      }
      if (expr.includes('__hi0InteractiveProbe')) {
        return {
          ok: true,
          result: {
            result: {
              value: makeProbeValue(
                options.probeStateSig ? { textDigest: options.probeStateSig } : undefined,
              ),
            },
          } as T,
        };
      }
      if (expr.includes('readyState:')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                readyState: 'complete',
                url: 'https://example.com/app',
                title: 'Example App',
              },
            },
          } as T,
        };
      }
      return {
        ok: true,
        result: {
          result: {
            value: makeProbeValue(
              options.probeStateSig ? { textDigest: options.probeStateSig } : undefined,
            ),
          },
        } as T,
      };
    }
    if (
      options.finalCommandOk === false &&
      ((method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') ||
        (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp'))
    ) {
      return { ok: false, error: 'simulated_input_failure' };
    }
    return { ok: true, result: {} as T };
  };

  const cdpBatch = async (
    cmds: readonly CdpBatchCommand[],
    targetId?: string,
  ): Promise<CdpBatchResult> => {
    batches.push({ commands: cmds.map((c) => ({ ...c })), targetId });
    if (rttMs > 0) {
      await sleep(rttMs);
    }
    if (options.batchOk === false) {
      return { ok: false, targetId, error: 'simulated_batch_failure' };
    }
    return { ok: true, targetId, results: cmds.map(() => ({})) };
  };

  const hostBrowser: LiveReflexHostBrowserLike = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveTabId: () => activeTabId,
    shouldPreferForDesktopScreenshot: () => true,
    launchApp: async () => ({ ok: true }),
    cdpTargets: async () => [
      {
        targetId: activeTabId,
        type: 'page',
        title: 'Example App',
        url: 'https://example.com/app',
      },
    ],
    cdpCommand,
    ...(options.includeCdpBatch ? { cdpBatch } : {}),
    ...(options.includeActivateTab
      ? {
          activateTab: async (targetId: string) => ({ ok: true, activeTabId: targetId }),
        }
      : {}),
  };

  return { commands, batches, hostBrowser };
}

describe('managed-live-reflex cdpBatch input pipelining and fallbacks', () => {
  it('click dispatches mouseMoved, mousePressed, mouseReleased in one cdpBatch call and returns batch ok', async () => {
    const rec = createMockHostBrowser({ includeCdpBatch: true });
    const reflex = createLiveReflexActuators({
      hostBrowser: rec.hostBrowser,
      postActionSettleMs: 0,
    });

    const res = await reflex.desktopInput({
      sessionId: 'sess-click-batch',
      action: 'click',
      x: 320,
      y: 240,
    });

    assert.equal(res.ok, true);
    assert.equal(rec.batches.length, 1, 'Expected exactly one cdpBatch call for click');
    assert.equal(rec.batches[0]!.targetId, 'tab-active');
    assert.deepEqual(rec.batches[0]!.commands, [
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 320, y: 240 } },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 320, y: 240, button: 'left', clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 320, y: 240, button: 'left', clickCount: 1 },
      },
    ]);
    assert.equal(
      rec.commands.filter((c) => c.method === 'Input.dispatchMouseEvent').length,
      0,
      'Must not dispatch sequential Input.dispatchMouseEvent when cdpBatch is available',
    );

    const failRec = createMockHostBrowser({ includeCdpBatch: true, batchOk: false });
    const failReflex = createLiveReflexActuators({
      hostBrowser: failRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const failRes = await failReflex.desktopInput({
      sessionId: 'sess-click-batch-fail',
      action: 'click',
      x: 100,
      y: 120,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRec.batches.length, 1);
  });

  it('click_text pointer fallback dispatches all three mouse events in one cdpBatch call for host-browser and VM backends', async () => {
    // 1. Host-browser backend
    const rec = createMockHostBrowser({
      includeCdpBatch: true,
      clickTextCoords: { cx: 420, cy: 260, matchedText: 'Start Game' },
    });
    const reflex = createLiveReflexActuators({
      hostBrowser: rec.hostBrowser,
      postActionSettleMs: 0,
    });

    const res = await reflex.browserAction({
      sessionId: 'sess-click-text-hb',
      action: 'click_text',
      text: 'Start Game',
    });

    assert.equal(res.ok, true);
    assert.equal(rec.batches.length, 1, 'Expected one cdpBatch call for click_text fallback');
    assert.equal(rec.batches[0]!.targetId, 'tab-active');
    assert.deepEqual(rec.batches[0]!.commands, [
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 420, y: 260 } },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 420, y: 260, button: 'left', clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 420, y: 260, button: 'left', clickCount: 1 },
      },
    ]);
    assert.equal(
      rec.commands.filter((c) => c.method === 'Input.dispatchMouseEvent').length,
      0,
    );

    // 2. VM backend (exercises resolveCdpBackend VM branch exposing cdpBatch)
    const vmBatches: Array<{ commands: CdpBatchCommand[]; targetId?: string }> = [];
    const vmMouseCommands: string[] = [];
    const vm: LiveReflexVmLike = {
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        {
          targetId: 'vm-tab-1',
          type: 'page',
          title: 'VM Page',
          url: 'https://example.com/vm',
        },
      ],
      cdpCommand: async <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
      ): Promise<CdpCommandResult<T>> => {
        if (method === 'Input.dispatchMouseEvent') {
          vmMouseCommands.push(String(params?.type ?? ''));
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('const primarySelector =')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    found: true,
                    matchedText: 'Canvas Play',
                    prevUrl: 'https://example.com/vm',
                    cx: 510,
                    cy: 300,
                  },
                },
              } as T,
            };
          }
          if (expr.includes('__hi0InteractiveProbe')) {
            return {
              ok: true,
              result: { result: { value: makeProbeValue({ url: 'https://example.com/vm' }) } } as T,
            };
          }
          if (expr.includes('readyState:')) {
            return {
              ok: true,
              result: {
                result: { value: { readyState: 'complete', url: 'https://example.com/vm', title: 'VM Page' } },
              } as T,
            };
          }
          return {
            ok: true,
            result: { result: { value: makeProbeValue({ url: 'https://example.com/vm' }) } } as T,
          };
        }
        return { ok: true, result: {} as T };
      },
      cdpBatch: async (cmds, targetId) => {
        vmBatches.push({ commands: cmds.map((c) => ({ ...c })), targetId });
        return { ok: true, targetId, results: cmds.map(() => ({})) };
      },
    };
    const vmReflex = createLiveReflexActuators({
      vm,
      postActionSettleMs: 0,
    });
    const vmRes = await vmReflex.browserAction({
      sessionId: 'sess-click-text-vm',
      action: 'click_text',
      text: 'Canvas Play',
    });
    assert.equal(vmRes.ok, true);
    assert.equal(vmBatches.length, 1);
    assert.equal(vmBatches[0]!.targetId, 'vm-tab-1');
    assert.deepEqual(
      vmBatches[0]!.commands.map((c) => c.params?.type),
      ['mouseMoved', 'mousePressed', 'mouseReleased'],
    );
    assert.equal(vmMouseCommands.length, 0);
  });

  it('key dispatches rawKeyDown/char/keyUp or keyDown/keyUp in one cdpBatch call in exact order', async () => {
    const rec = createMockHostBrowser({ includeCdpBatch: true });
    const reflex = createLiveReflexActuators({
      hostBrowser: rec.hostBrowser,
      postActionSettleMs: 0,
    });

    // Character key -> rawKeyDown, char, keyUp
    const charRes = await reflex.desktopInput({
      sessionId: 'sess-key-char',
      action: 'key',
      key: 'a',
    });
    assert.equal(charRes.ok, true);
    assert.equal(rec.batches.length, 1);
    assert.equal(rec.batches[0]!.targetId, 'tab-active');
    assert.deepEqual(rec.batches[0]!.commands, [
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'rawKeyDown',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: { type: 'char', text: 'a', key: 'a' },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          nativeVirtualKeyCode: 65,
        },
      },
    ]);

    // Non-character key -> keyDown, keyUp
    rec.batches.length = 0;
    const escRes = await reflex.desktopInput({
      sessionId: 'sess-key-esc',
      action: 'key',
      key: 'Escape',
    });
    assert.equal(escRes.ok, true);
    assert.equal(rec.batches.length, 1);
    assert.deepEqual(rec.batches[0]!.commands, [
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        },
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        },
      },
    ]);
    assert.equal(
      rec.commands.filter((c) => c.method === 'Input.dispatchKeyEvent').length,
      0,
      'Must not dispatch sequential Input.dispatchKeyEvent when cdpBatch is available',
    );

    // Propagates batch failure
    const failRec = createMockHostBrowser({ includeCdpBatch: true, batchOk: false });
    const failReflex = createLiveReflexActuators({
      hostBrowser: failRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const failRes = await failReflex.desktopInput({
      sessionId: 'sess-key-fail',
      action: 'key',
      key: 'Enter',
    });
    assert.equal(failRes.ok, false);
  });

  it('click, click_text fallback, and key fall back to sequential cdpCommand calls when cdpBatch is undefined', async () => {
    const rec = createMockHostBrowser({ includeCdpBatch: false });
    const reflex = createLiveReflexActuators({
      hostBrowser: rec.hostBrowser,
      postActionSettleMs: 0,
    });

    // 1. click fallback
    const clickRes = await reflex.desktopInput({
      sessionId: 'sess-seq-click',
      action: 'click',
      x: 200,
      y: 150,
    });
    assert.equal(clickRes.ok, true);
    const clickEvents = rec.commands.filter((c) => c.method === 'Input.dispatchMouseEvent');
    assert.deepEqual(
      clickEvents.map((c) => ({ type: c.params?.type, x: c.params?.x, y: c.params?.y, targetId: c.targetId })),
      [
        { type: 'mouseMoved', x: 200, y: 150, targetId: 'tab-active' },
        { type: 'mousePressed', x: 200, y: 150, targetId: 'tab-active' },
        { type: 'mouseReleased', x: 200, y: 150, targetId: 'tab-active' },
      ],
    );

    // 2. click_text pointer fallback
    rec.commands.length = 0;
    const clickTextRes = await reflex.browserAction({
      sessionId: 'sess-seq-click-text',
      action: 'click_text',
      text: 'Start Game',
    });
    assert.equal(clickTextRes.ok, true);
    const fallbackMouseEvents = rec.commands.filter((c) => c.method === 'Input.dispatchMouseEvent');
    assert.deepEqual(
      fallbackMouseEvents.map((c) => c.params?.type),
      ['mouseMoved', 'mousePressed', 'mouseReleased'],
    );

    // 3. key fallback
    rec.commands.length = 0;
    const keyRes = await reflex.desktopInput({
      sessionId: 'sess-seq-key',
      action: 'key',
      key: 'a',
    });
    assert.equal(keyRes.ok, true);
    const keyEvents = rec.commands.filter((c) => c.method === 'Input.dispatchKeyEvent');
    assert.deepEqual(
      keyEvents.map((c) => ({ type: c.params?.type, targetId: c.targetId })),
      [
        { type: 'rawKeyDown', targetId: 'tab-active' },
        { type: 'char', targetId: 'tab-active' },
        { type: 'keyUp', targetId: 'tab-active' },
      ],
    );

    // 4. Final command failure propagates ok: false in sequential fallback
    const failRec = createMockHostBrowser({ includeCdpBatch: false, finalCommandOk: false });
    const failReflex = createLiveReflexActuators({
      hostBrowser: failRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const failedClick = await failReflex.desktopInput({
      sessionId: 'sess-seq-click-fail',
      action: 'click',
      x: 50,
      y: 60,
    });
    assert.equal(failedClick.ok, false);
    const failedKey = await failReflex.desktopInput({
      sessionId: 'sess-seq-key-fail',
      action: 'key',
      key: 'Escape',
    });
    assert.equal(failedKey.ok, false);
  });

  it('resolveCdpBackend invokes Target.activateTarget and Page.bringToFront concurrently with correct session routing when activateTab is absent', async () => {
    const runConcurrencyCheck = async (mode: 'host-browser' | 'vm') => {
      let activeCalls = 0;
      let maxConcurrent = 0;
      const recorded: Array<{ method: string; params?: Record<string, unknown>; targetId?: string }> = [];

      let releaseBarrier!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      let startedCount = 0;

      const cdpCommand = async <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
      ): Promise<CdpCommandResult<T>> => {
        if (method === 'Target.activateTarget' || method === 'Page.bringToFront') {
          recorded.push({ method, params, targetId });
          activeCalls += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCalls);
          startedCount += 1;
          if (startedCount >= 2) {
            releaseBarrier();
          }
          // Wait up to 250ms for the peer call to start concurrently; sequential execution would time out this race.
          await Promise.race([bothStarted, sleep(250)]);
          activeCalls -= 1;
          if (method === 'Target.activateTarget') {
            // Ensure Promise.allSettled swallows rejections without blocking Page.bringToFront
            throw new Error('simulated_activate_error');
          }
          return { ok: true, result: {} as T };
        }
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            result: {
              result: {
                value: {
                  readyState: 'complete',
                  url: 'https://example.com/reuse',
                  title: 'Reuse Tab',
                  headings: ['Reuse Heading'],
                  topItems: [],
                  textPreview: 'Reuse body',
                },
              },
            } as T,
          };
        }
        return { ok: true, result: {} as T };
      };

      const targets = [
        {
          targetId: 'tab-reuse-1',
          type: 'page',
          title: 'Reuse Tab',
          url: 'https://example.com/reuse',
        },
      ];

      const reflex =
        mode === 'host-browser'
          ? createLiveReflexActuators({
              hostBrowser: {
                isEnabled: () => true,
                isRunning: () => true,
                launchApp: async () => ({ ok: true }),
                cdpTargets: async () => targets,
                cdpCommand,
                // Intentionally omit activateTab to exercise fallback
              },
              postActionSettleMs: 0,
            })
          : createLiveReflexActuators({
              vm: {
                launchApp: async () => ({ ok: true }),
                cdpTargets: async () => targets,
                cdpCommand,
              },
              postActionSettleMs: 0,
            });

      const res = await reflex.openUrlOrApp({
        sessionId: `sess-activate-${mode}`,
        url: 'https://example.com/reuse',
      });

      assert.equal(res.ok, true, `Expected reuse_tab to succeed for ${mode}`);
      assert.equal(res.mode, 'reuse_tab');
      assert.equal(
        maxConcurrent,
        2,
        `Expected Target.activateTarget and Page.bringToFront to run concurrently for ${mode}, maxConcurrent=${maxConcurrent}`,
      );
      const activateCall = recorded.find((c) => c.method === 'Target.activateTarget');
      const bringCall = recorded.find((c) => c.method === 'Page.bringToFront');
      assert.ok(activateCall, `Expected Target.activateTarget call for ${mode}`);
      assert.ok(bringCall, `Expected Page.bringToFront call for ${mode}`);
      assert.equal(
        activateCall.targetId,
        undefined,
        'Target.activateTarget must NOT be routed to a page session targetId',
      );
      assert.deepEqual(activateCall.params, { targetId: 'tab-reuse-1' });
      assert.equal(
        bringCall.targetId,
        'tab-reuse-1',
        'Page.bringToFront must be routed to the page targetId',
      );
    };

    await runConcurrencyCheck('host-browser');
    await runConcurrencyCheck('vm');
  });

  it('benchmark: cdpBatch measurably reduces click and key dispatch latency under simulated CDP RTT', async () => {
    const simulatedRttMs = 25;
    const iterations = 4;

    const seqRec = createMockHostBrowser({ includeCdpBatch: false, cdpRttMs: simulatedRttMs });
    const batchRec = createMockHostBrowser({ includeCdpBatch: true, cdpRttMs: simulatedRttMs });

    const seqReflex = createLiveReflexActuators({
      hostBrowser: seqRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const batchReflex = createLiveReflexActuators({
      hostBrowser: batchRec.hostBrowser,
      postActionSettleMs: 0,
    });

    const seqClickStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const res = await seqReflex.desktopInput({
        sessionId: 'bench-seq-click',
        action: 'click',
        x: 300 + i,
        y: 200,
      });
      assert.equal(res.ok, true);
    }
    const seqClickAvgMs = (performance.now() - seqClickStart) / iterations;

    const batchClickStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const res = await batchReflex.desktopInput({
        sessionId: 'bench-batch-click',
        action: 'click',
        x: 300 + i,
        y: 200,
      });
      assert.equal(res.ok, true);
    }
    const batchClickAvgMs = (performance.now() - batchClickStart) / iterations;

    const seqKeyStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const res = await seqReflex.desktopInput({
        sessionId: 'bench-seq-key',
        action: 'key',
        key: 'a',
      });
      assert.equal(res.ok, true);
    }
    const seqKeyAvgMs = (performance.now() - seqKeyStart) / iterations;

    const batchKeyStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const res = await batchReflex.desktopInput({
        sessionId: 'bench-batch-key',
        action: 'key',
        key: 'a',
      });
      assert.equal(res.ok, true);
    }
    const batchKeyAvgMs = (performance.now() - batchKeyStart) / iterations;

    console.info(
      `[live-reflex cdpBatch benchmark @ ${simulatedRttMs}ms RTT] ` +
        `click: sequential=${seqClickAvgMs.toFixed(1)}ms vs batched=${batchClickAvgMs.toFixed(1)}ms | ` +
        `key('a'): sequential=${seqKeyAvgMs.toFixed(1)}ms vs batched=${batchKeyAvgMs.toFixed(1)}ms`,
    );

    assert.ok(
      batchClickAvgMs < seqClickAvgMs * 0.65,
      `Expected batched click (${batchClickAvgMs.toFixed(1)}ms) to be significantly faster than sequential (${seqClickAvgMs.toFixed(1)}ms)`,
    );
    assert.ok(
      batchKeyAvgMs < seqKeyAvgMs * 0.65,
      `Expected batched key (${batchKeyAvgMs.toFixed(1)}ms) to be significantly faster than sequential (${seqKeyAvgMs.toFixed(1)}ms)`,
    );
    assert.equal(batchRec.batches.length, iterations * 2);
  });

  it('click_text skips readyState polling on non-navigating clicks and still polls during navigation', async () => {
    // 1. Non-navigating click: afterProbe reports readyState === 'complete' and unchanged URL
    let nonNavReadyStatePolls = 0;
    let nonNavProbeCount = 0;
    const nonNavReflex = createLiveReflexActuators({
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-non-nav',
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          {
            targetId: 'tab-non-nav',
            type: 'page',
            title: 'Dashboard',
            url: 'https://example.com/dashboard',
          },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<CdpCommandResult<T>> => {
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('__hi0InteractiveProbe')) {
              nonNavProbeCount += 1;
              return {
                ok: true,
                result: {
                  result: {
                    value: makeProbeValue({
                      readyState: 'complete',
                      url: 'https://example.com/dashboard',
                      title: 'Dashboard',
                      stateSig: nonNavProbeCount === 1 ? 'sig-before' : 'sig-after',
                    }),
                  },
                } as T,
              };
            }
            if (expr.includes('const primarySelector =')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Toggle Filter',
                      prevUrl: 'https://example.com/dashboard',
                      cx: 240,
                      cy: 120,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('readyState:')) {
              nonNavReadyStatePolls += 1;
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: 'https://example.com/dashboard',
                      title: 'Dashboard',
                    },
                  },
                } as T,
              };
            }
          }
          return { ok: true, result: {} as T };
        },
      },
      postActionSettleMs: 0,
    });

    const nonNavRes = await nonNavReflex.browserAction({
      sessionId: 'sess-non-nav-click',
      action: 'click_text',
      text: 'Toggle Filter',
    });
    assert.equal(nonNavRes.ok, true);
    assert.equal(nonNavRes.uiChanged, true);
    assert.equal(nonNavProbeCount, 2, 'Expected beforeProbe and afterProbe only');
    assert.equal(
      nonNavReadyStatePolls,
      0,
      'Non-navigating click_text must execute zero readyState polling round-trips after afterProbe',
    );

    // 2. Navigating click: afterProbe reports readyState === 'loading' -> polls until complete and re-probes on URL change
    let navReadyStatePolls = 0;
    let navProbeCount = 0;
    const navReflex = createLiveReflexActuators({
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-nav',
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          {
            targetId: 'tab-nav',
            type: 'page',
            title: 'Home',
            url: 'https://example.com/home',
          },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<CdpCommandResult<T>> => {
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('__hi0InteractiveProbe')) {
              navProbeCount += 1;
              if (navProbeCount === 1) {
                return {
                  ok: true,
                  result: {
                    result: {
                      value: makeProbeValue({
                        readyState: 'complete',
                        url: 'https://example.com/home',
                        title: 'Home',
                        stateSig: 'sig-home',
                      }),
                    },
                  } as T,
                };
              }
              if (navProbeCount === 2) {
                return {
                  ok: true,
                  result: {
                    result: {
                      value: makeProbeValue({
                        readyState: 'loading',
                        url: 'https://example.com/home',
                        title: 'Home',
                        stateSig: 'sig-loading',
                      }),
                    },
                  } as T,
                };
              }
              return {
                ok: true,
                result: {
                  result: {
                    value: makeProbeValue({
                      readyState: 'complete',
                      url: 'https://example.com/next',
                      title: 'Next Page',
                      stateSig: 'sig-next',
                    }),
                  },
                } as T,
              };
            }
            if (expr.includes('const primarySelector =')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Open Next',
                      prevUrl: 'https://example.com/home',
                      cx: 310,
                      cy: 180,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('readyState:')) {
              navReadyStatePolls += 1;
              return {
                ok: true,
                result: {
                  result: {
                    value:
                      navReadyStatePolls === 1
                        ? {
                            readyState: 'loading',
                            url: 'https://example.com/home',
                            title: 'Home',
                          }
                        : {
                            readyState: 'complete',
                            url: 'https://example.com/next',
                            title: 'Next Page',
                          },
                  },
                } as T,
              };
            }
          }
          return { ok: true, result: {} as T };
        },
      },
      postActionSettleMs: 0,
    });

    const navRes = await navReflex.browserAction({
      sessionId: 'sess-nav-click',
      action: 'click_text',
      text: 'Open Next',
    });
    assert.equal(navRes.ok, true);
    assert.equal(navReadyStatePolls, 2, 'Navigating click must poll readyState until !== loading');
    assert.equal(navProbeCount, 3, 'Expected re-probe once navigation updated the URL');
    assert.equal(navRes.url, 'https://example.com/next');
    assert.equal(navRes.title, 'Next Page');
  });

  it('click_text resolveExpr pre-filters text before layout/style and resolves custom cursor:pointer div/span fallbacks', async () => {
    const capturedExprs: string[] = [];
    const reflex = createLiveReflexActuators({
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-dom',
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          {
            targetId: 'tab-dom',
            type: 'page',
            title: 'DOM Test',
            url: 'https://example.com/dom',
          },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<CdpCommandResult<T>> => {
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            capturedExprs.push(expr);
            if (expr.includes('__hi0InteractiveProbe')) {
              return {
                ok: true,
                result: { result: { value: makeProbeValue() } } as T,
              };
            }
            if (expr.includes('const primarySelector =')) {
              return { ok: true, result: { result: { value: { found: false } } } as T };
            }
          }
          return { ok: true, result: {} as T };
        },
      },
      postActionSettleMs: 0,
    });

    await reflex.browserAction({
      sessionId: 'sess-capture-1',
      action: 'click_text',
      text: 'Custom Tile',
    });
    const probeExpr = capturedExprs.find((e) => e.includes('__hi0InteractiveProbe'));
    const resolveCustomExpr = capturedExprs.find((e) => e.includes('const primarySelector ='));
    assert.ok(probeExpr, 'Expected PROBE_INTERACTIVE_STATE_EXPR to be evaluated');
    assert.ok(resolveCustomExpr, 'Expected click_text resolveExpr to be evaluated');

    interface MockEl {
      tagName: string;
      textContent: string;
      innerText?: string;
      children: MockEl[];
      attrs: Record<string, string>;
      rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
      style: Record<string, string>;
      inDialog?: boolean;
      parentElement?: MockEl | null;
      rectCalls: number;
      styleCalls: number;
      scrolledIntoView: boolean;
      getBoundingClientRect: () => MockEl['rect'];
      getAttribute: (name: string) => string | null;
      closest: (sel: string) => MockEl | null;
      scrollIntoView: () => void;
      querySelectorAll: (sel: string) => MockEl[];
      getElementsByTagName: (tag: string) => MockEl[];
    }

    const makeEl = (opts: {
      tag: string;
      text: string;
      cursor?: string;
      position?: string;
      zIndex?: string;
      width?: number;
      height?: number;
      children?: MockEl[];
      attrs?: Record<string, string>;
      inDialog?: boolean;
    }): MockEl => {
      const w = opts.width ?? 120;
      const h = opts.height ?? 36;
      const el: MockEl = {
        tagName: opts.tag.toUpperCase(),
        textContent: opts.text,
        innerText: opts.text,
        children: opts.children ?? [],
        attrs: opts.attrs ?? {},
        rect: { left: 100, top: 100, right: 100 + w, bottom: 100 + h, width: w, height: h },
        style: {
          visibility: 'visible',
          display: 'block',
          opacity: '1',
          cursor: opts.cursor ?? 'default',
          position: opts.position ?? 'static',
          zIndex: opts.zIndex ?? 'auto',
        },
        inDialog: opts.inDialog,
        parentElement: null,
        rectCalls: 0,
        styleCalls: 0,
        scrolledIntoView: false,
        getBoundingClientRect() {
          this.rectCalls += 1;
          return this.rect;
        },
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        closest() {
          return this.inDialog ? this : null;
        },
        scrollIntoView() {
          this.scrolledIntoView = true;
        },
        querySelectorAll(sel: string) {
          if (sel.includes('button')) {
            return this.children.filter((c) => c.tagName === 'BUTTON');
          }
          return [];
        },
        getElementsByTagName(tag: string) {
          return this.children.filter((c) => c.tagName === tag.toUpperCase());
        },
      };
      for (const c of el.children) c.parentElement = el;
      return el;
    };

    const primaryBtn = makeEl({ tag: 'button', text: 'Save Changes' });
    const noisyDiv = makeEl({ tag: 'div', text: 'Unrelated Card', cursor: 'pointer' });
    const customDiv = makeEl({ tag: 'div', text: 'Custom Tile', cursor: 'pointer' });
    const nonPointerDiv = makeEl({ tag: 'div', text: 'Custom Tile', cursor: 'default' });

    const runResolve = (expr: string, primaryNodes: MockEl[], fallbackNodes: MockEl[]) => {
      const sandbox = {
        WeakMap,
        location: { href: 'https://example.com/dom' },
        window: {
          getComputedStyle(el: MockEl) {
            el.styleCalls += 1;
            return el.style;
          },
        },
        document: {
          querySelectorAll(sel: string) {
            if (sel.includes('button')) return primaryNodes;
            if (sel.includes('div, span, label')) return fallbackNodes;
            return [];
          },
        },
      };
      return vm.runInNewContext(expr, sandbox) as {
        found: boolean;
        matchedText?: string;
        cx?: number;
        cy?: number;
      };
    };

    // Custom cursor:pointer div resolves in Phase 2 when no semantic button matches,
    // and unrelated non-matching divs never trigger layout or style reads.
    const customRes = runResolve(resolveCustomExpr, [primaryBtn], [noisyDiv, nonPointerDiv, customDiv]);
    assert.equal(customRes.found, true);
    assert.equal(customRes.matchedText, 'Custom Tile');
    assert.equal(noisyDiv.rectCalls, 0, 'Non-matching div must not trigger getBoundingClientRect');
    assert.equal(noisyDiv.styleCalls, 0, 'Non-matching div must not trigger getComputedStyle');
    assert.equal(customDiv.styleCalls, 1, 'Matched candidate must check computed style at most once');

    // Probe expression: detects custom fixed-position modal when no semantic dialog exists,
    // caches visibility, returns readyState, and never touches document.body.innerText.
    const modalBtn = makeEl({ tag: 'button', text: 'Confirm Modal' });
    const customModal = makeEl({
      tag: 'div',
      text: 'Custom Overlay Prompt Confirm Modal',
      position: 'fixed',
      zIndex: '50',
      width: 400,
      height: 200,
      children: [modalBtn],
    });
    let innerTextReadCount = 0;
    const mockBody = {
      children: [customModal],
      get innerText() {
        innerTextReadCount += 1;
        return 'SHOULD NOT BE READ';
      },
      textContent: 'SHOULD NOT BE READ',
    };
    const textNodes = [{ nodeType: 3, nodeValue: 'Hello from bounded tree walker' }];
    let walkIdx = 0;
    const probeSandbox = {
      WeakMap,
      Set,
      Array,
      Math,
      Number,
      String,
      Boolean,
      JSON,
      parseInt,
      NodeFilter: {
        SHOW_ELEMENT: 1,
        SHOW_TEXT: 4,
        FILTER_ACCEPT: 1,
        FILTER_REJECT: 2,
        FILTER_SKIP: 3,
      },
      location: { href: 'https://example.com/dom' },
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        scrollY: 0,
        localStorage: {
          length: 1,
          key: () => 'gameState',
          getItem: () => JSON.stringify({ score: 42 }),
        },
        getComputedStyle(el: MockEl) {
          el.styleCalls += 1;
          return el.style;
        },
      },
      document: {
        readyState: 'interactive',
        title: 'DOM Test',
        body: mockBody,
        elementsFromPoint: () => [modalBtn, customModal],
        querySelectorAll(sel: string) {
          if (sel.includes('dialog[open]')) return [];
          if (sel.includes('button')) return [primaryBtn, modalBtn];
          return [];
        },
        getElementsByTagName(tag: string) {
          if (tag === 'div') return [customDiv];
          return [];
        },
        createTreeWalker() {
          return {
            nextNode() {
              return walkIdx < textNodes.length ? textNodes[walkIdx++] : null;
            },
          };
        },
      },
    };
    const probeOut = vm.runInNewContext(probeExpr, probeSandbox) as {
      __hi0InteractiveProbe: boolean;
      readyState: string;
      activeDialog: { text: string; buttons: string[] } | null;
      visibleButtons: string[];
      liveStateSummary: string;
    };
    assert.equal(probeOut.__hi0InteractiveProbe, true);
    assert.equal(probeOut.readyState, 'interactive');
    assert.equal(innerTextReadCount, 0, 'PROBE_INTERACTIVE_STATE_EXPR must not read document.body.innerText');
    assert.ok(probeOut.activeDialog, 'Expected custom fixed-position modal to be detected');
    assert.deepEqual(Array.from(probeOut.activeDialog.buttons), ['Confirm Modal']);
    assert.equal(customModal.rectCalls, 1, 'Custom modal must be measured at most once via visibility cache');
    assert.equal(customModal.styleCalls, 1, 'Custom modal style must be computed at most once via visibility cache');
    assert.ok(probeOut.liveStateSummary.includes('score=42'));
  });
});
