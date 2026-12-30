import test from 'node:test';
import assert from 'node:assert/strict';

import { LoopbackWebRtcPcmSink } from '../src/managed-agent/live-audio-output';

interface MockBufferSource {
  buffer: { duration: number; getChannelData: () => Float32Array } | null;
  onended: (() => void) | null;
  connect: () => void;
  disconnect: () => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
  startAt: number | null;
  disconnected: boolean;
}

function createFallbackAudioContext(options?: {
  initialTime?: number;
  analyserFill?: number;
  addModule?: () => Promise<void>;
}) {
  let currentTime = options?.initialTime ?? 5.0;
  const analyserFill = options?.analyserFill ?? 0.18;
  const createdSources: MockBufferSource[] = [];
  const stoppedSources: number[] = [];

  const rawCtx = {
    state: 'running' as AudioContextState,
    get currentTime() {
      return currentTime;
    },
    set currentTime(next: number) {
      currentTime = next;
    },
    destination: {},
    ...(options?.addModule ? { audioWorklet: { addModule: options.addModule } } : {}),
    resume: async () => undefined,
    createGain: () => {
      let gainVal = 1.0;
      return {
        gain: {
          get value() {
            return gainVal;
          },
          set value(v: number) {
            gainVal = v;
          },
          setTargetAtTime(v: number) {
            gainVal = v;
          },
        },
        connect: () => undefined,
        disconnect: () => undefined,
      };
    },
    createAnalyser: () => ({
      fftSize: 256,
      smoothingTimeConstant: 0.5,
      connect: () => undefined,
      disconnect: () => undefined,
      getFloatTimeDomainData: (arr: Float32Array) => arr.fill(analyserFill),
    }),
    createBuffer: (_ch: number, len: number, rate: number) => {
      const data = new Float32Array(len);
      return {
        duration: len / rate,
        getChannelData: () => data,
      };
    },
    createBufferSource: () => {
      const src: MockBufferSource = {
        buffer: null,
        onended: null,
        startAt: null,
        disconnected: false,
        connect: () => undefined,
        disconnect: () => {
          src.disconnected = true;
        },
        start: (when = 0) => {
          src.startAt = when;
        },
        stop: (when = 0) => {
          stoppedSources.push(when);
        },
      };
      createdSources.push(src);
      return src;
    },
  };

  return {
    ctx: rawCtx as unknown as AudioContext,
    rawCtx,
    createdSources,
    stoppedSources,
  };
}

test('LoopbackWebRtcPcmSink fallback transitions playbackActive to false and clears latency on single-chunk natural completion', async () => {
  const mock = createFallbackAudioContext({ initialTime: 5.0 });
  const transitions: boolean[] = [];
  const sink = new LoopbackWebRtcPcmSink({
    audioCtx: mock.ctx,
    initialVolume: 0.8,
    onPlaybackActiveChange: (active) => transitions.push(active),
  });

  const route = await sink.init();
  assert.equal(route, 'direct_destination');

  // Enqueue 100ms chunk (2,400 samples @ 24kHz) -> scheduled at 5.02..5.12s
  sink.enqueuePcm(new Float32Array(2_400).fill(0.25), 24_000);
  assert.equal(mock.createdSources.length, 1);
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true]);
  assert.ok(sink.sampleSpeakerRms() > 0.15);
  assert.ok(
    sink.getEstimatedPlayoutLatencyMs() > 24,
    'playout latency includes scheduled fallback buffer backlog while active',
  );

  // Natural completion via src.onended without calling sink.flush()
  const src = mock.createdSources[0]!;
  assert.equal(typeof src.onended, 'function');
  src.onended?.();

  assert.equal(src.disconnected, true);
  assert.equal(sink.isOutputActive(), false);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(sink.sampleSpeakerRms(), 0);
  assert.equal(
    sink.getEstimatedPlayoutLatencyMs(),
    24,
    'natural completion resets fallbackNextPlaySec so no stale backlog remains',
  );

  sink.dispose();
});

test('LoopbackWebRtcPcmSink fallback emits false only on final multi-chunk onended and supports subsequent turns', async () => {
  const mock = createFallbackAudioContext({ initialTime: 10.0 });
  const transitions: boolean[] = [];
  const sink = new LoopbackWebRtcPcmSink({
    audioCtx: mock.ctx,
    initialVolume: 0.85,
    onPlaybackActiveChange: (active) => transitions.push(active),
  });

  await sink.init();

  // Turn 1: enqueue 3 sequential 100ms chunks
  sink.enqueuePcm(new Float32Array(2_400).fill(0.11), 24_000);
  sink.enqueuePcm(new Float32Array(2_400).fill(0.12), 24_000);
  sink.enqueuePcm(new Float32Array(2_400).fill(0.13), 24_000);
  assert.equal(mock.createdSources.length, 3);
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true]);

  // First two chunks complete -> output stays active without flickering idle
  mock.createdSources[0]!.onended?.();
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true]);

  mock.createdSources[1]!.onended?.();
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true]);

  // Final chunk completes -> transitions to inactive and emits false once
  mock.createdSources[2]!.onended?.();
  assert.equal(sink.isOutputActive(), false);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(sink.getEstimatedPlayoutLatencyMs(), 24);

  // Turn 2: enqueue a new chunk -> schedules from currentTime + 0.02 and re-emits true/false
  mock.rawCtx.currentTime = 10.05;
  sink.enqueuePcm(new Float32Array(2_400).fill(0.31), 24_000);
  assert.equal(mock.createdSources.length, 4);
  assert.ok(
    Math.abs((mock.createdSources[3]!.startAt ?? 0) - 10.07) < 1e-6,
    'subsequent turn starts at currentTime + 0.02 instead of stale previous schedule',
  );
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true, false, true]);

  mock.createdSources[3]!.onended?.();
  assert.equal(sink.isOutputActive(), false);
  assert.deepEqual(transitions, [true, false, true, false]);

  sink.dispose();
});

test('LoopbackWebRtcPcmSink fallback after AudioWorklet addModule rejection completes naturally without flush()', async () => {
  const prevAudioWorkletNode = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = class MockAudioWorkletNode {};

  try {
    let rejectModule!: (err: Error) => void;
    let resolveCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      resolveCalled = resolve;
    });
    const addModule = () => {
      resolveCalled();
      return new Promise<void>((_resolve, reject) => {
        rejectModule = reject;
      });
    };

    const mock = createFallbackAudioContext({ initialTime: 20.0, addModule });
    const transitions: boolean[] = [];
    const sink = new LoopbackWebRtcPcmSink({
      audioCtx: mock.ctx,
      initialVolume: 0.9,
      onPlaybackActiveChange: (active) => transitions.push(active),
    });

    const initPromise = sink.init();
    await called;
    sink.enqueuePcm(new Float32Array(2_400).fill(0.21), 24_000);
    sink.enqueuePcm(new Float32Array(2_400).fill(0.22), 24_000);
    assert.equal(mock.createdSources.length, 0);

    rejectModule(new Error('AudioWorklet addModule blocked'));
    await initPromise;
    assert.equal(mock.createdSources.length, 2);
    assert.equal(sink.isOutputActive(), true);
    assert.deepEqual(transitions, [true]);

    // First chunk finishes -> still active
    mock.createdSources[0]!.onended?.();
    assert.equal(sink.isOutputActive(), true);
    assert.deepEqual(transitions, [true]);

    // Second chunk finishes -> naturally transitions inactive
    mock.createdSources[1]!.onended?.();
    assert.equal(sink.isOutputActive(), false);
    assert.deepEqual(transitions, [true, false]);
    assert.equal(mock.stoppedSources.length, 0);
    assert.equal(sink.getEstimatedPlayoutLatencyMs(), 24);

    // Flush before natural completion clears onended and does not double-emit false
    sink.enqueuePcm(new Float32Array(2_400).fill(0.41), 24_000);
    assert.deepEqual(transitions, [true, false, true]);
    const flushedSrc = mock.createdSources[2]!;
    const savedOnEnded = flushedSrc.onended;
    sink.flush();
    assert.equal(flushedSrc.onended, null);
    assert.equal(sink.isOutputActive(), false);
    assert.deepEqual(transitions, [true, false, true, false]);
    // Even if a stale callback were invoked late, playbackActive is already false
    savedOnEnded?.();
    assert.deepEqual(transitions, [true, false, true, false]);

    sink.dispose();
  } finally {
    if (prevAudioWorkletNode === undefined) {
      delete (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    } else {
      (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prevAudioWorkletNode;
    }
  }
});
