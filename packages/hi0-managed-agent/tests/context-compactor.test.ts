import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildStructuredCompactionSummary,
  formatCompactionHandoffBlock,
  shouldProactivelyRotateEpoch,
  shouldScheduleBackgroundPreCompaction,
} from '../src/context-compactor.js';
import { ManagedSessionStore } from '../src/session-store.js';

describe('context-compactor (Hermes 7-section compaction & epoch rotation)', () => {
  it('triggers proactive epoch rotation on turn count, prompt token ceiling, or stale image steps', () => {
    assert.deepEqual(
      shouldProactivelyRotateEpoch({
        epochTurnCount: 3,
        lastTurnPromptTokens: 20_000,
        epochImageStepCount: 2,
        idleMs: 5 * 60_000,
      }),
      { rotate: false },
    );

    assert.deepEqual(
      shouldProactivelyRotateEpoch({
        epochTurnCount: 12,
        lastTurnPromptTokens: 18_000,
        epochImageStepCount: 0,
        idleMs: 1_000,
      }),
      { rotate: true, reason: 'turn_count' },
    );

    assert.deepEqual(
      shouldProactivelyRotateEpoch({
        epochTurnCount: 4,
        lastTurnPromptTokens: 125_000,
        epochImageStepCount: 0,
        idleMs: 1_000,
        modelContextWindow: 1_048_576,
      }),
      { rotate: true, reason: 'prompt_tokens' },
    );

    // Respects 50% ratio for smaller context windows (e.g. 64k local models -> 32k trigger)
    assert.deepEqual(
      shouldProactivelyRotateEpoch({
        epochTurnCount: 2,
        lastTurnPromptTokens: 34_000,
        epochImageStepCount: 0,
        idleMs: 1_000,
        modelContextWindow: 64_000,
      }),
      { rotate: true, reason: 'prompt_tokens' },
    );

    // Ghost tool_images after idle period (reproduces the exact 4-screenshot multi-hour failure mode)
    assert.deepEqual(
      shouldProactivelyRotateEpoch({
        epochTurnCount: 5,
        lastTurnPromptTokens: 22_000,
        epochImageStepCount: 4,
        idleMs: 45 * 60_000,
      }),
      { rotate: true, reason: 'stale_images' },
    );
  });

  it('schedules background pre-compaction ahead of visual tokens, text tokens, turn_count, and stale_images triggers', () => {
    // Below all pre-compaction watermarks -> do not schedule
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 9,
        lastTurnPromptTokens: 27_999,
        epochImageStepCount: 3,
      }),
      { schedule: false },
    );

    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 9,
        lastTurnPromptTokens: 83_999,
        epochImageStepCount: 0,
      }),
      { schedule: false },
    );

    // Visual token watermark (28,000 default = 70% of 40,000)
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 2,
        lastTurnPromptTokens: 28_000,
        epochImageStepCount: 1,
      }),
      { schedule: true, reason: 'visual_prompt_tokens' },
    );

    // Text token watermark (84,000 default = 70% of 120,000)
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 3,
        lastTurnPromptTokens: 84_000,
        epochImageStepCount: 0,
      }),
      { schedule: true, reason: 'prompt_tokens' },
    );

    // Smaller context window (64K * 0.5 = 32K -> 70% = 22,400)
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 2,
        lastTurnPromptTokens: 22_400,
        epochImageStepCount: 0,
        modelContextWindow: 64_000,
      }),
      { schedule: true, reason: 'prompt_tokens' },
    );

    // Approaching 12-turn rotation limit (at least 10 turns)
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 10,
        lastTurnPromptTokens: 12_000,
        epochImageStepCount: 0,
      }),
      { schedule: true, reason: 'turn_count' },
    );

    // Image step count reaching 4 prepares ahead of 30-minute stale_images trigger
    assert.deepEqual(
      shouldScheduleBackgroundPreCompaction({
        epochTurnCount: 4,
        lastTurnPromptTokens: 15_000,
        epochImageStepCount: 4,
      }),
      { schedule: true, reason: 'stale_images' },
    );
  });

  it('uses auxiliary LLM summary when available and preserves artifact IDs & workspace file paths', async () => {
    let capturedPrompt = '';
    const res = await buildStructuredCompactionSummary({
      mode: 'standard',
      previousSummary: '## Goal & Active Topics\n- Earlier HN check',
      messages: [
        {
          seq: 10,
          message: {
            id: 'u1',
            sessionId: 's1',
            role: 'user',
            text: 'Create an interactive dashboard artifact for lung cancer cohort',
            createdAt: 1_000,
          },
        },
        {
          seq: 11,
          message: {
            id: 'a1',
            sessionId: 's1',
            role: 'assistant',
            text: 'Published v1 dashboard and saved /workspace/out/luad-summary.md',
            toolTraces: [
              {
                callId: 'c1',
                toolName: 'hi0_artifact_publish',
                status: 'completed',
                startedAt: 1_500,
                inputPreview: '{"artifactId":"art_luad_01","title":"LUAD Dashboard"}',
                outputPreview: 'Published artifactId=art_luad_01 v1',
              },
            ],
            createdAt: 2_000,
          },
        },
      ],
      llmSummarize: async (prompt) => {
        capturedPrompt = prompt;
        return '## Goal & Active Topics\n- LUAD cohort dashboard\n## Relevant Files & Artifacts\n- artifact:art_luad_01\n- /workspace/out/luad-summary.md';
      },
    });

    assert.equal(res.source, 'auxiliary_llm');
    assert.equal(res.compactedThroughSeq, 11);
    assert.match(capturedPrompt, /## Goal & Active Topics/);
    assert.match(capturedPrompt, /artifact:art_luad_01/);
    assert.match(capturedPrompt, /\/workspace\/out\/luad-summary\.md/);
    const wrapped = formatCompactionHandoffBlock(res.summary);
    assert.match(wrapped, /^<session_continuity_handoff /);
    assert.match(wrapped, /artifact:art_luad_01/);
  });

  it('uses strictly sanitized deterministic summary on content_blocked without invoking LLM or carrying raw refusal text', async () => {
    let llmCalled = false;
    const res = await buildStructuredCompactionSummary({
      mode: 'sanitized_content_blocked',
      previousSummary: 'old noisy summary',
      messages: [
        {
          seq: 1,
          message: {
            id: 'u1',
            sessionId: 's1',
            role: 'user',
            text: 'Check Hacker News top 3 and save /workspace/hn-top3.md',
            createdAt: 1_000,
          },
        },
        {
          seq: 2,
          message: {
            id: 'a1',
            sessionId: 's1',
            role: 'assistant',
            text: 'The provider refused a request with 4 new images, so fx sent it again without them.\n\nHTTP 400: Gemini request failed (HTTP 400).',
            createdAt: 2_000,
          },
        },
      ],
      llmSummarize: async () => {
        llmCalled = true;
        return 'should not be called';
      },
    });

    assert.equal(llmCalled, false);
    assert.equal(res.source, 'sanitized_deterministic');
    assert.doesNotMatch(res.summary, /so fx sent it again/);
    assert.match(res.summary, /\/workspace\/hn-top3\.md/);
  });

  it('persists decoupled fx_session_id rotation & compaction watermark in ManagedSessionStore without touching user messages', () => {
    const store = new ManagedSessionStore({ dbPath: ':memory:' });
    try {
      const sess = store.createSession({ title: 'Personal Stream' });
      const m1 = store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'Open Hacker News',
      });
      store.appendMessage({
        sessionId: sess.id,
        role: 'assistant',
        text: 'Saved /workspace/hn-top3.md',
        toolTraces: [{ callId: 'c1', toolName: 'hi0_execute', status: 'completed', startedAt: 1_000 }],
      });
      store.recordSessionUsage(sess.id, {
        usage: { inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 120 },
      });

      const initialCtx = store.getFxSessionContext(sess.id);
      assert.ok(initialCtx);
      assert.equal(initialCtx.fxSessionId, sess.id);
      assert.equal(initialCtx.epochTurnCount, 1);
      assert.equal(initialCtx.epochImageStepCount, 1);
      assert.equal(initialCtx.lastTurnPromptTokens, 20_000);

      const seqRows = store.listMessagesWithSeqAfter(sess.id, 0);
      assert.equal(seqRows.length, 2);
      assert.equal(seqRows[0]?.message.id, m1.id);

      const rotated = store.rotateFxSessionContext(sess.id, {
        fxSessionId: 'wrun_cleanrotated0001',
        compactionSummary: '## Goal & Active Topics\n- Checked HN',
        compactedThroughSeq: seqRows[1]!.seq,
      });
      assert.ok(rotated);
      assert.equal(rotated.sessionId, sess.id);
      assert.equal(rotated.fxSessionId, 'wrun_cleanrotated0001');
      assert.equal(rotated.compactionCount, 1);
      assert.equal(rotated.compactedThroughSeq, seqRows[1]!.seq);
      assert.equal(rotated.epochTurnCount, 0);
      assert.equal(rotated.lastTurnPromptTokens, 0);

      // User-facing continuous stream history remains 100% intact
      assert.equal(store.listMessages(sess.id).length, 2);
    } finally {
      store.close();
    }
  });
});
