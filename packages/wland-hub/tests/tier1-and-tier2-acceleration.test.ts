import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { formatCompactObserveSnapshot } from '../src/compact-snapshot.js';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import { LiveActionArbiter } from '../src/live/live-action-arbiter.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import { createGuiSnapshotStore } from '../src/runtime/gui-snapshot-store.js';
import {
  ElapsedActionClock,
  executeActionBatch,
} from '../src/runtime/tier1-action-batch.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';

describe('4-Tier Execution Acceleration Stack (Tier 0, Tier 1, Tier 2B)', () => {
  it('Tier 0: deterministic local fast path achieves p50 < 50ms across system/window/tab/scroll/button actions', async () => {
    const arbiter = new InputArbiter();
    const actionArbiter = new LiveActionArbiter({ arbiter, idempotencyWindowMs: 0 });
    const samplesMs: number[] = [];

    const actions = [
      { tool: 'configure_system' as const, args: { theme: 'dark' } },
      { tool: 'desktop_input' as const, args: { action: 'key', key: 'Alt+q' } },
      { tool: 'browser_action' as const, args: { action: 'scroll', direction: 'down' } },
      { tool: 'browser_action' as const, args: { action: 'click_text', text: 'Next' } },
      { tool: 'open_url_or_app' as const, args: { target: 'terminal' } },
    ];

    for (let round = 0; round < 5; round += 1) {
      for (const act of actions) {
        const t0 = performance.now();
        const res = await actionArbiter.execute(
          {
            tool: act.tool,
            args: act.args,
            origin: 'tier0_local_fast_path',
            visualMutating: false,
            dedupeWindowMs: 0,
          },
          async () => ({ ok: true, uiChanged: true }),
        );
        const dt = performance.now() - t0;
        assert.equal(res.ok, true);
        samplesMs.push(dt);
      }
    }

    samplesMs.sort((a, b) => a - b);
    const p50 = samplesMs[Math.floor(samplesMs.length / 2)]!;
    assert.ok(p50 < 50, `Expected Tier-0 p50 < 50ms, got ${p50.toFixed(2)}ms`);
  });

  it('Tier 1: executeActionBatch runs multi-step batches with real elapsed_ms and aborts fail-fast on unexpected UI mutation', async () => {
    let nowMs = 1_000;
    const clock = new ElapsedActionClock(() => nowMs);
    const executed: string[] = [];
    let currentDialog: string | null = null;

    const okBatch = await executeActionBatch({
      sessionId: 'sess_b1',
      clock,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      probeUiState: () => ({
        url: 'https://example.test/checkout',
        title: 'Checkout',
        activeDialog: currentDialog,
        visibleRefs: new Set(['@e1', '@e2']),
      }),
      steps: [
        {
          id: 'fill_email',
          action: 'fill',
          params: { ref: '@e1', text: 'user@example.test' },
          assertBefore: { urlIncludes: '/checkout', requireRefPresent: '@e1' },
          settleMs: 120,
        },
        {
          id: 'click_next',
          action: 'click',
          params: { ref: '@e2' },
          assertBefore: { requireNoActiveDialog: true, requireRefPresent: '@e2' },
        },
      ],
      executeStep: async (step) => {
        nowMs += 35;
        executed.push(step.id ?? step.action);
        return { ok: true };
      },
    });

    assert.equal(okBatch.ok, true);
    assert.equal(okBatch.aborted, false);
    assert.equal(okBatch.completedSteps, 2);
    assert.deepEqual(executed, ['fill_email', 'click_next']);
    assert.equal(okBatch.steps[0]?.elapsed_ms, 0);
    assert.equal(okBatch.steps[1]?.elapsed_ms, 155); // 35ms step1 + 120ms settle

    // Now simulate an unexpected modal appearing before step 2 -> fail-fast abort!
    executed.length = 0;
    const abortedBatch = await executeActionBatch({
      sessionId: 'sess_b2',
      now: () => nowMs,
      probeUiState: () => ({
        url: 'https://example.test/checkout',
        activeDialog: currentDialog,
      }),
      steps: [
        { id: 'step_1', action: 'click', params: { ref: '@e1' } },
        {
          id: 'step_2',
          action: 'click',
          params: { ref: '@e2' },
          assertBefore: { requireNoActiveDialog: true },
        },
      ],
      executeStep: async (step) => {
        executed.push(step.id ?? step.action);
        if (step.id === 'step_1') {
          currentDialog = 'Confirm 2FA Code';
        }
        return { ok: true };
      },
    });

    assert.equal(abortedBatch.ok, false);
    assert.equal(abortedBatch.aborted, true);
    assert.equal(abortedBatch.abortedAtIndex, 1);
    assert.match(abortedBatch.abortReason ?? '', /unexpected_active_dialog:Confirm 2FA Code/);
    assert.deepEqual(executed, ['step_1'], 'Step 2 must not execute after pre-step assertion fails');
  });

  it('Tier 2B: gui-snapshot-store reuses static frames and enforces fail-closed one-shot capture_id / element_token staleness', () => {
    const arbiter = new InputArbiter();
    const store = createGuiSnapshotStore({
      arbiter,
      getShadowWindowKeys: () => ['win-1'],
    });

    // 1. Static-frame cache reuse
    let encodeCount = 0;
    const first = store.getOrRecordStaticFrame('scope:tab1', 'sha1_abc', () => {
      encodeCount += 1;
      return 'encoded_frame_v1';
    });
    const second = store.getOrRecordStaticFrame('scope:tab1', 'sha1_abc', () => {
      encodeCount += 1;
      return 'encoded_frame_v2';
    });
    assert.equal(first.hit, false);
    assert.equal(second.hit, true);
    assert.equal(second.entry.payload, 'encoded_frame_v1');
    assert.equal(encodeCount, 1);

    // 2. Missing token -> fail-closed screenshot_context_missing
    const missing = store.validateElementToken('');
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.code, 'screenshot_context_missing');
    }

    // 3. Record snapshot -> one-shot element token succeeds once, fails closed on replay!
    const snapId = store.nextSnapshotId();
    const captureId = store.recordSnapshot(snapId, {
      epoch: arbiter.getSnapshot().epoch,
      channel: 'cdp',
      scopeKey: 'scope:tab1',
      targetId: 'tab1',
      nodes: new Map([
        [
          '@e1',
          {
            ref: '@e1',
            channel: 'cdp',
            role: 'button',
            name: 'Submit',
            text: 'Submit',
            x: 100,
            y: 200,
          },
        ],
      ]),
    });

    const compactText = formatCompactObserveSnapshot(
      {
        snapshotId: snapId,
        captureId,
        elapsedMs: 142,
        channel: 'cdp',
        coordinateSpace: 'viewport',
        totalNodes: 1,
      },
      [{ ref: '@e1', role: 'button', name: 'Submit', x: 100, y: 200 }],
    );
    assert.match(compactText, new RegExp(`capture=${captureId}`));
    assert.match(compactText, /elapsed_ms=142/);

    const token = store.issueElementToken(snapId, '@e1');
    assert.ok(token);
    const valid1 = store.validateElementToken(token, { consume: true, requireCaptureId: captureId });
    assert.equal(valid1.ok, true);

    // Replay of consumed one-shot token fails closed!
    const replay = store.validateElementToken(token, { consume: true });
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.code, 'stale_element_token');
    }

    // Invalidation records invalidated_snapshot_ids and rejects fresh tokens from old snapshot
    const snap2 = store.nextSnapshotId();
    store.recordSnapshot(snap2, {
      epoch: arbiter.getSnapshot().epoch,
      channel: 'cdp',
      scopeKey: 'scope:tab1',
      targetId: 'tab1',
      nodes: new Map([
        ['@e2', { ref: '@e2', channel: 'cdp', role: 'button', name: 'Cancel', text: 'Cancel' }],
      ]),
    });
    const tok2 = store.issueElementToken(snap2, '@e2')!;
    store.invalidateScopeSnapshots('scope:tab1');
    const afterInvalid = store.validateElementToken(tok2);
    assert.equal(afterInvalid.ok, false);
    if (!afterInvalid.ok) {
      assert.equal(afterInvalid.code, 'stale_element_token');
      assert.ok(afterInvalid.invalidated_snapshot_ids.includes(snap2));
    }
  });

  it('Tier 1: executeActionBatch with stopOnError=false continues remaining steps and reports ok=false when any step fails', async () => {
    const executed: string[] = [];
    const res = await executeActionBatch({
      sessionId: 'sess_best_effort',
      stopOnError: false,
      steps: [
        { id: 's1', action: 'click', params: { ref: '@e1' } },
        { id: 's2', action: 'click', params: { ref: '@e_missing' } },
        { id: 's3', action: 'click', params: { ref: '@e3' } },
      ],
      executeStep: async (step) => {
        executed.push(step.id ?? '');
        if (step.id === 's2') return { ok: false, error: 'not_found' };
        return { ok: true };
      },
    });
    assert.deepEqual(executed, ['s1', 's2', 's3']);
    assert.equal(res.aborted, false);
    assert.equal(res.ok, false, 'Batch with a failed step must report ok=false even when stopOnError=false');
    assert.equal(res.completedSteps, 2);
  });

  it('Tier 2B production wiring: mcp-runtime ui_observe hits static-frame cache on unchanged CDP/Wayland frames and invalidates on mutation', async () => {
    const arbiter = new InputArbiter();
    let cdpEvalCount = 0;
    let screencastSeq = 7;
    let screencastBuf: Buffer | null = Buffer.from('static-frame-v7');
    let screencastLive = true;
    const navListeners = new Set<(ev: { targetId: string; url?: string }) => void>();
    const frameListeners = new Set<(info: { targetId: string; seq: number }) => void>();

    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      shouldRouteDefaultCdp: () => true,
      shouldPreferForDesktopScreenshot: () => true,
      getActiveSurface: () => 'host_browser',
      getActiveTabId: () => 'tab_static_1',
      hasTrackedTarget: (id: string) => id === 'tab_static_1',
      markWaylandActive: () => undefined,
      cdpTargets: async () => [
        { targetId: 'tab_static_1', type: 'page', title: 'Dashboard', url: 'https://app.test/' },
      ],
      getLatestScreencastJpeg: () =>
        screencastBuf
          ? {
              buffer: screencastBuf,
              updatedAt: Date.now(),
              live: screencastLive,
              targetId: 'tab_static_1',
              seq: screencastSeq,
            }
          : null,
      subscribeNavigation: (fn: (ev: { targetId: string; url?: string }) => void) => {
        navListeners.add(fn);
        return () => navListeners.delete(fn);
      },
      onScreencastFrame: (fn: (info: { targetId: string; seq: number }) => void) => {
        frameListeners.add(fn);
        return () => frameListeners.delete(fn);
      },
      cdpCommand: async (method: string) => {
        if (method === 'Page.createIsolatedWorld') {
          return { ok: true, targetId: 'tab_static_1', result: { executionContextId: 42 } };
        }
        if (method === 'Runtime.evaluate') {
          cdpEvalCount += 1;
          return {
            ok: true,
            targetId: 'tab_static_1',
            result: {
              result: {
                value: {
                  url: 'https://app.test/',
                  title: `Dashboard v${cdpEvalCount}`,
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Run',
                      text: 'Run',
                      inViewport: true,
                      x: 120,
                      y: 80,
                      width: 80,
                      height: 32,
                    },
                  ],
                },
              },
            },
          };
        }
        return { ok: true, targetId: 'tab_static_1', result: {} };
      },
    } as unknown as HostBrowserRuntimeBridge;

    let waylandCommitSeq = 12;
    let waylandHash = 'wl_hash_a';
    let atspiObserveCount = 0;
    let mutateWaylandDuringAtspi = false;

    const mockShadow = {
      isConnected: () => true,
      ensureConnected: async () => undefined,
      windows: () => [
        {
          key: 'win_calc',
          appId: 'libreoffice-calc',
          title: 'Budget.ods',
          x: 0,
          y: 0,
          width: 1000,
          height: 700,
          focused: true,
          minimized: false,
          hidden: false,
          conn: 1,
        },
      ],
      findWindow: () => ({
        key: 'win_calc',
        appId: 'libreoffice-calc',
        title: 'Budget.ods',
        x: 0,
        y: 0,
        width: 1000,
        height: 700,
        focused: true,
        minimized: false,
        hidden: false,
        conn: 1,
      }),
      getCommitSeq: () => waylandCommitSeq,
      getDesktopFrameDigest: () => ({ commitSeq: waylandCommitSeq, hash: waylandHash }),
    } as unknown as ShadowCompositor;

    const mockVm = {
      status: async () => ({ vmRunning: true, waylandReady: true }),
      ensureRunning: async () => ({ vmRunning: true, waylandReady: true }),
      launchApp: async () => ({ ok: true }),
      reset: async () => ({ vmRunning: true, waylandReady: true }),
      atspiObserve: async () => {
        atspiObserveCount += 1;
        if (mutateWaylandDuringAtspi) {
          mutateWaylandDuringAtspi = false;
          waylandCommitSeq += 1;
          waylandHash = `wl_hash_mid_${waylandCommitSeq}`;
        }
        return {
          ok: true,
          appName: 'libreoffice-calc',
          windowTitle: 'Budget.ods',
          nodes: [
            {
              role: 'push button',
              name: `Save v${atspiObserveCount}`,
              text: `Save v${atspiObserveCount}`,
              actions: ['click'],
              path: [0, 1],
              bounds: { x: 20, y: 20, width: 60, height: 24 },
            },
          ],
        };
      },
    } as unknown as McpVmController;

    const runtime = createMcpRuntime({
      arbiter,
      hostBrowser: mockHostBrowser,
      shadow: mockShadow,
      vm: mockVm,
    });

    try {
      // 1. CDP ui_observe: 1st call misses & runs CDP eval; 2nd call hits static-frame cache (0 extra evals!)
      const cdp1 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdp1.ok, true);
      assert.equal(cdpEvalCount, 1);

      const cdp2 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdp2.ok, true);
      assert.equal(cdpEvalCount, 1, 'Static CDP frame must hit static-frame cache with 0 extra CDP evals');
      assert.equal((cdp2.data as Record<string, unknown>).staticFrameCacheHit, true);
      assert.equal(
        (cdp2.data as Record<string, unknown>).snapshotId,
        (cdp1.data as Record<string, unknown>).snapshotId,
      );

      // 2. DOM/screencast frame advance invalidates CDP static-frame cache -> 3rd call re-evaluates!
      screencastSeq = 8;
      screencastBuf = Buffer.from('mutated-frame-v8');
      for (const fn of frameListeners) fn({ targetId: 'tab_static_1', seq: 8 });
      const cdp3 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdp3.ok, true);
      assert.equal(cdpEvalCount, 2, 'Advancing screencast frame must invalidate static-frame cache');
      assert.equal((cdp3.data as Record<string, unknown>).staticFrameCacheHit, undefined);

      // Navigation event also invalidates even if screencast buffer were unchanged
      for (const fn of navListeners) fn({ targetId: 'tab_static_1', url: 'https://app.test/next' });
      const cdp4 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdp4.ok, true);
      assert.equal(cdpEvalCount, 3, 'Navigation must invalidate CDP static-frame cache');

      // 2b. evaluateBrowserJs (hi0.ui.eval) invalidates CDP static-frame cache even with unchanged screencast
      const evalRes = await runtime.evaluateBrowserJs({ expression: '1 + 1' });
      assert.equal(evalRes.ok, true);
      // Note: Runtime.evaluate inside evaluateBrowserJs also bumped cdpEvalCount -> 4
      const evalCountAfterJs = cdpEvalCount;
      const cdpAfterEval = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdpAfterEval.ok, true);
      assert.equal(
        cdpEvalCount,
        evalCountAfterJs + 1,
        'evaluateBrowserJs must invalidate CDP static-frame cache',
      );
      assert.equal((cdpAfterEval.data as Record<string, unknown>).staticFrameCacheHit, undefined);

      // 2c. Non-live screencast (live: false) OR null screencast MUST NOT fall through to Wayland digest!
      screencastLive = false;
      const beforeNonLive = cdpEvalCount;
      const cdpNonLive1 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      const cdpNonLive2 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdpNonLive1.ok, true);
      assert.equal(cdpNonLive2.ok, true);
      assert.equal(
        cdpEvalCount,
        beforeNonLive + 2,
        'Non-live host browser screencast must never trust stale snapshot or fall back to Wayland digest',
      );

      screencastBuf = null;
      const beforeNullShot = cdpEvalCount;
      const cdpNull1 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      const cdpNull2 = await runtime.executeTool('ui_observe', { channel: 'cdp', format: 'compact' });
      assert.equal(cdpNull1.ok, true);
      assert.equal(cdpNull2.ok, true);
      assert.equal(
        cdpEvalCount,
        beforeNullShot + 2,
        'Unavailable host browser screencast must never fall back to unrelated Wayland shadow digest',
      );
      screencastBuf = Buffer.from('static-frame-v9');
      screencastLive = true;

      // 3. AT-SPI ui_observe: 1st call observes; 2nd call with unchanged Wayland digest hits cache!
      const atspi1 = await runtime.executeTool('ui_observe', {
        channel: 'atspi',
        app: 'libreoffice-calc',
        format: 'compact',
      });
      assert.equal(atspi1.ok, true);
      assert.equal(atspiObserveCount, 1);

      const atspi2 = await runtime.executeTool('ui_observe', {
        channel: 'atspi',
        app: 'libreoffice-calc',
        format: 'compact',
      });
      assert.equal(atspi2.ok, true);
      assert.equal(atspiObserveCount, 1, 'Unchanged Wayland frame digest must hit AT-SPI static-frame cache');
      assert.equal((atspi2.data as Record<string, unknown>).staticFrameCacheHit, true);

      // Wayland surface commit advances commitSeq/hash -> invalidates AT-SPI static-frame cache!
      waylandCommitSeq = 13;
      waylandHash = 'wl_hash_b';
      const atspi3 = await runtime.executeTool('ui_observe', {
        channel: 'atspi',
        app: 'libreoffice-calc',
        format: 'compact',
      });
      assert.equal(atspi3.ok, true);
      assert.equal(atspiObserveCount, 2, 'Wayland commit advancing digest must invalidate AT-SPI static-frame cache');
      assert.equal((atspi3.data as Record<string, unknown>).staticFrameCacheHit, undefined);

      // Mid-observe Wayland commit during atspiObserve must NOT populate a stale cache entry!
      waylandCommitSeq = 14;
      waylandHash = 'wl_hash_c';
      mutateWaylandDuringAtspi = true;
      const atspiMid1 = await runtime.executeTool('ui_observe', {
        channel: 'atspi',
        app: 'libreoffice-calc',
        format: 'compact',
      });
      assert.equal(atspiMid1.ok, true);
      assert.equal(atspiObserveCount, 3);
      // Even though waylandCommitSeq is now 15 and static, the mid-mutated call must not have cached under 14 or 15
      const atspiMid2 = await runtime.executeTool('ui_observe', {
        channel: 'atspi',
        app: 'libreoffice-calc',
        format: 'compact',
      });
      assert.equal(atspiMid2.ok, true);
      assert.equal(atspiObserveCount, 4, 'Mid-observe frame mutation must skip populating static-frame cache');
      assert.equal((atspiMid2.data as Record<string, unknown>).staticFrameCacheHit, undefined);
    } finally {
      runtime.close();
    }
  });
});
