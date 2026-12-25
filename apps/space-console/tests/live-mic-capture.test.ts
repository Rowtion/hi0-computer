import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRmsEnergy,
  downsampleFloat32ToInt16Pcm,
  LIVE_MIC_CAPTURE_WORKLET_URL,
  startLiveMicCapture,
} from '../src/managed-agent/live-mic-capture';

interface FakeNode {
  id: string;
  connectedTo: unknown[];
  disconnectedFrom: unknown[];
  disconnectAllCount: number;
  connect(dest: unknown): void;
  disconnect(dest?: unknown): void;
}

function createFakeSource(id: string): FakeNode & AudioNode {
  const node: FakeNode = {
    id,
    connectedTo: [],
    disconnectedFrom: [],
    disconnectAllCount: 0,
    connect(dest: unknown) {
      node.connectedTo.push(dest);
    },
    disconnect(dest?: unknown) {
      if (dest !== undefined) {
        node.disconnectedFrom.push(dest);
      } else {
        node.disconnectAllCount += 1;
      }
    },
  };
  return node as unknown as FakeNode & AudioNode;
}

interface FakeScriptProcessor {
  bufferSize: number;
  onaudioprocess: ((ev: AudioProcessingEvent) => void) | null;
  connectedTo: unknown[];
  disconnected: boolean;
  connect(dest: unknown): void;
  disconnect(): void;
}

interface FakeWorkletNodeInstance {
  ctx: AudioContext;
  processorName: string;
  port: {
    onmessage: ((ev: MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>) => void) | null;
  };
  connectedTo: unknown[];
  disconnected: boolean;
  connect(dest: unknown): void;
  disconnect(): void;
}

function createMockAudioContext(options?: {
  state?: AudioContextState;
  addModule?: (url: string) => Promise<void>;
  disableWorklet?: boolean;
}) {
  const destination = { id: 'destination' };
  const createdGains: Array<{
    gain: { value: number };
    connectedTo: unknown[];
    disconnected: boolean;
    connect(dest: unknown): void;
    disconnect(): void;
  }> = [];
  const createdProcessors: FakeScriptProcessor[] = [];
  const addModuleCalls: string[] = [];

  const ctx = {
    state: (options?.state ?? 'running') as AudioContextState,
    destination,
    createGain: () => {
      const gainNode = {
        gain: { value: 1 },
        connectedTo: [] as unknown[],
        disconnected: false,
        connect(dest: unknown) {
          gainNode.connectedTo.push(dest);
        },
        disconnect() {
          gainNode.disconnected = true;
        },
      };
      createdGains.push(gainNode);
      return gainNode;
    },
    createScriptProcessor: (bufferSize: number) => {
      const proc: FakeScriptProcessor = {
        bufferSize,
        onaudioprocess: null,
        connectedTo: [],
        disconnected: false,
        connect(dest: unknown) {
          proc.connectedTo.push(dest);
        },
        disconnect() {
          proc.disconnected = true;
        },
      };
      createdProcessors.push(proc);
      return proc;
    },
    audioWorklet: options?.disableWorklet
      ? undefined
      : {
          addModule: async (url: string) => {
            addModuleCalls.push(url);
            if (options?.addModule) {
              await options.addModule(url);
            }
          },
        },
  } as unknown as AudioContext;

  return { ctx, destination, createdGains, createdProcessors, addModuleCalls };
}

async function withMockAudioWorkletNode(
  run: (state: {
    instances: FakeWorkletNodeInstance[];
    setShouldThrow: (shouldThrow: boolean) => void;
  }) => Promise<void> | void,
) {
  const prev = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  const instances: FakeWorkletNodeInstance[] = [];
  let shouldThrow = false;

  class MockAudioWorkletNode implements FakeWorkletNodeInstance {
    ctx: AudioContext;
    processorName: string;
    port: {
      onmessage: ((ev: MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>) => void) | null;
    } = { onmessage: null };
    connectedTo: unknown[] = [];
    disconnected = false;

    constructor(ctx: AudioContext, processorName: string) {
      if (shouldThrow) {
        throw new Error('AudioWorkletNode construction failed');
      }
      this.ctx = ctx;
      this.processorName = processorName;
      instances.push(this);
    }

    connect(dest: unknown) {
      this.connectedTo.push(dest);
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = MockAudioWorkletNode;
  try {
    await run({
      instances,
      setShouldThrow: (next) => {
        shouldThrow = next;
      },
    });
  } finally {
    if (prev === undefined) {
      delete (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    } else {
      (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prev;
    }
  }
}

test('downsampleFloat32ToInt16Pcm supports empty, direct, downsampling, upsampling, and clamping', () => {
  assert.equal(downsampleFloat32ToInt16Pcm(new Float32Array(0), 48_000, 16_000).length, 0);

  // Direct conversion + clamping
  const direct = downsampleFloat32ToInt16Pcm(new Float32Array([-1.5, -1, 0, 0.5, 1.5]), 16_000, 16_000);
  assert.deepEqual(Array.from(direct), [-32768, -32768, 0, 16384, 32767]);

  // 48kHz -> 16kHz box-averaging downsampling (3:1)
  const input48k = new Float32Array(960);
  for (let i = 0; i < input48k.length; i += 1) {
    input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
  }
  const down = downsampleFloat32ToInt16Pcm(input48k, 48_000, 16_000);
  assert.equal(down.length, 320);

  // 8kHz -> 16kHz linear interpolation upsampling (1:2)
  const input8k = new Float32Array([0, 0.5, 1.0, 0.5]);
  const up = downsampleFloat32ToInt16Pcm(input8k, 8_000, 16_000);
  assert.equal(up.length, 8);
  assert.equal(up[0], 0);
  assert.ok((up[1] ?? 0) > 7000 && (up[1] ?? 0) < 9000, `expected interpolated ~0.25, got ${up[1]}`);
  assert.ok((up[2] ?? 0) > 16000 && (up[2] ?? 0) < 16800, `expected ~0.5, got ${up[2]}`);
});

test('computeRmsEnergy handles empty, silence, and non-zero signals', () => {
  assert.equal(computeRmsEnergy(new Float32Array(0)), 0);
  assert.equal(computeRmsEnergy(new Float32Array(32)), 0);
  assert.ok(Math.abs(computeRmsEnergy(new Float32Array(16).fill(0.25)) - 0.25) < 1e-6);
});

test('startLiveMicCapture starts immediate ScriptProcessorNode and hands off to AudioWorkletNode on first frame', async () => {
  await withMockAudioWorkletNode(async ({ instances }) => {
    let resolveAddModule!: () => void;
    const addModuleReady = new Promise<void>((resolve) => {
      resolveAddModule = resolve;
    });
    const { ctx, destination, createdGains, createdProcessors, addModuleCalls } =
      createMockAudioContext({
        addModule: () => addModuleReady,
      });
    const source = createFakeSource('mic_1');
    const frames: Array<{ pcmLen: number; rms: number }> = [];

    const controller = startLiveMicCapture({
      audioCtx: ctx,
      source,
      legacyBufferSize: 1024,
      targetSampleRateHz: 16_000,
      onFrame: (pcm, rms) => {
        frames.push({ pcmLen: pcm.length, rms });
      },
    });

    // Muted gain sink wired to destination
    assert.equal(createdGains.length, 1);
    assert.equal(createdGains[0]?.gain.value, 0);
    assert.deepEqual(createdGains[0]?.connectedTo, [destination]);

    // Immediate ScriptProcessor capture at t=0 with requested bufferSize
    assert.equal(createdProcessors.length, 1);
    const legacy = createdProcessors[0]!;
    assert.equal(legacy.bufferSize, 1024);
    assert.ok(source.connectedTo.includes(legacy));
    assert.deepEqual(legacy.connectedTo, [createdGains[0]]);
    assert.deepEqual(addModuleCalls, [LIVE_MIC_CAPTURE_WORKLET_URL]);

    // Legacy emits a frame before worklet finishes loading
    const legacyCb = legacy.onaudioprocess!;
    assert.ok(legacyCb);
    legacyCb({
      inputBuffer: {
        sampleRate: 48_000,
        getChannelData: () => new Float32Array(960).fill(0.2),
      },
    } as unknown as AudioProcessingEvent);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.pcmLen, 320);
    assert.ok((frames[0]?.rms ?? 0) > 0.19);

    // Resolve worklet load -> AudioWorkletNode instantiated and wired
    resolveAddModule();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(instances.length, 1);
    const worklet = instances[0]!;
    assert.equal(worklet.processorName, 'hi0-live-mic-capture');
    assert.ok(source.connectedTo.includes(worklet));
    assert.deepEqual(worklet.connectedTo, [createdGains[0]]);
    assert.equal(legacy.disconnected, false, 'legacy remains active until first worklet frame');

    // First worklet frame disconnects legacy processor and delivers worklet PCM
    const workletPcm = new Int16Array(320).fill(1234);
    worklet.port.onmessage?.({
      data: { pcmBuffer: workletPcm.buffer, rms: 0.42 },
    } as MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>);

    assert.equal(legacy.disconnected, true);
    assert.equal(legacy.onaudioprocess, null);
    assert.equal(frames.length, 2);
    assert.equal(frames[1]?.pcmLen, 320);
    assert.equal(frames[1]?.rms, 0.42);

    // Stale legacy callback invocation after handoff is ignored
    legacyCb({
      inputBuffer: {
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(320).fill(0.5),
      },
    } as unknown as AudioProcessingEvent);
    assert.equal(frames.length, 2);

    controller.dispose();
    assert.equal(worklet.disconnected, true);
    assert.equal(worklet.port.onmessage, null);
    assert.equal(createdGains[0]?.disconnected, true);
    assert.equal(source.disconnectAllCount, 0, 'dispose must not disconnect caller-owned source');
  });
});

test('startLiveMicCapture uses WeakSet fast path on repeat AudioContext and falls back to ScriptProcessorNode on error', async () => {
  await withMockAudioWorkletNode(async ({ instances, setShouldThrow }) => {
    const { ctx, createdProcessors, addModuleCalls } = createMockAudioContext();
    const source1 = createFakeSource('mic_1');

    // First attachment loads worklet module into WeakSet
    const first = startLiveMicCapture({
      audioCtx: ctx,
      source: source1,
      legacyBufferSize: 512,
      onFrame: () => undefined,
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(addModuleCalls.length, 1);
    assert.equal(createdProcessors.length, 1);
    assert.equal(instances.length, 1);
    first.dispose();

    // Second attachment on same AudioContext takes fast path (no addModule, no ScriptProcessor)
    const source2 = createFakeSource('mic_2');
    const second = startLiveMicCapture({
      audioCtx: ctx,
      source: source2,
      legacyBufferSize: 512,
      onFrame: () => undefined,
    });
    assert.equal(addModuleCalls.length, 1, 'repeat attachment must not call addModule again');
    assert.equal(createdProcessors.length, 1, 'fast path must not create ScriptProcessorNode');
    assert.equal(instances.length, 2);
    second.dispose();

    // Third attachment when AudioWorkletNode constructor throws -> falls back to ScriptProcessorNode(512)
    setShouldThrow(true);
    const source3 = createFakeSource('mic_3');
    const thirdFrames: number[] = [];
    const third = startLiveMicCapture({
      audioCtx: ctx,
      source: source3,
      legacyBufferSize: 512,
      onFrame: (pcm) => thirdFrames.push(pcm.length),
    });
    assert.equal(createdProcessors.length, 2);
    assert.equal(createdProcessors[1]?.bufferSize, 512);
    createdProcessors[1]?.onaudioprocess?.({
      inputBuffer: {
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(160).fill(0.1),
      },
    } as unknown as AudioProcessingEvent);
    assert.deepEqual(thirdFrames, [160]);
    third.dispose();
  });
});

test('startLiveMicCapture keeps ScriptProcessorNode running when audioWorklet.addModule rejects', async () => {
  await withMockAudioWorkletNode(async ({ instances }) => {
    const { ctx, createdProcessors } = createMockAudioContext({
      addModule: async () => {
        throw new Error('network error loading worklet');
      },
    });
    const source = createFakeSource('mic_fail');
    const frames: number[] = [];

    const controller = startLiveMicCapture({
      audioCtx: ctx,
      source,
      legacyBufferSize: 512,
      onFrame: (pcm) => frames.push(pcm.length),
    });

    await Promise.resolve();
    await Promise.resolve();

    assert.equal(instances.length, 0);
    assert.equal(createdProcessors.length, 1);
    assert.equal(createdProcessors[0]?.disconnected, false);

    createdProcessors[0]?.onaudioprocess?.({
      inputBuffer: {
        sampleRate: 32_000,
        getChannelData: () => new Float32Array(640).fill(0.3),
      },
    } as unknown as AudioProcessingEvent);
    assert.deepEqual(frames, [320]);

    controller.dispose();
    assert.equal(createdProcessors[0]?.disconnected, true);
  });
});

test('startLiveMicCapture replaceSource reconnects active nodes and pending async worklet attachment', async () => {
  await withMockAudioWorkletNode(async ({ instances }) => {
    let resolveAddModule!: () => void;
    const addModuleReady = new Promise<void>((resolve) => {
      resolveAddModule = resolve;
    });
    const { ctx, createdProcessors } = createMockAudioContext({
      addModule: () => addModuleReady,
    });

    const sourceA = createFakeSource('mic_A');
    const sourceB = createFakeSource('mic_B');
    const sourceC = createFakeSource('mic_C');

    const controller = startLiveMicCapture({
      audioCtx: ctx,
      source: sourceA,
      legacyBufferSize: 512,
      onFrame: () => undefined,
    });

    const legacy = createdProcessors[0]!;
    assert.ok(sourceA.connectedTo.includes(legacy));

    // Hot-swap source while worklet is still loading
    controller.replaceSource(sourceB);
    assert.ok(sourceA.disconnectedFrom.includes(legacy));
    assert.ok(sourceB.connectedTo.includes(legacy));

    // Now worklet resolves -> must connect to sourceB (not stale sourceA)
    resolveAddModule();
    await Promise.resolve();
    await Promise.resolve();

    const worklet = instances[0]!;
    assert.equal(sourceA.connectedTo.includes(worklet), false);
    assert.ok(sourceB.connectedTo.includes(worklet));

    // Hot-swap again once worklet is active
    controller.replaceSource(sourceC);
    assert.ok(sourceB.disconnectedFrom.includes(worklet));
    assert.ok(sourceC.connectedTo.includes(worklet));

    controller.dispose();
  });
});

test('startLiveMicCapture respects isActive guard and closed AudioContext', async () => {
  await withMockAudioWorkletNode(async ({ instances }) => {
    // Closed AudioContext returns no-op controller
    const closed = createMockAudioContext({ state: 'closed' });
    const closedCtrl = startLiveMicCapture({
      audioCtx: closed.ctx,
      source: createFakeSource('mic_closed'),
      legacyBufferSize: 512,
      onFrame: () => undefined,
    });
    assert.equal(closed.createdGains.length, 0);
    assert.equal(closed.createdProcessors.length, 0);
    closedCtrl.dispose();

    // Inactive before addModule resolves skips AudioWorkletNode creation
    let active = true;
    let resolveAddModule!: () => void;
    const addModuleReady = new Promise<void>((resolve) => {
      resolveAddModule = resolve;
    });
    const { ctx, createdProcessors } = createMockAudioContext({
      addModule: () => addModuleReady,
    });
    const frames: number[] = [];
    const ctrl = startLiveMicCapture({
      audioCtx: ctx,
      source: createFakeSource('mic_guarded'),
      legacyBufferSize: 512,
      isActive: () => active,
      onFrame: (pcm) => frames.push(pcm.length),
    });

    active = false;
    createdProcessors[0]?.onaudioprocess?.({
      inputBuffer: {
        sampleRate: 16_000,
        getChannelData: () => new Float32Array(320).fill(0.2),
      },
    } as unknown as AudioProcessingEvent);
    assert.equal(frames.length, 0, 'inactive guard must suppress legacy frames');

    resolveAddModule();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(instances.length, 0, 'inactive guard must skip AudioWorkletNode instantiation');

    ctrl.dispose();
  });
});
