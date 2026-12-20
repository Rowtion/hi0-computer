import { useCallback, useEffect, useRef, useState } from 'react';
import { appendViewerTokenToUrl } from '../lib/hub-auth';

export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = 'gemini-live-duplex-1' | 'gemini-live-1';

export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-duplex-1';
export const LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model';

export function readPersistedLiveVoiceModel(): PreferredLiveVoiceModel {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(LIVE_VOICE_MODEL_STORAGE_KEY)?.trim();
      if (stored === 'gemini-live-1' || stored === 'gemini-live-duplex-1') {
        return stored;
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_LIVE_VOICE_MODEL;
}

export function writePersistedLiveVoiceModel(model: PreferredLiveVoiceModel): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_MODEL_STORAGE_KEY, model);
    }
  } catch {
    // Ignore storage access errors
  }
}

export interface LiveVoiceCaption {
  speaker: 'user' | 'assistant' | 'milestone';
  text: string;
  final: boolean;
  updatedAt: number;
}

export interface UseLiveDuplexVoiceOptions {
  sessionId: string | null;
  configured: boolean;
  onOpenAgentSettings?: () => void;
}

export interface UseLiveDuplexVoiceResult {
  status: LiveVoiceStatus;
  active: boolean;
  voiceLevel: number;
  caption: LiveVoiceCaption | null;
  error: string | null;
  errorCode: string | null;
  activeModel: string | null;
  preferredModel: PreferredLiveVoiceModel;
  setPreferredModel: (model: PreferredLiveVoiceModel) => void;
  togglePreferredModel: () => void;
  start: (overrideModel?: PreferredLiveVoiceModel) => Promise<void>;
  stop: () => void;
  toggle: () => void;
}

const TARGET_INPUT_SAMPLE_RATE_HZ = 16_000;
const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;

export function buildManagedLiveWebSocketUrl(
  origin: string,
  options?: { sessionId?: string | null; voice?: string; model?: string | null },
): string {
  let wsOrigin = 'ws://127.0.0.1:17700';
  try {
    const parsed = new URL(origin);
    const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    wsOrigin = `${proto}//${parsed.host}`;
  } catch {
    // Keep loopback fallback in non-browser unit tests
  }
  const params = new URLSearchParams();
  if (options?.sessionId?.trim()) {
    params.set('sessionId', options.sessionId.trim());
  }
  if (options?.voice?.trim()) {
    params.set('voice', options.voice.trim());
  }
  if (options?.model?.trim()) {
    params.set('model', options.model.trim());
  }
  const qs = params.toString();
  const raw = `${wsOrigin}/api/managed/live${qs ? `?${qs}` : ''}`;
  return appendViewerTokenToUrl(raw);
}

/**
 * Anti-aliased box-averaging downsampler from arbitrary hardware WebAudio sample rate
 * (e.g. 48000 Hz or 44100 Hz) to 16000 Hz mono signed 16-bit little-endian PCM.
 */
export function downsampleFloat32ToInt16Pcm(
  input: Float32Array,
  inputSampleRateHz: number,
  targetSampleRateHz = TARGET_INPUT_SAMPLE_RATE_HZ,
): Int16Array {
  if (input.length === 0) {
    return new Int16Array(0);
  }
  if (inputSampleRateHz <= 0 || targetSampleRateHz <= 0 || inputSampleRateHz === targetSampleRateHz) {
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

  // Upsample fallback via linear interpolation if hardware rate < 16kHz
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

/**
 * Decodes incoming 24 kHz signed 16-bit little-endian PCM (base64 string or binary bytes)
 * into normalized WebAudio Float32 samples in [-1, 1].
 */
export function decodePcm16ToFloat32(raw: string | ArrayBuffer | Uint8Array): Float32Array {
  let bytes: Uint8Array;
  if (typeof raw === 'string') {
    const clean = raw.replace(/\s+/g, '');
    if (!clean) return new Float32Array(0);
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else {
      const buf = Buffer.from(clean, 'base64');
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else {
    bytes = raw;
  }

  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount <= 0) {
    return new Float32Array(0);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const floatSamples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const int16 = view.getInt16(i * 2, true);
    floatSamples[i] = int16 / 32768;
  }
  return floatSamples;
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

export function mapAndSmoothVocalLevel(prevLevel: number, rawRms: number): number {
  const gated = rawRms < 0.0045 ? 0 : rawRms;
  const perceptual = gated <= 0 ? 0 : Math.min(1, Math.pow(gated * 4.4, 0.72));
  const coeff = perceptual > prevLevel ? 0.44 : 0.16;
  const next = prevLevel + (perceptual - prevLevel) * coeff;
  return next < 0.008 ? 0 : Math.min(1, next);
}

const LIVE_MIC_WORKLET_SOURCE = `
class Hi0LiveMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._frameSamples = 320; // 20ms @ 16kHz = 640 bytes Int16LE
    this._outQueue = new Int16Array(this._frameSamples);
    this._outIndex = 0;
    this._inAccum = 0;
    this._inCount = 0;
    this._phase = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }
    const channel = input[0];
    const ratio = sampleRate / this._targetRate;
    let sumSq = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const s = channel[i];
      sumSq += s * s;
      this._inAccum += s;
      this._inCount += 1;
      this._phase += 1;
      if (this._phase >= ratio) {
        this._phase -= ratio;
        const avg = this._inCount > 0 ? this._inAccum / this._inCount : s;
        this._inAccum = 0;
        this._inCount = 0;
        const clamped = Math.max(-1, Math.min(1, avg));
        this._outQueue[this._outIndex] = clamped < 0
          ? Math.round(clamped * 32768)
          : Math.round(clamped * 32767);
        this._outIndex += 1;
        if (this._outIndex >= this._frameSamples) {
          const chunk = this._outQueue.slice(0);
          const rms = Math.sqrt(sumSq / Math.max(1, i + 1));
          this.port.postMessage({ pcmBuffer: chunk.buffer, rms }, [chunk.buffer]);
          this._outIndex = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('hi0-live-mic-capture', Hi0LiveMicCaptureProcessor);
`;

function collapseSingleLine(raw: string, maxChars = 140): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `…${clean.slice(clean.length - (maxChars - 1))}`;
}

export function useLiveDuplexVoice(
  options: UseLiveDuplexVoiceOptions,
): UseLiveDuplexVoiceResult {
  const { sessionId, configured, onOpenAgentSettings } = options;

  const [status, setStatus] = useState<LiveVoiceStatus>('idle');
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [caption, setCaption] = useState<LiveVoiceCaption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [preferredModel, setPreferredModelState] = useState<PreferredLiveVoiceModel>(() =>
    readPersistedLiveVoiceModel(),
  );

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const legacyProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const muteMonitorGainRef = useRef<GainNode | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const scheduledSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPlayTimeRef = useRef<number>(0);
  const micRmsRef = useRef<number>(0);
  const smoothedLevelRef = useRef<number>(0);
  const lastReportedLevelRef = useRef<number>(0);
  const meterRafRef = useRef<number>(0);
  const startEpochRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  const flushPlaybackQueue = useCallback(() => {
    for (const src of scheduledSourcesRef.current) {
      try {
        src.onended = null;
        src.stop(0);
      } catch {
        // Ignore already-stopped AudioBufferSourceNode
      }
      try {
        src.disconnect();
      } catch {
        // Ignore disconnect race
      }
    }
    scheduledSourcesRef.current.clear();
    nextPlayTimeRef.current = 0;
  }, []);

  const releaseAllResources = useCallback(() => {
    startEpochRef.current += 1;
    if (meterRafRef.current) {
      cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = 0;
    }

    flushPlaybackQueue();

    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // Ignore
      }
      workletNodeRef.current = null;
    }

    if (legacyProcessorRef.current) {
      try {
        legacyProcessorRef.current.onaudioprocess = null;
        legacyProcessorRef.current.disconnect();
      } catch {
        // Ignore
      }
      legacyProcessorRef.current = null;
    }

    if (muteMonitorGainRef.current) {
      try {
        muteMonitorGainRef.current.disconnect();
      } catch {
        // Ignore
      }
      muteMonitorGainRef.current = null;
    }

    if (micSourceRef.current) {
      try {
        micSourceRef.current.disconnect();
      } catch {
        // Ignore
      }
      micSourceRef.current = null;
    }

    if (playbackGainRef.current) {
      try {
        playbackGainRef.current.disconnect();
      } catch {
        // Ignore
      }
      playbackGainRef.current = null;
    }

    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // Ignore
      }
      analyserRef.current = null;
    }

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      mediaStreamRef.current = null;
    }

    if (wsRef.current) {
      const sock = wsRef.current;
      wsRef.current = null;
      try {
        sock.onopen = null;
        sock.onmessage = null;
        sock.onerror = null;
        sock.onclose = null;
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close(1000, 'Client stopped Live Voice');
        }
      } catch {
        // Ignore
      }
    }

    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      void ctx.close().catch(() => undefined);
    }

    micRmsRef.current = 0;
    smoothedLevelRef.current = 0;
    lastReportedLevelRef.current = 0;
  }, [flushPlaybackQueue]);

  const stop = useCallback(() => {
    releaseAllResources();
    if (!mountedRef.current) return;
    setStatus('idle');
    setVoiceLevel(0);
    setActiveModel(null);
  }, [releaseAllResources]);

  const scheduleOutputAudioChunk = useCallback(
    (rawPcm: string | ArrayBuffer, sampleRateHz: number) => {
      const ctx = audioCtxRef.current;
      const outGain = playbackGainRef.current;
      if (!ctx || !outGain || ctx.state === 'closed') return;

      const samples = decodePcm16ToFloat32(rawPcm);
      if (samples.length === 0) return;

      const safeRate =
        Number.isFinite(sampleRateHz) && sampleRateHz >= 8_000 && sampleRateHz <= 96_000
          ? sampleRateHz
          : DEFAULT_OUTPUT_SAMPLE_RATE_HZ;

      const audioBuffer = ctx.createBuffer(1, samples.length, safeRate);
      audioBuffer.getChannelData(0).set(samples);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(outGain);

      const now = ctx.currentTime;
      const startAt = Math.max(now + 0.014, nextPlayTimeRef.current);
      nextPlayTimeRef.current = startAt + audioBuffer.duration;

      scheduledSourcesRef.current.add(source);
      if (mountedRef.current) {
        setStatus((prev) => (prev === 'listening' || prev === 'connecting' ? 'speaking' : prev));
      }

      source.onended = () => {
        scheduledSourcesRef.current.delete(source);
        try {
          source.disconnect();
        } catch {
          // Ignore
        }
        if (scheduledSourcesRef.current.size === 0 && mountedRef.current && wsRef.current) {
          setStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
        }
      };

      source.start(startAt);
    },
    [],
  );

  const start = useCallback(
    async (overrideModel?: PreferredLiveVoiceModel) => {
      if (
        !overrideModel &&
        (status === 'connecting' || status === 'listening' || status === 'speaking')
      ) {
        return;
      }

      const targetModel = overrideModel ?? preferredModel;
      releaseAllResources();
    const myEpoch = startEpochRef.current;
    setError(null);
    setErrorCode(null);
    setCaption(null);
    setStatus('connecting');

    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setStatus('error');
      setErrorCode('mic_unavailable');
      setError('Microphone capture is not available in this environment.');
      return;
    }

    const AudioCtxCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxCtor) {
      setStatus('error');
      setErrorCode('webaudio_unavailable');
      setError('WebAudio is not supported in this browser.');
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      setStatus('error');
      setErrorCode('mic_permission_denied');
      setError(err instanceof Error ? err.message : 'Microphone permission was denied.');
      return;
    }

    if (startEpochRef.current !== myEpoch || !mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    mediaStreamRef.current = stream;

    let ctx: AudioContext;
    try {
      ctx = new AudioCtxCtor();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
    } catch (err) {
      releaseAllResources();
      if (!mountedRef.current) return;
      setStatus('error');
      setErrorCode('audiocontext_failed');
      setError(err instanceof Error ? err.message : 'Failed to initialize AudioContext.');
      return;
    }

    if (startEpochRef.current !== myEpoch || !mountedRef.current) {
      void ctx.close().catch(() => undefined);
      releaseAllResources();
      return;
    }
    audioCtxRef.current = ctx;

    const playbackGain = ctx.createGain();
    playbackGain.gain.value = 1.0;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.5;
    playbackGain.connect(analyser);
    analyser.connect(ctx.destination);
    playbackGainRef.current = playbackGain;
    analyserRef.current = analyser;

    const wsUrl = buildManagedLiveWebSocketUrl(window.location.origin, {
      sessionId,
      model: targetModel,
    });
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const sendMicPcmBuffer = (pcmBuffer: ArrayBuffer) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      if (sock.bufferedAmount > MAX_WS_BUFFERED_BYTES) return;
      try {
        sock.send(pcmBuffer);
      } catch {
        // Handled by ws.onclose
      }
    };

    const micSource = ctx.createMediaStreamSource(stream);
    micSourceRef.current = micSource;

    // Silent sink keeps AudioWorklet / ScriptProcessor graph scheduled across Safari/WKWebView & Chromium
    const muteMonitor = ctx.createGain();
    muteMonitor.gain.value = 0;
    muteMonitor.connect(ctx.destination);
    muteMonitorGainRef.current = muteMonitor;

    let workletAttached = false;
    if (ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([LIVE_MIC_WORKLET_SOURCE], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(blobUrl);
        if (startEpochRef.current !== myEpoch || !mountedRef.current) {
          releaseAllResources();
          return;
        }
        const workletNode = new AudioWorkletNode(ctx, 'hi0-live-mic-capture');
        workletNode.port.onmessage = (ev: MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>) => {
          if (typeof ev.data?.rms === 'number') {
            micRmsRef.current = Math.max(micRmsRef.current, ev.data.rms);
          }
          if (ev.data?.pcmBuffer) {
            sendMicPcmBuffer(ev.data.pcmBuffer);
          }
        };
        micSource.connect(workletNode);
        workletNode.connect(muteMonitor);
        workletNodeRef.current = workletNode;
        workletAttached = true;
      } catch {
        workletAttached = false;
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    }

    if (!workletAttached) {
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        const channel = ev.inputBuffer.getChannelData(0);
        const rms = computeRmsEnergy(channel);
        micRmsRef.current = Math.max(micRmsRef.current, rms);
        const pcm16 = downsampleFloat32ToInt16Pcm(
          channel,
          ev.inputBuffer.sampleRate,
          TARGET_INPUT_SAMPLE_RATE_HZ,
        );
        if (pcm16.byteLength > 0) {
          sendMicPcmBuffer(pcm16.buffer as ArrayBuffer);
        }
      };
      micSource.connect(processor);
      processor.connect(muteMonitor);
      legacyProcessorRef.current = processor;
    }

    // Real-time smoothed vocal RMS meter combining live mic & actual speaker playback waveform
    const timeDomainBuf = new Float32Array(analyser.fftSize);
    const tickMeter = () => {
      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      let speakerRms = 0;
      if (analyserRef.current && scheduledSourcesRef.current.size > 0) {
        analyserRef.current.getFloatTimeDomainData(timeDomainBuf);
        speakerRms = computeRmsEnergy(timeDomainBuf);
      }
      const combinedRms = Math.max(micRmsRef.current, speakerRms);
      micRmsRef.current *= 0.84;

      const smoothed = mapAndSmoothVocalLevel(smoothedLevelRef.current, combinedRms);
      smoothedLevelRef.current = smoothed;
      const quantized = Math.round(smoothed * 100) / 100;
      if (Math.abs(quantized - lastReportedLevelRef.current) >= 0.015 || (quantized === 0 && lastReportedLevelRef.current !== 0)) {
        lastReportedLevelRef.current = quantized;
        setVoiceLevel(quantized);
      }
      meterRafRef.current = window.requestAnimationFrame(tickMeter);
    };
    meterRafRef.current = window.requestAnimationFrame(tickMeter);

    ws.onmessage = (ev: MessageEvent) => {
      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;

      if (ev.data instanceof ArrayBuffer) {
        scheduleOutputAudioChunk(ev.data, DEFAULT_OUTPUT_SAMPLE_RATE_HZ);
        return;
      }

      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = typeof msg.type === 'string' ? msg.type : '';
      switch (msgType) {
        case 'live.ready': {
          setStatus('listening');
          if (typeof msg.model === 'string') {
            setActiveModel(msg.model);
          }
          return;
        }
        case 'audio.output': {
          if (typeof msg.data === 'string' && msg.data) {
            const rate =
              typeof msg.sampleRateHz === 'number'
                ? msg.sampleRateHz
                : DEFAULT_OUTPUT_SAMPLE_RATE_HZ;
            scheduleOutputAudioChunk(msg.data, rate);
          }
          return;
        }
        case 'audio.barge_in': {
          flushPlaybackQueue();
          setStatus('listening');
          return;
        }
        case 'transcript.input': {
          const text = collapseSingleLine(typeof msg.text === 'string' ? msg.text : '');
          if (text) {
            setCaption({
              speaker: 'user',
              text,
              final: Boolean(msg.final),
              updatedAt: Date.now(),
            });
          }
          return;
        }
        case 'transcript.output': {
          const rawText =
            typeof msg.text === 'string' && msg.text
              ? msg.text
              : typeof msg.delta === 'string'
                ? msg.delta
                : '';
          const text = collapseSingleLine(rawText);
          if (text) {
            setCaption({
              speaker: 'assistant',
              text,
              final: Boolean(msg.final),
              updatedAt: Date.now(),
            });
          }
          return;
        }
        case 'live.milestone': {
          const summary = collapseSingleLine(
            typeof msg.summary === 'string' ? msg.summary : '',
          );
          if (summary) {
            setCaption({
              speaker: 'milestone',
              text: summary,
              final: true,
              updatedAt: Date.now(),
            });
          }
          return;
        }
        case 'live.error': {
          const code = typeof msg.code === 'string' ? msg.code : 'live_error';
          const errText =
            typeof msg.error === 'string' && msg.error
              ? msg.error
              : 'Live Duplex Voice encountered an error.';
          releaseAllResources();
          setStatus('error');
          setVoiceLevel(0);
          setErrorCode(code);
          setError(errText);
          if (code === 'gemini_api_key_required' && !configured) {
            onOpenAgentSettings?.();
          }
          return;
        }
        case 'live.closed': {
          releaseAllResources();
          setStatus('idle');
          setVoiceLevel(0);
          return;
        }
      }
    };

    ws.onerror = () => {
      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      // Detailed close/error state handled in onclose if not already in error
    };

    ws.onclose = (ev: CloseEvent) => {
      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      releaseAllResources();
      setVoiceLevel(0);
      setStatus((prev) => {
        if (prev === 'error') return 'error';
        if (ev.code !== 1000 && ev.code !== 1005) {
          setError(ev.reason || `Live voice disconnected (${ev.code})`);
          return 'error';
        }
        return 'idle';
      });
    };
  }, [
    configured,
    flushPlaybackQueue,
    onOpenAgentSettings,
    preferredModel,
    releaseAllResources,
    scheduleOutputAudioChunk,
    sessionId,
    status,
  ]);

  const setPreferredModel = useCallback(
    (nextModel: PreferredLiveVoiceModel) => {
      setPreferredModelState(nextModel);
      writePersistedLiveVoiceModel(nextModel);
      if (status === 'connecting' || status === 'listening' || status === 'speaking') {
        void start(nextModel);
      }
    },
    [start, status],
  );

  const togglePreferredModel = useCallback(() => {
    const nextModel: PreferredLiveVoiceModel =
      preferredModel === 'gemini-live-1' ? 'gemini-live-duplex-1' : 'gemini-live-1';
    setPreferredModel(nextModel);
  }, [preferredModel, setPreferredModel]);

  const toggle = useCallback(() => {
    if (status === 'connecting' || status === 'listening' || status === 'speaking') {
      stop();
      return;
    }
    void start();
  }, [start, status, stop]);

  // Keep active Live Voice target session synchronized if user creates/switches sessions
  useEffect(() => {
    const sock = wsRef.current;
    if (!sessionId || !sock || sock.readyState !== WebSocket.OPEN) return;
    try {
      sock.send(JSON.stringify({ type: 'session.switch', sessionId }));
    } catch {
      // Ignore send race
    }
  }, [sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      releaseAllResources();
    };
  }, [releaseAllResources]);

  const active =
    status === 'connecting' || status === 'listening' || status === 'speaking';

  return {
    status,
    active,
    voiceLevel,
    caption,
    error,
    errorCode,
    activeModel,
    preferredModel,
    setPreferredModel,
    togglePreferredModel,
    start,
    stop,
    toggle,
  };
}
