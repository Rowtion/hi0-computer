import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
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
  getTargetsCount: () => number;
  hostBrowser: LiveReflexHostBrowserLike;
}

function createMockHostBrowser(options: {
  includeCdpBatch: boolean;
  includeActivateTab?: boolean;
  activeTabId?: string | null;
  cdpRttMs?: number;
  batchOk?: boolean;
  finalCommandOk?: boolean;
  probeStateSig?: string;
  viewportW?: number;
  viewportH?: number;
  clickTextCoords?: { cx: number; cy: number; matchedText?: string };
  hitElement?: { tag: string; text: string } | null;
  secretField?: { protected: boolean; kind?: 'password' | 'payment_card' };
}): MockCdpRecorder {
  const commands: MockCdpRecorder['commands'] = [];
  const batches: MockCdpRecorder['batches'] = [];
  let targetsCount = 0;
  const rttMs = options.cdpRttMs ?? 0;
  const activeTabId = options.activeTabId === undefined ? 'tab-active' : options.activeTabId;
  const probeOverrides: Record<string, unknown> = {
    ...(options.probeStateSig ? { textDigest: options.probeStateSig } : {}),
    ...(options.viewportW !== undefined ? { viewportW: options.viewportW } : {}),
    ...(options.viewportH !== undefined ? { viewportH: options.viewportH } : {}),
  };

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
      if (expr.includes('__hi0InteractiveProbe') && expr.includes('secretField')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                probe: makeProbeValue(probeOverrides),
                secretField: options.secretField ?? { protected: false },
              },
            },
          } as T,
        };
      }
      if (
        expr.includes('__hi0InteractiveProbe') &&
        expr.includes('document.elementFromPoint') &&
        expr.includes('closest(')
      ) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                probe: makeProbeValue(probeOverrides),
                hitInfo: options.hitElement === undefined ? { tag: 'button', text: 'Play' } : options.hitElement,
              },
            },
          } as T,
        };
      }
      if (expr.includes('__hi0InteractiveProbe') && expr.includes('window.focus')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                probe: makeProbeValue(probeOverrides),
                focused: true,
              },
            },
          } as T,
        };
      }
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
      if (expr.includes('window.scrollBy')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                url: 'https://example.com/app',
                title: 'Example App',
                prevScrollY: 0,
                scrollY: 560,
                maxScrollY: 2000,
              },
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
      if (expr.includes('topItems') && expr.includes('headings')) {
        return {
          ok: true,
          result: {
            result: {
              value: {
                readyState: 'complete',
                url: 'https://example.com/app',
                title: 'Example App',
                headings: ['Example Heading'],
                topItems: ['Item 1'],
                organicLinks: [],
              },
            },
          } as T,
        };
      }
      return {
        ok: true,
        result: {
          result: {
            value: makeProbeValue(probeOverrides),
          },
        } as T,
      };
    }
    if (method === 'Page.getNavigationHistory') {
      return {
        ok: true,
        result: {
          currentIndex: 1,
          entries: [
            { id: 1, url: 'https://example.com/prev', title: 'Prev' },
            { id: 2, url: 'https://example.com/app', title: 'Example App' },
          ],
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
    cdpTargets: async () => {
      targetsCount += 1;
      return [
        {
          targetId: activeTabId ?? 'tab-discovered',
          type: 'page',
          title: 'Example App',
          url: 'https://example.com/app',
        },
      ];
    },
    cdpCommand,
    ...(options.includeCdpBatch ? { cdpBatch } : {}),
    ...(options.includeActivateTab
      ? {
          activateTab: async (targetId: string) => ({ ok: true, activeTabId: targetId }),
        }
      : {}),
  };

  return { commands, batches, getTargetsCount: () => targetsCount, hostBrowser };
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
    assert.equal(rec.getTargetsCount(), 0, 'Must skip cdpTargets when getActiveTabId() is populated');
    assert.equal(rec.batches.length, 1, 'Expected exactly one cdpBatch call for click');
    assert.equal(rec.batches[0]!.targetId, 'tab-active');
    assert.deepEqual(rec.batches[0]!.commands, [
      { method: 'Page.bringToFront', params: {} },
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
      rec.commands.filter((c) => c.method === 'Page.bringToFront').length,
      0,
      'Must not dispatch standalone Page.bringToFront when cdpBatch is available',
    );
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
    assert.equal(rec.getTargetsCount(), 0, 'Must skip cdpTargets when getActiveTabId() is populated');
    assert.equal(rec.batches.length, 1);
    assert.equal(rec.batches[0]!.targetId, 'tab-active');
    assert.deepEqual(rec.batches[0]!.commands, [
      { method: 'Page.bringToFront', params: {} },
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

    // Non-character key -> Page.bringToFront, keyDown, keyUp
    rec.batches.length = 0;
    const escRes = await reflex.desktopInput({
      sessionId: 'sess-key-esc',
      action: 'key',
      key: 'Escape',
    });
    assert.equal(escRes.ok, true);
    assert.equal(rec.batches.length, 1);
    assert.deepEqual(rec.batches[0]!.commands, [
      { method: 'Page.bringToFront', params: {} },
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
      rec.commands.filter((c) => c.method === 'Page.bringToFront').length,
      0,
      'Must not dispatch standalone Page.bringToFront when cdpBatch is available',
    );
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

  it('browserAction and desktopInput issue zero cdpTargets calls when getActiveTabId() is populated', async () => {
    const rec = createMockHostBrowser({ includeCdpBatch: true, activeTabId: 'tab-tracked-1' });
    const reflex = createLiveReflexActuators({
      hostBrowser: rec.hostBrowser,
      postActionSettleMs: 0,
    });

    const readRes = await reflex.browserAction({ sessionId: 's-active', action: 'read_page' });
    const scrollRes = await reflex.browserAction({ sessionId: 's-active', action: 'scroll', direction: 'down', amount: 300 });
    const reloadRes = await reflex.browserAction({ sessionId: 's-active', action: 'reload' });
    const backRes = await reflex.browserAction({ sessionId: 's-active', action: 'back' });
    const clickTextRes = await reflex.browserAction({ sessionId: 's-active', action: 'click_text', text: 'Start Game' });
    const clickRes = await reflex.desktopInput({ sessionId: 's-active', action: 'click', x: 250, y: 180 });
    const typeRes = await reflex.desktopInput({ sessionId: 's-active', action: 'type', text: 'hello' });
    const keyRes = await reflex.desktopInput({ sessionId: 's-active', action: 'key', key: 'Enter' });

    assert.equal(readRes.ok, true);
    assert.equal(scrollRes.ok, true);
    assert.equal(reloadRes.ok, true);
    assert.equal(backRes.ok, true);
    assert.equal(clickTextRes.ok, true);
    assert.equal(clickRes.ok, true);
    assert.equal(typeRes.ok, true);
    assert.equal(keyRes.ok, true);
    assert.equal(
      rec.getTargetsCount(),
      0,
      'Expected zero cdpTargets calls across all browserAction and desktopInput calls when activeTabId is known',
    );
    assert.ok(
      rec.commands.every((c) => c.targetId === 'tab-tracked-1'),
      'All CDP commands must target the tracked activeTabId',
    );
    assert.ok(
      rec.batches.every((b) => b.targetId === 'tab-tracked-1'),
      'All CDP batches must target the tracked activeTabId',
    );
  });

  it('desktopInput pipelines combined pre-action Runtime.evaluate and batched Page.bringToFront + input for click, type, and key', async () => {
    // 1. click: 1 pre-action Runtime.evaluate (probe + elementFromPoint), 1 cdpBatch (Page.bringToFront + 3 mouse events), 1 afterProbe
    const clickRec = createMockHostBrowser({ includeCdpBatch: true });
    const clickReflex = createLiveReflexActuators({
      hostBrowser: clickRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const clickRes = await clickReflex.desktopInput({
      sessionId: 's-pipe-click',
      action: 'click',
      x: 0.5,
      y: 0.25,
    });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.x, 640);
    assert.equal(clickRes.y, 200);
    assert.equal(clickRes.clickedElement, 'button:Play');
    assert.equal(clickRec.getTargetsCount(), 0);
    assert.equal(clickRec.commands.filter((c) => c.method === 'Page.bringToFront').length, 0);
    const clickEvals = clickRec.commands.filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(clickEvals.length, 2, 'Expected 1 combined pre-action eval + 1 afterProbe eval');
    assert.ok(
      String(clickEvals[0]!.params?.expression ?? '').includes('__hi0InteractiveProbe') &&
        String(clickEvals[0]!.params?.expression ?? '').includes('document.elementFromPoint'),
      'First eval must combine interactive probe and elementFromPoint hit test',
    );
    assert.equal(clickRec.batches.length, 1);
    assert.deepEqual(
      clickRec.batches[0]!.commands.map((c) => c.method),
      ['Page.bringToFront', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'],
    );

    // 2. type: 1 pre-action Runtime.evaluate (probe + secret field), 1 cdpBatch (Page.bringToFront + Input.insertText), 1 afterProbe
    const typeRec = createMockHostBrowser({ includeCdpBatch: true });
    const typeReflex = createLiveReflexActuators({
      hostBrowser: typeRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const typeRes = await typeReflex.desktopInput({
      sessionId: 's-pipe-type',
      action: 'type',
      text: 'search query',
    });
    assert.equal(typeRes.ok, true);
    assert.equal(typeRec.getTargetsCount(), 0);
    assert.equal(typeRec.commands.filter((c) => c.method === 'Page.bringToFront').length, 0);
    assert.equal(typeRec.commands.filter((c) => c.method === 'Input.insertText').length, 0);
    const typeEvals = typeRec.commands.filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(typeEvals.length, 2, 'Expected 1 combined pre-action eval + 1 afterProbe eval');
    assert.ok(
      String(typeEvals[0]!.params?.expression ?? '').includes('__hi0InteractiveProbe') &&
        String(typeEvals[0]!.params?.expression ?? '').includes('current-password'),
      'First eval must combine interactive probe and secret field detection',
    );
    assert.equal(typeRec.batches.length, 1);
    assert.deepEqual(typeRec.batches[0]!.commands, [
      { method: 'Page.bringToFront', params: {} },
      { method: 'Input.insertText', params: { text: 'search query' } },
    ]);

    // 3. key: 1 pre-action Runtime.evaluate (probe + window.focus), 1 cdpBatch (Page.bringToFront + key events), 1 afterProbe
    const keyRec = createMockHostBrowser({ includeCdpBatch: true });
    const keyReflex = createLiveReflexActuators({
      hostBrowser: keyRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const keyRes = await keyReflex.desktopInput({
      sessionId: 's-pipe-key',
      action: 'key',
      key: 'Escape',
    });
    assert.equal(keyRes.ok, true);
    assert.equal(keyRec.getTargetsCount(), 0);
    assert.equal(keyRec.commands.filter((c) => c.method === 'Page.bringToFront').length, 0);
    const keyEvals = keyRec.commands.filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(keyEvals.length, 2, 'Expected 1 combined pre-action eval + 1 afterProbe eval');
    assert.ok(
      String(keyEvals[0]!.params?.expression ?? '').includes('__hi0InteractiveProbe') &&
        String(keyEvals[0]!.params?.expression ?? '').includes('window.focus'),
      'First eval must combine interactive probe and window.focus()',
    );
    assert.equal(keyRec.batches.length, 1);
    assert.deepEqual(
      keyRec.batches[0]!.commands.map((c) => c.method),
      ['Page.bringToFront', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'],
    );
  });

  it('desktopInput preserves confirmation_required and secret_field_protected blocks before dispatching any batch', async () => {
    // 1. Irreversible click blocked before cdpBatch
    const confirmRec = createMockHostBrowser({
      includeCdpBatch: true,
      hitElement: { tag: 'button', text: 'Delete account permanently' },
    });
    const confirmReflex = createLiveReflexActuators({
      hostBrowser: confirmRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const blockedClick = await confirmReflex.desktopInput({
      sessionId: 's-guard-click',
      action: 'click',
      x: 300,
      y: 220,
    });
    assert.equal(blockedClick.ok, false);
    assert.equal(blockedClick.error, 'confirmation_required');
    assert.equal(blockedClick.confirmationRequired, true);
    assert.equal(confirmRec.batches.length, 0, 'Must not dispatch cdpBatch when confirmation is required');

    // 2. Password/payment-card field blocked before cdpBatch
    const secretRec = createMockHostBrowser({
      includeCdpBatch: true,
      secretField: { protected: true, kind: 'payment_card' },
    });
    const secretReflex = createLiveReflexActuators({
      hostBrowser: secretRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const blockedType = await secretReflex.desktopInput({
      sessionId: 's-guard-type',
      action: 'type',
      text: '4111-1111-1111-1111',
    });
    assert.equal(blockedType.ok, false);
    assert.equal(blockedType.error, 'secret_field_protected');
    assert.equal(blockedType.fieldKind, 'payment_card');
    assert.equal(secretRec.batches.length, 0, 'Must not dispatch cdpBatch when secret field is focused');
  });

  it('falls back to cdpTargets when getActiveTabId() is null and retries once when a cached active tab closed', async () => {
    // 1. Null activeTabId falls back to cdpTargets
    const nullRec = createMockHostBrowser({ includeCdpBatch: true, activeTabId: null });
    const nullReflex = createLiveReflexActuators({
      hostBrowser: nullRec.hostBrowser,
      postActionSettleMs: 0,
    });
    const nullClick = await nullReflex.desktopInput({
      sessionId: 's-null-tab',
      action: 'click',
      x: 120,
      y: 140,
    });
    assert.equal(nullClick.ok, true);
    assert.equal(nullRec.getTargetsCount(), 1);
    assert.equal(nullRec.batches[0]!.targetId, 'tab-discovered');

    // 2. Stale cached activeTabId retries once with fresh cdpTargets for both browserAction and desktopInput
    let targetsCalls = 0;
    const batchTargets: Array<string | undefined> = [];
    const staleHostBrowser: LiveReflexHostBrowserLike = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-closed',
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => {
        targetsCalls += 1;
        return [
          {
            targetId: 'tab-surviving',
            type: 'page',
            title: 'Surviving Tab',
            url: 'https://example.com/surviving',
          },
        ];
      },
      cdpCommand: async <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
      ): Promise<CdpCommandResult<T>> => {
        if (targetId === 'tab-closed') {
          return { ok: false, targetId, error: 'No target with given id found' };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('document.elementFromPoint') && expr.includes('closest(')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    probe: makeProbeValue({ url: 'https://example.com/surviving' }),
                    hitInfo: { tag: 'button', text: 'Continue' },
                  },
                },
              } as T,
            };
          }
          if (expr.includes('topItems') && expr.includes('headings')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: 'https://example.com/surviving',
                    title: 'Surviving Tab',
                    headings: ['Recovered'],
                    topItems: ['Item'],
                    organicLinks: [],
                  },
                },
              } as T,
            };
          }
          return {
            ok: true,
            result: { result: { value: makeProbeValue({ url: 'https://example.com/surviving' }) } } as T,
          };
        }
        return { ok: true, result: {} as T };
      },
      cdpBatch: async (cmds, targetId) => {
        batchTargets.push(targetId);
        if (targetId === 'tab-closed') {
          return { ok: false, targetId, error: 'Target closed' };
        }
        return { ok: true, targetId, results: cmds.map(() => ({})) };
      },
    };

    const staleReflex = createLiveReflexActuators({
      hostBrowser: staleHostBrowser,
      postActionSettleMs: 0,
    });

    const recoveredRead = await staleReflex.browserAction({
      sessionId: 's-stale-read',
      action: 'read_page',
    });
    assert.equal(recoveredRead.ok, true);
    assert.equal(recoveredRead.url, 'https://example.com/surviving');
    assert.equal(targetsCalls, 1, 'Expected one fallback cdpTargets call on stale browserAction');

    const recoveredClick = await staleReflex.desktopInput({
      sessionId: 's-stale-click',
      action: 'click',
      x: 200,
      y: 200,
    });
    assert.equal(recoveredClick.ok, true);
    assert.equal(recoveredClick.clickedElement, 'button:Continue');
    assert.equal(targetsCalls, 2, 'Expected one fallback cdpTargets call on stale desktopInput');
    assert.deepEqual(
      batchTargets,
      ['tab-surviving'],
      'Must abort stale pre-check before dispatching batch to closed target and dispatch only to surviving target',
    );
  });
});
