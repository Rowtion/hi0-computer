import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { formatCompactObserveSnapshot } from '../src/compact-snapshot.js';
import { LiveActionArbiter } from '../src/live/live-action-arbiter.js';
import { createGuiSnapshotStore } from '../src/runtime/gui-snapshot-store.js';
import {
  ElapsedActionClock,
  executeActionBatch,
} from '../src/runtime/tier1-action-batch.js';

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
});
