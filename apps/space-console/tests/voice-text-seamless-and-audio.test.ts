import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedMessage, ManagedSessionDetail, ManagedSessionSummary } from '../src/managed-agent/types';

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

const consoleRoot = resolve(import.meta.dirname, '..');

interface WorkletTestHarness {
  processor: {
    port: {
      onmessage: ((ev: { data: unknown }) => void) | null;
      postMessage: (msg: unknown) => void;
    };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
  };
  messages: Array<Record<string, unknown>>;
  send: (msg: unknown) => void;
  stepQuantum: () => Float32Array;
}

function loadLivePcmPlayerWorklet(sampleRateHz: number): WorkletTestHarness {
  const src = readFileSync(resolve(consoleRoot, 'public/worklets/live-pcm-player.js'), 'utf8');
  const messages: Array<Record<string, unknown>> = [];
  let RegisteredCtor: (new () => WorkletTestHarness['processor']) | null = null;

  class MockAudioWorkletProcessor {
    port = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage(msg: unknown) {
        messages.push(msg as Record<string, unknown>);
      },
    };
  }

  const sandbox = {
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    sampleRate: sampleRateHz,
    Float32Array,
    Math,
    registerProcessor(_name: string, ctor: new () => WorkletTestHarness['processor']) {
      RegisteredCtor = ctor;
    },
  };

  vm.runInNewContext(src, sandbox, { filename: 'live-pcm-player.js' });
  assert.ok(RegisteredCtor, 'live-pcm-player.js must register hi0-live-pcm-player');
  const processor = new (RegisteredCtor as new () => WorkletTestHarness['processor'])();

  return {
    processor,
    messages,
    send(msg: unknown) {
      processor.port.onmessage?.({ data: msg });
    },
    stepQuantum(): Float32Array {
      const out = new Float32Array(128);
      processor.process([], [[out]]);
      return out;
    },
  };
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('live-pcm-player worklet maintains phase-continuous resampling across chunk boundaries at 48kHz and 44.1kHz', () => {
  for (const outRate of [48000, 44100]) {
    const inRate = 24000;
    const freqHz = 440;
    const totalInSamples = inRate * 1; // 1.0s continuous sine wave
    const fullSine = new Float32Array(totalInSamples);
    for (let i = 0; i < totalInSamples; i += 1) {
      fullSine[i] = 0.6 * Math.sin((2 * Math.PI * freqHz * i) / inRate);
    }

    const harness = loadLivePcmPlayerWorklet(outRate);
    // Split into varied non-aligned chunk sizes (960 = 40ms, 733 prime, 1 sample edge case)
    const chunkSizes = [960, 733, 480, 1, 960, 517, 1024];
    let offset = 0;
    let chunkIdx = 0;
    const outputChunks: Float32Array[] = [];
    let playStartQuantum = -1;

    const recordQuantum = () => {
      const prevLen = harness.messages.length;
      const q = harness.stepQuantum();
      if (playStartQuantum < 0) {
        for (let m = prevLen; m < harness.messages.length; m += 1) {
          if (harness.messages[m]?.type === 'state' && harness.messages[m]?.playing === true) {
            playStartQuantum = outputChunks.length;
            break;
          }
        }
      }
      outputChunks.push(q);
    };

    while (offset < totalInSamples) {
      const size = Math.min(chunkSizes[chunkIdx % chunkSizes.length]!, totalInSamples - offset);
      harness.send({
        type: 'pcm',
        samples: fullSine.slice(offset, offset + size),
        sampleRateHz: inRate,
      });
      offset += size;
      chunkIdx += 1;
      // Drain a few quanta as packets arrive
      const quantaToStep = Math.max(1, Math.floor((size / inRate) * (outRate / 128)));
      for (let q = 0; q < quantaToStep; q += 1) {
        recordQuantum();
      }
    }

    // Drain remaining buffered samples
    for (let q = 0; q < 200; q += 1) {
      recordQuantum();
    }

    const combined = new Float32Array(outputChunks.length * 128);
    for (let i = 0; i < outputChunks.length; i += 1) {
      combined.set(outputChunks[i]!, i * 128);
    }

    assert.ok(playStartQuantum >= 0, `Playback must start at ${outRate}Hz`);
    const playStartSample = playStartQuantum * 128;
    let lastNonZero = -1;
    for (let i = combined.length - 1; i >= playStartSample; i -= 1) {
      if (Math.abs(combined[i]!) > 1e-4) {
        lastNonZero = i;
        break;
      }
    }
    assert.ok(lastNonZero - playStartSample > outRate * 0.85, `Expected >0.85s continuous output at ${outRate}Hz`);

    const fadeMargin = Math.ceil(outRate * 0.01);
    const checkStart = playStartSample + fadeMargin;
    const checkEnd = lastNonZero - fadeMargin;
    const maxTheoreticalSlope = 0.6 * (2 * Math.PI * freqHz) / outRate;
    let maxStep = 0;
    let maxPhaseErr = 0;

    for (let i = checkStart + 1; i < checkEnd; i += 1) {
      const diff = Math.abs(combined[i]! - combined[i - 1]!);
      if (diff > maxStep) maxStep = diff;
      // Verify output follows the exact continuous sine wave (modulo linear-interp chord error < 0.002)
      const tSec = (i - playStartSample) / outRate;
      const expected = 0.6 * Math.sin(2 * Math.PI * freqHz * tSec);
      const err = Math.abs(combined[i]! - expected);
      if (err > maxPhaseErr) maxPhaseErr = err;
    }

    assert.ok(
      maxStep <= maxTheoreticalSlope * 1.15,
      `Phase click detected at ${outRate}Hz: maxStep=${maxStep.toFixed(6)} > allowed ${(maxTheoreticalSlope * 1.15).toFixed(6)}`,
    );
    assert.ok(
      maxPhaseErr < 0.002,
      `Waveform phase drift detected at ${outRate}Hz across chunk boundaries: maxPhaseErr=${maxPhaseErr.toFixed(6)}`,
    );
  }
});

test('live-pcm-player worklet sustains 40ms-140ms randomized WebSocket jitter with ZERO underrun dropouts and clean 0ms barge-in flush', () => {
  for (const outRate of [48000, 44100]) {
    const inRate = 24000;
    const chunkMs = 40;
    const chunkSamples = Math.round((inRate * chunkMs) / 1000); // 960
    const totalChunks = 50; // 2.0s speech
    const freqHz = 330;
    const rng = createMulberry32(outRate === 48000 ? 0x2048beef : 0x2048cafe);

    // Schedule each 40ms chunk with randomized 40ms-140ms arrival jitter
    const arrivals: Array<{ arriveMs: number; samples: Float32Array }> = [];
    for (let c = 0; c < totalChunks; c += 1) {
      const samples = new Float32Array(chunkSamples);
      for (let s = 0; s < chunkSamples; s += 1) {
        const globalIdx = c * chunkSamples + s;
        samples[s] = 0.55 * Math.sin((2 * Math.PI * freqHz * globalIdx) / inRate);
      }
      const jitterMs = 40 + rng() * 100; // 40ms..140ms
      arrivals.push({ arriveMs: c * chunkMs + jitterMs, samples });
    }
    arrivals.sort((a, b) => a.arriveMs - b.arriveMs);

    const harness = loadLivePcmPlayerWorklet(outRate);
    const quantumMs = (128 / outRate) * 1000;
    const totalSimMs = totalChunks * chunkMs + 160;
    let arrivalCursor = 0;
    let nowMs = 0;
    let startedPlayingAtMs = -1;
    let midStreamZeroQuanta = 0;

    while (nowMs < totalSimMs) {
      while (arrivalCursor < arrivals.length && arrivals[arrivalCursor]!.arriveMs <= nowMs) {
        harness.send({
          type: 'pcm',
          samples: arrivals[arrivalCursor]!.samples,
          sampleRateHz: inRate,
        });
        arrivalCursor += 1;
      }
      const out = harness.stepQuantum();
      let peak = 0;
      for (let i = 0; i < out.length; i += 1) {
        const a = Math.abs(out[i]!);
        if (a > peak) peak = a;
      }
      if (peak > 1e-3 && startedPlayingAtMs < 0) {
        startedPlayingAtMs = nowMs;
      } else if (startedPlayingAtMs >= 0 && nowMs < totalChunks * chunkMs - 40 && peak < 1e-4) {
        midStreamZeroQuanta += 1;
      }
      nowMs += quantumMs;
    }

    assert.ok(startedPlayingAtMs >= 0, `Playback must start under jitter at ${outRate}Hz`);
    assert.equal(midStreamZeroQuanta, 0, `Must have ZERO mid-stream silent dropout quanta at ${outRate}Hz`);

    const lastMetricWithUnderrun = [...harness.messages]
      .reverse()
      .find((m) => typeof m.underrunCount === 'number');
    assert.equal(
      lastMetricWithUnderrun?.underrunCount ?? 0,
      0,
      `Expected underrunCount === 0 during 40-140ms jitter at ${outRate}Hz`,
    );

    // Trigger immediate 0ms barge-in flush mid-playback and verify smooth fade-out + short utterance playback after flush
    harness.send({ type: 'flush' });
    const fadeOutQ = harness.stepQuantum();
    assert.ok(Math.abs(fadeOutQ[127]!) <= Math.abs(fadeOutQ[0]!) + 1e-6, 'Flush must fade out smoothly');
    assert.ok(
      harness.messages.some((m) => m.type === 'state' && m.playing === false && m.bufferedMs === 0),
      'Flush must emit playing: false state',
    );

    // Feed a short 80ms utterance (<140ms threshold) and verify _startWaitQuanta flushes & plays it cleanly
    const shortUtterance = new Float32Array(Math.round(inRate * 0.08));
    for (let i = 0; i < shortUtterance.length; i += 1) {
      shortUtterance[i] = 0.5 * Math.sin((2 * Math.PI * 520 * i) / inRate);
    }
    harness.send({ type: 'pcm', samples: shortUtterance, sampleRateHz: inRate });
    let shortPlayedPeak = 0;
    for (let q = 0; q < 140; q += 1) {
      const out = harness.stepQuantum();
      for (let i = 0; i < out.length; i += 1) {
        shortPlayedPeak = Math.max(shortPlayedPeak, Math.abs(out[i]!));
      }
    }
    assert.ok(shortPlayedPeak > 0.25, `Short 80ms utterance must play cleanly after flush at ${outRate}Hz`);
  }
});

test('Goal 5: partial SSE live voice turns hydrate full history without loss and merge chronologically without clobbering', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const {
    ensureManagedSessionHydrated,
    getManagedAgentSnapshot,
    mergeServerSessionDetail,
    resetManagedAgentStoreForTest,
    applyManagedEventsToStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  const mainSummary: ManagedSessionSummary = {
    id: 'msess_main',
    agentId: 'default-operator',
    title: 'Hi0',
    sessionKind: 'main',
    desktopSlot: 0,
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    createdAt: 1_000,
    updatedAt: 5_000,
  };

  // 1. Live voice SSE event arrives BEFORE IM panel ever opened -> sets mainSessionId + partial detail
  const voiceTurnMsg: ManagedMessage = {
    id: 'mmsg_live_voice_3',
    sessionId: 'msess_main',
    role: 'user',
    text: '帮我打开 2048',
    channel: 'voice',
    createdAt: 5_000,
  };
  applyManagedEventsToStoreForTest([
    {
      seq: 1,
      sessionId: 'msess_main',
      type: 'session.updated',
      session: mainSummary,
      appendedMessage: voiceTurnMsg,
      timestamp: 5_000,
    },
  ]);

  const snapAfterVoice = getManagedAgentSnapshot();
  assert.equal(snapAfterVoice.mainSessionId, 'msess_main', 'session.updated for main must set mainSessionId');
  assert.equal(snapAfterVoice.sessionDetails['msess_main']?.messages.length, 1);

  // 2. Opening IM panel calls ensureManagedSessionHydrated -> MUST STILL fetch full history from server
  //    AND merge an in-flight SSE voice reply that arrived while GET was in flight!
  const inFlightVoiceReply: ManagedMessage = {
    id: 'mmsg_live_voice_4',
    sessionId: 'msess_main',
    role: 'assistant',
    text: '已为你打开 2048。',
    channel: 'voice',
    createdAt: 6_000,
  };

  let fetchCalls = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCalls += 1;
    // Simulate a live voice reply arriving via SSE while HTTP detail fetch is in flight
    applyManagedEventsToStoreForTest([
      {
        seq: 2,
        sessionId: 'msess_main',
        type: 'session.updated',
        session: { ...mainSummary, updatedAt: 6_000 },
        appendedMessage: inFlightVoiceReply,
        timestamp: 6_000,
      },
    ]);
    const serverDetail: ManagedSessionDetail = {
      ...mainSummary,
      messages: [
        {
          id: 'mmsg_hist_1',
          sessionId: 'msess_main',
          role: 'user',
          text: '之前聊过的文字问题',
          channel: 'text',
          createdAt: 2_000,
        },
        {
          id: 'mmsg_hist_2',
          sessionId: 'msess_main',
          role: 'assistant',
          text: '之前的文字回答',
          channel: 'text',
          createdAt: 3_000,
        },
        voiceTurnMsg,
      ],
    };
    return new Response(JSON.stringify({ ok: true, session: serverDetail }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await ensureManagedSessionHydrated('msess_main', { fetchImpl: mockFetch });
  assert.equal(fetchCalls, 1, 'Partial SSE detail must still trigger server hydration');

  const mergedMessages = getManagedAgentSnapshot().sessionDetails['msess_main']?.messages ?? [];
  assert.deepEqual(
    mergedMessages.map((m) => m.id),
    ['mmsg_hist_1', 'mmsg_hist_2', 'mmsg_live_voice_3', 'mmsg_live_voice_4'],
    'Hydration must restore historical messages AND preserve in-flight SSE voice replies in chronological order',
  );

  // 3. Second non-forced call is a no-op once hydrated
  await ensureManagedSessionHydrated('msess_main', { fetchImpl: mockFetch });
  assert.equal(fetchCalls, 1);

  // 4. Direct unit check of mergeServerSessionDetail preserving optimistic user bubble until server confirms
  const prevWithOptimistic: ManagedSessionDetail = {
    ...mainSummary,
    messages: [
      voiceTurnMsg,
      {
        id: 'local_user_999',
        sessionId: 'msess_main',
        role: 'user',
        text: '记一下密码 42',
        channel: 'text',
        createdAt: 7_000,
      },
    ],
  };
  const serverWithoutOptimistic: ManagedSessionDetail = {
    ...mainSummary,
    messages: [voiceTurnMsg],
  };
  const keptOptimistic = mergeServerSessionDetail(prevWithOptimistic, serverWithoutOptimistic);
  assert.equal(keptOptimistic.messages.length, 2);
  assert.equal(keptOptimistic.messages[1]?.id, 'local_user_999');

  // Once server confirms the user message (even with trailing space), optimistic duplicate is replaced
  const snapWithOptimistic = applyManagedEventToSnapshot(
    {
      ...getManagedAgentSnapshot(),
      sessionDetails: { msess_main: prevWithOptimistic },
    },
    {
      seq: 3,
      sessionId: 'msess_main',
      type: 'session.updated',
      session: { ...mainSummary, updatedAt: 7_100 },
      appendedMessage: {
        id: 'mmsg_server_text_5',
        sessionId: 'msess_main',
        role: 'user',
        text: ' 记一下密码 42 ',
        channel: 'text',
        createdAt: 7_100,
      },
      timestamp: 7_100,
    },
  );
  assert.deepEqual(
    snapWithOptimistic.sessionDetails['msess_main']?.messages.map((m) => m.id),
    ['mmsg_live_voice_3', 'mmsg_server_text_5'],
  );

  resetManagedAgentStoreForTest();
});

test('Goal 5: Hi0ImPanel filters channel==="voice" ASR fragments out of the Right IM UI while preserving text messages & CJK formatting helper', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { Hi0ImPanel, formatImDisplayMessageText } = await import(
    '../src/managed-agent/Hi0ImPanel'
  );

  // Voice CJK WordPiece spacing collapses cleanly while English/numbers & typed text remain untouched
  assert.equal(
    formatImDisplayMessageText('全力以 最快速度 冲刺 最高 分, 开 个 桌 面 写 脚本 打开 2048', 'voice'),
    '全力以最快速度冲刺最高分, 开个桌面写脚本打开 2048',
  );
  assert.equal(
    formatImDisplayMessageText('Keep  exact  typed  text', 'text'),
    'Keep  exact  typed  text',
  );

  const mixedSessionMessages: ManagedMessage[] = [
    {
      id: 'm1',
      sessionId: 'msess_main',
      role: 'user',
      text: '向左滑一下',
      channel: 'voice',
      createdAt: 10_000,
    },
    {
      id: 'm2',
      sessionId: 'msess_main',
      role: 'assistant',
      text: '好的，已经滑了',
      channel: 'voice',
      createdAt: 10_800,
    },
    {
      id: 'm3',
      sessionId: 'msess_main',
      role: 'user',
      text: '记住我的宠物叫小白',
      channel: 'text',
      createdAt: 15_000,
    },
    {
      id: 'm4',
      sessionId: 'msess_main',
      role: 'assistant',
      text: '记住了，小白！',
      channel: 'text',
      createdAt: 15_200,
    },
  ];

  // SSR render of Hi0ImPanel filters out channel==='voice' turns so the Right IM Drawer stays
  // a clean text chat while backend session still retains shared Voice+Text memory.
  const session: ManagedSessionDetail = {
    id: 'msess_main',
    agentId: 'default-operator',
    title: 'Hi0',
    sessionKind: 'main',
    desktopSlot: 0,
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    createdAt: 10_000,
    updatedAt: 15_200,
    messages: mixedSessionMessages,
  };
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ImPanel, {
        configured: true,
        session,
        streaming: null,
        onSendPrompt: () => undefined,
        onCancel: () => undefined,
        onAnswerQuestion: () => undefined,
      }),
    ),
  );
  assert.ok(html.includes('记住我的宠物叫小白'), 'Typed IM text turns must render cleanly in Hi0ImPanel');
  assert.ok(html.includes('记住了，小白！'), 'Text assistant replies must render cleanly in Hi0ImPanel');
  assert.equal(
    html.includes('向左滑一下'),
    false,
    'Voice ASR fragments (channel === "voice") must NOT clutter the Right IM Drawer UI',
  );
  assert.equal(
    html.includes('好的，已经滑了'),
    false,
    'Voice assistant turns (channel === "voice") must NOT clutter the Right IM Drawer UI',
  );
});

test('Goal 2: LiveSubtitleOverlay stays unified borderless across light/dark wallpaper & occluded browser without black box or strip collision', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import('../src/managed-agent/live-subtitle-style');

  const renderSub = (opts: {
    docTheme?: 'light' | 'dark';
    wallpaperTone: 'light' | 'dark';
    backdropOccluded: boolean;
    topBannerVisible: boolean;
    hiddenByTopPopover?: boolean;
  }) =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(LiveSubtitleOverlay, {
            active: true,
            style: DEFAULT_LIVE_SUBTITLE_STYLE,
            docTheme: opts.docTheme ?? opts.wallpaperTone,
            wallpaperTone: opts.wallpaperTone,
            backdropOccluded: opts.backdropOccluded,
            topBannerVisible: opts.topBannerVisible,
            hiddenByTopPopover: opts.hiddenByTopPopover,
            userCaption: null,
            assistantCaption: {
              speaker: 'assistant',
              text: '已为你打开 2048。',
              final: false,
              updatedAt: Date.now(),
            },
            usePortal: false,
          }),
        ),
      ),
    );

  const emptyLight = renderSub({ wallpaperTone: 'light', backdropOccluded: false, topBannerVisible: false });
  const browserLight = renderSub({ wallpaperTone: 'light', backdropOccluded: true, topBannerVisible: false });
  const browserWithStripDark = renderSub({ wallpaperTone: 'dark', backdropOccluded: true, topBannerVisible: true });
  const darkWindowOverLightWallpaper = renderSub({
    docTheme: 'dark',
    wallpaperTone: 'light',
    backdropOccluded: true,
    topBannerVisible: false,
  });
  const lightWindowOverDarkWallpaper = renderSub({
    docTheme: 'light',
    wallpaperTone: 'dark',
    backdropOccluded: true,
    topBannerVisible: false,
  });
  const suppressedBySettings = renderSub({
    docTheme: 'dark',
    wallpaperTone: 'light',
    backdropOccluded: true,
    topBannerVisible: false,
    hiddenByTopPopover: true,
  });

  // Never morph into a black pill/box when a browser window opens
  assert.doesNotMatch(emptyLight, /data-occluded="true"/);
  assert.doesNotMatch(browserLight, /data-occluded="true"/);
  assert.doesNotMatch(browserWithStripDark, /data-occluded="true"/);

  // Unified font size and identical borderless color/shadow regardless of browser occlusion;
  // when a browser sits below, layout-only data-window-below="true" tightens top offset (10px)
  // and caps the viewport to 2 rolling lines without changing borderless visual styling.
  assert.doesNotMatch(emptyLight, /data-window-below="true"/);
  assert.match(emptyLight, /top:18px/);
  assert.match(browserLight, /data-window-below="true"/);
  assert.match(browserLight, /top:10px/);
  assert.match(browserWithStripDark, /data-window-below="true"/);
  assert.match(browserWithStripDark, /data-top-banner="true"/);
  assert.match(browserWithStripDark, /top:56px/, 'With Top Workspace Strip visible, subtitle must sit cleanly at 56px below 54px strip');
  assert.match(emptyLight, /font-size:24px/);
  assert.match(browserLight, /font-size:24px/);
  assert.match(emptyLight, /color:rgb\(14 17 24 \/ 0\.96\)/);

  // Guard: `.hi0-live-subtitles__token` MUST stay `display: inline` (never `inline-block`),
  // otherwise CSS collapses trailing spaces between English word tokens ("Heythere!What'son...").
  const overlayCss = readFileSync(
    new URL('../src/managed-agent/live-voice-overlays.css', import.meta.url),
    'utf8',
  );
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles__token\s*\{[^}]*display:\s*inline\s*;/,
    '.hi0-live-subtitles__token must stay display: inline to preserve inter-word spaces',
  );
  assert.match(browserLight, /color:rgb\(14 17 24 \/ 0\.96\)/);
  assert.match(browserWithStripDark, /color:rgb\(255 255 255 \/ 0\.96\)/);
  const extractLineStyle = (html: string) =>
    html.match(/<p[^>]*class="hi0-live-subtitles__line[^"]*"[^>]*style="([^"]+)"/)?.[1] ?? '';
  assert.equal(
    extractLineStyle(emptyLight),
    extractLineStyle(browserLight),
    'Opening 2048 must NOT morph borderless subtitle color, textShadow, or fontSize',
  );

  // Cross-polarity occlusion guard: dark UI windows over bright-sky wallpapers MUST switch to
  // crisp white borderless cinema ink (never black text with ghostly white halo on dark UI),
  // and light UI windows over dark wallpapers MUST switch to crisp dark ink — still zero box.
  assert.match(darkWindowOverLightWallpaper, /data-tone="dark"/);
  assert.match(darkWindowOverLightWallpaper, /data-scrim="none"/);
  assert.match(darkWindowOverLightWallpaper, /color:rgb\(255 255 255 \/ 0\.96\)/);
  assert.match(lightWindowOverDarkWallpaper, /data-tone="light"/);
  assert.match(lightWindowOverDarkWallpaper, /data-scrim="none"/);
  assert.match(lightWindowOverDarkWallpaper, /color:rgb\(14 17 24 \/ 0\.96\)/);
  assert.match(suppressedBySettings, /data-hidden-by-popover="true"/);
  assert.match(suppressedBySettings, /aria-hidden="true"/);
});

test('Goal 1 & 4: HostBrowserViewport non-fighting resize arbitration + App/WlandStage Task Desktop wiring invariants', async () => {
  const { shouldHostBrowserSendResizeForWindowState } = await import(
    '../src/components/HostBrowserViewport'
  );

  // Hidden / minimized / background tab MUST NEVER send resize
  assert.equal(
    shouldHostBrowserSendResizeForWindowState({ visibilityState: 'hidden', hidden: true, hasFocus: true }),
    false,
  );
  assert.equal(
    shouldHostBrowserSendResizeForWindowState({ visibilityState: 'visible', hidden: true, hasFocus: true }),
    false,
  );
  // Unfocused background desktop viewer MUST NEVER fight incoming server stateMsg.viewport broadcasts
  assert.equal(
    shouldHostBrowserSendResizeForWindowState({
      visibilityState: 'visible',
      hidden: false,
      hasFocus: false,
      isFromServerStateSync: true,
    }),
    false,
  );
  // Focused foreground viewer may resize freely
  assert.equal(
    shouldHostBrowserSendResizeForWindowState({
      visibilityState: 'visible',
      hidden: false,
      hasFocus: true,
      isFromServerStateSync: true,
    }),
    true,
  );

  // Source-level architectural wiring guards (prevent regressions across App / WlandStage / Voice)
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /voiceSessionId=\{persistentMainSessionId\}/,
    'Live Voice must stay anchored to persistentMainSessionId rather than switching to activeTaskSession',
  );
  assert.match(
    appSrc,
    /onLiveDesktopSpawned=\{\(\) => \{\s*void managedActions\.refreshDesktops\(\);/m,
    'desktop.spawned from Live Voice must immediately refresh Top Agent-Spaces Bar desktops',
  );
  assert.doesNotMatch(
    appSrc,
    /liveVoiceTurnTranscript=\{/,
    'RightCompanionDrawer must stay free of per-token live voice transcript re-render plumbing',
  );

  assert.match(
    appSrc,
    /topStripVisible=\{topBannerVisible \|\| workspaceStripVisible\}/,
    'App.tsx must pass topStripVisible to WlandStage so browser safe insets clear Top Workspace Strip + 2-line subtitles',
  );

  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(
    stageSrc,
    /top:\s*Math\.max\(obstacleSafeInsets\.top,\s*topStripVisible\s*\?\s*124\s*:\s*84\)/,
    'Spatial stage top safe inset must clear Workspace Strip + 2-line rolling subtitles without colliding with browser titlebar',
  );
  assert.match(
    stageSrc,
    /!openTaskDesktopIdSet\.has\(tab\.ownerSessionId\)/,
    'Task Desktop tab scoping must keep shared Home/Main live browser tabs visible inside Task Desktops',
  );

  const viewportSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  assert.match(viewportSrc, /type:\s*'viewer\.visibility'/);
  assert.match(
    viewportSrc,
    /onPointerDown=\{\(\) => \{\s*claimViewportResizeLeadership\(\);\s*\}\}/m,
    'Clicking inside HostBrowserViewport must claim resize leadership immediately to eliminate inherited letterbox bars',
  );
});
