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

  // 5. PreOpenMicAudioBuffer preserves every 20ms Int16LE speech frame captured before ws.onopen
  //    in strict FIFO order, aligns to 2-byte PCM sample boundaries, and ring-evicts oldest beyond cap
  const {
    LIVE_MIC_AUDIO_CONSTRAINTS,
    MAX_PREOPEN_MIC_BUFFER_BYTES,
    PreOpenMicAudioBuffer,
  } = await import('../src/managed-agent/useLiveDuplexVoice');
  assert.deepEqual(LIVE_MIC_AUDIO_CONSTRAINTS, {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  });
  assert.equal(MAX_PREOPEN_MIC_BUFFER_BYTES, 384_000);
  const preOpen = new PreOpenMicAudioBuffer(1_920); // 3 * 640B cap for ring-eviction test
  for (let i = 1; i <= 4; i += 1) {
    const chunk = new Uint8Array(641).fill(i); // odd 641B -> aligned to 640B Int16LE
    preOpen.push(chunk.buffer);
  }
  assert.equal(preOpen.chunkCount, 3);
  assert.equal(preOpen.bufferedBytes, 1_920);
  const drained: Uint8Array[] = [];
  let acceptLimit = 2;
  const firstDrainBytes = preOpen.drainTo((ab) => {
    if (drained.length >= acceptLimit) return false;
    drained.push(new Uint8Array(ab));
    return true;
  });
  assert.equal(firstDrainBytes, 1_280);
  assert.equal(preOpen.chunkCount, 1);
  acceptLimit = 10;
  preOpen.drainTo((ab) => {
    drained.push(new Uint8Array(ab));
    return true;
  });
  assert.equal(preOpen.chunkCount, 0);
  assert.equal(preOpen.bufferedBytes, 0);
  assert.deepEqual(
    drained.map((u) => [u.byteLength, u[0]]),
    [
      [640, 2],
      [640, 3],
      [640, 4],
    ],
  );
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

  // 5. Adaptive ambient noise floor (`noiseSuppression: false` steady fan/AC hum at 0.035 RMS)
  //    AND pre-reply `activeSpeechAccumMs` reset on new AI utterance start must NEVER self-barge-in or mute playback!
  scheduler.reset();
  for (let i = 0; i < 40; i += 1) {
    // 800ms of steady 0.035 room/fan hum while waiting for AI reply
    scheduler.observeAudioFrame({ micRms: 0.035, speakerRms: 0, dtMs: 20 });
  }
  assert.ok(
    scheduler.ambientNoiseFloorRms >= 0.03,
    `Expected ambient floor to learn 0.035 room hum, got ${scheduler.ambientNoiseFloorRms}`,
  );
  // AI begins speaking 2.0s of audio
  for (let i = 0; i < 20; i += 1) {
    scheduler.enqueuePcm(hundredMsChunk, 24_000);
  }
  const bargeCountBeforeAmbient = bargeInReasons.length;
  // 1.0s of continued 0.035 room/fan hum during AI playback must NOT duck or flush AI audio!
  for (let i = 0; i < 50; i += 1) {
    const obs = scheduler.observeAudioFrame({ micRms: 0.035, speakerRms: 0.14, dtMs: 20 });
    assert.equal(obs.effectiveUserSpeech, false);
    assert.equal(obs.stage, 'none');
  }
  assert.equal(bargeInReasons.length, bargeCountBeforeAmbient);
  assert.equal(scheduler.isDucked, false);
  assert.ok(scheduler.isOutputActive(), 'AI speech playback must remain active over steady room hum');
  // Genuine loud human barge-in (0.22 RMS >> 2.5 * 0.035 + 0.012) still cuts AI in <40ms!
  for (let i = 0; i < 15; i += 1) {
    scheduler.observeAudioFrame({ micRms: 0.22, speakerRms: 0.14, dtMs: 20 });
  }
  assert.equal(scheduler.getPendingQueuedSec(), 0, 'Genuine loud speech above room hum still barges in');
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
    useSubtitlePortal: false,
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

  // Pure Spirit Orb during active Live Voice: zero modal dashboard, zero `Duplex 1` pill,
  // zero `Speaking...` status dot/equalizer, micro-keyboard trigger hidden (`data-visible="false"`) when unhovered,
  // and independent frameless Skydive-style large subtitles rendered separately
  const pureOrbVoiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...singleTrackProps,
        initialStage: 'orb',
      }),
    ),
  );
  assert.match(pureOrbVoiceHtml, /hi0-spirit-shell--orb/);
  assert.match(pureOrbVoiceHtml, /hi0-spirit-orb-btn"[^>]*aria-pressed="true"/);
  assert.match(pureOrbVoiceHtml, /hi0-spirit-orb-kbd-trigger"[^>]*data-visible="false"/);
  assert.match(pureOrbVoiceHtml, /hi0-live-subtitles" data-placement="top"/);
  assert.match(pureOrbVoiceHtml, /font-size:28px/);
  assert.match(pureOrbVoiceHtml, /Rendering the interactive Q4 revenue chart/);
  assert.doesNotMatch(pureOrbVoiceHtml, /Duplex 1/);
  assert.doesNotMatch(pureOrbVoiceHtml, /hi0-spirit-voice-surface/);
  assert.doesNotMatch(pureOrbVoiceHtml, /hi0-spirit-live-caption/);

  // 3. Pure Skydive AI-only subtitles: concurrent user speech is NEVER echoed on screen (only AI speech renders!)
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
        initialStage: 'orb',
      }),
    ),
  );
  assert.match(dualHtml, /Reading the top Hacker News stories for you/);
  assert.doesNotMatch(dualHtml, /Wait, stop and scroll up instead/);
  assert.doesNotMatch(dualHtml, /data-speaker="user"/);
  assert.doesNotMatch(dualHtml, /hi0-spirit-live-caption__badge/);

  const userOnlyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...singleTrackProps,
        liveCaption: null,
        liveUserCaption: {
          speaker: 'user',
          text: 'User speaking without assistant speech',
          final: false,
          updatedAt: now,
        },
        liveAssistantCaption: null,
        initialStage: 'orb',
      }),
    ),
  );
  assert.doesNotMatch(userOnlyHtml, /User speaking without assistant speech/);
  assert.doesNotMatch(userOnlyHtml, /hi0-live-subtitles"/);
});

test('Independent Skydive-style LiveSubtitleOverlay voice styling, Q2 minimal capsule composer, CJK ASR normalizer, and Spatial Deliverable Store guardrails', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const {
    ORB_RADIUS_PX,
    SPIRIT_ORB_MAGNETIC_ANCHORS,
    SpiritOrbDock,
    anchorToRailPosition,
    resolveSafeRailPoint,
  } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    DEFAULT_LIVE_SUBTITLE_STYLE,
    patchLiveSubtitleStyle,
    resetLiveSubtitleStyle,
  } = await import('../src/managed-agent/live-subtitle-style');
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');
  const {
    dismissSpatialDeliverable,
    getSpatialDeliverable,
    resetSpatialDeliverableForTest,
    upsertSpatialDeliverableFromLiveOutput,
    upsertSpatialDeliverableFromTurnText,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  const noop = () => {};
  const now = Date.now();

    // 1. LiveSubtitleOverlay voice-controlled styling (`configure_subtitles` client store):
  //    size increase/decrease, consecutive relative `scale`, custom colors, stroke contrast, bottom placement, and hide toggle
  resetLiveSubtitleStyle();
  assert.equal(patchLiveSubtitleStyle({ scale: 1.25 }).fontSizePx, 35);
  assert.equal(patchLiveSubtitleStyle({ scale: 1.25 }).fontSizePx, 44);
  resetLiveSubtitleStyle();
  const enlargedRedBottom = patchLiveSubtitleStyle({
    sizeAction: '放大',
    color: '红色',
    placement: '下面',
  });
  assert.equal(enlargedRedBottom.fontSizePx, 34);
  assert.equal(enlargedRedBottom.color, '#EF4444');
  assert.equal(enlargedRedBottom.placement, 'bottom');
  assert.equal(enlargedRedBottom.visible, true);

  const styledSubtitleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: enlargedRedBottom,
        docTheme: 'dark',
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '已将字幕放大并切换为红色。',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.match(styledSubtitleHtml, /data-placement="bottom"/);
  assert.match(styledSubtitleHtml, /data-custom-color="true"/);
  assert.match(styledSubtitleHtml, /font-size:34px/);
  assert.match(styledSubtitleHtml, /color:#EF4444/);
  assert.match(styledSubtitleHtml, /-webkit-text-stroke:/);
  assert.match(styledSubtitleHtml, /已将字幕放大并切换为红色/);

  const hiddenStyle = patchLiveSubtitleStyle({ visible: false });
  const hiddenSubtitleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: hiddenStyle,
        docTheme: 'dark',
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: 'Hidden speech',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.equal(hiddenSubtitleHtml, '');
  assert.deepEqual(resetLiveSubtitleStyle(), DEFAULT_LIVE_SUBTITLE_STYLE);

  // 2. Q2 = Option A: Minimal `capsule` text composer (`⌘K` / hover micro-keyboard entry)
  const capsuleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'capsule',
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
  assert.match(capsuleHtml, /hi0-spirit-shell--capsule/);
  assert.match(capsuleHtml, /hi0-spirit-capsule__input/);
  assert.doesNotMatch(capsuleHtml, /hi0-spirit-voice-surface/);

  // Legacy `initialStage: 'voice'` normalizes safely to pure `'orb'` without crashing
  const normalizedOrbHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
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
  assert.match(normalizedOrbHtml, /hi0-spirit-shell--orb/);

  // 3. 6-anchor inward placement & resting 62×62 Orb obstacle box bounds
  const vp = { width: 1440, height: 900 };
  for (const anchor of SPIRIT_ORB_MAGNETIC_ANCHORS) {
    const rail = anchorToRailPosition(anchor);
    const pt = resolveSafeRailPoint(rail, vp, { topIslandVisible: true });
    assert.ok(pt.x - ORB_RADIUS_PX >= 16);
    assert.ok(pt.x + ORB_RADIUS_PX <= vp.width - 16);
    assert.ok(pt.y - ORB_RADIUS_PX >= 16);
    assert.ok(pt.y + ORB_RADIUS_PX <= vp.height - 16);
  }

  // 4. CJK ASR space normalizer collapses 3+ consecutive single-char tokens while preserving Latin spacing
  const { normalizeLiveSpeechTranscript } = await import('../src/managed-agent/useLiveDuplexVoice');
  assert.equal(
    normalizeLiveSpeechTranscript('今 天 科 技 圈 有 什 么 事'),
    '今天科技圈有什么事',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('今天 AI 圈 和 Apple 有 什 么 新 闻'),
    '今天 AI 圈和 Apple 有什么新闻',
  );

  // 5. Spatial Deliverable Store: rejects plain-markdown shortcuts, streams real `hi0-ui` specs progressively
  resetSpatialDeliverableForTest();
  assert.equal(
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'plain_md_rejected',
      title: 'Lazy Plain Markdown Snippet',
      text: '### Bullet Dump\n- item 1\n- item 2',
      final: true,
    }),
    null,
    'Plain markdown without hi0-ui spec must never masquerade as an Intelligent UI Deliverable Card',
  );
  assert.equal(
    upsertSpatialDeliverableFromTurnText({
      turnKey: 'turn_plain_1',
      sessionId: 's1',
      markdown: 'Just a normal conversational reply.',
      final: true,
    }),
    null,
  );

  const partialJson =
    '```hi0-ui\n{"version":1,"id":"comp-board","title":"Latency Board","root":{"type":"stack","children":[{"type":"metric","label":"P99","value":8.3,"unit":"ms"}';
  const streamingItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'ui_stream_1',
    title: 'Latency Board',
    text: partialJson,
    final: false,
  });
  assert.ok(streamingItem);
  assert.equal(streamingItem.streaming, true);
  assert.ok(streamingItem.document, 'Auto-closing streaming compiler must produce live document mid-stream');
  assert.equal(streamingItem.document?.title, 'Latency Board');

  dismissSpatialDeliverable('ui_stream_1');
  assert.equal(getSpatialDeliverable(), null);
  // Late frame for an already-dismissed outputId stays dismissed
  assert.equal(
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'ui_stream_1',
      text: `${partialJson}]}}`,
      final: true,
    }),
    null,
  );
  resetSpatialDeliverableForTest();

  // 6. Saved `hi0-ui` deliverables in Outputs (`SpaceOutputsBoard` snippet + `SpaceQuickLookOverlay` interactive compilation)
  const { formatOutputPreviewSnippet } = await import('../src/lib/outputs-model');
  const { SpaceQuickLookOverlay } = await import('../src/components/SpaceQuickLookOverlay');
  const { ManagedMarkdown } = await import('../src/managed-agent/ManagedMarkdown');

  const archivedHi0UiMarkdown = [
    '# Frame Budget Explorer',
    '',
    '```hi0-ui',
    JSON.stringify(
      {
        version: 1,
        id: 'archived-frame-budget',
        title: 'Frame Budget Explorer',
        subtitle: 'Interactive display latency model',
        root: {
          type: 'tabs',
          tabs: [
            {
              id: 'calc',
              label: 'Calculator',
              children: [
                {
                  type: 'slider',
                  stateKey: 'hz',
                  label: 'Refresh Rate',
                  min: 60,
                  max: 240,
                  defaultValue: 120,
                  unit: 'Hz',
                },
                {
                  type: 'metric',
                  label: 'Frame Window',
                  expression: '1000 / hz',
                  unit: 'ms',
                  decimals: 2,
                },
              ],
            },
            {
              id: 'sources',
              label: 'Specs',
              children: [
                {
                  type: 'checklist',
                  stateKey: 'checks',
                  items: [{ id: 'c1', label: 'Verify KMS atomic commit' }],
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    '```',
    '',
  ].join('\n');

  const previewSnippet = formatOutputPreviewSnippet(archivedHi0UiMarkdown);
  assert.doesNotMatch(previewSnippet, /```hi0-ui|"version"\s*:/);
  assert.match(previewSnippet, /Interactive display latency model/);
  assert.match(previewSnippet, /Calculator · Specs/);
  assert.match(previewSnippet, /Refresh Rate/);

  const archivedMdHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedMarkdown, { text: archivedHi0UiMarkdown }),
    ),
  );
  assert.match(archivedMdHtml, /hi0-iui/);
  assert.match(archivedMdHtml, /8\.33/);
  assert.doesNotMatch(archivedMdHtml, /hi0-md-codeblock__lang">hi0-ui/);
  assert.ok(typeof SpaceQuickLookOverlay === 'function');
});

test('Live voice persona store and bilingual subtitle style patch normalization sync cleanly', async () => {
  const {
    CLIENT_LIVE_VOICE_IDS,
    DEFAULT_CLIENT_LIVE_VOICE,
    LIVE_VOICE_PERSONA_STORAGE_KEY,
    getLiveSubtitleStyle,
    getPreferredLiveVoice,
    normalizeClientLiveVoiceId,
    patchLiveSubtitleStyle,
    resetLiveSubtitleStyle,
    setPreferredLiveVoice,
  } = await import('../src/managed-agent/live-subtitle-style');
  const { buildManagedLiveWebSocketUrl } = await import('../src/managed-agent/useLiveDuplexVoice');

  assert.equal(DEFAULT_CLIENT_LIVE_VOICE, 'Aoede');
  assert.equal(LIVE_VOICE_PERSONA_STORAGE_KEY, 'hi0.liveVoice.voice.v2');
  assert.equal(CLIENT_LIVE_VOICE_IDS.length, 8);
  assert.equal(normalizeClientLiveVoiceId('aoede'), 'Aoede');
  assert.equal(normalizeClientLiveVoiceId('unknown-voice'), null);

  setPreferredLiveVoice('Puck');
  assert.equal(getPreferredLiveVoice(), 'Puck');
  const wsUrl = buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
    sessionId: 'sess_v1',
    voice: getPreferredLiveVoice(),
    model: 'gemini-live-1',
    binary: true,
  });
  assert.match(wsUrl, /voice=Puck/);
  setPreferredLiveVoice(DEFAULT_CLIENT_LIVE_VOICE);

  resetLiveSubtitleStyle();
  assert.equal(getLiveSubtitleStyle().fontSizePx, 28);
  patchLiveSubtitleStyle({ action: '调大' });
  assert.equal(getLiveSubtitleStyle().fontSizePx, 34);
  patchLiveSubtitleStyle({ size: '放大一点' });
  assert.equal(getLiveSubtitleStyle().fontSizePx, 40);
  patchLiveSubtitleStyle({ action: '隐藏' });
  assert.equal(getLiveSubtitleStyle().visible, false);
  resetLiveSubtitleStyle();
});

test('Live captions strip <hidden> control tags and SpatialDeliverableCard renders sandboxed interactive HTML apps cleanly without duplicate buttons', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { formatRollingLiveCaption, normalizeLiveSpeechTranscript } = await import(
    '../src/managed-agent/useLiveDuplexVoice'
  );
  const {
    dismissSpatialDeliverable,
    getSpatialDeliverable,
    getStashedDeliverableSnapshot,
    publishSpatialAppEvent,
    resetSpatialDeliverableForTest,
    restoreStashedDeliverable,
    subscribeSpatialAppEvents,
    updateSpatialDeliverableSources,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');
  const { SpatialDeliverableCard } = await import('../src/components/SpatialDeliverableCard');

  assert.equal(
    formatRollingLiveCaption('我为您调出棋盘，我们开始吧。 <hidden>'),
    '我为您调出棋盘，我们开始吧。',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('我 为 您 调 出 棋 盘 <hidden> <noise>'),
    '我为您调出棋盘',
  );

  resetSpatialDeliverableForTest();
  updateSpatialDeliverableSources([
    { label: 'Lichess', url: 'https://lichess.org/', domain: 'lichess.org' },
  ]);

  const skeleton = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_app_1',
    kind: 'html',
    title: '国际象棋对弈',
    status: 'synthesizing',
    final: false,
  });
  assert.ok(skeleton);
  assert.equal(skeleton.kind, 'html');
  assert.equal(skeleton.synthesizing, true);
  assert.equal(skeleton.sources.length, 0, 'Standalone HTML apps must not inherit unrelated browser sources');

  const safeHtml =
    '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\';"></head><body><div id="board"></div></body></html>';
  const isolatedUrl = 'http://127.0.0.1:50641/preview/deadbeef/out/chess.html';
  const ready = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_app_1',
    kind: 'html',
    title: '国际象棋对弈',
    html: safeHtml,
    previewUrl: isolatedUrl,
    status: 'completed',
    final: true,
    savedOutputPath: '/workspace/out/chess.html',
  });
  assert.ok(ready);
  assert.equal(ready.kind, 'html');
  assert.equal(ready.synthesizing, false);
  assert.equal(ready.streaming, false);
  assert.equal(ready.html, safeHtml);
  assert.equal(ready.previewUrl, isolatedUrl);
  assert.equal(ready.sources.length, 0);

  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: ready,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(markup, /<iframe[^>]*class="hi0-spatial-deliverable__app-frame"/);
  assert.match(markup, /src="http:\/\/127\.0\.0\.1:50641\/preview\/deadbeef\/out\/chess\.html"/);
  assert.doesNotMatch(markup, /\bsrcDoc=|\bsrcdoc=/i, 'Must load via isolated preview origin src (not srcDoc) to bypass parent script-src CSP');
  assert.match(markup, /sandbox="allow-scripts"/);
  assert.match(markup, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i);
  assert.doesNotMatch(markup, /lichess\.org/, 'Standalone HTML app must not show unrelated source pills');
  assert.doesNotMatch(markup, /hi0-spatial-deliverable__scroll/, 'HTML app iframe must render full-bleed without scroll wrapper');
  // Verify no duplicate Copy buttons exist in focused mode (exactly 1 copy button in header)
  const copyMatches = markup.match(/aria-label="Copy to Clipboard"|aria-label="复制到剪贴板"/g) ?? [];
  assert.equal(copyMatches.length, 1, 'Focused SpatialDeliverableCard must render exactly one Copy button');
  assert.doesNotMatch(markup, /hi0-spatial-deliverable__tile-focus-cover/, 'Focused HTML app must have zero overlay blocking clicks');
  assert.doesNotMatch(markup, /data-saved="true"[^>]*aria-label="Saved to Outputs|已存入产出"/, 'Auto-saved card must not render confusing checkmark button that navigates away to Outputs');

  // In tile mode, clicking anywhere on an interactive HTML app card must focus/enlarge it cleanly
  const tileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: ready,
        mode: 'tile',
        placement: {
          tabId: '__hi0_deliverable__',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          headerHeight: 36,
          bodyY: 36,
          bodyWidth: 1280,
          bodyHeight: 764,
        },
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(tileMarkup, /hi0-spatial-deliverable__tile-focus-cover/);
  assert.match(tileMarkup, /hi0-spatial-deliverable__app-frame--tile/);

  // Verify live app event bus relays sanitized app updates to Live Voice
  const capturedAppEvents: Array<{ title: string; summary: string; important?: boolean }> = [];
  const unsubAppEv = subscribeSpatialAppEvents((ev) => {
    capturedAppEvents.push({ title: ev.title, summary: ev.summary, important: ev.important });
  });
  publishSpatialAppEvent({
    outputId: 'iui_chess_app_1',
    title: '国际象棋对弈',
    summary: '红方炮二平五，Hi0 应马8进7',
    important: true,
  });
  unsubAppEv();
  assert.equal(capturedAppEvents.length, 1);
  assert.equal(capturedAppEvents[0]?.summary, '红方炮二平五，Hi0 应马8进7');
  assert.equal(capturedAppEvents[0]?.important, true);

  // Verify stashing a synthesizing card lets background generation update the stashed item silently
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_bg_xiangqi',
    kind: 'html',
    title: '中国象棋',
    status: 'synthesizing',
    final: false,
  });
  dismissSpatialDeliverable('iui_bg_xiangqi');
  assert.equal(getSpatialDeliverable(), null);
  const pulseBeforeDone = getStashedDeliverableSnapshot().pulseSeq;
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_bg_xiangqi',
    kind: 'html',
    title: '中国象棋',
    html: safeHtml,
    previewUrl: 'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html',
    status: 'completed',
    final: true,
    savedOutputPath: '/workspace/out/xiangqi.html',
  });
  assert.equal(getSpatialDeliverable(), null, 'Completed background update must not pop over user workspace');
  const stashedAfterDone = getStashedDeliverableSnapshot();
  assert.ok(stashedAfterDone.pulseSeq > pulseBeforeDone, 'Completion must pulse stashed pill');
  assert.equal(stashedAfterDone.item?.synthesizing, false);
  assert.equal(
    stashedAfterDone.item?.previewUrl,
    'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html',
  );
  const restored = restoreStashedDeliverable();
  assert.equal(restored?.final, true);
  assert.equal(restored?.previewUrl, 'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html');

  resetSpatialDeliverableForTest();
});
