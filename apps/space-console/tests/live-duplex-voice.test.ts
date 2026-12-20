import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DuplexBargeInReason,
  WebAudioBufferLike,
  WebAudioBufferSourceNodeLike,
  WebAudioContextLike,
  WebAudioGainNodeLike,
} from '../src/managed-agent/live-duplex-timeline';

(globalThis as { React?: unknown }).React = React;

const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

interface MockScheduledNode extends WebAudioBufferSourceNodeLike {
  startedAt: number | null;
  stoppedAt: number | null;
  disconnected: boolean;
}

function createMockWebAudioClock(initialTimeSec = 1.0) {
  let nowSec = initialTimeSec;
  const createdSources: MockScheduledNode[] = [];
  const gainTargets: Array<{ target: number; startTime: number; timeConstant: number }> = [];

  const gainNode: WebAudioGainNodeLike = {
    gain: {
      value: 1.0,
      cancelScheduledValues: () => undefined,
      setTargetAtTime(target, startTime, timeConstant) {
        gainNode.gain.value = target;
        gainTargets.push({ target, startTime, timeConstant });
      },
    },
  };

  const ctx: WebAudioContextLike = {
    get currentTime() {
      return nowSec;
    },
    state: 'running',
    createBuffer(_channels: number, length: number, sampleRate: number): WebAudioBufferLike {
      const ch0 = new Float32Array(length);
      return {
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: () => ch0,
      };
    },
    createBufferSource(): WebAudioBufferSourceNodeLike {
      const node: MockScheduledNode = {
        buffer: null,
        onended: null,
        startedAt: null,
        stoppedAt: null,
        disconnected: false,
        connect: () => undefined,
        disconnect() {
          node.disconnected = true;
        },
        start(when = nowSec) {
          node.startedAt = when;
        },
        stop(when = nowSec) {
          node.stoppedAt = when;
        },
      };
      createdSources.push(node);
      return node;
    },
  };

  const advanceTime = (deltaSec: number) => {
    nowSec += deltaSec;
    for (const src of createdSources) {
      if (src.startedAt === null || src.disconnected) continue;
      const naturalEnd = src.startedAt + (src.buffer?.duration ?? 0);
      const effectiveEnd =
        src.stoppedAt !== null ? Math.min(src.stoppedAt, naturalEnd) : naturalEnd;
      if (nowSec >= effectiveEnd && src.onended) {
        const cb = src.onended;
        src.onended = null;
        cb.call(src, undefined);
      }
    }
  };

  return {
    ctx,
    gainNode,
    createdSources,
    gainTargets,
    getNow: () => nowSec,
    advanceTime,
  };
}

test('useLiveDuplexVoice DSP helpers: 48kHz -> 16kHz PCM16 downsampling, 24kHz PCM16 decode, vocal RMS smoothing, and binary=1 WS URL builder', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    buildManagedLiveWebSocketUrl,
    computeRmsEnergy,
    decodePcm16ToFloat32,
    downsampleFloat32ToInt16Pcm,
    mapAndSmoothVocalLevel,
  } = await import('../src/managed-agent/useLiveDuplexVoice');

  // 1. WebSocket URL builder defaults to binary=1 (zero-base64 downstream 24kHz PCM) + viewerToken + model
  setMcpViewerTokenForTest(null);
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', { sessionId: 'msess_42' }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&binary=1',
  );
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      model: 'gemini-live-1',
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&model=gemini-live-1&binary=1',
  );
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      binary: false,
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42',
  );
  setMcpViewerTokenForTest('vtok_test_live_1');
  assert.equal(
    buildManagedLiveWebSocketUrl('https://localhost:17788', { sessionId: 'msess_42' }),
    'wss://localhost:17788/api/managed/live?sessionId=msess_42&binary=1&viewerToken=vtok_test_live_1',
  );
  setMcpViewerTokenForTest(null);

  // 2. 48kHz -> 16kHz anti-aliased 3:1 downsampling into signed Int16LE
  const input48k = new Float32Array(960);
  for (let i = 0; i < input48k.length; i += 1) {
    input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
  }
  const pcm16k = downsampleFloat32ToInt16Pcm(input48k, 48_000, 16_000);
  assert.equal(pcm16k.length, 320); // 20ms @ 16kHz = 320 samples (640 bytes)
  assert.equal(pcm16k.byteLength, 640);

  // 3. Round-trip base64 & binary 24kHz PCM16 -> Float32 decode
  const rawBytes = new Uint8Array(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
  const b64 = Buffer.from(rawBytes).toString('base64');
  const decodedFromB64 = decodePcm16ToFloat32(b64);
  const decodedFromBuf = decodePcm16ToFloat32(rawBytes.slice().buffer);
  assert.equal(decodedFromB64.length, 320);
  assert.equal(decodedFromBuf.length, 320);
  for (let i = 0; i < 16; i += 1) {
    assert.ok(Math.abs((decodedFromB64[i] ?? 0) - (decodedFromBuf[i] ?? 0)) < 1e-6);
  }

  // 4. Vocal RMS energy & attack/release envelope
  const speechRms = computeRmsEnergy(decodedFromB64);
  assert.ok(speechRms > 0.3 && speechRms < 0.4);
  const attacked = mapAndSmoothVocalLevel(0, speechRms);
  assert.ok(attacked > 0.25 && attacked <= 1);
  const released = mapAndSmoothVocalLevel(attacked, 0);
  assert.ok(released < attacked && released >= 0);
});

test('LiveDuplexAudioScheduler enforces Google-spec <= 240ms WebAudio scheduling horizon on 500-chunk faster-than-realtime burst', async () => {
  const {
    INITIAL_JITTER_CUSHION_SEC,
    LiveDuplexAudioScheduler,
    MAX_SCHEDULED_AHEAD_SEC,
  } = await import('../src/managed-agent/useLiveDuplexVoice');

  const clock = createMockWebAudioClock(10.0);
  const activeTransitions: boolean[] = [];
  const scheduler = new LiveDuplexAudioScheduler({
    getContext: () => clock.ctx,
    getOutputGain: () => clock.gainNode,
    onPlaybackActiveChange: (active) => activeTransitions.push(active),
  });

  // Burst 500 chunks of 10ms each @ 24kHz (= 5.00s total speech) in 0ms wall-clock!
  const tenMsChunk = new Float32Array(240).fill(0.25);
  for (let i = 0; i < 500; i += 1) {
    scheduler.enqueuePcm(tenMsChunk, 24_000);
    assert.ok(
      scheduler.getScheduledAheadSec() <= MAX_SCHEDULED_AHEAD_SEC + 1e-6,
      `Scheduled horizon (${scheduler.getScheduledAheadSec()}s) must never exceed 240ms`,
    );
  }

  assert.deepEqual(activeTransitions, [true]);
  assert.equal(clock.createdSources[0]?.startedAt, 10.0 + INITIAL_JITTER_CUSHION_SEC);
  assert.ok(scheduler.getScheduledAheadSec() > 0.22 && scheduler.getScheduledAheadSec() <= 0.2401);
  // Over 4.75 seconds remain safely in user-space pending queue where they can be discarded in 0ms
  assert.ok(scheduler.getPendingQueuedSec() >= 4.75);

  // Step 20ms pump ticks across the entire 5.05s timeline and verify gapless drain within <= 240ms
  for (let tick = 0; tick < 260; tick += 1) {
    clock.advanceTime(0.02);
    scheduler.pump();
    assert.ok(
      scheduler.getScheduledAheadSec() <= MAX_SCHEDULED_AHEAD_SEC + 1e-6,
      `Scheduled horizon at tick ${tick} (${scheduler.getScheduledAheadSec()}s) exceeded 240ms`,
    );
  }

  assert.equal(scheduler.getPendingQueuedSec(), 0);
  assert.equal(scheduler.isOutputActive(), false);
  assert.deepEqual(activeTransitions, [true, false]);
});

test('LiveDuplexAudioScheduler Two-Stage Barge-In: rejects speaker echo bleed, ducks 0.32 on brief backchannels, and flushes multi-second stale queue in <40ms on >260ms speech or ASR advance', async () => {
  const {
    BARGE_IN_FADE_OUT_SEC,
    DUCKED_PLAYBACK_GAIN,
    LiveDuplexAudioScheduler,
  } = await import('../src/managed-agent/useLiveDuplexVoice');

  const clock = createMockWebAudioClock(20.0);
  const bargeInReasons: DuplexBargeInReason[] = [];
  const scheduler = new LiveDuplexAudioScheduler({
    getContext: () => clock.ctx,
    getOutputGain: () => clock.gainNode,
    onBargeIn: (reason) => bargeInReasons.push(reason),
  });

  // Queue 4.0 seconds of 24kHz assistant speech (40 * 100ms chunks)
  const hundredMsChunk = new Float32Array(2_400).fill(0.3);
  for (let i = 0; i < 40; i += 1) {
    scheduler.enqueuePcm(hundredMsChunk, 24_000);
  }
  assert.ok(scheduler.getPendingQueuedSec() > 3.75);

  // 1. Speaker echo bleed (speakerRms = 0.20 -> threshold = max(0.022, 0.11) = 0.11; mic bleed = 0.085)
  for (let i = 0; i < 20; i += 1) {
    const res = scheduler.observeAudioFrame({ micRms: 0.085, speakerRms: 0.2, dtMs: 20 });
    assert.equal(res.effectiveUserSpeech, false);
    assert.equal(res.stage, 'none');
  }
  assert.equal(scheduler.isDucked, false);
  assert.equal(bargeInReasons.length, 0);

  // 2. Stage 1 Conversational Ducking: 160ms short backchannel ("嗯" / "yeah", < 260ms)
  for (let i = 0; i < 8; i += 1) {
    const res = scheduler.observeAudioFrame({ micRms: 0.16, speakerRms: 0.12, dtMs: 20 });
    assert.equal(res.effectiveUserSpeech, true);
    assert.equal(res.stage, 'ducking');
  }
  assert.equal(scheduler.isDucked, true);
  assert.ok(
    clock.gainTargets.some(
      (g) => Math.abs(g.target - DUCKED_PLAYBACK_GAIN) < 1e-6 && g.timeConstant === 0.025,
    ),
  );
  // Queue is NOT flushed during short backchannel!
  assert.ok(scheduler.getPendingQueuedSec() > 3.75);
  assert.equal(bargeInReasons.length, 0);

  // User finishes short backchannel -> 160ms silence restores gain to 1.0 smoothly
  for (let i = 0; i < 8; i += 1) {
    scheduler.observeAudioFrame({ micRms: 0.004, speakerRms: 0.12, dtMs: 20 });
  }
  assert.equal(scheduler.isDucked, false);
  assert.ok(
    clock.gainTargets.some((g) => Math.abs(g.target - 1.0) < 1e-6 && g.timeConstant === 0.06),
  );

  // 3. Stage 2 Acoustic Barge-In: > 260ms sustained user speech (including a 60ms plosive stop gap!)
  for (let i = 0; i < 7; i += 1) {
    // 140ms vocalized ("Wai-")
    scheduler.observeAudioFrame({ micRms: 0.15, speakerRms: 0.1, dtMs: 20 });
  }
  for (let i = 0; i < 3; i += 1) {
    // 60ms plosive closure ("-t, ") < 140ms hangover -> holds accumulated speech!
    scheduler.observeAudioFrame({ micRms: 0.008, speakerRms: 0.1, dtMs: 20 });
  }
  let stage2Triggered = false;
  for (let i = 0; i < 7; i += 1) {
    // +140ms vocalized ("stop") -> 280ms > 260ms!
    const res = scheduler.observeAudioFrame({ micRms: 0.15, speakerRms: 0.1, dtMs: 20 });
    if (res.stage === 'barge_in') stage2Triggered = true;
  }
  assert.equal(stage2Triggered, true);
  assert.deepEqual(bargeInReasons, ['sustained_speech']);
  assert.equal(scheduler.getPendingQueuedSec(), 0, 'All 3.75s of queued stale PCM flushed in 0ms');
  assert.equal(scheduler.scheduledSourceCount, 0);

  // Scheduled nodes were micro-faded and stopped within 24ms (< 40ms)
  const stoppedNode = clock.createdSources[0]!;
  assert.ok(
    stoppedNode.stoppedAt !== null &&
      stoppedNode.stoppedAt - clock.getNow() <= BARGE_IN_FADE_OUT_SEC + 1e-6,
  );

  // Fresh pivoted response arriving right after barge-in plays immediately with zero stale lag
  clock.advanceTime(0.03);
  for (let i = 0; i < 8; i += 1) {
    scheduler.observeAudioFrame({ micRms: 0.003, speakerRms: 0, dtMs: 20 });
  }
  scheduler.enqueuePcm(hundredMsChunk, 24_000);
  const freshNode = clock.createdSources[clock.createdSources.length - 1]!;
  assert.ok(
    freshNode.startedAt !== null && freshNode.startedAt - clock.getNow() <= 0.03,
    `Fresh post-barge-in audio must start within 30ms, got ${
      (freshNode.startedAt ?? 0) - clock.getNow()
    }s`,
  );

  // 4. Stage 2 Upstream ASR `transcript.input` Barge-In (>= 3 CJK chars / >= 2 English words)
  // Refill 3s of model audio while a prior user prompt had only 1 trailing CJK char left to finalize
  scheduler.reset();
  scheduler.observeInputTranscript('讲讲量子计', false);
  for (let i = 0; i < 30; i += 1) {
    scheduler.enqueuePcm(hundredMsChunk, 24_000);
  }
  // Trailing final char (+1 CJK char) of original question must NOT cut the newly started answer!
  assert.equal(scheduler.observeInputTranscript('讲讲量子计算', true), false);
  assert.ok(scheduler.getPendingQueuedSec() > 2.7);

  // Short backchannels ("嗯", "好的", "yeah", "uh-huh") must NOT cut model speech
  assert.equal(scheduler.observeInputTranscript('嗯', true), false);
  assert.equal(scheduler.observeInputTranscript('好的', true), false);
  assert.equal(scheduler.observeInputTranscript('yeah', true), false);
  assert.equal(scheduler.observeInputTranscript('uh-huh', true), false);
  assert.ok(scheduler.getPendingQueuedSec() > 2.7);

  // Streamed Chinese redirection: "停" (1) -> "停一" (2) -> "停一下" (3 CJK chars -> CUT!)
  assert.equal(scheduler.observeInputTranscript('停', false), false);
  assert.equal(scheduler.observeInputTranscript('停一', false), false);
  assert.equal(scheduler.observeInputTranscript('停一下', false), true);
  assert.equal(scheduler.getPendingQueuedSec(), 0);
  assert.equal(bargeInReasons[bargeInReasons.length - 1], 'asr_transcript');

  // User finishes speaking the redirection while queue is clear, then model starts fresh reply,
  // and trailing `final: true` arrives without falsely cutting the fresh reply!
  assert.equal(scheduler.observeInputTranscript('停一下，换成告诉我现在时间', false), false);
  for (let i = 0; i < 20; i += 1) {
    scheduler.enqueuePcm(hundredMsChunk, 24_000);
  }
  assert.equal(scheduler.observeInputTranscript('停一下，换成告诉我现在时间', true), false);
  assert.ok(scheduler.getPendingQueuedSec() > 1.7);

  // English 2-word ASR barge-in: "Wait" (1 word) -> "Wait, scroll" (2 words -> CUT!)
  assert.equal(scheduler.observeInputTranscript('Wait', false), false);
  assert.equal(scheduler.observeInputTranscript('Wait, scroll', false), true);
  assert.equal(scheduler.getPendingQueuedSec(), 0);
});

test('ZeroSpiritOrb & SpiritOrbDock render single-track and concurrent 2-track overlapping rolling captions with 4.5s completed TTL auto-fade', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    LIVE_CAPTION_COMPLETED_TTL_MS,
    formatRollingLiveCaption,
    resolveVisibleDualTrackCaptions,
  } = await import('../src/managed-agent/useLiveDuplexVoice');

  // 0. Verify intra-CJK space cleanup & rolling clause tail window on continuous transcripts
  assert.equal(
    formatRollingLiveCaption('请 问 五 点 详细 讲 一 讲 量子 计算'),
    '请问五点详细讲一讲量子计算',
  );
  const rolledTail = formatRollingLiveCaption(
    '你好, 请 问 五 点 详细 讲 一 讲 量子 计算 的 历史 和 新 原理 和 应用 场景. 停 一下. 先 别 讲 量子 计算 了, 直接 告诉 我 三 乘7 等于 几?',
  );
  assert.ok(rolledTail.startsWith('…'));
  assert.ok(rolledTail.includes('三乘7 等于几?'));
  assert.equal(rolledTail.includes('历史和新原理'), false);

  // 1. Verify dual-track caption resolver & ~4.5s completed line auto-fade
  const t0 = 100_000;
  const dualActive = resolveVisibleDualTrackCaptions({
    userCaption: {
      speaker: 'user',
      text: '停一下，换成往上滚动页面',
      final: false,
      updatedAt: t0 + 120,
    },
    assistantCaption: {
      speaker: 'assistant',
      text: '正在为你播报今日前三条头版新闻……',
      final: true,
      updatedAt: t0,
    },
    now: t0 + 1_200,
  });
  assert.equal(dualActive.isDualTrack, true);
  assert.equal(dualActive.userTrack?.text, '停一下，换成往上滚动页面');
  assert.equal(dualActive.assistantTrack?.text, '正在为你播报今日前三条头版新闻……');

  // After > 4.5s (`LIVE_CAPTION_COMPLETED_TTL_MS`), completed assistant track auto-fades while live user track remains
  const afterFade = resolveVisibleDualTrackCaptions({
    userCaption: dualActive.userTrack,
    assistantCaption: dualActive.assistantTrack,
    now: t0 + LIVE_CAPTION_COMPLETED_TTL_MS + 50,
  });
  assert.equal(afterFade.isDualTrack, false);
  assert.equal(afterFade.assistantTrack, null);
  assert.equal(afterFade.userTrack?.text, '停一下，换成往上滚动页面');

  // 2. Verify ZeroSpiritOrb + legacy single-track SpiritOrbDock backward compatibility
  const orbHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      voiceLevel: 0.72,
      liveVoiceActive: true,
      interactive: false,
    }),
  );
  assert.match(orbHtml, /data-live-voice="true"/);

  const noop = () => {};
  const now = Date.now();
  const singleTrackProps = {
    visible: true,
    configured: true,
    session: null,
    streaming: null,
    lastError: null,
    liveVoiceActive: true,
    voiceLevel: 0.68,
    liveVoiceStatus: 'speaking' as const,
    liveCaption: {
      speaker: 'assistant' as const,
      text: 'Rendering the interactive Q4 revenue chart on your desktop right now.',
      final: false,
      updatedAt: now,
    },
    onSendPrompt: noop,
    onCancel: noop,
    onAnswerQuestion: noop,
    onCreateNewSession: noop,
    onOpenFullActivitySession: noop,
    onOpenAgentSettings: noop,
  };

  for (const stage of ['orb', 'capsule', 'panel'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpiritOrbDock, {
          ...singleTrackProps,
          initialStage: stage,
        }),
      ),
    );
    assert.match(html, /hi0-spirit-live-caption/);
    assert.match(html, /hi0-spirit-live-caption__model/);
    assert.match(html, /Duplex 1/);
    assert.match(html, /Rendering the interactive Q4 revenue chart/);
    assert.match(html, /Stop Live Duplex Voice/);
  }

  // 3. Verify concurrent 2-track overlapping live strip renders BOTH `Hi0` and `You` tracks simultaneously
  for (const stage of ['orb', 'capsule', 'panel'] as const) {
    const dualHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpiritOrbDock, {
          ...singleTrackProps,
          liveUserCaption: {
            speaker: 'user',
            text: 'Wait, stop and scroll up instead',
            final: false,
            updatedAt: now,
          },
          liveAssistantCaption: {
            speaker: 'assistant',
            text: 'Reading the top Hacker News stories for you…',
            final: false,
            updatedAt: now - 400,
          },
          initialStage: stage,
        }),
      ),
    );
    assert.match(dualHtml, /data-dual-track="true"/);
    assert.match(dualHtml, /hi0-spirit-live-caption--dual/);
    assert.match(dualHtml, /data-track="assistant"/);
    assert.match(dualHtml, /data-track="user"/);
    assert.match(dualHtml, /Reading the top Hacker News stories for you/);
    assert.match(dualHtml, /Wait, stop and scroll up instead/);
  }
});

test('Voice-First SpiritOrbDock (stage="voice") & LiveVoiceOutputSurface render untruncated multi-line transcripts, general Markdown + hi0-ui Intelligent UI streaming output, stage source pills, Type switch, and 6-anchor inward avoidance', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const {
    SPIRIT_ORB_MAGNETIC_ANCHORS,
    SpiritOrbDock,
    anchorToRailPosition,
    resolveSafeRailPoint,
  } = await import('../src/managed-agent/SpiritOrbDock');

  const noop = () => {};
  const now = Date.now();
  const longUserSpeech =
    'Please compare the three open technical docs on our stage canvas and build an interactive latency vs throughput comparison table with a checklist.';
  const longAssistantSpeech =
    'I opened all three specifications on the spatial canvas and streamed a general comparison matrix with interactive controls right below.';
  const generalDeliverableMarkdown = [
    '### Architecture Comparison',
    '',
    '- [Wayland KMS Spec](https://wayland.freedesktop.org/docs/html/) — zero-copy direct scanout.',
    '- [ArXiv Benchmarks](https://arxiv.org/list/cs.AI/recent) — sub-20ms frame pacing.',
    '',
    '```hi0-ui',
    JSON.stringify({
      type: 'card',
      title: 'Frame Pacing Matrix',
      children: [
        {
          type: 'row',
          children: [
            { type: 'metric', label: 'Target FPS', value: '120', delta: '+60', trend: 'up' },
            { type: 'metric', label: 'Frame Budget', value: '8.33 ms' },
          ],
        },
        {
          type: 'table',
          columns: ['Pipeline', 'P99 Latency', 'Copy Count'],
          rows: [
            ['Wayland Direct', '8.1 ms', '0'],
            ['Host CDP Canvas', '16.2 ms', '1'],
          ],
        },
        {
          type: 'checklist',
          id: 'audit-items',
          items: [
            { id: 'c1', label: 'Verify zero XWayland dependency', checked: true },
            { id: 'c2', label: 'Verify Fit-All spatial canvas', checked: true },
          ],
        },
        {
          type: 'action-button',
          label: 'Focus Wayland Spec Window',
          action: { type: 'open_url', url: 'https://wayland.freedesktop.org/docs/html/' },
        },
      ],
    }),
    '```',
  ].join('\n');

  const voiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'voice',
        session: {
          id: 'msess_voice_rich',
          agentId: 'default-operator',
          title: 'Architecture Review',
          status: 'idle',
          provider: 'gemini',
          model: 'gemini-live-duplex-1',
          createdAt: now,
          updatedAt: now,
        },
        streaming: null,
        lastError: null,
        liveVoiceActive: true,
        voiceLevel: 0.64,
        liveVoiceStatus: 'speaking',
        liveTurnTranscript: {
          userText: longUserSpeech,
          assistantText: longAssistantSpeech,
          updatedAt: now,
        },
        liveStageSources: [
          {
            url: 'https://wayland.freedesktop.org/docs/html/',
            domain: 'wayland.freedesktop.org',
            label: 'Wayland Protocol Docs',
          },
          {
            url: 'https://arxiv.org/list/cs.AI/recent',
            domain: 'arxiv.org',
            label: 'ArXiv CS.AI',
          },
          {
            url: 'https://lwn.net/Kernel/',
            domain: 'lwn.net',
            label: 'LWN Kernel Index',
          },
        ],
        liveVisualOutput: {
          outputId: 'lout_general_01',
          title: 'Wayland vs CDP Pipeline Analysis',
          text: generalDeliverableMarkdown,
          final: false,
          updatedAt: now,
        },
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );

  // 1. Generous Voice & Streaming Output Surface renders full untruncated utterances (no 15-char truncation)
  assert.match(voiceHtml, /hi0-spirit-shell--voice/);
  assert.match(voiceHtml, /hi0-spirit-voice-surface" data-expanded="true"/);
  assert.ok(voiceHtml.includes(longUserSpeech));
  assert.ok(voiceHtml.includes(longAssistantSpeech));

  // 2. General-purpose Markdown + hi0-ui Intelligent UI components render progressively inside the voice output canvas
  assert.match(voiceHtml, /Wayland vs CDP Pipeline Analysis/);
  assert.match(voiceHtml, /Frame Pacing Matrix/);
  assert.match(voiceHtml, /8\.33 ms/);
  assert.match(voiceHtml, /Wayland Direct/);
  assert.match(voiceHtml, /Verify Fit-All spatial canvas/);
  assert.match(voiceHtml, /Focus Wayland Spec Window/);
  assert.match(voiceHtml, /Save to Outputs/);
  assert.match(voiceHtml, /Pin to Desktop/);
  assert.doesNotMatch(voiceHtml, /Daily Briefing|日报/);

  // 3. Stage source pills + secondary `Type` text-input switch button are both present
  assert.match(voiceHtml, /hi0-spirit-voice-surface__source-pill/);
  assert.match(voiceHtml, /wayland\.freedesktop\.org/);
  assert.match(voiceHtml, /arxiv\.org/);
  assert.match(voiceHtml, /hi0-spirit-voice-surface__text-btn/);
  assert.match(voiceHtml, /Switch to text input/);

  // 4. Unconfigured Voice-First click guides cleanly to model setup without crashing
  const unconfiguredVoiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: false,
        initialStage: 'voice',
        session: null,
        streaming: null,
        lastError: null,
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.match(unconfiguredVoiceHtml, /hi0-spirit-voice-surface__setup-cta/);
  assert.match(unconfiguredVoiceHtml, /Configure Model/);

  // 5. 6-anchor inward viewport avoidance math keeps expanded 660px/560px voice deck inside [16, vw - 16]
  const vp = { width: 1440, height: 900 };
  for (const anchor of SPIRIT_ORB_MAGNETIC_ANCHORS) {
    const rail = anchorToRailPosition(anchor);
    const pt = resolveSafeRailPoint(rail, vp, { topIslandVisible: true });
    const targetW = pt.horizontalAlign === 'center' ? 660 : 560;
    const width = Math.min(targetW, Math.max(300, vp.width - 32));
    const left =
      pt.horizontalAlign === 'left'
        ? 18
        : pt.horizontalAlign === 'right'
          ? Math.max(16, vp.width - width - 18)
          : Math.max(16, Math.min(vp.width - width - 16, pt.x - width / 2));
    assert.ok(left >= 16, `Anchor ${anchor} left (${left}) must stay >= 16px inside viewport`);
    assert.ok(
      left + width <= vp.width - 16,
      `Anchor ${anchor} right (${left + width}) must stay <= ${vp.width - 16}px inside viewport`,
    );
  }

  // 6. CJK ASR space normalizer collapses 3+ consecutive single-char tokens while preserving Latin spacing
  const { normalizeLiveSpeechTranscript } = await import('../src/managed-agent/useLiveDuplexVoice');
  assert.equal(
    normalizeLiveSpeechTranscript('今 天 科 技 圈 有 什 么 事'),
    '今天科技圈有什么事',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('今天 AI 圈 和 Apple 有 什 么 新 闻'),
    '今天 AI 圈和 Apple 有什么新闻',
  );

  // 7. Completed Managed Session / background worker turn deliverable stays visible on LiveVoiceOutputSurface
  //    when `isRunning` transitions to false (`status: 'idle'`), while historical messages before entering `voice` stay hidden
  const completedTurnVoiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'voice',
        session: {
          id: 'msess_worker_done',
          agentId: 'default-operator',
          title: 'Compound Calculator',
          status: 'running',
          provider: 'gemini',
          model: 'gemini-live-duplex-1',
          createdAt: now - 5_000,
          updatedAt: now,
          messages: [
            {
              id: 'mmsg_u_1',
              sessionId: 'msess_worker_done',
              role: 'user',
              text: 'Build a quick ROI table',
              createdAt: now - 3_000,
            },
            {
              id: 'mmsg_a_1',
              sessionId: 'msess_worker_done',
              role: 'assistant',
              text: '### Completed ROI Deliverable\n\n| Scenario | Return |\n| --- | --- |\n| Base | 14.2% |',
              createdAt: now,
            },
          ],
        },
        streaming: {
          sessionId: 'msess_worker_done',
          text: '### Streaming ROI Deliverable',
          thought: '',
          tools: [],
          startedAt: now - 2_000,
        },
        lastError: null,
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.match(completedTurnVoiceHtml, /Streaming ROI Deliverable/);

  // Direct unit check of LiveVoiceOutputSurface with `isRunning: false` + `completedTurnOutput`
  const { LiveVoiceOutputSurface } = await import('../src/managed-agent/LiveVoiceOutputSurface');
  const { DEFAULT_ORB_STYLE } = await import('../src/managed-agent/orb-style');
  const postCompletionSurfaceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveVoiceOutputSurface, {
        configured: true,
        orbVisualState: 'idle',
        orbStyle: DEFAULT_ORB_STYLE,
        liveVoiceActive: true,
        liveVoiceStatus: 'listening',
        voiceLevel: 0,
        liveVoiceModel: 'gemini-live-duplex-1',
        voiceError: null,
        voiceErrorCode: null,
        userCaption: null,
        assistantCaption: null,
        turnTranscript: null,
        liveOutput: null,
        liveSources: [],
        isRunning: false,
        sessionId: 'msess_worker_done',
        completedTurnOutput: {
          key: 'turn:msess_worker_done:1',
          messageId: 'mmsg_a_1',
          markdown: '### Completed ROI Deliverable\n\n| Scenario | Return |\n| --- | --- |\n| Base | 14.2% |',
          updatedAt: now,
        },
        activeTools: [],
        streaming: null,
        latestSidecar: null,
        pendingQuestion: null,
        lastError: null,
        draft: '',
        runningMode: 'ask',
        pendingImages: [],
        onDraftChange: noop,
        onRunningModeChange: noop,
        onRemovePendingImage: noop,
        onAttachImageClick: noop,
        onPasteImage: noop,
        onSubmitText: noop,
        onComposerFocusChange: noop,
        onToggleVoice: noop,
        onToggleVoiceModel: noop,
        onSwitchToTextCapsule: noop,
        onClearLiveOutput: noop,
        onDismissVoiceError: noop,
        onCancelTask: noop,
        onAnswerQuestion: noop,
        onOpenAgentSettings: noop,
        onCollapseToOrb: noop,
      }),
    ),
  );
  assert.match(postCompletionSurfaceHtml, /Completed ROI Deliverable/);
  assert.match(postCompletionSurfaceHtml, /14\.2%/);
  assert.match(postCompletionSurfaceHtml, /Save to Outputs/);
});
