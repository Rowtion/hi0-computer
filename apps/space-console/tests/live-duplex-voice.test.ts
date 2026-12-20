import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

test('useLiveDuplexVoice DSP helpers: 48kHz -> 16kHz PCM16 downsampling, 24kHz PCM16 decode, vocal RMS smoothing, and WS URL builder', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    buildManagedLiveWebSocketUrl,
    computeRmsEnergy,
    decodePcm16ToFloat32,
    downsampleFloat32ToInt16Pcm,
    mapAndSmoothVocalLevel,
  } = await import('../src/managed-agent/useLiveDuplexVoice');

  // 1. WebSocket URL builder + embedded viewerToken + ?model= plumbing
  setMcpViewerTokenForTest(null);
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', { sessionId: 'msess_42' }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42',
  );
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      model: 'gemini-live-1',
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&model=gemini-live-1',
  );
  setMcpViewerTokenForTest('vtok_test_live_1');
  assert.equal(
    buildManagedLiveWebSocketUrl('https://localhost:17788', { sessionId: 'msess_42' }),
    'wss://localhost:17788/api/managed/live?sessionId=msess_42&viewerToken=vtok_test_live_1',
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

test('ZeroSpiritOrb & SpiritOrbDock render matte Live Duplex Voice toggle, vocal aura attributes, and rolling single-line transcript caption bar', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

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
  const commonProps = {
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
      updatedAt: Date.now(),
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
          ...commonProps,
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
});
