import { useCallback, useEffect, useRef, useState } from 'react';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import {
  getPreferredLiveVoice,
  normalizeClientLiveVoiceId,
  patchLiveSubtitleStyle,
  setPreferredLiveVoice,
  useLiveSubtitleStyle,
  usePreferredLiveVoice,
  type Hi0ClientVoiceId,
  type LiveSubtitleStyle,
} from './live-subtitle-style';
import { playLiveVoiceChime } from './live-voice-chime';
import {
  abortUnfinishedSpatialDeliverable,
  dismissSpatialDeliverable,
  getSpatialDeliverable,
  setLiveCanvasActivity,
  subscribeSpatialAppEvents,
  subscribeSpatialDeliverable,
  subscribeSpatialDeliverableCancel,
  updateSpatialDeliverableSources,
  upsertSpatialDeliverableFromLiveOutput,
} from './spatial-deliverable-store';
import {
  BARGE_IN_FADE_OUT_SEC,
  BARGE_IN_SUSTAINED_SPEECH_MS,
  countSpeechUnits,
  DUCKED_PLAYBACK_GAIN,
  ECHO_FLOOR_MIN_MIC_RMS,
  ECHO_FLOOR_SPEAKER_RATIO,
  formatRollingLiveCaption,
  hasSubstantiveBargeInTranscriptAdvance,
  INITIAL_JITTER_CUSHION_SEC,
  isEffectiveUserSpeechAboveEcho,
  LIVE_CAPTION_COMPLETED_TTL_MS,
  LiveDuplexAudioScheduler,
  MAX_SCHEDULED_AHEAD_SEC,
  PLAYBACK_PUMP_INTERVAL_MS,
  resolveVisibleDualTrackCaptions,
} from './live-duplex-timeline';

export {
  BARGE_IN_FADE_OUT_SEC,
  BARGE_IN_SUSTAINED_SPEECH_MS,
  countSpeechUnits,
  DUCKED_PLAYBACK_GAIN,
  ECHO_FLOOR_MIN_MIC_RMS,
  ECHO_FLOOR_SPEAKER_RATIO,
  formatRollingLiveCaption,
  hasSubstantiveBargeInTranscriptAdvance,
  INITIAL_JITTER_CUSHION_SEC,
  isEffectiveUserSpeechAboveEcho,
  LIVE_CAPTION_COMPLETED_TTL_MS,
  LiveDuplexAudioScheduler,
  MAX_SCHEDULED_AHEAD_SEC,
  PLAYBACK_PUMP_INTERVAL_MS,
  resolveVisibleDualTrackCaptions,
};

export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = 'gemini-live-duplex-1' | 'gemini-live-1';

export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-1';
export const LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model.v2';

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

export interface LiveVoiceRecentToolCall {
  callId: string;
  name: string;
  status: 'completed' | 'error';
  updatedAt: number;
}

export interface LiveVoiceVisualOutput {
  outputId: string;
  kind?: 'hi0-ui' | 'html';
  title?: string;
  text: string;
  html?: string;
  previewUrl?: string;
  status?: string;
  final: boolean;
  savedOutputPath?: string;
  updatedAt: number;
}

export interface LiveVoiceStageSource {
  label: string;
  url: string;
  domain: string;
}

export interface LiveVoiceTurnTranscript {
  userText: string;
  assistantText: string;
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
  userCaption: LiveVoiceCaption | null;
  assistantCaption: LiveVoiceCaption | null;
  turnTranscript: LiveVoiceTurnTranscript | null;
  liveOutput: LiveVoiceVisualOutput | null;
  liveSources: readonly LiveVoiceStageSource[];
  subtitleStyle: LiveSubtitleStyle;
  clearLiveOutput: () => void;
  recentToolCall: LiveVoiceRecentToolCall | null;
  error: string | null;
  errorCode: string | null;
  activeModel: string | null;
  preferredVoice: Hi0ClientVoiceId;
  setPreferredVoice: (voice: Hi0ClientVoiceId) => void;
  preferredModel: PreferredLiveVoiceModel;
  setPreferredModel: (model: PreferredLiveVoiceModel) => void;
  togglePreferredModel: () => void;
  start: (overrideModel?: PreferredLiveVoiceModel) => Promise<void>;
  stop: () => void;
  toggle: () => void;
  prewarmMic: () => void;
  cancelPrewarmMic: () => void;
}

const TARGET_INPUT_SAMPLE_RATE_HZ = 16_000;
const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;
/**
 * Full-spectrum multimodal microphone constraints:
 * - `echoCancellation: true` prevents Hi0's own speaker playback from self-triggering barge-in.
 * - `noiseSuppression: false` preserves non-speech acoustic signals
 *   (music, humming, instruments, tapping rhythms, mechanical/device sounds, ambient room cues, sighs/laughter)
 *   that WebRTC voice-only RNNoise filters would otherwise strip out.
 * - `autoGainControl: true` maintains healthy capture gain across Mac built-in & Bluetooth mics on CoreAudio VoiceProcessingIO.
 */
export const LIVE_MIC_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: true,
} as const;
/** 12s @ 16 kHz mono Int16LE (384,000 bytes) pre-open ring buffer so speech captured before `ws.onopen` is never dropped. */
export const MAX_PREOPEN_MIC_BUFFER_BYTES = 12 * TARGET_INPUT_SAMPLE_RATE_HZ * 2;

export class PreOpenMicAudioBuffer {
  private readonly chunks: ArrayBuffer[] = [];
  private totalBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes = MAX_PREOPEN_MIC_BUFFER_BYTES) {
    this.maxBytes = Math.max(640, maxBytes);
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  push(pcmBuffer: ArrayBuffer): void {
    const alignedLen = pcmBuffer.byteLength & ~1;
    if (alignedLen <= 0) return;
    const copy = pcmBuffer.slice(0, alignedLen);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const evicted = this.chunks.shift();
      if (evicted) {
        this.totalBytes -= evicted.byteLength;
      }
    }
  }

  drainTo(sendFn: (chunk: ArrayBuffer) => boolean): number {
    let sentBytes = 0;
    while (this.chunks.length > 0) {
      const next = this.chunks[0]!;
      if (!sendFn(next)) {
        break;
      }
      this.chunks.shift();
      this.totalBytes -= next.byteLength;
      sentBytes += next.byteLength;
    }
    return sentBytes;
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalBytes = 0;
  }
}

export function buildManagedLiveWebSocketUrl(
  origin: string,
  options?: {
    sessionId?: string | null;
    voice?: string;
    model?: string | null;
    binary?: boolean;
  },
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
  if (options?.binary !== false) {
    params.set('binary', '1');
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

const LIVE_TRANSCRIPT_CONTROL_TAG_RE =
  /<\/?(?:hidden|noise|silence|inaudible|music|laughter|cough|applause|breathing|sigh|ctrl\d+)>/gi;

/**
 * Strips Gemini Live internal control markers (`<hidden>`, `<noise>`, `<ctrl46>`, etc.)
 * and collapses spurious ASR spaces between adjacent CJK characters (including 3+ consecutive
 * single-character tokens like `"今 天 科 技 圈"` -> `"今天科技圈"`) while preserving spacing around Latin words.
 */
export function normalizeLiveSpeechTranscript(raw: string): string {
  return raw
    .replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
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

export function useLiveDuplexVoice(
  options: UseLiveDuplexVoiceOptions,
): UseLiveDuplexVoiceResult {
  const { sessionId, configured, onOpenAgentSettings } = options;

  const [status, setStatus] = useState<LiveVoiceStatus>('idle');
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [caption, setCaption] = useState<LiveVoiceCaption | null>(null);
  const [userCaption, setUserCaption] = useState<LiveVoiceCaption | null>(null);
  const [assistantCaption, setAssistantCaption] = useState<LiveVoiceCaption | null>(null);
  const [turnTranscript, setTurnTranscript] = useState<LiveVoiceTurnTranscript | null>(null);
  const [liveOutput, setLiveOutput] = useState<LiveVoiceVisualOutput | null>(null);
  const [liveSources, setLiveSources] = useState<readonly LiveVoiceStageSource[]>([]);
  const [recentToolCall, setRecentToolCall] = useState<LiveVoiceRecentToolCall | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [preferredModel, setPreferredModelState] = useState<PreferredLiveVoiceModel>(() =>
    readPersistedLiveVoiceModel(),
  );
  const preferredVoice = usePreferredLiveVoice();
  const subtitleStyle = useLiveSubtitleStyle();

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const closingAudioCtxRef = useRef<{
    ctx: AudioContext;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const closingAudioCtxPromiseRef = useRef<Promise<void> | null>(null);
  const audioDiagRef = useRef<{
    enqueuedChunks: number;
    bargeInCount: number;
    firstAudioOutCtxTime: number | null;
    tickTimer: ReturnType<typeof setTimeout> | null;
  }>({
    enqueuedChunks: 0,
    bargeInCount: 0,
    firstAudioOutCtxTime: null,
    tickTimer: null,
  });
  const workletLoadedCtxRef = useRef<AudioContext | null>(null);
  const prewarmedMicRef = useRef<{
    promise: Promise<MediaStream>;
    stream: MediaStream | null;
    cancelled: boolean;
    expiryTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const preOpenMicBufferRef = useRef<PreOpenMicAudioBuffer>(new PreOpenMicAudioBuffer());
  const preAudioCtxOutputQueueRef = useRef<
    Array<{ rawPcm: string | ArrayBuffer; sampleRateHz: number }>
  >([]);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const legacyProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const muteMonitorGainRef = useRef<GainNode | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const analyserBufRef = useRef<Float32Array | null>(null);
  const pumpTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const userCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistantCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toolCallFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outputSampleRateRef = useRef<number>(DEFAULT_OUTPUT_SAMPLE_RATE_HZ);
  const lastInterruptSentAtRef = useRef<number>(0);

  const micRmsRef = useRef<number>(0);
  const smoothedLevelRef = useRef<number>(0);
  const lastReportedLevelRef = useRef<number>(0);
  const meterRafRef = useRef<number>(0);
  const startEpochRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const assistantTurnFinalRef = useRef<boolean>(false);
  const serverConfirmedVoiceRef = useRef<Hi0ClientVoiceId>(getPreferredLiveVoice());

  const clearCaptionFadeTimers = useCallback(() => {
    if (userCaptionFadeTimerRef.current) {
      clearTimeout(userCaptionFadeTimerRef.current);
      userCaptionFadeTimerRef.current = null;
    }
    if (assistantCaptionFadeTimerRef.current) {
      clearTimeout(assistantCaptionFadeTimerRef.current);
      assistantCaptionFadeTimerRef.current = null;
    }
    if (toolCallFadeTimerRef.current) {
      clearTimeout(toolCallFadeTimerRef.current);
      toolCallFadeTimerRef.current = null;
    }
  }, []);

  const scheduleAssistantFadeTimer = useCallback((targetUpdatedAt: number, isFinal: boolean) => {
    if (assistantCaptionFadeTimerRef.current) {
      clearTimeout(assistantCaptionFadeTimerRef.current);
      assistantCaptionFadeTimerRef.current = null;
    }
    const ttl = isFinal ? LIVE_CAPTION_COMPLETED_TTL_MS : LIVE_CAPTION_COMPLETED_TTL_MS * 2;
    assistantCaptionFadeTimerRef.current = setTimeout(() => {
      assistantCaptionFadeTimerRef.current = null;
      if (!mountedRef.current) return;
      // Never auto-fade spoken subtitles while queued WebAudio PCM is still actively playing
      if (schedulerRef.current?.isOutputActive()) {
        scheduleAssistantFadeTimer(targetUpdatedAt, isFinal);
        return;
      }
      setAssistantCaption((prev) => (prev && prev.updatedAt === targetUpdatedAt ? null : prev));
      setCaption((prev) =>
        prev &&
        (prev.speaker === 'assistant' || prev.speaker === 'milestone') &&
        prev.updatedAt === targetUpdatedAt
          ? null
          : prev,
      );
    }, ttl);
  }, []);

  const finalizeAssistantCaption = useCallback(() => {
    const now = Date.now();
    setAssistantCaption((prev) => {
      if (!prev || prev.final) return prev;
      scheduleAssistantFadeTimer(now, true);
      return { ...prev, final: true, updatedAt: now };
    });
    setCaption((prev) => {
      if (!prev || prev.speaker !== 'assistant' || prev.final) return prev;
      return { ...prev, final: true, updatedAt: now };
    });
  }, [scheduleAssistantFadeTimer]);

  const updateUserCaption = useCallback((text: string, isFinal: boolean) => {
    if (userCaptionFadeTimerRef.current) {
      clearTimeout(userCaptionFadeTimerRef.current);
      userCaptionFadeTimerRef.current = null;
    }
    const now = Date.now();
    const entry: LiveVoiceCaption = {
      speaker: 'user',
      text,
      final: isFinal,
      updatedAt: now,
    };
    setUserCaption(entry);
    setCaption(entry);

    const ttl = isFinal ? LIVE_CAPTION_COMPLETED_TTL_MS : LIVE_CAPTION_COMPLETED_TTL_MS * 2;
    userCaptionFadeTimerRef.current = setTimeout(() => {
      userCaptionFadeTimerRef.current = null;
      if (!mountedRef.current) return;
      setUserCaption((prev) => (prev && prev.updatedAt === now ? null : prev));
      setCaption((prev) =>
        prev && prev.speaker === 'user' && prev.updatedAt === now ? null : prev,
      );
    }, ttl);
  }, []);

  const updateAssistantCaption = useCallback(
    (speaker: 'assistant' | 'milestone', text: string, isFinal: boolean) => {
      const now = Date.now();
      const entry: LiveVoiceCaption = {
        speaker,
        text,
        final: isFinal,
        updatedAt: now,
      };
      setAssistantCaption(entry);
      setCaption(entry);
      scheduleAssistantFadeTimer(now, isFinal);
    },
    [scheduleAssistantFadeTimer],
  );

  const schedulerRef = useRef<LiveDuplexAudioScheduler | null>(null);
  if (!schedulerRef.current) {
    schedulerRef.current = new LiveDuplexAudioScheduler({
      getContext: () => audioCtxRef.current,
      getOutputGain: () => playbackGainRef.current,
      onPlaybackActiveChange: (isActive) => {
        if (!mountedRef.current) return;
        if (isActive) {
          setStatus((prev) =>
            prev === 'listening' || prev === 'connecting' ? 'speaking' : prev,
          );
        } else if (wsRef.current) {
          setStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
          setAssistantCaption((prev) => {
            if (prev && prev.final) {
              scheduleAssistantFadeTimer(prev.updatedAt, true);
            }
            return prev;
          });
        }
      },
      onBargeIn: (reason) => {
        if (!mountedRef.current) return;
        audioDiagRef.current.bargeInCount += 1;
        setStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
        finalizeAssistantCaption();
        const diagSock = wsRef.current;
        if (diagSock && diagSock.readyState === WebSocket.OPEN) {
          const ctx = audioCtxRef.current;
          try {
            diagSock.send(
              JSON.stringify({
                type: 'client.audio_diag',
                stage: 'barge_in',
                ctxState: ctx?.state ?? 'none',
                sampleRate: ctx?.sampleRate ?? 0,
                currentTime: ctx?.currentTime ?? -1,
                enqueuedChunks: audioDiagRef.current.enqueuedChunks,
                scheduledSources: schedulerRef.current?.scheduledSourceCount ?? 0,
                playbackGain: playbackGainRef.current?.gain.value ?? -1,
                speakerRms: 0,
                micRms: micRmsRef.current,
                ambientFloor: schedulerRef.current?.ambientNoiseFloorRms ?? 0,
                bargeInCount: audioDiagRef.current.bargeInCount,
                detail: `reason=${reason}`,
              }),
            );
          } catch {
            // Ignore send race
          }
        }
        if (reason === 'sustained_speech' || reason === 'asr_transcript') {
          const sock = wsRef.current;
          const now = Date.now();
          if (
            sock &&
            sock.readyState === WebSocket.OPEN &&
            now - lastInterruptSentAtRef.current >= 120
          ) {
            lastInterruptSentAtRef.current = now;
            try {
              sock.send(JSON.stringify({ type: 'audio.interrupt' }));
            } catch {
              // Ignore send race on closing socket
            }
          }
        }
      },
    });
  }

  const sampleCurrentSpeakerRms = useCallback((): number => {
    const analyser = analyserRef.current;
    const scheduler = schedulerRef.current;
    if (!analyser || !scheduler || scheduler.scheduledSourceCount === 0) {
      return 0;
    }
    let buf = analyserBufRef.current;
    if (!buf || buf.length !== analyser.fftSize) {
      buf = new Float32Array(analyser.fftSize);
      analyserBufRef.current = buf;
    }
    analyser.getFloatTimeDomainData(buf as Float32Array<ArrayBuffer>);
    return computeRmsEnergy(buf);
  }, []);

  const sendClientAudioDiag = useCallback(
    (stage: string, detail?: string) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const ctx = audioCtxRef.current;
      try {
        sock.send(
          JSON.stringify({
            type: 'client.audio_diag',
            stage,
            ctxState: ctx?.state ?? 'none',
            sampleRate: ctx?.sampleRate ?? 0,
            currentTime: ctx?.currentTime ?? -1,
            enqueuedChunks: audioDiagRef.current.enqueuedChunks,
            scheduledSources: schedulerRef.current?.scheduledSourceCount ?? 0,
            playbackGain: playbackGainRef.current?.gain.value ?? -1,
            speakerRms: sampleCurrentSpeakerRms(),
            micRms: micRmsRef.current,
            ambientFloor: schedulerRef.current?.ambientNoiseFloorRms ?? 0,
            bargeInCount: audioDiagRef.current.bargeInCount,
            ...(detail ? { detail } : {}),
          }),
        );
      } catch {
        // Ignore send race
      }
    },
    [sampleCurrentSpeakerRms],
  );

  const cancelPrewarmMic = useCallback(() => {
    const entry = prewarmedMicRef.current;
    if (!entry) return;
    prewarmedMicRef.current = null;
    entry.cancelled = true;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    if (entry.stream) {
      for (const track of entry.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      entry.stream = null;
    }
  }, []);

  const closeAudioContextTracked = useCallback((ctx: AudioContext) => {
    if (ctx.state === 'closed') return;
    const p = ctx
      .close()
      .catch(() => undefined)
      .finally(() => {
        if (closingAudioCtxPromiseRef.current === p) {
          closingAudioCtxPromiseRef.current = null;
        }
      });
    closingAudioCtxPromiseRef.current = p;
  }, []);

  const prewarmMic = useCallback(() => {
    if (
      !configured ||
      status === 'connecting' ||
      status === 'listening' ||
      status === 'speaking' ||
      prewarmedMicRef.current ||
      closingAudioCtxRef.current ||
      closingAudioCtxPromiseRef.current ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }
    const entry: {
      promise: Promise<MediaStream>;
      stream: MediaStream | null;
      cancelled: boolean;
      expiryTimer: ReturnType<typeof setTimeout> | null;
    } = {
      promise: Promise.resolve(null as unknown as MediaStream),
      stream: null,
      cancelled: false,
      expiryTimer: null,
    };
    entry.promise = navigator.mediaDevices
      .getUserMedia({ audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS } })
      .then((stream) => {
        if (entry.cancelled || !mountedRef.current) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore
            }
          }
          throw new Error('Prewarmed microphone cancelled');
        }
        entry.stream = stream;
        return stream;
      });
    // Prevent unhandled rejections if cancelled before start() claims it
    void entry.promise.catch(() => undefined);
    // Strict privacy safeguard: auto-release unclaimed stream after 1.8s so mic dot never lingers
    entry.expiryTimer = setTimeout(() => {
      if (prewarmedMicRef.current === entry) {
        cancelPrewarmMic();
      }
    }, 1_800);
    prewarmedMicRef.current = entry;
  }, [cancelPrewarmMic, configured, status]);

  const releaseAllResources = useCallback(
    (opts?: { closeAudioContext?: boolean; playStopChime?: boolean }) => {
      startEpochRef.current += 1;
      cancelPrewarmMic();
      if (closingAudioCtxRef.current) {
        clearTimeout(closingAudioCtxRef.current.timer);
        const staleClosing = closingAudioCtxRef.current.ctx;
        closingAudioCtxRef.current = null;
        closeAudioContextTracked(staleClosing);
      }
      if (meterRafRef.current) {
        cancelAnimationFrame(meterRafRef.current);
        meterRafRef.current = 0;
      }
      if (pumpTimerRef.current) {
        clearInterval(pumpTimerRef.current);
        pumpTimerRef.current = null;
      }
      if (audioDiagRef.current.tickTimer) {
        clearTimeout(audioDiagRef.current.tickTimer);
        audioDiagRef.current.tickTimer = null;
      }
      audioDiagRef.current.enqueuedChunks = 0;
      audioDiagRef.current.bargeInCount = 0;
      audioDiagRef.current.firstAudioOutCtxTime = null;
      clearCaptionFadeTimers();
      preOpenMicBufferRef.current.clear();
      preAudioCtxOutputQueueRef.current.length = 0;

      schedulerRef.current?.reset();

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
      analyserBufRef.current = null;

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
        if (workletLoadedCtxRef.current === ctx) {
          workletLoadedCtxRef.current = null;
        }
        try {
          ctx.onstatechange = null;
        } catch {
          // Ignore
        }
        // Always close the AudioContext when stopping so macOS WKWebView CoreAudio cleanly exits
        // VoiceProcessingIO and never mutes ctx.destination on the next getUserMedia() session.
        if (opts?.playStopChime && !opts.closeAudioContext && ctx.state === 'running') {
          playLiveVoiceChime('stop', { audioCtx: ctx });
          const timer = setTimeout(() => {
            if (closingAudioCtxRef.current?.ctx === ctx) {
              closingAudioCtxRef.current = null;
            }
            closeAudioContextTracked(ctx);
          }, 240);
          closingAudioCtxRef.current = { ctx, timer };
        } else {
          closeAudioContextTracked(ctx);
        }
      }

      outputSampleRateRef.current = DEFAULT_OUTPUT_SAMPLE_RATE_HZ;
      lastInterruptSentAtRef.current = 0;
      micRmsRef.current = 0;
      smoothedLevelRef.current = 0;
      lastReportedLevelRef.current = 0;
    },
    [cancelPrewarmMic, clearCaptionFadeTimers, closeAudioContextTracked],
  );

  const clearLiveOutput = useCallback(() => {
    setLiveOutput(null);
    dismissSpatialDeliverable();
  }, []);

  const stop = useCallback(() => {
    releaseAllResources({ playStopChime: true });
    abortUnfinishedSpatialDeliverable();
    setLiveCanvasActivity({ phase: 'idle' });
    if (!mountedRef.current) return;
    setStatus('idle');
    setVoiceLevel(0);
    setCaption(null);
    setUserCaption(null);
    setAssistantCaption(null);
    setRecentToolCall(null);
    setActiveModel(null);
  }, [releaseAllResources]);

  const enqueueOutputAudioChunk = useCallback(
    (rawPcm: string | ArrayBuffer, sampleRateHz: number) => {
      const ctx = audioCtxRef.current;
      if (!ctx || !playbackGainRef.current) {
        if (preAudioCtxOutputQueueRef.current.length < 256) {
          preAudioCtxOutputQueueRef.current.push({
            rawPcm: rawPcm instanceof ArrayBuffer ? rawPcm.slice(0) : rawPcm,
            sampleRateHz,
          });
        }
        return;
      }
      if (ctx.state !== 'running' && ctx.state !== 'closed') {
        void ctx.resume().catch(() => undefined);
      }
      const samples = decodePcm16ToFloat32(rawPcm);
      if (samples.length === 0) return;
      audioDiagRef.current.enqueuedChunks += 1;
      schedulerRef.current?.enqueuePcm(samples, sampleRateHz);
      if (audioDiagRef.current.enqueuedChunks === 1) {
        const t0 = ctx.currentTime;
        audioDiagRef.current.firstAudioOutCtxTime = t0;
        sendClientAudioDiag('first_audio_out', `samples=${samples.length} inRate=${sampleRateHz}`);
        if (audioDiagRef.current.tickTimer) {
          clearTimeout(audioDiagRef.current.tickTimer);
        }
        audioDiagRef.current.tickTimer = setTimeout(() => {
          audioDiagRef.current.tickTimer = null;
          const liveCtx = audioCtxRef.current;
          if (!liveCtx || liveCtx !== ctx || !mountedRef.current) return;
          const dt = liveCtx.currentTime - t0;
          const stalled = liveCtx.state !== 'running' || dt <= 0.002;
          if (stalled && liveCtx.state !== 'closed') {
            void liveCtx.resume().catch(() => undefined);
          }
          sendClientAudioDiag('tick_after_audio', `dt=${dt.toFixed(3)} stalled=${stalled}`);
        }, 700);
      }
    },
    [sendClientAudioDiag],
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
      // Claim any pointerdown-prewarmed MediaStream BEFORE releaseAllResources so it isn't stopped!
      const claimedPrewarm = prewarmedMicRef.current;
      if (claimedPrewarm) {
        prewarmedMicRef.current = null;
        if (claimedPrewarm.expiryTimer) {
          clearTimeout(claimedPrewarm.expiryTimer);
          claimedPrewarm.expiryTimer = null;
        }
      }
      releaseAllResources();
      const myEpoch = startEpochRef.current;
      setError(null);
      setErrorCode(null);
      setCaption(null);
      setUserCaption(null);
      setAssistantCaption(null);
      setLiveSources([]);
      assistantTurnFinalRef.current = false;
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

      // Open Hub Live WebSocket immediately at t=0 in parallel with microphone hardware acquisition
      // so TLS + Gemini Live handshake overlaps mic wake with zero cold-start penalty!
      const initialVoice = getPreferredLiveVoice();
      serverConfirmedVoiceRef.current = initialVoice;
      const wsUrl = buildManagedLiveWebSocketUrl(window.location.origin, {
        sessionId,
        voice: initialVoice,
        model: targetModel,
        binary: true,
      });
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      const trySendSocketChunk = (chunk: ArrayBuffer): boolean => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return false;
        if (sock.bufferedAmount > MAX_WS_BUFFERED_BYTES) return false;
        try {
          sock.send(chunk);
          return true;
        } catch {
          return false;
        }
      };

      const flushPreOpenMicBuffer = () => {
        preOpenMicBufferRef.current.drainTo(trySendSocketChunk);
      };

      const sendActiveDeliverableContext = () => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return;
        const cur = getSpatialDeliverable();
        try {
          if (cur && (cur.previewUrl || cur.html || cur.document)) {
            sock.send(
              JSON.stringify({
                type: 'app.context',
                active: true,
                outputId: cur.outputId,
                kind: cur.kind,
                title: cur.title || cur.document?.title || 'Interactive App',
              }),
            );
          } else {
            sock.send(JSON.stringify({ type: 'app.context', active: false }));
          }
        } catch {
          // Ignore send race
        }
      };

      ws.onopen = () => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        flushPreOpenMicBuffer();
        sendActiveDeliverableContext();
        if (audioCtxRef.current) {
          sendClientAudioDiag('init_on_ws_open', `prewarm=${Boolean(claimedPrewarm)}`);
        }
      };

      const sendMicPcmBuffer = (pcmBuffer: ArrayBuffer) => {
        const sock = wsRef.current;
        if (!sock) return;
        if (sock.readyState === WebSocket.CONNECTING || preOpenMicBufferRef.current.chunkCount > 0) {
          preOpenMicBufferRef.current.push(pcmBuffer);
          if (sock.readyState === WebSocket.OPEN) {
            flushPreOpenMicBuffer();
          }
          return;
        }
        if (sock.readyState !== WebSocket.OPEN) return;
        if (!trySendSocketChunk(pcmBuffer)) {
          preOpenMicBufferRef.current.push(pcmBuffer);
        }
      };

      const handleCapturedMicFrame = (
        pcmBuffer: ArrayBuffer,
        rms: number,
        frameDurationMs: number,
      ) => {
        micRmsRef.current = Math.max(micRmsRef.current, rms);
        const speakerRms = sampleCurrentSpeakerRms();
        schedulerRef.current?.observeAudioFrame({
          micRms: rms,
          speakerRms,
          dtMs: frameDurationMs,
        });
        sendMicPcmBuffer(pcmBuffer);
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;

        if (ev.data instanceof ArrayBuffer) {
          enqueueOutputAudioChunk(ev.data, outputSampleRateRef.current);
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
            if (
              typeof msg.outputSampleRateHz === 'number' &&
              Number.isFinite(msg.outputSampleRateHz) &&
              msg.outputSampleRateHz >= 8_000
            ) {
              outputSampleRateRef.current = msg.outputSampleRateHz;
            }
            setStatus((prev) =>
              schedulerRef.current?.isOutputActive()
                ? 'speaking'
                : prev === 'error'
                  ? prev
                  : 'listening',
            );
            if (typeof msg.model === 'string') {
              setActiveModel(msg.model);
            }
            if (typeof msg.voice === 'string' && msg.voice.trim()) {
              const normVoice = normalizeClientLiveVoiceId(msg.voice.trim());
              if (normVoice) {
                serverConfirmedVoiceRef.current = normVoice;
              }
              setPreferredLiveVoice(msg.voice.trim());
            }
            return;
          }
          case 'audio.output': {
            if (typeof msg.data === 'string' && msg.data) {
              const rate =
                typeof msg.sampleRateHz === 'number'
                  ? msg.sampleRateHz
                  : outputSampleRateRef.current;
              enqueueOutputAudioChunk(msg.data, rate);
            }
            return;
          }
          case 'audio.barge_in': {
            schedulerRef.current?.handleServerBargeIn();
            assistantTurnFinalRef.current = true;
            finalizeAssistantCaption();
            setStatus('listening');
            return;
          }
          case 'transcript.input': {
            const rawInput = typeof msg.text === 'string' ? msg.text : '';
            const isFinal = Boolean(msg.final);
            schedulerRef.current?.observeInputTranscript(rawInput, isFinal);
            const cleanFull = normalizeLiveSpeechTranscript(rawInput);
            if (cleanFull) {
              const clearCompletedPrevAssistant = assistantTurnFinalRef.current;
              if (clearCompletedPrevAssistant) {
                assistantTurnFinalRef.current = false;
              }
              const now = Date.now();
              setTurnTranscript((prev) => ({
                userText: cleanFull,
                assistantText: clearCompletedPrevAssistant ? '' : (prev?.assistantText ?? ''),
                updatedAt: now,
              }));
            }
            const text = formatRollingLiveCaption(rawInput);
            if (text) {
              updateUserCaption(text, isFinal);
            }
            return;
          }
          case 'transcript.output': {
            const fullServerText = typeof msg.text === 'string' ? msg.text.trim() : '';
            const rawText =
              fullServerText
                ? fullServerText
                : typeof msg.delta === 'string'
                  ? msg.delta
                  : '';
            const isFinal = Boolean(msg.final);
            const startFreshAssistantTurn = assistantTurnFinalRef.current;
            if (rawText) {
              const cleanFull = normalizeLiveSpeechTranscript(rawText);
              if (cleanFull) {
                const now = Date.now();
                setTurnTranscript((prev) => ({
                  userText: prev?.userText ?? '',
                  assistantText:
                    fullServerText || startFreshAssistantTurn
                      ? cleanFull
                      : `${prev?.assistantText ?? ''}${cleanFull}`,
                  updatedAt: now,
                }));
              }
            }
            assistantTurnFinalRef.current = isFinal;
            const text = formatRollingLiveCaption(rawText);
            if (text) {
              updateAssistantCaption('assistant', text, isFinal);
            } else if (isFinal) {
              finalizeAssistantCaption();
            }
            return;
          }
          case 'live.subtitles.style': {
            if (msg.style && typeof msg.style === 'object' && !Array.isArray(msg.style)) {
              patchLiveSubtitleStyle(msg.style as Record<string, unknown>);
            } else if (msg.patch && typeof msg.patch === 'object' && !Array.isArray(msg.patch)) {
              patchLiveSubtitleStyle(msg.patch as Record<string, unknown>);
            }
            return;
          }
          case 'live.voice.changed': {
            if (typeof msg.voice === 'string' && msg.voice.trim()) {
              const normVoice = normalizeClientLiveVoiceId(msg.voice.trim());
              if (normVoice) {
                serverConfirmedVoiceRef.current = normVoice;
              }
              setPreferredLiveVoice(msg.voice.trim());
            }
            return;
          }
          case 'live.output': {
            const outputId =
              typeof msg.outputId === 'string' && msg.outputId.trim()
                ? msg.outputId.trim()
                : `out_${Date.now()}`;
            const kind: 'hi0-ui' | 'html' | undefined =
              msg.kind === 'html' || msg.kind === 'hi0-ui' ? msg.kind : undefined;
            const fullText = typeof msg.text === 'string' ? msg.text : '';
            const deltaText = typeof msg.delta === 'string' ? msg.delta : '';
            const htmlDoc =
              typeof msg.html === 'string' && msg.html.trim() ? msg.html : undefined;
            const previewUrl =
              typeof msg.previewUrl === 'string' && msg.previewUrl.trim()
                ? msg.previewUrl.trim()
                : undefined;
            const outputStatus =
              typeof msg.status === 'string' && msg.status.trim()
                ? msg.status.trim()
                : undefined;
            const title =
              typeof msg.title === 'string' && msg.title.trim() ? msg.title.trim() : undefined;
            const savedOutputPath =
              typeof msg.savedOutputPath === 'string' && msg.savedOutputPath.trim()
                ? msg.savedOutputPath.trim()
                : undefined;
            const isFinal = Boolean(msg.final);
            const now = Date.now();
            upsertSpatialDeliverableFromLiveOutput({
              outputId,
              ...(kind ? { kind } : {}),
              ...(title ? { title } : {}),
              ...(fullText ? { text: fullText } : {}),
              ...(deltaText ? { delta: deltaText } : {}),
              ...(htmlDoc ? { html: htmlDoc } : {}),
              ...(previewUrl ? { previewUrl } : {}),
              ...(outputStatus ? { status: outputStatus } : {}),
              final: isFinal,
              sessionId,
              ...(savedOutputPath ? { savedOutputPath } : {}),
              updatedAt: now,
            });
            setLiveOutput((prev) => {
              const nextText =
                fullText ||
                (prev && prev.outputId === outputId ? `${prev.text}${deltaText}` : deltaText);
              const nextHtml =
                htmlDoc ?? (prev && prev.outputId === outputId ? prev.html : undefined);
              const nextPreviewUrl =
                previewUrl ?? (prev && prev.outputId === outputId ? prev.previewUrl : undefined);
              if (!nextText.trim() && !nextHtml && !nextPreviewUrl && outputStatus !== 'synthesizing')
                return prev;
              const nextKind =
                kind ?? (prev && prev.outputId === outputId ? prev.kind : undefined);
              return {
                outputId,
                ...(nextKind ? { kind: nextKind } : {}),
                ...(title
                  ? { title }
                  : prev?.outputId === outputId && prev.title
                    ? { title: prev.title }
                    : {}),
                text: nextText,
                ...(nextHtml ? { html: nextHtml } : {}),
                ...(nextPreviewUrl ? { previewUrl: nextPreviewUrl } : {}),
                ...(outputStatus ? { status: outputStatus } : {}),
                final: isFinal,
                ...(savedOutputPath
                  ? { savedOutputPath }
                  : prev?.outputId === outputId && prev.savedOutputPath
                    ? { savedOutputPath: prev.savedOutputPath }
                    : {}),
                updatedAt: now,
              };
            });
            return;
          }
          case 'live.activity': {
            const rawPhase = typeof msg.phase === 'string' ? msg.phase : 'idle';
            const phase: 'idle' | 'browsing' | 'synthesizing' =
              rawPhase === 'browsing' || rawPhase === 'synthesizing' ? rawPhase : 'idle';
            const activeUrls = Array.isArray(msg.activeUrls)
              ? msg.activeUrls.filter(
                  (u): u is string => typeof u === 'string' && u.trim().length > 0,
                )
              : [];
            const activeTabIds = Array.isArray(msg.activeTabIds)
              ? msg.activeTabIds.filter(
                  (id): id is string => typeof id === 'string' && id.trim().length > 0,
                )
              : [];
            setLiveCanvasActivity({
              phase,
              activeUrls,
              activeTabIds,
              updatedAt: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now(),
            });
            return;
          }
          case 'live.sources': {
            if (!Array.isArray(msg.sources)) return;
            const nextSources: LiveVoiceStageSource[] = [];
            const seen = new Set<string>();
            for (const item of msg.sources) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const url = typeof rec.url === 'string' ? rec.url.trim() : '';
              const domain = typeof rec.domain === 'string' ? rec.domain.trim() : '';
              const label = typeof rec.label === 'string' ? rec.label.trim() : domain;
              if (!url || !domain || seen.has(url)) continue;
              seen.add(url);
              nextSources.push({ label: label || domain, url, domain });
            }
            setLiveSources(nextSources);
            updateSpatialDeliverableSources(nextSources);
            return;
          }
          case 'live.milestone': {
            const summary = formatRollingLiveCaption(
              typeof msg.summary === 'string' ? msg.summary : '',
            );
            if (summary) {
              updateAssistantCaption('milestone', summary, true);
            }
            return;
          }
          case 'tool.call': {
            const name = typeof msg.name === 'string' ? msg.name.trim() : '';
            if (!name) return;
            const callId =
              typeof msg.callId === 'string' && msg.callId.trim()
                ? msg.callId.trim()
                : `ltc_${Date.now()}`;
            const toolStatus: 'completed' | 'error' =
              msg.status === 'error' ? 'error' : 'completed';
            const now = Date.now();
            setRecentToolCall({
              callId,
              name,
              status: toolStatus,
              updatedAt: now,
            });
            if (toolCallFadeTimerRef.current) {
              clearTimeout(toolCallFadeTimerRef.current);
            }
            toolCallFadeTimerRef.current = setTimeout(
              () => {
                toolCallFadeTimerRef.current = null;
                if (!mountedRef.current) return;
                setRecentToolCall((prev) => (prev && prev.updatedAt === now ? null : prev));
              },
              toolStatus === 'error' ? 1_600 : 1_200,
            );
            return;
          }
          case 'live.error': {
            const code = typeof msg.code === 'string' ? msg.code : 'live_error';
            const errText =
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'Live Duplex Voice encountered an error.';
            releaseAllResources();
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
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
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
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
        abortUnfinishedSpatialDeliverable();
        setLiveCanvasActivity({ phase: 'idle' });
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

      // Wait for any previous AudioContext.close() (e.g. rapid stop->start or live voice hot-switch)
      // to settle BEFORE calling getUserMedia(), so macOS WKWebView CoreAudio VoiceProcessingIO
      // cleanly binds speaker output on the fresh AudioContext created right after getUserMedia().
      if (!claimedPrewarm && closingAudioCtxPromiseRef.current) {
        await Promise.race([
          closingAudioCtxPromiseRef.current,
          new Promise<void>((resolve) => setTimeout(resolve, 180)),
        ]);
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      }

      // Acquire microphone stream FIRST before constructing/resuming AudioContext so macOS CoreAudio
      // activates VoiceProcessingIO duplex mode without interrupting or muting ctx.destination!
      // Reuses pointerdown-prewarmed stream when available to shave 150-250ms off hardware wake.
      let stream: MediaStream;
      try {
        if (claimedPrewarm && !claimedPrewarm.cancelled) {
          stream = claimedPrewarm.stream ?? (await claimedPrewarm.promise);
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS },
          });
        }
      } catch (err) {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        releaseAllResources();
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
        // Always create a fresh AudioContext STRICTLY AFTER getUserMedia() so macOS WKWebView
        // CoreAudio VoiceProcessingIO duplex mode never mutes ctx.destination speaker playback.
        // Kick off resume() without blocking mic capture wiring so opening syllables enter frame 0!
        ctx = new AudioCtxCtor();
        if (ctx.state !== 'running') {
          void ctx.resume().catch(() => undefined);
        }
      } catch (err) {
        releaseAllResources({ closeAudioContext: true });
        if (!mountedRef.current) return;
        setStatus('error');
        setErrorCode('audiocontext_failed');
        setError(err instanceof Error ? err.message : 'Failed to initialize AudioContext.');
        return;
      }

      if (startEpochRef.current !== myEpoch || !mountedRef.current) {
        if (ctx.state !== 'closed') {
          void ctx.close().catch(() => undefined);
        }
        releaseAllResources({ closeAudioContext: true });
        return;
      }
      audioCtxRef.current = ctx;

      // Auto-recover from any macOS WebKit `'interrupted'` / `'suspended'` CoreAudio route change
      ctx.onstatechange = () => {
        if (
          startEpochRef.current === myEpoch &&
          mountedRef.current &&
          audioCtxRef.current === ctx
        ) {
          sendClientAudioDiag('ctx_state');
          if (ctx.state !== 'running' && ctx.state !== 'closed') {
            void ctx.resume().catch(() => undefined);
          }
        }
      };

      const playbackGain = ctx.createGain();
      playbackGain.gain.value = 1.0;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      playbackGain.connect(analyser);
      analyser.connect(ctx.destination);
      playbackGainRef.current = playbackGain;
      analyserRef.current = analyser;
      analyserBufRef.current = new Float32Array(analyser.fftSize);

      if (preAudioCtxOutputQueueRef.current.length > 0) {
        const queuedOut = preAudioCtxOutputQueueRef.current.splice(
          0,
          preAudioCtxOutputQueueRef.current.length,
        );
        for (const item of queuedOut) {
          enqueueOutputAudioChunk(item.rawPcm, item.sampleRateHz);
        }
      }

      // 20ms user-space paced jitter pump (keeps WebAudio scheduled horizon <= 240ms)
      pumpTimerRef.current = setInterval(() => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        if (
          ctx.state !== 'running' &&
          ctx.state !== 'closed' &&
          schedulerRef.current?.isOutputActive()
        ) {
          void ctx.resume().catch(() => undefined);
        }
        schedulerRef.current?.pump();
      }, PLAYBACK_PUMP_INTERVAL_MS);

      const micSource = ctx.createMediaStreamSource(stream);
      micSourceRef.current = micSource;

      // Silent sink keeps AudioWorklet / ScriptProcessor graph scheduled across Safari/WKWebView & Chromium
      const muteMonitor = ctx.createGain();
      muteMonitor.gain.value = 0;
      muteMonitor.connect(ctx.destination);
      muteMonitorGainRef.current = muteMonitor;

      // Attach microphone capture IMMEDIATELY (0ms async delay):
      // Attach a low-latency 512-sample (~11ms) ScriptProcessorNode tap immediately so syllable #1
      // enters PreOpenMicAudioBuffer on frame 0 while AudioWorklet compiles in the background.
      let workletActive = false;
      const attachWorkletNode = () => {
        const workletNode = new AudioWorkletNode(ctx, 'hi0-live-mic-capture');
        workletNode.port.onmessage = (
          ev: MessageEvent<{ pcmBuffer?: ArrayBuffer; rms?: number }>,
        ) => {
          if (!workletActive) {
            workletActive = true;
            if (legacyProcessorRef.current) {
              try {
                legacyProcessorRef.current.onaudioprocess = null;
                legacyProcessorRef.current.disconnect();
              } catch {
                // Ignore
              }
              legacyProcessorRef.current = null;
            }
          }
          const rms = typeof ev.data?.rms === 'number' ? ev.data.rms : 0;
          if (ev.data?.pcmBuffer) {
            handleCapturedMicFrame(ev.data.pcmBuffer, rms, 20);
          } else if (rms > 0) {
            micRmsRef.current = Math.max(micRmsRef.current, rms);
          }
        };
        micSource.connect(workletNode);
        workletNode.connect(muteMonitor);
        workletNodeRef.current = workletNode;
      };

      const attachFallbackProcessor = () => {
        if (legacyProcessorRef.current || workletActive || typeof ctx.createScriptProcessor !== 'function') {
          return;
        }
        try {
          const processor = ctx.createScriptProcessor(512, 1, 1);
          processor.onaudioprocess = (ev: AudioProcessingEvent) => {
            if (workletActive) return;
            const channel = ev.inputBuffer.getChannelData(0);
            const rms = computeRmsEnergy(channel);
            const frameDurationMs = Math.max(
              10,
              Math.round((channel.length / Math.max(8_000, ev.inputBuffer.sampleRate)) * 1_000),
            );
            const pcm16 = downsampleFloat32ToInt16Pcm(
              channel,
              ev.inputBuffer.sampleRate,
              TARGET_INPUT_SAMPLE_RATE_HZ,
            );
            if (pcm16.byteLength > 0) {
              handleCapturedMicFrame(pcm16.buffer as ArrayBuffer, rms, frameDurationMs);
            }
          };
          micSource.connect(processor);
          processor.connect(muteMonitor);
          legacyProcessorRef.current = processor;
        } catch {
          // Ignore if ScriptProcessorNode is unavailable
        }
      };

      if (workletLoadedCtxRef.current === ctx && typeof AudioWorkletNode !== 'undefined') {
        try {
          workletActive = true;
          attachWorkletNode();
        } catch {
          workletActive = false;
          attachFallbackProcessor();
        }
      } else {
        attachFallbackProcessor();
        if (
          ctx.audioWorklet &&
          typeof Blob !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
        ) {
          const blob = new Blob([LIVE_MIC_WORKLET_SOURCE], { type: 'application/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          void (async () => {
            try {
              await ctx.audioWorklet.addModule(blobUrl);
              workletLoadedCtxRef.current = ctx;
              if (
                startEpochRef.current !== myEpoch ||
                !mountedRef.current ||
                audioCtxRef.current !== ctx
              ) {
                return;
              }
              attachWorkletNode();
            } catch {
              // Keep ScriptProcessorNode running seamlessly
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          })();
        }
      }

      // Play the warm felt-glass wake chime strictly AFTER the full duplex AudioContext graph
      // (playbackGain + analyser + micSource + muteMonitor + capture tap) is wired so macOS WebKit
      // CoreAudio VoiceProcessingIO never reconfigures the render graph mid-oscillator.
      const chimePlayed = playLiveVoiceChime('start', { audioCtx: ctx });
      sendClientAudioDiag(
        'init',
        `chime=${chimePlayed} prewarm=${Boolean(claimedPrewarm)}`,
      );

      // Microphone + lossless pre-roll buffer are now open and recording every spoken syllable!
      setStatus((prev) =>
        schedulerRef.current?.isOutputActive()
          ? 'speaking'
          : prev === 'error' || prev === 'idle'
            ? prev
            : 'listening',
      );

      // Real-time smoothed vocal RMS meter combining ambient-subtracted mic & actual speaker playback waveform
      const tickMeter = () => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        const speakerRms = sampleCurrentSpeakerRms();
        const ambientFloor = schedulerRef.current?.ambientNoiseFloorRms ?? 0;
        const netMicRms = Math.max(0, micRmsRef.current - ambientFloor * 1.25);
        const combinedRms = Math.max(netMicRms, speakerRms);
        micRmsRef.current *= 0.84;

        const smoothed = mapAndSmoothVocalLevel(smoothedLevelRef.current, combinedRms);
        smoothedLevelRef.current = smoothed;
        const quantized = Math.round(smoothed * 100) / 100;
        if (
          Math.abs(quantized - lastReportedLevelRef.current) >= 0.015 ||
          (quantized === 0 && lastReportedLevelRef.current !== 0)
        ) {
          lastReportedLevelRef.current = quantized;
          setVoiceLevel(quantized);
        }
        meterRafRef.current = window.requestAnimationFrame(tickMeter);
      };
      meterRafRef.current = window.requestAnimationFrame(tickMeter);
    },
    [
      configured,
      enqueueOutputAudioChunk,
      finalizeAssistantCaption,
      onOpenAgentSettings,
      preferredModel,
      releaseAllResources,
      sampleCurrentSpeakerRms,
      sendClientAudioDiag,
      sessionId,
      status,
      updateAssistantCaption,
      updateUserCaption,
    ],
  );

  // Keep active Live Voice socket synced with open Spatial Canvas interactive apps & live app events
  useEffect(() => {
    const syncContext = () => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const cur = getSpatialDeliverable();
      try {
        if (cur && (cur.previewUrl || cur.html || cur.document)) {
          sock.send(
            JSON.stringify({
              type: 'app.context',
              active: true,
              outputId: cur.outputId,
              kind: cur.kind,
              title: cur.title || cur.document?.title || 'Interactive App',
            }),
          );
        } else {
          sock.send(JSON.stringify({ type: 'app.context', active: false }));
        }
      } catch {
        // Ignore send race
      }
    };
    const unsubDeliverable = subscribeSpatialDeliverable(syncContext);
    const unsubAppEvents = subscribeSpatialAppEvents((ev) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      try {
        sock.send(
          JSON.stringify({
            type: 'app.event',
            outputId: ev.outputId,
            title: ev.title,
            summary: ev.summary,
            ...(ev.important ? { important: true } : {}),
          }),
        );
      } catch {
        // Ignore send race
      }
    });
    const unsubCancel = subscribeSpatialDeliverableCancel((outputId) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      try {
        sock.send(JSON.stringify({ type: 'ui.cancel', outputId }));
      } catch {
        // Ignore send race
      }
    });
    return () => {
      unsubDeliverable();
      unsubAppEvents();
      unsubCancel();
    };
  }, []);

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

  // Keep active Live Voice persona hot-synced whenever changed from Settings UI mid-call
  useEffect(() => {
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    if (preferredVoice === serverConfirmedVoiceRef.current) return;
    serverConfirmedVoiceRef.current = preferredVoice;
    try {
      sock.send(
        JSON.stringify({
          type: 'voice.switch',
          voice: preferredVoice,
          announce: true,
        }),
      );
    } catch {
      // Ignore send race
    }
  }, [preferredVoice]);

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
      releaseAllResources({ closeAudioContext: true });
    };
  }, [releaseAllResources]);

  const active =
    status === 'connecting' || status === 'listening' || status === 'speaking';

  return {
    status,
    active,
    voiceLevel,
    caption,
    userCaption,
    assistantCaption,
    turnTranscript,
    liveOutput,
    liveSources,
    subtitleStyle,
    clearLiveOutput,
    recentToolCall,
    error,
    errorCode,
    activeModel,
    preferredVoice,
    setPreferredVoice: setPreferredLiveVoice,
    preferredModel,
    setPreferredModel,
    togglePreferredModel,
    start,
    stop,
    toggle,
    prewarmMic,
    cancelPrewarmMic,
  };
}
