import { appendViewerTokenToUrl } from './hub-auth';

export const HI0_AUDIO_MAGIC = 0x48493041; // 'HI0A'
export const HI0_AUDIO_HEADER_BYTES = 16;
export const HI0_AUDIO_CHANNEL_DESKTOP = 0x01;
export const HI0_AUDIO_CODEC_OPUS = 0x01;
export const HI0_AUDIO_FLAG_SILENCE = 0x01;

const STORAGE_KEY_VOLUME = 'hi0.stageAudio.volume';
const STORAGE_KEY_MUTED = 'hi0.stageAudio.muted';
const DEFAULT_VOLUME = 0.85;
const SAMPLE_RATE = 48000;
const CHANNELS = 2;

export interface ParsedHi0AudioFrame {
  version: number;
  channel: number;
  codec: number;
  flags: number;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

export interface DesktopAudioPrefs {
  volume: number;
  muted: boolean;
}

export interface DesktopAudioState extends DesktopAudioPrefs {
  connected: boolean;
  unlocked: boolean;
  ducked: boolean;
  decoderMode: 'webcodecs' | 'wasm' | 'unavailable';
}

export interface WasmOpusDecoderLike {
  decode(packet: Uint8Array): { left: Float32Array; right: Float32Array } | null;
  close?: () => void;
}

export type WasmOpusDecoderFactory = (config: {
  sampleRate: number;
  channels: number;
}) => Promise<WasmOpusDecoderLike | null> | WasmOpusDecoderLike | null;

export function parseHi0AudioFrame(buffer: ArrayBuffer | Uint8Array): ParsedHi0AudioFrame | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < HI0_AUDIO_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== HI0_AUDIO_MAGIC) return null;
  const version = view.getUint8(4);
  if (version !== 1) return null;
  const channel = view.getUint8(5);
  const codec = view.getUint8(6);
  const flags = view.getUint8(7);
  const seq = view.getUint32(8, false);
  const timestampMs = view.getUint32(12, false);
  const payload = bytes.subarray(HI0_AUDIO_HEADER_BYTES);
  return { version, channel, codec, flags, seq, timestampMs, payload };
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.min(1, Math.max(0, value));
}

export function computeEffectiveDesktopAudioGain(opts: {
  volume: number;
  muted: boolean;
  ducked: boolean;
  duckRatio?: number;
}): number {
  if (opts.muted) return 0;
  const vol = clampVolume(opts.volume);
  if (opts.ducked) {
    const ratio = clampVolume(opts.duckRatio ?? 0);
    return vol * ratio;
  }
  return vol;
}

export function loadDesktopAudioPrefs(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof sessionStorage !== 'undefined'
    ? sessionStorage
    : null,
): DesktopAudioPrefs {
  if (!storage) return { volume: DEFAULT_VOLUME, muted: false };
  try {
    const rawVol = storage.getItem(STORAGE_KEY_VOLUME);
    const rawMuted = storage.getItem(STORAGE_KEY_MUTED);
    const parsedVol = rawVol !== null ? Number(rawVol) : Number.NaN;
    return {
      volume: Number.isFinite(parsedVol) ? clampVolume(parsedVol) : DEFAULT_VOLUME,
      muted: rawMuted === '1' || rawMuted === 'true',
    };
  } catch {
    return { volume: DEFAULT_VOLUME, muted: false };
  }
}

export function saveDesktopAudioPrefs(
  prefs: DesktopAudioPrefs,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof sessionStorage !== 'undefined'
    ? sessionStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY_VOLUME, String(clampVolume(prefs.volume)));
    storage.setItem(STORAGE_KEY_MUTED, prefs.muted ? '1' : '0');
  } catch {
    // Ignore storage quota/privacy mode failures
  }
}

/**
 * AudioWorkletProcessor implementing a low-latency stereo jitter ring buffer.
 * Target buffer cushion: 40 ms (1920 frames @ 48 kHz); max cap: 140 ms (6720 frames)
 * so end-to-end playback stays strictly under 150 ms without runaway drift.
 */
const JITTER_WORKLET_CODE = `
class Hi0JitterBufferProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 9600; // 200 ms @ 48 kHz
    this.targetFrames = 1920; // 40 ms cushion
    this.maxFrames = 6720; // 140 ms cap
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.primed = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'reset') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.primed = false;
        return;
      }
      if (msg.type === 'pcm' && msg.left && msg.right) {
        const l = msg.left;
        const r = msg.right;
        const count = Math.min(l.length, r.length);
        for (let i = 0; i < count; i++) {
          this.left[this.writeIdx] = l[i];
          this.right[this.writeIdx] = r[i];
          this.writeIdx = (this.writeIdx + 1) % this.capacity;
        }
        this.available = Math.min(this.capacity, this.available + count);
        if (this.available > this.maxFrames) {
          const drop = this.available - this.targetFrames;
          this.readIdx = (this.readIdx + drop) % this.capacity;
          this.available -= drop;
        }
        if (!this.primed && this.available >= this.targetFrames) {
          this.primed = true;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;

    if (!this.primed || this.available < n) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      if (this.available === 0) this.primed = false;
      return true;
    }

    for (let i = 0; i < n; i++) {
      outL[i] = this.left[this.readIdx];
      if (outR !== outL) outR[i] = this.right[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
    }
    this.available -= n;
    return true;
  }
}
registerProcessor('hi0-jitter-buffer', Hi0JitterBufferProcessor);
`;

export interface DesktopAudioPlayerOptions {
  onStateChange?: (state: DesktopAudioState) => void;
  wasmDecoderFactory?: WasmOpusDecoderFactory;
  duckRatio?: number;
}

export class DesktopAudioPlayer {
  private readonly onStateChange?: (state: DesktopAudioState) => void;
  private readonly wasmDecoderFactory?: WasmOpusDecoderFactory;
  private readonly duckRatio: number;

  private ws: WebSocket | null = null;
  private reconnectTimer: number | undefined;
  private reconnectAttempt = 0;
  private active = false;
  private disposed = false;

  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletUrl: string | null = null;
  private workletInitPromise: Promise<void> | null = null;

  private webCodecsDecoder: AudioDecoder | null = null;
  private wasmDecoder: WasmOpusDecoderLike | null = null;
  private decoderInitPromise: Promise<void> | null = null;

  private state: DesktopAudioState;

  constructor(options: DesktopAudioPlayerOptions = {}) {
    this.onStateChange = options.onStateChange;
    this.wasmDecoderFactory = options.wasmDecoderFactory;
    this.duckRatio = options.duckRatio ?? 0;
    const saved = loadDesktopAudioPrefs();
    this.state = {
      volume: saved.volume,
      muted: saved.muted,
      connected: false,
      unlocked: false,
      ducked: false,
      decoderMode: 'unavailable',
    };
  }

  getState(): DesktopAudioState {
    return { ...this.state };
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  start(): void {
    if (this.disposed || this.active) return;
    this.active = true;
    this.connectWs();
  }

  stop(): void {
    this.active = false;
    this.clearReconnectTimer();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    if (this.state.connected) {
      this.state.connected = false;
      this.emitState();
    }
    this.workletNode?.port.postMessage({ type: 'reset' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    if (this.webCodecsDecoder) {
      try {
        this.webCodecsDecoder.close();
      } catch {
        // Ignore
      }
      this.webCodecsDecoder = null;
    }
    if (this.wasmDecoder) {
      try {
        this.wasmDecoder.close?.();
      } catch {
        // Ignore
      }
      this.wasmDecoder = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {
        // Ignore
      }
      this.workletNode = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // Ignore
      }
      this.gainNode = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }

  setVolume(volume: number): void {
    const clamped = clampVolume(volume);
    if (clamped === this.state.volume && !(clamped > 0 && this.state.muted)) return;
    this.state.volume = clamped;
    if (clamped > 0 && this.state.muted) {
      this.state.muted = false;
    }
    saveDesktopAudioPrefs({ volume: this.state.volume, muted: this.state.muted });
    this.applyGain();
    this.emitState();
  }

  setMuted(muted: boolean): void {
    if (this.state.muted === muted) return;
    this.state.muted = muted;
    saveDesktopAudioPrefs({ volume: this.state.volume, muted: this.state.muted });
    this.applyGain();
    this.emitState();
  }

  toggleMute(): void {
    this.setMuted(!this.state.muted);
  }

  setDucked(ducked: boolean): void {
    if (this.state.ducked === ducked) return;
    this.state.ducked = ducked;
    this.applyGain();
    this.emitState();
  }

  async unlock(): Promise<boolean> {
    if (this.disposed || typeof window === 'undefined') return false;
    await this.ensureAudioGraph();
    if (!this.audioCtx) return false;
    try {
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
    } catch {
      return false;
    }
    const unlocked = this.audioCtx.state === 'running';
    if (unlocked !== this.state.unlocked) {
      this.state.unlocked = unlocked;
      this.emitState();
    }
    if (unlocked) {
      await this.ensureDecoder();
    }
    return unlocked;
  }

  private applyGain(): void {
    if (!this.gainNode || !this.audioCtx) return;
    const target = computeEffectiveDesktopAudioGain({
      volume: this.state.volume,
      muted: this.state.muted,
      ducked: this.state.ducked,
      duckRatio: this.duckRatio,
    });
    try {
      this.gainNode.gain.setTargetAtTime(target, this.audioCtx.currentTime, 0.015);
    } catch {
      this.gainNode.gain.value = target;
    }
  }

  private async ensureAudioGraph(): Promise<void> {
    if (this.workletInitPromise) return this.workletInitPromise;
    this.workletInitPromise = (async () => {
      if (typeof window === 'undefined') return;
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxCtor) return;

      const ctx = new AudioCtxCtor({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      const gain = ctx.createGain();
      gain.gain.value = computeEffectiveDesktopAudioGain({
        volume: this.state.volume,
        muted: this.state.muted,
        ducked: this.state.ducked,
        duckRatio: this.duckRatio,
      });
      gain.connect(ctx.destination);
      this.audioCtx = ctx;
      this.gainNode = gain;

      if (ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob([JITTER_WORKLET_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        try {
          await ctx.audioWorklet.addModule(url);
          if (this.disposed) return;
          const node = new AudioWorkletNode(ctx, 'hi0-jitter-buffer', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [CHANNELS],
          });
          node.connect(gain);
          this.workletNode = node;
        } catch {
          // Worklet registration failed (e.g. restricted environment)
        }
      }
    })();
    return this.workletInitPromise;
  }

  private async ensureDecoder(): Promise<void> {
    if (this.decoderInitPromise) return this.decoderInitPromise;
    this.decoderInitPromise = (async () => {
      // 1. Primary path: WebCodecs AudioDecoder
      if (typeof AudioDecoder !== 'undefined' && typeof EncodedAudioChunk !== 'undefined') {
        try {
          const config: AudioDecoderConfig = {
            codec: 'opus',
            sampleRate: SAMPLE_RATE,
            numberOfChannels: CHANNELS,
          };
          const support = await AudioDecoder.isConfigSupported(config);
          if (support.supported && !this.disposed) {
            const decoder = new AudioDecoder({
              output: (audioData) => {
                this.handleDecodedAudioData(audioData);
              },
              error: () => {
                // Transient packet decode errors should not tear down playback
              },
            });
            decoder.configure(config);
            this.webCodecsDecoder = decoder;
            this.state.decoderMode = 'webcodecs';
            this.emitState();
            return;
          }
        } catch {
          // Fall through to WASM fallback
        }
      }

      // 2. Fallback path: optional WASM Opus decoder
      const globalFactory = (
        globalThis as unknown as { __HI0_OPUS_WASM_DECODER__?: WasmOpusDecoderFactory }
      ).__HI0_OPUS_WASM_DECODER__;
      const factory = this.wasmDecoderFactory ?? globalFactory;
      if (factory && !this.disposed) {
        try {
          const wasm = await factory({ sampleRate: SAMPLE_RATE, channels: CHANNELS });
          if (wasm && !this.disposed) {
            this.wasmDecoder = wasm;
            this.state.decoderMode = 'wasm';
            this.emitState();
            return;
          }
        } catch {
          // Fall through to unavailable
        }
      }

      this.state.decoderMode = 'unavailable';
      this.emitState();
    })();
    return this.decoderInitPromise;
  }

  private handleDecodedAudioData(audioData: AudioData): void {
    try {
      const frames = audioData.numberOfFrames;
      if (!this.workletNode || frames <= 0) return;

      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      const format = audioData.format ?? '';

      if (format.endsWith('-planar')) {
        audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
        if (audioData.numberOfChannels > 1) {
          audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
        } else {
          right.set(left);
        }
      } else {
        const interleaved = new Float32Array(frames * Math.max(1, audioData.numberOfChannels));
        audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
        const ch = Math.max(1, audioData.numberOfChannels);
        for (let i = 0; i < frames; i++) {
          left[i] = interleaved[i * ch] ?? 0;
          right[i] = ch > 1 ? (interleaved[i * ch + 1] ?? 0) : left[i]!;
        }
      }

      this.workletNode.port.postMessage({ type: 'pcm', left, right }, [left.buffer, right.buffer]);
    } catch {
      // Ignore transient copy errors
    } finally {
      audioData.close();
    }
  }

  private handleBinaryFrame(raw: ArrayBuffer): void {
    if (!this.state.unlocked || !this.workletNode) return;
    const frame = parseHi0AudioFrame(raw);
    if (!frame || frame.channel !== HI0_AUDIO_CHANNEL_DESKTOP || frame.codec !== HI0_AUDIO_CODEC_OPUS) {
      return;
    }
    if (frame.payload.byteLength === 0) return;

    if (this.webCodecsDecoder && this.webCodecsDecoder.state === 'configured') {
      try {
        const chunk = new EncodedAudioChunk({
          type: 'key',
          timestamp: frame.timestampMs * 1000,
          duration: 20_000,
          data: frame.payload,
        });
        this.webCodecsDecoder.decode(chunk);
      } catch {
        // Ignore malformed frame
      }
      return;
    }

    if (this.wasmDecoder) {
      try {
        const decoded = this.wasmDecoder.decode(frame.payload);
        if (decoded) {
          this.workletNode.port.postMessage(
            { type: 'pcm', left: decoded.left, right: decoded.right },
            [decoded.left.buffer, decoded.right.buffer],
          );
        }
      } catch {
        // Ignore malformed frame
      }
    }
  }

  private connectWs(): void {
    if (!this.active || this.disposed || typeof window === 'undefined') return;
    this.clearReconnectTimer();

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = appendViewerTokenToUrl(`${protocol}://${window.location.host}/ws/audio`);

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || !this.active) {
        ws.close();
        return;
      }
      this.reconnectAttempt = 0;
      this.state.connected = true;
      this.emitState();
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws || !this.active) return;
      if (event.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(event.data);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.state.connected) {
        this.state.connected = false;
        this.emitState();
      }
      if (this.active && !this.disposed) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      try {
        ws.close();
      } catch {
        // Ignore
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.active || this.disposed || this.reconnectTimer !== undefined) return;
    this.reconnectAttempt += 1;
    const delayMs = Math.min(4000, 600 + (this.reconnectAttempt - 1) * 500);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectWs();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
