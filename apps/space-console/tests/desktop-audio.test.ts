import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

test('shouldRunDesktopAudioStream gates streaming on waylandReady, unlocked, and muted while keeping background tabs active', () => {
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: false,
      unlocked: true,
      muted: false,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: false,
      muted: false,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: true,
      muted: true,
    }),
    false,
  );
  assert.equal(
    shouldRunDesktopAudioStream({
      waylandReady: true,
      unlocked: true,
      muted: false,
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

function makeHi0OpusFrame(seq: number, timestampMs: number, payload: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(16 + payload.length);
  const view = new DataView(buf);
  view.setUint32(0, 0x48493041, false);
  view.setUint8(4, 1);
  view.setUint8(5, HI0_AUDIO_CHANNEL_DESKTOP);
  view.setUint8(6, HI0_AUDIO_CODEC_OPUS);
  view.setUint8(7, 0);
  view.setUint32(8, seq, false);
  view.setUint32(12, timestampMs, false);
  new Uint8Array(buf, 16).set(payload);
  return buf;
}

test('DesktopAudioPlayer.handleBinaryFrame skips decoding and allocates zero Float32Arrays on silence or muted while preserving tail drain and background playback', () => {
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

    // 1. Silence frame (empty payload or non-empty payload): skips both decoders, 0 Float32Array allocs, does not wipe worklet tail buffer
    float32Allocations = 0;
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: HI0_AUDIO_FLAG_SILENCE, seq: 1, payload: [] }));
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: HI0_AUDIO_FLAG_SILENCE, seq: 2, payload: [0x01, 0x02] }));
    assert.equal(webCodecsDecodeCalls, 0);
    assert.equal(wasmDecodeCalls, 0);
    assert.equal(float32Allocations, 0);
    assert.equal(postedMessages.length, 0);

    // In-flight decoded WebCodecs AudioData after silence marker still drains into worklet without clipping tail
    let closedTailAudioData = false;
    internal.handleDecodedAudioData({
      numberOfFrames: 128,
      numberOfChannels: 2,
      format: 'f32-planar',
      copyTo: () => {},
      close: () => {
        closedTailAudioData = true;
      },
    });
    assert.equal(closedTailAudioData, true);
    assert.equal(postedMessages[0]?.type, 'pcm');
    postedMessages.length = 0;

    // 2. Active frame resumes decoding (WebCodecs path)
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 3 }));
    assert.equal(webCodecsDecodeCalls, 1);
    assert.equal(wasmDecodeCalls, 0);

    // 3. Muted state skips WebCodecs and WASM decoding, resets worklet, and allocates 0 Float32Arrays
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

    // 4. In-flight decoded WebCodecs AudioData while muted allocates 0 Float32Arrays and still closes AudioData
    let closedAudioData = false;
    internal.handleDecodedAudioData({
      numberOfFrames: 960,
      numberOfChannels: 2,
      format: 'f32-planar',
      copyTo: () => {
        throw new Error('Should not copy when muted');
      },
      close: () => {
        closedAudioData = true;
      },
    });
    assert.equal(float32Allocations, 0);
    assert.equal(closedAudioData, true);

    // 5. Hidden document + unmuted keeps playing background desktop audio via WASM
    player.setMuted(false);
    (globalThis as Record<string, unknown>).document = { visibilityState: 'hidden' };
    player.handleBinaryFrame(buildHi0AudioPacket({ flags: 0, seq: 6 }));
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

interface MockAudioEnv {
  restore: () => void;
  workletMessages: Array<Record<string, unknown>>;
  wsInstances: Array<{
    onopen: (() => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    close: () => void;
  }>;
  decoders: Array<{
    state: 'unconfigured' | 'configured' | 'closed';
    decodedPayloads: Uint8Array[];
    closeCalls: number;
    triggerError: (err?: Error) => void;
  }>;
  setAddModuleFailures: (count: number) => void;
  getAddModuleCalls: () => number;
}

function installMockBrowserAudioEnv(): MockAudioEnv {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    AudioWorkletNode: g.AudioWorkletNode,
    AudioDecoder: g.AudioDecoder,
    EncodedAudioChunk: g.EncodedAudioChunk,
    WebSocket: g.WebSocket,
  };

  const workletMessages: Array<Record<string, unknown>> = [];
  const wsInstances: MockAudioEnv['wsInstances'] = [];
  const decoders: MockAudioEnv['decoders'] = [];
  let addModuleFailuresRemaining = 0;
  let addModuleCalls = 0;

  class MockAudioContext {
    state: 'suspended' | 'running' | 'closed' = 'suspended';
    currentTime = 0;
    destination = {};
    audioWorklet = {
      addModule: async () => {
        addModuleCalls += 1;
        if (addModuleFailuresRemaining > 0) {
          addModuleFailuresRemaining -= 1;
          throw new Error('Transient Hub restart while loading worklet');
        }
      },
    };
    createGain() {
      return {
        gain: {
          value: 1,
          setTargetAtTime: () => undefined,
        },
        connect: () => undefined,
        disconnect: () => undefined,
      };
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
  }

  class MockAudioWorkletNode {
    port = {
      postMessage: (msg: Record<string, unknown>) => {
        workletMessages.push(msg);
      },
    };
    connect() {
      return undefined;
    }
    disconnect() {
      return undefined;
    }
  }

  class MockEncodedAudioChunk {
    readonly data: Uint8Array;
    constructor(init: { data: Uint8Array }) {
      this.data = new Uint8Array(init.data);
    }
  }

  class MockAudioDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
    decodedPayloads: Uint8Array[] = [];
    closeCalls = 0;
    private readonly onOutput: (data: {
      numberOfFrames: number;
      numberOfChannels: number;
      format: string;
      copyTo: (dest: Float32Array) => void;
      close: () => void;
    }) => void;
    private readonly onError: (err: Error) => void;

    constructor(init: {
      output: MockAudioDecoder['onOutput'];
      error: MockAudioDecoder['onError'];
    }) {
      this.onOutput = init.output;
      this.onError = init.error;
      decoders.push(this);
    }

    configure() {
      this.state = 'configured';
    }

    decode(chunk: MockEncodedAudioChunk) {
      if (this.state !== 'configured') {
        throw new Error('Decoder is not configured');
      }
      this.decodedPayloads.push(chunk.data);
      this.onOutput({
        numberOfFrames: 4,
        numberOfChannels: 2,
        format: 'f32-planar',
        copyTo: (dest: Float32Array) => {
          dest.fill(0.25);
        },
        close: () => undefined,
      });
    }

    close() {
      this.closeCalls += 1;
      this.state = 'closed';
    }

    triggerError(err = new Error('Transient Opus decode error')) {
      this.state = 'closed';
      this.onError(err);
    }
  }

  class MockWebSocket {
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string) {
      wsInstances.push(this);
    }
    close() {
      this.onclose?.();
    }
  }

  g.window = {
    location: { protocol: 'http:', host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' },
    AudioContext: MockAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  g.AudioWorkletNode = MockAudioWorkletNode;
  g.AudioDecoder = MockAudioDecoder;
  g.EncodedAudioChunk = MockEncodedAudioChunk;
  g.WebSocket = MockWebSocket;

  return {
    workletMessages,
    wsInstances,
    decoders,
    setAddModuleFailures: (count: number) => {
      addModuleFailuresRemaining = count;
    },
    getAddModuleCalls: () => addModuleCalls,
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete g[key];
        } else {
          g[key] = value;
        }
      }
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test('DesktopAudioPlayer recreates AudioDecoder after error callback and decodes subsequent frames', async () => {
  const env = installMockBrowserAudioEnv();
  const player = new DesktopAudioPlayer();
  try {
    player.start();
    const ws = env.wsInstances[0];
    assert.ok(ws);
    ws.onopen?.();

    const unlocked = await player.unlock();
    assert.equal(unlocked, true);
    assert.equal(player.getState().decoderMode, 'webcodecs');
    assert.equal(env.decoders.length, 1);

    // Decode first frame on initial decoder
    ws.onmessage?.({ data: makeHi0OpusFrame(1, 20, [0x01, 0x02]) });
    assert.equal(env.decoders[0]?.decodedPayloads.length, 1);

    // Simulate WebCodecs AudioDecoder error callback closing the decoder
    env.decoders[0]?.triggerError();
    await flushMicrotasks();

    assert.equal(env.decoders.length, 2, 'Expected a fresh AudioDecoder to be created');
    assert.equal(env.decoders[1]?.state, 'configured');
    assert.ok(
      env.workletMessages.some((msg) => msg.type === 'reset'),
      'Expected worklet jitter buffer reset on decoder recovery',
    );

    // Subsequent frame must be decoded by the recreated decoder and forwarded to worklet
    const pcmCountBefore = env.workletMessages.filter((msg) => msg.type === 'pcm').length;
    ws.onmessage?.({ data: makeHi0OpusFrame(2, 40, [0x03, 0x04]) });
    assert.equal(env.decoders[1]?.decodedPayloads.length, 1);
    const pcmCountAfter = env.workletMessages.filter((msg) => msg.type === 'pcm').length;
    assert.equal(pcmCountAfter, pcmCountBefore + 1);
  } finally {
    player.dispose();
    env.restore();
  }
});

test('DesktopAudioPlayer falls back to WASM or unavailable when decoder recovery retries exhaust', async () => {
  const env = installMockBrowserAudioEnv();
  let wasmDecodeCalls = 0;
  const player = new DesktopAudioPlayer({
    maxDecoderRecoveryAttempts: 1,
    decoderRecoveryDelaysMs: [0],
    wasmDecoderFactory: () => ({
      decode: () => {
        wasmDecodeCalls += 1;
        return { left: new Float32Array([0.1]), right: new Float32Array([0.1]) };
      },
    }),
  });
  try {
    player.start();
    const ws = env.wsInstances[0];
    assert.ok(ws);
    ws.onopen?.();
    await player.unlock();
    assert.equal(player.getState().decoderMode, 'webcodecs');

    // First error -> recreates WebCodecs decoder (attempt 1 of 1)
    env.decoders[0]?.triggerError();
    await flushMicrotasks();
    assert.equal(env.decoders.length, 2);
    assert.equal(player.getState().decoderMode, 'webcodecs');

    // Second error -> retry budget exhausted, falls back to WASM
    env.decoders[1]?.triggerError();
    await flushMicrotasks();
    assert.equal(player.getState().decoderMode, 'wasm');

    ws.onmessage?.({ data: makeHi0OpusFrame(3, 60, [0x05, 0x06]) });
    assert.equal(wasmDecodeCalls, 1);
  } finally {
    player.dispose();
    env.restore();
  }
});

test('DesktopAudioPlayer retries worklet load on subsequent unlock after transient addModule failure', async () => {
  const env = installMockBrowserAudioEnv();
  env.setAddModuleFailures(1);
  const player = new DesktopAudioPlayer();
  try {
    player.start();
    const ws = env.wsInstances[0];
    assert.ok(ws);
    ws.onopen?.();

    // First unlock fails addModule -> must NOT report unlocked: true
    const firstUnlock = await player.unlock();
    assert.equal(firstUnlock, false);
    assert.equal(player.getState().unlocked, false);
    assert.equal(env.getAddModuleCalls(), 1);

    // Subsequent unlock retries addModule, loads worklet, and plays incoming frames
    const secondUnlock = await player.unlock();
    assert.equal(secondUnlock, true);
    assert.equal(player.getState().unlocked, true);
    assert.equal(env.getAddModuleCalls(), 2);

    ws.onmessage?.({ data: makeHi0OpusFrame(1, 20, [0x0a, 0x0b]) });
    const pcmMessages = env.workletMessages.filter((msg) => msg.type === 'pcm');
    assert.equal(pcmMessages.length, 1);
  } finally {
    player.dispose();
    env.restore();
  }
});

test('console.css uses high-contrast tokens and clear bottom-right placement for stage audio pill', () => {
  const consoleCssPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../src/console.css',
  );
  const css = readFileSync(consoleCssPath, 'utf8');

  const extractRule = (selectorPattern: RegExp, source = css): string => {
    const match = source.match(selectorPattern);
    assert.ok(match, `Expected CSS rule matching ${selectorPattern}`);
    return match[1];
  };

  const controlBlock = extractRule(/\.hi0-stage-audio-control\s*\{([^}]*)\}/);
  assert.match(controlBlock, /right:\s*56px\s*;/);
  assert.match(
    controlBlock,
    /bottom:\s*calc\(\s*16px\s*\+\s*var\(--hi0-voice-pill-clearance,\s*0px\)\s*\)\s*;/,
  );
  assert.match(controlBlock, /z-index:\s*4210\s*;/);
  assert.match(
    controlBlock,
    /transition:[\s\S]*\bright\s+var\(--duration-fast\)\s+var\(--ease-standard\)/,
  );
  assert.match(
    controlBlock,
    /transition:[\s\S]*\bbottom\s+var\(--duration-fast\)\s+var\(--ease-standard\)/,
  );

  const trackBlock = extractRule(/\.hi0-stage-audio-slider-track\s*\{([^}]*)\}/);
  assert.match(trackBlock, /background:\s*var\(--hi0-border\)\s*;/);
  assert.doesNotMatch(trackBlock, /var\(--hi0-control\)/);

  const btnHoverBlock = extractRule(/\.hi0-stage-audio-btn:hover\s*\{([^}]*)\}/);
  assert.match(btnHoverBlock, /background:\s*var\(--hi0-control-hover\)\s*;/);
  assert.doesNotMatch(btnHoverBlock, /var\(--hi0-control\)/);

  const btnActiveBlock = extractRule(/\.hi0-stage-audio-btn:active\s*\{([^}]*)\}/);
  assert.match(btnActiveBlock, /background:\s*var\(--hi0-control-active\)\s*;/);

  const spiritPanelMediaBlock = extractRule(
    /@media\s*\(min-width:\s*601px\)\s*\{\s*:root:has\(\.hi0-spirit-dock\[data-stage='panel'\]\[data-panel-side='right'\]\)\s+\.hi0-stage-audio-control\s*\{([^}]*)\}\s*\}/,
  );
  assert.match(
    spiritPanelMediaBlock,
    /right:\s*calc\(\s*min\(\s*392px,\s*calc\(\s*100vw\s*-\s*32px\s*\)\s*\)\s*\+\s*24px\s*\)\s*;/,
  );

  const reducedMotionBlock = extractRule(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.hi0-stage-audio-control\s*\{([^}]*)\}\s*\}/,
  );
  assert.match(reducedMotionBlock, /transition:\s*none\s*;/);
});
