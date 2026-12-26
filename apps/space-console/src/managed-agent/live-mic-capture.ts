/**
 * Shared pure-WebAudio microphone capture and PCM resampling module for Hi0 Live Voice.
 *
 * Used by both `WebRtcPreRollAudioBridge` (pre-connect WebRTC capture) and `useLiveDuplexVoice`
 * (WebSocket fallback capture) so both transport modes share a single implementation of:
 * - Float32 -> Int16LE PCM resampling (anti-aliased box-averaging downsampling & linear upsampling)
 * - Float32 RMS energy calculation
 * - Dual-path `ScriptProcessorNode` (t=0 immediate capture) -> `AudioWorkletNode` handoff
 * - Per-`AudioContext` worklet load tracking via `WeakSet<AudioContext>`
 * - Hot-swap source replacement (`replaceSource`) and clean node teardown (`dispose`)
 */

export const LIVE_MIC_CAPTURE_WORKLET_URL = '/worklets/live-mic-capture.js';
const LIVE_MIC_CAPTURE_PROCESSOR_NAME = 'hi0-live-mic-capture';
const DEFAULT_TARGET_SAMPLE_RATE_HZ = 16_000;

const workletLoadedContexts = new WeakSet<AudioContext>();

interface LiveMicCaptureOptions {
  audioCtx: AudioContext;
  source: AudioNode;
  legacyBufferSize: number;
  targetSampleRateHz?: number;
  isActive?: () => boolean;
  onFrame: (pcm: Int16Array, rms: number) => void;
}

export interface LiveMicCaptureController {
  replaceSource(nextSource: AudioNode): void;
  dispose(): void;
}

/**
 * Anti-aliased box-averaging downsampler (and linear upsampler when `inputSampleRateHz < targetSampleRateHz`)
 * from arbitrary hardware WebAudio sample rate (e.g. 48000 Hz or 44100 Hz) to signed 16-bit little-endian PCM.
 */
export function downsampleFloat32ToInt16Pcm(
  input: Float32Array,
  inputSampleRateHz: number,
  targetSampleRateHz = DEFAULT_TARGET_SAMPLE_RATE_HZ,
): Int16Array {
  if (input.length === 0) {
    return new Int16Array(0);
  }
  if (
    inputSampleRateHz <= 0 ||
    targetSampleRateHz <= 0 ||
    inputSampleRateHz === targetSampleRateHz
  ) {
    const direct = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
      direct[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return direct;
  }

  const ratio = inputSampleRateHz / targetSampleRateHz;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);

  if (ratio > 1) {
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < outLength) {
      const nextOffsetBuffer = Math.min(
        input.length,
        Math.round((offsetResult + 1) * ratio),
      );
      let accum = 0;
      let count = 0;
      for (let i = offsetBuffer; i < nextOffsetBuffer; i += 1) {
        accum += input[i] ?? 0;
        count += 1;
      }
      const sample = count > 0 ? accum / count : (input[offsetBuffer] ?? 0);
      const clamped = Math.max(-1, Math.min(1, sample));
      out[offsetResult] =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      offsetResult += 1;
      offsetBuffer = nextOffsetBuffer;
    }
    return out;
  }

  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const sample = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

export function computeRmsEnergy(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Wires dual-path microphone capture on `audioCtx`:
 * - Creates a muted `GainNode` (`gain = 0`) sink to `audioCtx.destination`.
 * - If `audioCtx` has already loaded `LIVE_MIC_CAPTURE_WORKLET_URL`, attaches `AudioWorkletNode`
 *   directly (falling back to `ScriptProcessorNode` on error).
 * - Otherwise starts `ScriptProcessorNode` immediately at `t = 0` so zero opening frames are missed,
 *   loads the worklet module asynchronously, and disconnects the legacy processor on the first
 *   `AudioWorkletNode` frame.
 */
export function startLiveMicCapture(options: LiveMicCaptureOptions): LiveMicCaptureController {
  const {
    audioCtx,
    source,
    legacyBufferSize,
    targetSampleRateHz = DEFAULT_TARGET_SAMPLE_RATE_HZ,
    isActive,
    onFrame,
  } = options;

  const checkActive = (): boolean => (isActive ? isActive() : true);

  if (audioCtx.state === 'closed' || !checkActive()) {
    return {
      replaceSource: () => undefined,
      dispose: () => undefined,
    };
  }

  let currentSource: AudioNode = source;
  let workletNode: AudioWorkletNode | null = null;
  let legacyProcessor: ScriptProcessorNode | null = null;
  let muteGain: GainNode | null = audioCtx.createGain();
  muteGain.gain.value = 0;
  muteGain.connect(audioCtx.destination);

  let workletActive = false;
  let disposed = false;

  const disconnectLegacyProcessor = () => {
    if (!legacyProcessor) return;
    try {
      legacyProcessor.onaudioprocess = null;
      legacyProcessor.disconnect();
    } catch {
      // Ignore
    }
    legacyProcessor = null;
  };

  const attachWorklet = () => {
    if (disposed || !muteGain) return;
    const node = new AudioWorkletNode(audioCtx, LIVE_MIC_CAPTURE_PROCESSOR_NAME, {
      processorOptions: { targetSampleRateHz },
    });
    node.port.onmessage = (ev: MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>) => {
      if (disposed || !checkActive()) return;
      if (!workletActive) {
        workletActive = true;
        disconnectLegacyProcessor();
      }
      if (ev.data?.pcmBuffer) {
        const pcm = new Int16Array(ev.data.pcmBuffer);
        const rms = typeof ev.data.rms === 'number' ? ev.data.rms : 0;
        onFrame(pcm, rms);
      }
    };
    currentSource.connect(node);
    node.connect(muteGain);
    workletNode = node;
  };

  const attachLegacyProcessor = () => {
    if (
      disposed ||
      !muteGain ||
      legacyProcessor ||
      workletActive ||
      typeof audioCtx.createScriptProcessor !== 'function'
    ) {
      return;
    }
    try {
      const processor = audioCtx.createScriptProcessor(legacyBufferSize, 1, 1);
      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (workletActive || disposed || !checkActive()) return;
        const channel = ev.inputBuffer.getChannelData(0);
        const rms = computeRmsEnergy(channel);
        const pcm = downsampleFloat32ToInt16Pcm(
          channel,
          ev.inputBuffer.sampleRate,
          targetSampleRateHz,
        );
        if (pcm.byteLength > 0) {
          onFrame(pcm, rms);
        }
      };
      currentSource.connect(processor);
      processor.connect(muteGain);
      legacyProcessor = processor;
    } catch {
      // Ignore if ScriptProcessorNode is unavailable
    }
  };

  if (workletLoadedContexts.has(audioCtx) && typeof AudioWorkletNode !== 'undefined') {
    try {
      workletActive = true;
      attachWorklet();
    } catch {
      workletActive = false;
      attachLegacyProcessor();
    }
  } else {
    attachLegacyProcessor();
    if (audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      void (async () => {
        try {
          await audioCtx.audioWorklet.addModule(LIVE_MIC_CAPTURE_WORKLET_URL);
          workletLoadedContexts.add(audioCtx);
          if (disposed || !checkActive() || audioCtx.state === 'closed') {
            return;
          }
          attachWorklet();
        } catch {
          // Keep ScriptProcessorNode capture running seamlessly
        }
      })();
    }
  }

  return {
    replaceSource(nextSource: AudioNode): void {
      if (disposed || currentSource === nextSource) return;
      const prevSource = currentSource;
      currentSource = nextSource;
      if (workletNode) {
        try {
          prevSource.disconnect(workletNode);
        } catch {
          // Ignore
        }
        try {
          nextSource.connect(workletNode);
        } catch {
          // Ignore
        }
      }
      if (legacyProcessor) {
        try {
          prevSource.disconnect(legacyProcessor);
        } catch {
          // Ignore
        }
        try {
          nextSource.connect(legacyProcessor);
        } catch {
          // Ignore
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (workletNode) {
        try {
          workletNode.port.onmessage = null;
          workletNode.disconnect();
        } catch {
          // Ignore
        }
        workletNode = null;
      }
      disconnectLegacyProcessor();
      if (muteGain) {
        try {
          muteGain.disconnect();
        } catch {
          // Ignore
        }
        muteGain = null;
      }
    },
  };
}
