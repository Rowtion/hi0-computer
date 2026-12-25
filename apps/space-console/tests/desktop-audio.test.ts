import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampVolume,
  computeEffectiveDesktopAudioGain,
  DesktopAudioPlayer,
  HI0_AUDIO_CHANNEL_DESKTOP,
  HI0_AUDIO_CODEC_OPUS,
  HI0_AUDIO_FLAG_SILENCE,
  loadDesktopAudioPrefs,
  parseHi0AudioFrame,
  saveDesktopAudioPrefs,
  shouldRunDesktopAudioStream,
} from '../src/lib/desktop-audio-player';

test('parseHi0AudioFrame decodes valid HI0A v1 Opus packets and rejects malformed input', () => {
  const buf = new ArrayBuffer(20);
  const view = new DataView(buf);
  view.setUint32(0, 0x48493041, false); // HI0A
  view.setUint8(4, 1); // version
  view.setUint8(5, HI0_AUDIO_CHANNEL_DESKTOP);
  view.setUint8(6, HI0_AUDIO_CODEC_OPUS);
  view.setUint8(7, HI0_AUDIO_FLAG_SILENCE);
  view.setUint32(8, 77, false); // seq
  view.setUint32(12, 1540, false); // timestampMs
  new Uint8Array(buf, 16).set([0x11, 0x22, 0x33, 0x44]);

  const parsed = parseHi0AudioFrame(buf);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.channel, HI0_AUDIO_CHANNEL_DESKTOP);
  assert.equal(parsed.codec, HI0_AUDIO_CODEC_OPUS);
  assert.equal(parsed.flags, HI0_AUDIO_FLAG_SILENCE);
  assert.equal(parsed.seq, 77);
  assert.equal(parsed.timestampMs, 1540);
  assert.deepEqual(Array.from(parsed.payload), [0x11, 0x22, 0x33, 0x44]);

  // Too short
  assert.equal(parseHi0AudioFrame(new Uint8Array(8)), null);

  // Bad magic
  view.setUint32(0, 0xdeadbeef, false);
  assert.equal(parseHi0AudioFrame(buf), null);
});

test('computeEffectiveDesktopAudioGain handles mute, volume clamping, and Spirit Orb ducking', () => {
  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(-0.2), 0);

  // Normal playback
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: false, ducked: false }),
    0.7,
  );
  // Muted overrides volume
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: true, ducked: false }),
    0,
  );
  // Spirit Orb active ducks to 0 by default (echo gating)
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: false, ducked: true }),
    0,
  );
  // Optional non-zero duck ratio
  assert.ok(
    Math.abs(
      computeEffectiveDesktopAudioGain({
        volume: 0.8,
        muted: false,
        ducked: true,
        duckRatio: 0.15,
      }) - 0.12,
    ) < 1e-6,
  );
});

test('loadDesktopAudioPrefs and saveDesktopAudioPrefs persist volume and mute for the session', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  assert.deepEqual(loadDesktopAudioPrefs(mockStorage), { volume: 0.85, muted: false });

  saveDesktopAudioPrefs({ volume: 0.42, muted: true }, mockStorage);
  assert.deepEqual(loadDesktopAudioPrefs(mockStorage), { volume: 0.42, muted: true });
});

test('DesktopAudioPlayer toggles mute, adjusts volume, and ducks/restores on Spirit Orb voice', () => {
  const states: Array<{ volume: number; muted: boolean; ducked: boolean }> = [];
  const player = new DesktopAudioPlayer({
    onStateChange: (s) => {
      states.push({ volume: s.volume, muted: s.muted, ducked: s.ducked });
    },
  });

  try {
    player.setVolume(0.6);
    assert.equal(player.getState().volume, 0.6);
    assert.equal(player.getState().muted, false);

    // Spirit Orb voice activates -> ducked becomes true while user volume is preserved
    player.setDucked(true);
    assert.equal(player.getState().ducked, true);
    assert.equal(player.getState().volume, 0.6);

    // Spirit Orb voice ends -> ducked becomes false and prior volume is restored
    player.setDucked(false);
    assert.equal(player.getState().ducked, false);
    assert.equal(player.getState().volume, 0.6);

    // Mute toggle + adjusting volume unmutes
    player.toggleMute();
    assert.equal(player.getState().muted, true);
    player.setVolume(0.5);
    assert.equal(player.getState().muted, false);
    assert.equal(player.getState().volume, 0.5);
    assert.ok(states.length >= 5);
  } finally {
    player.dispose();
  }
});

test('shouldRunDesktopAudioStream gates streaming on waylandReady, unlocked, muted, and visibilityState', () => {
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: false,
      unlocked: true,
      muted: false,
      visibilityState: 'visible',
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: false,
      muted: false,
      visibilityState: 'visible',
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: true,
      muted: true,
      visibilityState: 'visible',
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: true,
      muted: false,
      visibilityState: 'hidden',
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: true,
      muted: false,
      visibilityState: 'visible',
    }),
    true,
  );
});

function buildHi0AudioPacket(opts: { flags?: number; seq?: number; payload?: number[] }): ArrayBuffer {
  const payload = opts.payload ?? [0x11, 0x22, 0x33, 0x44];
  const buf = new ArrayBuffer(16 + payload.length);
  const view = new DataView(buf);
  view.setUint32(0, 0x48493041, false); // HI0A
  view.setUint8(4, 1); // version
  view.setUint8(5, HI0_AUDIO_CHANNEL_DESKTOP);
  view.setUint8(6, HI0_AUDIO_CODEC_OPUS);
  view.setUint8(7, opts.flags ?? 0);
  view.setUint32(8, opts.seq ?? 1, false);
  view.setUint32(12, (opts.seq ?? 1) * 20, false);
  new Uint8Array(buf, 16).set(payload);
  return buf;
}

test('DesktopAudioPlayer.handleBinaryFrame skips decoding and allocates zero Float32Arrays on silence, muted, or hidden', () => {
  const postedMessages: Array<{ type: string }> = [];
  let webCodecsDecodeCalls = 0;
  let wasmDecodeCalls = 0;

  const OriginalFloat32Array = globalThis.Float32Array;
  const OriginalEncodedAudioChunk = (globalThis as Record<string, unknown>).EncodedAudioChunk;
  const OriginalDocument = (globalThis as Record<string, unknown>).document;

  let float32Allocations = 0;
  const TrackedFloat32Array = new Proxy(OriginalFloat32Array, {
    construct(target, args, newTarget) {
      float32Allocations += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });

  const player = new DesktopAudioPlayer();
  try {
    // Wire unlocked state, mock worklet, and mock WebCodecs + WASM decoders
    const internal = player as unknown as {
      state: { unlocked: boolean; muted: boolean };
      workletNode: { port: { postMessage: (msg: { type: string }) => void } };
      webCodecsDecoder: { state: string; decode: (chunk: unknown) => void } | null;
      wasmDecoder: { decode: (packet: Uint8Array) => { left: Float32Array; right: Float32Array } } | null;
      handleDecodedAudioData: (audioData: unknown) => void;
    };
    internal.state.unlocked = true;
    internal.state.muted = false;
    internal.workletNode = {
      port: {
        postMessage: (msg) => {
          postedMessages.push(msg);
        },
      },
    };
    internal.webCodecsDecoder = {
      state: 'configured',
      decode: () => {
        webCodecsDecodeCalls += 1;
      },
    };
    internal.wasmDecoder = {
      decode: () => {
        wasmDecodeCalls += 1;
        return { left: new Float32Array(960), right: new Float32Array(960) };
      },
    };

    (globalThis as Record<string, unknown>).EncodedAudioChunk = class MockEncodedAudioChunk {
      constructor(_init: unknown) {}
    };
    (globalThis as Record<string, unknown>).document = { visibilityState: 'visible' };
    globalThis.Float32Array = TrackedFloat32Array;

    // 1. Silence frame (empty payload or non-empty payload): skips both decoders, 0 Float32Array allocs, posts reset once
    float32Allocations = 0;
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: HI0_AUDIO_FLAG_SILENCE, seq: 1, payload: [] }));
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: HI0_AUDIO_FLAG_SILENCE, seq: 2, payload: [0x01, 0x02] }));
    assert.equal(webCodecsDecodeCalls, 0);
    assert.equal(wasmDecodeCalls, 0);
    assert.equal(float32Allocations, 0);
    assert.deepEqual(postedMessages, [{ type: 'reset' }]);

    // 2. Active frame resumes decoding (WebCodecs path)
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 3 }));
    assert.equal(webCodecsDecodeCalls, 1);
    assert.equal(wasmDecodeCalls, 0);

    // 3. Muted state skips WebCodecs and WASM decoding and allocates 0 Float32Arrays
    postedMessages.length = 0;
    float32Allocations = 0;
    player.setMuted(true);
    assert.deepEqual(postedMessages, [{ type: 'reset' }]);
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 4 }));
    internal.webCodecsDecoder = null;
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 5 }));
    assert.equal(webCodecsDecodeCalls, 1);
    assert.equal(wasmDecodeCalls, 0);
    assert.equal(float32Allocations, 0);

    // 4. Hidden document skips WASM decoding and allocates 0 Float32Arrays
    player.setMuted(false);
    (globalThis as Record<string, unknown>).document = { visibilityState: 'hidden' };
    float32Allocations = 0;
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 6 }));
    assert.equal(wasmDecodeCalls, 0);
    assert.equal(float32Allocations, 0);

    // 5. In-flight decoded WebCodecs AudioData while muted/hidden allocates 0 Float32Arrays and still closes AudioData
    let closedAudioData = false;
    internal.handleDecodedAudioData({
      numberOfFrames: 960,
      numberOfChannels: 2,
      format: 'f32-planar',
      copyTo: () => {
        throw new Error('Should not copy when hidden');
      },
      close: () => {
        closedAudioData = true;
      },
    });
    assert.equal(float32Allocations, 0);
    assert.equal(closedAudioData, true);

    // 6. Visible + unmuted resumes WASM decoding
    (globalThis as Record<string, unknown>).document = { visibilityState: 'visible' };
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 7 }));
    assert.equal(wasmDecodeCalls, 1);
  } finally {
    globalThis.Float32Array = OriginalFloat32Array;
    if (OriginalEncodedAudioChunk === undefined) {
      delete (globalThis as Record<string, unknown>).EncodedAudioChunk;
    } else {
      (globalThis as Record<string, unknown>).EncodedAudioChunk = OriginalEncodedAudioChunk;
    }
    if (OriginalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = OriginalDocument;
    }
    player.dispose();
  }
});
