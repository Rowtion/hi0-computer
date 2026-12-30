import type { VoiceListeningMode } from '@hi0/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { GeminiLiveWebRtcClient } from './gemini-live-webrtc-client';
import {
  LoopbackWebRtcPcmSink,
  WebRtcAudioPlaybackSink,
  WebRtcPreRollAudioBridge,
} from './live-audio-output';
import {
  formatRollingLiveCaption,
  LIVE_CAPTION_COMPLETED_TTL_MS,
  resolveVisibleDualTrackCaptions,
} from './live-duplex-timeline';
import {
  dispatchWebRtcDataChannelSend,
  isFatalLiveErrorCode,
  LiveTransportSupervisor,
} from './live-transport-supervisor';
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
  getSpatialDeliverables,
  setLiveCanvasActivity,
  subscribeSpatialAppEvents,
  subscribeSpatialDeliverable,
  subscribeSpatialDeliverableCancel,
  updateSpatialDeliverableSources,
  upsertSpatialDeliverableFromLiveOutput,
} from './spatial-deliverable-store';

export {
  formatRollingLiveCaption,
  LIVE_CAPTION_COMPLETED_TTL_MS,
  resolveVisibleDualTrackCaptions,
};

export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = 'gemini-live-duplex-1' | 'gemini-live-1';

export type LiveVoiceTransportMode = 'webrtc' | 'websocket';

export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-duplex-1';
export const LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model.v2';
const LIVE_VOICE_VOLUME_STORAGE_KEY = 'hi0.liveVoice.volume.v1';

const EXPLICIT_ZERO_ADDRESS_RE =
  /(?<!-)\b(?:(?:hi|hey|ok|okay)[\s,]+)?zero\b(?!-)|零号|(?:录完了|退出旁白|恢复正常对话|停止免打扰)/i;

function isAddressedToZeroTranscript(raw: string): boolean {
  const clean = normalizeLiveSpeechTranscript(raw);
  if (!clean) return false;
  return EXPLICIT_ZERO_ADDRESS_RE.test(clean);
}

export interface WebRtcNarrationGuardState {
  listeningMode: VoiceListeningMode;
  turnAuthorized: boolean;
  userTurnCompleted: boolean;
  pendingDrain: boolean;
}

export function createWebRtcNarrationGuardState(): WebRtcNarrationGuardState {
  return {
    listeningMode: 'normal',
    turnAuthorized: false,
    userTurnCompleted: false,
    pendingDrain: false,
  };
}

export function isWebRtcNarrationSinkMuted(state: WebRtcNarrationGuardState): boolean {
  return (
    state.listeningMode === 'standby' ||
    (state.listeningMode === 'narration_guard' && !state.turnAuthorized)
  );
}

export function stepWebRtcNarrationGuard(
  state: WebRtcNarrationGuardState,
  event:
    | { type: 'listening_mode'; mode: VoiceListeningMode; fromClient?: boolean }
    | { type: 'transcript_input'; text: string; final: boolean }
    | { type: 'tool_call' }
    | { type: 'text_input' }
    | { type: 'transcript_output_final'; playbackActive: boolean }
    | { type: 'playback_drained' }
    | { type: 'barge_in' }
    | { type: 'reset' },
): void {
  switch (event.type) {
    case 'reset': {
      state.listeningMode = 'normal';
      state.turnAuthorized = false;
      state.userTurnCompleted = false;
      state.pendingDrain = false;
      return;
    }
    case 'listening_mode': {
      state.listeningMode = event.mode;
      if (event.mode === 'normal') {
        state.turnAuthorized = true;
        state.pendingDrain = false;
      } else if (event.fromClient) {
        state.turnAuthorized = false;
        state.pendingDrain = false;
      }
      return;
    }
    case 'transcript_input': {
      if (state.userTurnCompleted) {
        state.userTurnCompleted = false;
        state.turnAuthorized = false;
        state.pendingDrain = false;
      }
      if (isAddressedToZeroTranscript(event.text)) {
        state.turnAuthorized = true;
      }
      if (event.final) {
        state.userTurnCompleted = true;
      }
      return;
    }
    case 'tool_call':
    case 'text_input': {
      state.turnAuthorized = true;
      state.pendingDrain = false;
      return;
    }
    case 'transcript_output_final': {
      if (event.playbackActive) {
        state.pendingDrain = true;
      } else {
        state.pendingDrain = false;
        state.turnAuthorized = false;
      }
      return;
    }
    case 'playback_drained': {
      if (state.pendingDrain) {
        state.pendingDrain = false;
        state.turnAuthorized = false;
      }
      return;
    }
    case 'barge_in': {
      state.pendingDrain = false;
      state.turnAuthorized = false;
      return;
    }
  }
}

export function applyWebRtcSinkNarrationMute(
  sink: WebRtcAudioPlaybackSink | null,
  muted: boolean,
  volume: number,
): void {
  if (!sink) return;
  const sinkWithOptionalMute = sink as WebRtcAudioPlaybackSink & {
    setMuted?: (nextMuted: boolean) => void;
  };
  if (typeof sinkWithOptionalMute.setMuted === 'function') {
    sinkWithOptionalMute.setMuted(muted);
  }
  if (sink.audioElement) {
    sink.audioElement.muted = muted;
  }
  sink.setVolume(muted ? 0 : volume);
}

const LIVE_VOICE_TRANSPORT_STORAGE_KEY = 'hi0.liveVoice.transport';

function resolvePreferredLiveTransport(): LiveVoiceTransportMode {
  if (typeof window !== 'undefined') {
    try {
      const param = new URLSearchParams(window.location.search).get('liveTransport')?.trim().toLowerCase();
      if (param === 'webrtc' && typeof RTCPeerConnection === 'function') return 'webrtc';
      if (param === 'ws' || param === 'websocket') return 'websocket';
    } catch {
      // Ignore malformed search
    }
    try {
      const stored = localStorage.getItem(LIVE_VOICE_TRANSPORT_STORAGE_KEY)?.trim().toLowerCase();
      if (stored === 'webrtc' && typeof RTCPeerConnection === 'function') return 'webrtc';
    } catch {
      // Ignore storage access errors
    }
  }
  // Default to Google's official Live Interactions WebSocket (`/v1beta/interactions/live`, lossless TCP/TLS)
  // paired with Chromium's localhost WebRTC AEC3 loopback (`LoopbackWebRtcPcmSink`):
  // - 0.00% packet loss & 0 NetEQ PLC distortion even behind cross-Pacific proxies/VPNs (vs ~5%+ UDP loss)
  // - ~1.8s connect (3.5x faster than trans-Pacific WebRTC)
  // - 0ms click-and-speak pre-connect PCM burst flush & 0ms AudioWorklet ring-buffer barge-in
  // - Full Chromium native C++ WebRTC AEC3 echo cancellation via zero-loss 127.0.0.1 loopback `<audio>`
  return 'websocket';
}

export function readPersistedLiveVoiceVolume(): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LIVE_VOICE_VOLUME_STORAGE_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          return Math.max(0, Math.min(1, parsed));
        }
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return 1.0;
}

export function writePersistedLiveVoiceVolume(volume: number): void {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1.0));
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_VOLUME_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage access errors
  }
}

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
  status: 'started' | 'completed' | 'error';
  detail?: string;
  startedAt: number;
  updatedAt: number;
}

export function reduceLiveVoiceToolCallEvent(
  prev: LiveVoiceRecentToolCall | null,
  msg: Record<string, unknown>,
  now: number,
): LiveVoiceRecentToolCall | null {
  const name = typeof msg.name === 'string' ? msg.name.trim() : '';
  if (!name) return prev;
  const callId =
    typeof msg.callId === 'string' && msg.callId.trim()
      ? msg.callId.trim()
      : `ltc_${now}`;
  const status: 'started' | 'completed' | 'error' =
    msg.status === 'started'
      ? 'started'
      : msg.status === 'error'
        ? 'error'
        : 'completed';
  const rawDetail = typeof msg.detail === 'string' ? msg.detail.trim().slice(0, 64) : '';
  const detail = rawDetail || (prev && prev.callId === callId ? prev.detail : undefined);
  const startedAt =
    status === 'started'
      ? now
      : prev && prev.callId === callId
        ? prev.startedAt
        : now;
  return {
    callId,
    name,
    status,
    ...(detail ? { detail } : {}),
    startedAt,
    updatedAt: now,
  };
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

interface LiveVoiceStartOptions {
  bootstrap?: boolean;
  locale?: 'zh-Hans' | 'en';
  silent?: boolean;
}

interface LiveVoiceBootstrapSignal {
  identitySavedAt: number | null;
  dawnAppliedAt: number | null;
  userInteractionCount: number;
  assistantTurnCompletedCount: number;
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
  liveActivityPhase?: 'idle' | 'browsing' | 'synthesizing';
  error: string | null;
  errorCode: string | null;
  activeModel: string | null;
  activeTransport: LiveVoiceTransportMode | null;
  listeningMode: VoiceListeningMode;
  setListeningMode: (mode: VoiceListeningMode, reason?: string) => void;
  preferredVoice: Hi0ClientVoiceId;
  setPreferredVoice: (voice: Hi0ClientVoiceId) => void;
  preferredModel: PreferredLiveVoiceModel;
  setPreferredModel: (model: PreferredLiveVoiceModel) => void;
  togglePreferredModel: () => void;
  start: (
    overrideModel?: PreferredLiveVoiceModel,
    startOpts?: LiveVoiceStartOptions,
  ) => Promise<void>;
  stop: () => void;
  toggle: () => void;
  prewarmMic: (opts?: { force?: boolean; ttlMs?: number }) => void;
  cancelPrewarmMic: () => void;
  prepareBootstrapAudio: (opts?: { silent?: boolean }) => void;
  cancelBootstrapAudioPrep: () => void;
  sendTextTurn: (text: string, opts?: { muteReplyAudio?: boolean }) => boolean;
  setOutputMuted: (muted: boolean) => void;
  sendBootstrapProgress: (ready: boolean) => boolean;
  sendBootstrapStageCue: (
    cue: 'ready' | 'quiet_pause' | 'mission_running',
    mission?: string,
  ) => boolean;
  launchBootstrapMission: (instruction: string, label?: string) => boolean;
  completeBootstrap: () => void;
  bootstrapSignal: LiveVoiceBootstrapSignal;
  silentMode: boolean;
}

const TARGET_INPUT_SAMPLE_RATE_HZ = 16_000;
const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;
const WEBRTC_REMOTE_SPEECH_RMS_THRESHOLD = 0.012;
const WEBRTC_REMOTE_SPEECH_HANGOVER_MS = 360;

/**
 * Standard browser WebRTC AEC3 microphone constraints matching Google Gemini Live API,
 * ChatGPT Voice, ElevenLabs, and LiveKit production clients:
 * - Both primary (Google native `RTCPeerConnection` -> `<audio>`) and automatic fallback
 *   (`AudioWorklet` -> local `pc1 <-> pc2` loopback -> `<audio>`) play AI audio exclusively
 *   through a WebRTC `<audio>` sink, feeding the exact digital reference waveform into
 *   Chromium/WebKit's C++ AEC3 engine for ~40 dB echo cancellation without brittle JS RMS gates.
 */
export const LIVE_MIC_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const;

/** 12s @ 16 kHz mono Int16LE (384,000 bytes) pre-open ring buffer for fallback WebSocket mode. */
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
    transport?: LiveVoiceTransportMode;
    transcriptDelta?: boolean;
    bootstrap?: boolean;
    locale?: 'zh-Hans' | 'en';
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
  if (options?.transport === 'webrtc') {
    params.set('transport', 'webrtc');
  }
  if (options?.transcriptDelta) {
    params.set('transcriptDelta', '1');
  }
  if (options?.bootstrap) {
    params.set('bootstrap', '1');
    if (options.locale) {
      params.set('locale', options.locale);
    }
  }
  const qs = params.toString();
  const raw = `${wsOrigin}/api/managed/live${qs ? `?${qs}` : ''}`;
  return appendViewerTokenToUrl(raw);
}

export interface AssistantTranscriptAccumulatorState {
  queryId: string;
  rawText: string;
  turnFinal: boolean;
}

export function accumulateAssistantTranscriptOutput(
  prev: AssistantTranscriptAccumulatorState,
  msg: { queryId?: unknown; text?: unknown; delta?: unknown; final?: unknown },
): {
  nextState: AssistantTranscriptAccumulatorState;
  turnAssistantText: string;
  captionText: string;
  isFinal: boolean;
} {
  const qid =
    typeof msg.queryId === 'string' && msg.queryId.trim() ? msg.queryId.trim() : 'default';
  const fullServerText = typeof msg.text === 'string' ? msg.text.trim() : '';
  const deltaText = typeof msg.delta === 'string' ? msg.delta : '';
  const isFinal = Boolean(msg.final);
  const startFresh = prev.turnFinal || (prev.queryId !== '' && prev.queryId !== qid);
  const nextRaw = fullServerText
    ? fullServerText
    : startFresh
      ? deltaText
      : `${prev.rawText}${deltaText}`;

  return {
    nextState: {
      queryId: qid,
      rawText: nextRaw,
      turnFinal: isFinal,
    },
    turnAssistantText: normalizeLiveSpeechTranscript(nextRaw),
    captionText: formatRollingLiveCaption(nextRaw, 900),
    isFinal,
  };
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
 * and collapses spurious ASR spaces between adjacent CJK characters while preserving Latin spacing.
 */
export function normalizeLiveSpeechTranscript(raw: string): string {
  return raw
    .replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

const LIVE_MIC_WORKLET_URL = '/worklets/live-mic-capture.js';
const MIC_DEVICE_CHANGE_DEBOUNCE_MS = 250;

export function isResumableAudioContextState(state: string | undefined): boolean {
  return state === 'suspended' || state === 'interrupted';
}

export function attachAudioContextResumeGuard(
  ctx: AudioContext,
  options: {
    isActive: () => boolean;
    onStateChange?: (state: string) => void;
  },
): () => void {
  if (options.isActive() && isResumableAudioContextState(ctx.state)) {
    void ctx.resume().catch(() => undefined);
  }
  const handleStateChange = () => {
    if (!options.isActive()) return;
    options.onStateChange?.(ctx.state);
    if (isResumableAudioContextState(ctx.state)) {
      void ctx.resume().catch(() => undefined);
    }
  };
  ctx.onstatechange = handleStateChange;
  return () => {
    if (ctx.onstatechange === handleStateChange) {
      try {
        ctx.onstatechange = null;
      } catch {
        // Ignore
      }
    }
  };
}

export interface GracefulHangupState {
  pending: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function syncGracefulHangupOnPlaybackTransition(
  state: GracefulHangupState,
  isActive: boolean,
  onHangup: () => void,
  delayMs = 420,
): void {
  if (isActive) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    return;
  }
  if (!state.pending) return;
  if (state.timer) {
    clearTimeout(state.timer);
  }
  state.timer = setTimeout(() => {
    state.timer = null;
    if (state.pending) {
      state.pending = false;
      onHangup();
    }
  }, delayMs);
}

export type MicDisconnectReason = 'track_ended' | 'devicechange';

export interface MicDisconnectRecoveryOptions {
  initialStream: MediaStream;
  mediaDevices?: Pick<
    MediaDevices,
    'getUserMedia' | 'addEventListener' | 'removeEventListener'
  > | null;
  isActive: () => boolean;
  onStreamReplaced: (
    nextStream: MediaStream,
    prevStream: MediaStream,
    reason: MicDisconnectReason,
  ) => Promise<void> | void;
  onRecoveryFailed: (error: unknown, reason: MicDisconnectReason) => void;
  deviceChangeDebounceMs?: number;
}

export function attachMicDisconnectRecovery(
  options: MicDisconnectRecoveryOptions,
): () => void {
  const mediaDevices = options.mediaDevices ?? null;
  const debounceMs = Math.max(0, options.deviceChangeDebounceMs ?? MIC_DEVICE_CHANGE_DEBOUNCE_MS);
  let currentStream = options.initialStream;
  let disposed = false;
  let recovering = false;
  let deviceChangeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDeviceChangeTimer = () => {
    if (deviceChangeTimer) {
      clearTimeout(deviceChangeTimer);
      deviceChangeTimer = null;
    }
  };

  const detachTrackEnded = (stream: MediaStream) => {
    for (const track of stream.getAudioTracks()) {
      try {
        track.onended = null;
      } catch {
        // Ignore
      }
    }
  };

  const stopStreamTracks = (stream: MediaStream) => {
    detachTrackEnded(stream);
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
  };

  const getPrimaryAudioDeviceId = (stream: MediaStream): string | null => {
    const track = stream.getAudioTracks()[0];
    if (!track || typeof track.getSettings !== 'function') return null;
    try {
      const id = track.getSettings()?.deviceId;
      return typeof id === 'string' && id.length > 0 ? id : null;
    } catch {
      return null;
    }
  };

  const isStreamLive = (stream: MediaStream): boolean => {
    const tracks = stream.getAudioTracks();
    return tracks.length > 0 && tracks.some((t) => t.readyState === 'live');
  };

  const attachTrackEnded = (stream: MediaStream) => {
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (disposed || !options.isActive()) return;
        void recover('track_ended');
      };
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    clearDeviceChangeTimer();
    detachTrackEnded(currentStream);
    if (mediaDevices && typeof mediaDevices.removeEventListener === 'function') {
      try {
        mediaDevices.removeEventListener('devicechange', onDeviceChange);
      } catch {
        // Ignore
      }
    }
  };

  const recover = async (reason: MicDisconnectReason) => {
    clearDeviceChangeTimer();
    if (disposed || !options.isActive() || recovering) return;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      cleanup();
      options.onRecoveryFailed(new Error('Microphone capture is unavailable.'), reason);
      return;
    }
    recovering = true;
    try {
      const nextStream = await mediaDevices.getUserMedia({
        audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS },
      });
      if (disposed || !options.isActive()) {
        stopStreamTracks(nextStream);
        return;
      }
      if (reason === 'devicechange' && isStreamLive(currentStream)) {
        const prevDeviceId = getPrimaryAudioDeviceId(currentStream);
        const nextDeviceId = getPrimaryAudioDeviceId(nextStream);
        if (prevDeviceId && nextDeviceId && prevDeviceId === nextDeviceId) {
          stopStreamTracks(nextStream);
          return;
        }
      }
      const prevStream = currentStream;
      detachTrackEnded(prevStream);
      currentStream = nextStream;
      attachTrackEnded(nextStream);
      await options.onStreamReplaced(nextStream, prevStream, reason);
      stopStreamTracks(prevStream);
    } catch (err) {
      if (disposed || !options.isActive()) return;
      cleanup();
      options.onRecoveryFailed(err, reason);
    } finally {
      recovering = false;
    }
  };

  const onDeviceChange = () => {
    if (disposed || !options.isActive()) return;
    clearDeviceChangeTimer();
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = null;
      if (disposed || !options.isActive()) return;
      void recover('devicechange');
    }, debounceMs);
  };

  attachTrackEnded(currentStream);
  if (mediaDevices && typeof mediaDevices.addEventListener === 'function') {
    try {
      mediaDevices.addEventListener('devicechange', onDeviceChange);
    } catch {
      // Ignore
    }
  }

  return cleanup;
}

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
  const [liveActivityPhase, setLiveActivityPhase] = useState<'idle' | 'browsing' | 'synthesizing'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [activeTransport, setActiveTransport] = useState<LiveVoiceTransportMode | null>(null);
  const [listeningMode, setListeningModeState] = useState<VoiceListeningMode>('normal');
  const [preferredModel, setPreferredModelState] = useState<PreferredLiveVoiceModel>(() =>
    readPersistedLiveVoiceModel(),
  );
  const preferredVoice = usePreferredLiveVoice();
  const subtitleStyle = useLiveSubtitleStyle();

  const wsRef = useRef<WebSocket | null>(null);
  const transportSupervisorRef = useRef<LiveTransportSupervisor | null>(null);
  const upstreamReadyRef = useRef<boolean>(false);
  const transportModeRef = useRef<LiveVoiceTransportMode>('webrtc');
  const narrationGuardRef = useRef<WebRtcNarrationGuardState>(createWebRtcNarrationGuardState());

  // Primary native Google WebRTC refs
  const webrtcClientRef = useRef<GeminiLiveWebRtcClient | null>(null);
  const webrtcSinkRef = useRef<WebRtcAudioPlaybackSink | null>(null);
  const webrtcPreRollBridgeRef = useRef<WebRtcPreRollAudioBridge | null>(null);
  const webrtcReadyToListenRef = useRef<boolean>(false);
  const pendingEarlyPreRollWavRef = useRef<string | null>(null);
  const passiveMicCtxRef = useRef<AudioContext | null>(null);
  const passiveMicSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const passiveMicAnalyserRef = useRef<AnalyserNode | null>(null);
  const passiveMicBufRef = useRef<Float32Array | null>(null);
  const remoteSpeakingRef = useRef<boolean>(false);
  const lastRemoteSpeechAtRef = useRef<number>(0);
  const lastBargeInAppliedAtRef = useRef<number>(0);

  // Automatic WebSocket + Local WebRTC Loopback AEC3 fallback refs
  const fallbackCtxRef = useRef<AudioContext | null>(null);
  const fallbackSinkRef = useRef<LoopbackWebRtcPcmSink | null>(null);
  const closingAudioCtxRef = useRef<{
    ctx: AudioContext;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const closingAudioCtxPromiseRef = useRef<Promise<void> | null>(null);
  const workletLoadedCtxRef = useRef<AudioContext | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const legacyProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const muteMonitorGainRef = useRef<GainNode | null>(null);
  const preOpenMicBufferRef = useRef<PreOpenMicAudioBuffer>(new PreOpenMicAudioBuffer());
  const preSinkOutputQueueRef = useRef<
    Array<{ rawPcm: string | ArrayBuffer; sampleRateHz: number }>
  >([]);

  const prewarmedMicRef = useRef<{
    promise: Promise<MediaStream>;
    stream: MediaStream | null;
    cancelled: boolean;
    expiryTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const preUnlockedAudioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const micDisconnectCleanupRef = useRef<(() => void) | null>(null);

  const audioDiagRef = useRef<{
    enqueuedChunks: number;
    bargeInCount: number;
    tickTimer: ReturnType<typeof setTimeout> | null;
  }>({
    enqueuedChunks: 0,
    bargeInCount: 0,
    tickTimer: null,
  });

  const pendingGracefulHangupRef = useRef<boolean>(false);
  const gracefulHangupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopVoiceRef = useRef<(() => void) | null>(null);
  const userCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistantCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toolCallFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outputSampleRateRef = useRef<number>(DEFAULT_OUTPUT_SAMPLE_RATE_HZ);

  const micRmsRef = useRef<number>(0);
  const smoothedLevelRef = useRef<number>(0);
  const lastReportedLevelRef = useRef<number>(0);
  const lastReportedLevelAtRef = useRef<number>(0);
  const meterRafRef = useRef<number>(0);
  const startEpochRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const assistantTurnFinalRef = useRef<boolean>(false);
  const assistantTranscriptStateRef = useRef<AssistantTranscriptAccumulatorState>({
    queryId: '',
    rawText: '',
    turnFinal: false,
  });
  const serverConfirmedVoiceRef = useRef<Hi0ClientVoiceId>(getPreferredLiveVoice());
  const [silentMode, setSilentMode] = useState(false);
  const silentModeRef = useRef(false);
  const bootstrapActiveRef = useRef(false);
  const [bootstrapSignal, setBootstrapSignal] = useState<LiveVoiceBootstrapSignal>({
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
  });

  const isOutputCurrentlyActive = useCallback((): boolean => {
    if (transportModeRef.current === 'webrtc') {
      return remoteSpeakingRef.current;
    }
    return Boolean(fallbackSinkRef.current?.isOutputActive());
  }, []);

  const sampleCurrentSpeakerRms = useCallback((): number => {
    if (transportModeRef.current === 'webrtc') {
      return webrtcSinkRef.current?.sampleSpeakerRms() ?? 0;
    }
    return fallbackSinkRef.current?.sampleSpeakerRms() ?? 0;
  }, []);

  const syncWebRtcNarrationGuardMute = useCallback(() => {
    const sink = webrtcSinkRef.current;
    if (!sink) return;
    applyWebRtcSinkNarrationMute(
      sink,
      isWebRtcNarrationSinkMuted(narrationGuardRef.current),
      readPersistedLiveVoiceVolume(),
    );
  }, []);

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

  const scheduleAssistantFadeTimer = useCallback(
    (targetUpdatedAt: number, isFinal: boolean) => {
      if (assistantCaptionFadeTimerRef.current) {
        clearTimeout(assistantCaptionFadeTimerRef.current);
        assistantCaptionFadeTimerRef.current = null;
      }
      const ttl = isFinal ? LIVE_CAPTION_COMPLETED_TTL_MS : LIVE_CAPTION_COMPLETED_TTL_MS * 2;
      assistantCaptionFadeTimerRef.current = setTimeout(() => {
        assistantCaptionFadeTimerRef.current = null;
        if (!mountedRef.current) return;
        if (isOutputCurrentlyActive()) {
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
    },
    [isOutputCurrentlyActive],
  );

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

  const handlePlaybackActiveTransition = useCallback(
    (isActive: boolean) => {
      if (!mountedRef.current) return;
      if (isActive) {
        const hangupState: GracefulHangupState = {
          pending: pendingGracefulHangupRef.current,
          timer: gracefulHangupTimerRef.current,
        };
        syncGracefulHangupOnPlaybackTransition(hangupState, true, () => undefined);
        gracefulHangupTimerRef.current = hangupState.timer;
        setStatus((prev) => (prev === 'listening' || prev === 'connecting' ? 'speaking' : prev));
      } else {
        if (narrationGuardRef.current.pendingDrain) {
          stepWebRtcNarrationGuard(narrationGuardRef.current, { type: 'playback_drained' });
          syncWebRtcNarrationGuardMute();
        }
        if (wsRef.current) {
          setStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
          setAssistantCaption((prev) => {
            if (prev && prev.final) {
              scheduleAssistantFadeTimer(prev.updatedAt, true);
            }
            return prev;
          });
          const hangupState: GracefulHangupState = {
            pending: pendingGracefulHangupRef.current,
            timer: gracefulHangupTimerRef.current,
          };
          syncGracefulHangupOnPlaybackTransition(hangupState, false, () => {
            gracefulHangupTimerRef.current = null;
            if (pendingGracefulHangupRef.current) {
              pendingGracefulHangupRef.current = false;
              stopVoiceRef.current?.();
            }
          });
          gracefulHangupTimerRef.current = hangupState.timer;
        }
      }
    },
    [scheduleAssistantFadeTimer, syncWebRtcNarrationGuardMute],
  );

  const sendClientAudioDiag = useCallback(
    (stage: string, detail?: string) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const ctx = fallbackCtxRef.current ?? passiveMicCtxRef.current;
      const route =
        transportModeRef.current === 'webrtc'
          ? (webrtcSinkRef.current?.route ?? 'webrtc_remote')
          : (fallbackSinkRef.current?.route ?? 'direct_destination');
      const vol =
        transportModeRef.current === 'webrtc'
          ? (webrtcSinkRef.current?.currentVolume ?? readPersistedLiveVoiceVolume())
          : (fallbackSinkRef.current?.currentVolume ?? readPersistedLiveVoiceVolume());
      const detailParts = [`route=${route}`, `vol=${vol.toFixed(2)}`];
      if (detail) detailParts.push(detail);
      try {
        sock.send(
          JSON.stringify({
            type: 'client.audio_diag',
            stage,
            ctxState: ctx?.state ?? 'none',
            sampleRate: ctx?.sampleRate ?? 0,
            currentTime: ctx?.currentTime ?? -1,
            enqueuedChunks: audioDiagRef.current.enqueuedChunks,
            scheduledSources: isOutputCurrentlyActive() ? 1 : 0,
            playbackGain: vol,
            speakerRms: sampleCurrentSpeakerRms(),
            micRms: micRmsRef.current,
            ambientFloor: 0,
            bargeInCount: audioDiagRef.current.bargeInCount,
            detail: detailParts.join(' '),
          }),
        );
      } catch {
        // Ignore send race
      }
    },
    [isOutputCurrentlyActive, sampleCurrentSpeakerRms],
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

  const prewarmMic = useCallback((opts?: { force?: boolean; ttlMs?: number }) => {
    const force = Boolean(opts?.force);
    const ttlMs = typeof opts?.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : 1_800;
    if (
      (!configured && !force) ||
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
    void entry.promise.catch(() => undefined);
    entry.expiryTimer = setTimeout(() => {
      if (prewarmedMicRef.current === entry) {
        cancelPrewarmMic();
      }
    }, ttlMs);
    prewarmedMicRef.current = entry;
  }, [cancelPrewarmMic, configured, status]);

  const prepareBootstrapAudio = useCallback(
    (opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (silent || typeof window === 'undefined') return;
      const AudioCtxCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtxCtor) {
        try {
          let ctx = preUnlockedAudioCtxRef.current;
          if (!ctx || ctx.state === 'closed') {
            ctx = new AudioCtxCtor();
            preUnlockedAudioCtxRef.current = ctx;
          }
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => undefined);
          }
        } catch {
          // Non-fatal
        }
      }
      prewarmMic({ force: true, ttlMs: 12_000 });
    },
    [prewarmMic],
  );

  const cancelBootstrapAudioPrep = useCallback(() => {
    cancelPrewarmMic();
    const ctx = preUnlockedAudioCtxRef.current;
    preUnlockedAudioCtxRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      closeAudioContextTracked(ctx);
    }
  }, [cancelPrewarmMic, closeAudioContextTracked]);

  const teardownPassiveMicMeter = useCallback(() => {
    if (webrtcPreRollBridgeRef.current) {
      try {
        webrtcPreRollBridgeRef.current.dispose();
      } catch {
        // Ignore
      }
      webrtcPreRollBridgeRef.current = null;
    }
    if (passiveMicSourceRef.current) {
      try {
        passiveMicSourceRef.current.disconnect();
      } catch {
        // Ignore
      }
      passiveMicSourceRef.current = null;
    }
    if (passiveMicAnalyserRef.current) {
      try {
        passiveMicAnalyserRef.current.disconnect();
      } catch {
        // Ignore
      }
      passiveMicAnalyserRef.current = null;
    }
    passiveMicBufRef.current = null;
    if (passiveMicCtxRef.current) {
      const ctx = passiveMicCtxRef.current;
      passiveMicCtxRef.current = null;
      try {
        ctx.onstatechange = null;
      } catch {
        // Ignore
      }
      closeAudioContextTracked(ctx);
    }
  }, [closeAudioContextTracked]);

  const teardownWebRtcPrimaryOnly = useCallback(() => {
    if (webrtcClientRef.current) {
      try {
        webrtcClientRef.current.close();
      } catch {
        // Ignore
      }
      webrtcClientRef.current = null;
    }
    if (webrtcSinkRef.current) {
      try {
        webrtcSinkRef.current.dispose();
      } catch {
        // Ignore
      }
      webrtcSinkRef.current = null;
    }
    remoteSpeakingRef.current = false;
    lastRemoteSpeechAtRef.current = 0;
    lastBargeInAppliedAtRef.current = 0;
    teardownPassiveMicMeter();
  }, [teardownPassiveMicMeter]);

  const releaseAllResources = useCallback(
    (opts?: { closeAudioContext?: boolean; playStopChime?: boolean }) => {
      startEpochRef.current += 1;
      if (transportSupervisorRef.current) {
        transportSupervisorRef.current.dispose();
        transportSupervisorRef.current = null;
      }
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
      if (audioDiagRef.current.tickTimer) {
        clearTimeout(audioDiagRef.current.tickTimer);
        audioDiagRef.current.tickTimer = null;
      }
      audioDiagRef.current.enqueuedChunks = 0;
      audioDiagRef.current.bargeInCount = 0;
      clearCaptionFadeTimers();
      stepWebRtcNarrationGuard(narrationGuardRef.current, { type: 'reset' });
      if (mountedRef.current) {
        setListeningModeState('normal');
        setRecentToolCall(null);
        setLiveActivityPhase('idle');
      }
      preOpenMicBufferRef.current.clear();
      preSinkOutputQueueRef.current.length = 0;
      webrtcReadyToListenRef.current = false;
      pendingEarlyPreRollWavRef.current = null;

      teardownWebRtcPrimaryOnly();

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

      if (fallbackSinkRef.current) {
        try {
          fallbackSinkRef.current.dispose();
        } catch {
          // Ignore
        }
        fallbackSinkRef.current = null;
      }

      pendingGracefulHangupRef.current = false;
      if (gracefulHangupTimerRef.current) {
        clearTimeout(gracefulHangupTimerRef.current);
        gracefulHangupTimerRef.current = null;
      }

      if (micDisconnectCleanupRef.current) {
        try {
          micDisconnectCleanupRef.current();
        } catch {
          // Ignore
        }
        micDisconnectCleanupRef.current = null;
      }

      if (mediaStreamRef.current) {
        for (const track of mediaStreamRef.current.getTracks()) {
          try {
            track.onended = null;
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

      if (fallbackCtxRef.current) {
        const ctx = fallbackCtxRef.current;
        fallbackCtxRef.current = null;
        if (workletLoadedCtxRef.current === ctx) {
          workletLoadedCtxRef.current = null;
        }
        try {
          ctx.onstatechange = null;
        } catch {
          // Ignore
        }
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
      micRmsRef.current = 0;
      smoothedLevelRef.current = 0;
      lastReportedLevelRef.current = 0;
    },
    [cancelPrewarmMic, clearCaptionFadeTimers, closeAudioContextTracked, teardownWebRtcPrimaryOnly],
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
    setActiveTransport(null);
  }, [releaseAllResources]);

  stopVoiceRef.current = stop;

  const enqueueFallbackOutputAudioChunk = useCallback(
    (rawPcm: string | ArrayBuffer, sampleRateHz: number) => {
      const sink = fallbackSinkRef.current;
      const ctx = fallbackCtxRef.current;
      if (!sink || !ctx) {
        if (preSinkOutputQueueRef.current.length < 256) {
          preSinkOutputQueueRef.current.push({
            rawPcm: rawPcm instanceof ArrayBuffer ? rawPcm.slice(0) : rawPcm,
            sampleRateHz,
          });
        }
        return;
      }
      const samples = decodePcm16ToFloat32(rawPcm);
      if (samples.length === 0) return;
      // Discard empty or <= 4-byte (<= 2-sample) leading all-zero 24 kHz PCM chunks
      if (
        audioDiagRef.current.enqueuedChunks === 0 &&
        samples.length <= 2 &&
        samples.every((s) => Math.abs(s) < 1e-6)
      ) {
        return;
      }
      audioDiagRef.current.enqueuedChunks += 1;
      sink.enqueuePcm(samples, sampleRateHz);

      if (audioDiagRef.current.enqueuedChunks === 1) {
        const t0 = ctx.currentTime;
        sendClientAudioDiag('first_audio_out', `samples=${samples.length} inRate=${sampleRateHz}`);
        if (audioDiagRef.current.tickTimer) {
          clearTimeout(audioDiagRef.current.tickTimer);
        }
        audioDiagRef.current.tickTimer = setTimeout(() => {
          audioDiagRef.current.tickTimer = null;
          const liveCtx = fallbackCtxRef.current;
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
    async (overrideModel?: PreferredLiveVoiceModel, startOpts?: LiveVoiceStartOptions) => {
      const isBootstrapStart = Boolean(startOpts?.bootstrap);
      const isSilentStart = Boolean(startOpts?.silent);
      const bootstrapLocale = startOpts?.locale ?? 'en';

      if (
        !overrideModel &&
        !isBootstrapStart &&
        (status === 'connecting' || status === 'listening' || status === 'speaking')
      ) {
        return;
      }

      const targetModel = overrideModel ?? preferredModel;
      const claimedPrewarm = isSilentStart ? null : prewarmedMicRef.current;
      if (claimedPrewarm) {
        prewarmedMicRef.current = null;
        if (claimedPrewarm.expiryTimer) {
          clearTimeout(claimedPrewarm.expiryTimer);
          claimedPrewarm.expiryTimer = null;
        }
      }
      const claimedUnlockedCtx = isSilentStart ? null : preUnlockedAudioCtxRef.current;
      preUnlockedAudioCtxRef.current = null;
      if (isSilentStart && preUnlockedAudioCtxRef.current) {
        closeAudioContextTracked(preUnlockedAudioCtxRef.current);
      }
      releaseAllResources();
      if (claimedUnlockedCtx && claimedUnlockedCtx.state !== 'closed') {
        fallbackCtxRef.current = claimedUnlockedCtx;
      }
      const myEpoch = startEpochRef.current;
      upstreamReadyRef.current = false;
      bootstrapActiveRef.current = isBootstrapStart;
      silentModeRef.current = isSilentStart;
      setSilentMode(isSilentStart);
      if (isBootstrapStart) {
        setBootstrapSignal({
          identitySavedAt: null,
          dawnAppliedAt: null,
          userInteractionCount: 0,
          assistantTurnCompletedCount: 0,
        });
      }
      setError(null);
      setErrorCode(null);
      setCaption(null);
      setUserCaption(null);
      setAssistantCaption(null);
      setLiveSources([]);
      setActiveTransport(null);
      assistantTurnFinalRef.current = false;
      assistantTranscriptStateRef.current = { queryId: '', rawText: '', turnFinal: false };
      setStatus('connecting');

      if (
        !isSilentStart &&
        !isBootstrapStart &&
        (typeof window === 'undefined' ||
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices?.getUserMedia)
      ) {
        setStatus('error');
        setErrorCode('mic_unavailable');
        setError('Microphone capture is not available in this environment.');
        return;
      }

      const AudioCtxCtor =
        typeof window !== 'undefined'
          ? (window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
          : undefined;

      // Synchronously unlock WebAudio inside the initiating user-gesture click stack before any await
      // so Safari/WebKit/Chromium autoplay policies never stall first-boot voice playback.
      if (!isSilentStart && AudioCtxCtor) {
        try {
          if (fallbackCtxRef.current && fallbackCtxRef.current.state === 'suspended') {
            void fallbackCtxRef.current.resume().catch(() => undefined);
          } else if (!fallbackCtxRef.current || fallbackCtxRef.current.state === 'closed') {
            const unlockedCtx = new AudioCtxCtor();
            fallbackCtxRef.current = unlockedCtx;
            if (unlockedCtx.state === 'suspended') {
              void unlockedCtx.resume().catch(() => undefined);
            }
          }
        } catch {
          // Non-fatal: fallback path will create AudioContext when needed
        }
      }

      // First-boot awakening (`isBootstrapStart`) uses direct TCP/TLS WebSocket + unlocked WebAudio
      // playback so TUN/Fake-IP proxies never stall 4s on UDP STUN/ICE and greeting audio plays immediately.
      const useWebRtcPrimary =
        !isSilentStart &&
        !isBootstrapStart &&
        resolvePreferredLiveTransport() === 'webrtc' &&
        typeof RTCPeerConnection === 'function';
      transportModeRef.current = useWebRtcPrimary ? 'webrtc' : 'websocket';

      // Open Hub Live control/signaling WebSocket immediately at t=0ms in parallel with mic wake
      const initialVoice = getPreferredLiveVoice();
      serverConfirmedVoiceRef.current = initialVoice;
      const reportTerminalTransportError = (code: string, message: string) => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        releaseAllResources();
        abortUnfinishedSpatialDeliverable();
        setLiveCanvasActivity({ phase: 'idle' });
        setStatus('error');
        setVoiceLevel(0);
        setActiveTransport(null);
        setErrorCode(code);
        setError(message);
      };

      const sendJsonSafe = (payload: Record<string, unknown>): boolean => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return false;
        try {
          sock.send(JSON.stringify(payload));
          return true;
        } catch {
          return false;
        }
      };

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
        const ready = getSpatialDeliverables().filter((d) =>
          Boolean(d.previewUrl || d.html || d.document),
        );
        const cur = ready[ready.length - 1] ?? null;
        if (cur) {
          sendJsonSafe({
            type: 'app.context',
            active: true,
            outputId: cur.outputId,
            kind: cur.kind,
            title: cur.title || cur.document?.title || 'Interactive App',
            cards: ready.map((d) => ({
              outputId: d.outputId,
              kind: d.kind,
              title: d.title || d.document?.title || 'Interactive Card',
            })),
          });
        } else {
          sendJsonSafe({ type: 'app.context', active: false, cards: [] });
        }
      };

      let wsOpenResolved = false;
      let resolveWsOpen: ((opened: boolean) => void) | null = null;
      const wsOpenPromise = new Promise<boolean>((resolve) => {
        resolveWsOpen = resolve;
      });
      const finishWsOpen = (opened: boolean) => {
        if (wsOpenResolved) return;
        wsOpenResolved = true;
        resolveWsOpen?.(opened);
      };

      const sendFallbackMicPcmBuffer = (pcmBuffer: ArrayBuffer) => {
        if (transportModeRef.current !== 'websocket') return;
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

      let fallbackActivated = false;
      let meterLoopStarted = false;
      let openLiveWebSocket!: (transportForAttempt: LiveVoiceTransportMode) => WebSocket;

      const attachFallbackMicStream = (ctx: AudioContext, micStream: MediaStream) => {
        if (micSourceRef.current || ctx.state === 'closed') return;
        const micSource = ctx.createMediaStreamSource(micStream);
        micSourceRef.current = micSource;
        const muteMonitor = ctx.createGain();
        muteMonitor.gain.value = 0;
        muteMonitor.connect(ctx.destination);
        muteMonitorGainRef.current = muteMonitor;

        // Speaking-only anti-false-barge-in gate for WebSocket PCM capture:
        // - Whenever the AI is NOT speaking (`!outputActive` and past the 320ms speaker-reverb tail),
        //   stream 100% raw un-gated microphone PCM so `gemini-live-1` proactive_audio ("自己说话")
        //   and soft human speech work completely naturally.
        // - ONLY while AI audio is actively playing out of the speakers (+ 320ms reverb tail), block
        //   low ambient noise / sighs / laptop speaker bleed (`rms < max(0.052, speakerRms * 0.34)`)
        //   so background noise or speaker echo never cuts off the AI's sentence mid-word (`barge_in`),
        //   while flushing a 3-frame (~96ms) pre-roll losslessly on genuine human barge-in (>= 2 frames).
        const MIC_GATE_PRE_ROLL_FRAMES = 3;
        const MIC_BARGE_IN_HANGOVER_MS = 450;
        const MIC_SPEAKER_REVERB_TAIL_MS = 320;
        const MIC_BARGE_IN_MIN_RMS = 0.052;
        const MIC_BARGE_IN_SPEAKER_RATIO = 0.34;
        const MIC_BARGE_IN_CONFIRM_FRAMES = 2;
        const micGatePreRoll: ArrayBuffer[] = [];
        let bargeInGateOpenUntilMs = 0;
        let lastOutputActiveAtMs = -1_000;
        let consecutiveLoudFrames = 0;
        let cachedSilenceBuf: ArrayBuffer | null = null;

        const dispatchGatedMicPcm = (pcmBuffer: ArrayBuffer, rms: number) => {
          const nowMs = performance.now();
          const outputActive = isOutputCurrentlyActive();
          if (outputActive) {
            lastOutputActiveAtMs = nowMs;
          }
          const inSpeakerGuardWindow =
            outputActive || nowMs - lastOutputActiveAtMs <= MIC_SPEAKER_REVERB_TAIL_MS;

          if (!inSpeakerGuardWindow) {
            consecutiveLoudFrames = 0;
            micGatePreRoll.length = 0;
            if (rms > 0) {
              micRmsRef.current = Math.max(micRmsRef.current, rms);
            }
            sendFallbackMicPcmBuffer(pcmBuffer);
            return;
          }

          const speakerRms = sampleCurrentSpeakerRms();
          const bargeInThreshold = Math.max(
            MIC_BARGE_IN_MIN_RMS,
            speakerRms * MIC_BARGE_IN_SPEAKER_RATIO,
          );
          const wasOpen = nowMs <= bargeInGateOpenUntilMs;

          if (rms >= bargeInThreshold) {
            consecutiveLoudFrames += 1;
          } else if (!wasOpen) {
            consecutiveLoudFrames = 0;
          }

          if (wasOpen || consecutiveLoudFrames >= MIC_BARGE_IN_CONFIRM_FRAMES) {
            if (rms > 0) {
              micRmsRef.current = Math.max(micRmsRef.current, rms);
            }
            if (!wasOpen && micGatePreRoll.length > 0) {
              for (const preFrame of micGatePreRoll) {
                sendFallbackMicPcmBuffer(preFrame);
              }
              micGatePreRoll.length = 0;
            }
            if (rms >= bargeInThreshold * 0.45) {
              bargeInGateOpenUntilMs = nowMs + MIC_BARGE_IN_HANGOVER_MS;
            }
            sendFallbackMicPcmBuffer(pcmBuffer);
            return;
          }

          micGatePreRoll.push(pcmBuffer.slice(0));
          if (micGatePreRoll.length > MIC_GATE_PRE_ROLL_FRAMES) {
            micGatePreRoll.shift();
          }
          if (!cachedSilenceBuf || cachedSilenceBuf.byteLength !== pcmBuffer.byteLength) {
            cachedSilenceBuf = new ArrayBuffer(pcmBuffer.byteLength);
          }
          sendFallbackMicPcmBuffer(cachedSilenceBuf);
        };

        let workletActive = false;
        const attachMicWorklet = () => {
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
              dispatchGatedMicPcm(ev.data.pcmBuffer, rms);
            }
          };
          micSource.connect(workletNode);
          workletNode.connect(muteMonitor);
          workletNodeRef.current = workletNode;
        };

        const attachFallbackMicProcessor = () => {
          if (
            legacyProcessorRef.current ||
            workletActive ||
            typeof ctx.createScriptProcessor !== 'function'
          ) {
            return;
          }
          try {
            const processor = ctx.createScriptProcessor(512, 1, 1);
            processor.onaudioprocess = (ev: AudioProcessingEvent) => {
              if (workletActive) return;
              const channel = ev.inputBuffer.getChannelData(0);
              const rms = computeRmsEnergy(channel);
              const pcm16 = downsampleFloat32ToInt16Pcm(
                channel,
                ev.inputBuffer.sampleRate,
                TARGET_INPUT_SAMPLE_RATE_HZ,
              );
              if (pcm16.byteLength > 0) {
                dispatchGatedMicPcm(pcm16.buffer as ArrayBuffer, rms);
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
            attachMicWorklet();
          } catch {
            workletActive = false;
            attachFallbackMicProcessor();
          }
        } else {
          attachFallbackMicProcessor();
          if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
            void (async () => {
              try {
                await ctx.audioWorklet.addModule(LIVE_MIC_WORKLET_URL);
                workletLoadedCtxRef.current = ctx;
                if (
                  startEpochRef.current !== myEpoch ||
                  !mountedRef.current ||
                  fallbackCtxRef.current !== ctx
                ) {
                  return;
                }
                attachMicWorklet();
              } catch {
                // Keep ScriptProcessorNode running seamlessly
              }
            })();
          }
        }
      };

      const ensureVocalMeterStarted = () => {
        if (meterLoopStarted || startEpochRef.current !== myEpoch || !mountedRef.current) return;
        meterLoopStarted = true;
        const tickMeter = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          const speakerRms = sampleCurrentSpeakerRms();

          if (transportModeRef.current === 'webrtc') {
            if (webrtcPreRollBridgeRef.current) {
              micRmsRef.current = webrtcPreRollBridgeRef.current.sampleMicRms();
            } else {
              const pAnalyser = passiveMicAnalyserRef.current;
              const pBuf = passiveMicBufRef.current;
              if (pAnalyser && pBuf) {
                pAnalyser.getFloatTimeDomainData(pBuf as Float32Array<ArrayBuffer>);
                micRmsRef.current = computeRmsEnergy(pBuf);
              }
            }
            const now = Date.now();
            if (speakerRms >= WEBRTC_REMOTE_SPEECH_RMS_THRESHOLD) {
              lastRemoteSpeechAtRef.current = now;
              if (!remoteSpeakingRef.current) {
                remoteSpeakingRef.current = true;
                handlePlaybackActiveTransition(true);
              }
            } else if (
              remoteSpeakingRef.current &&
              now - lastRemoteSpeechAtRef.current >= WEBRTC_REMOTE_SPEECH_HANGOVER_MS
            ) {
              remoteSpeakingRef.current = false;
              handlePlaybackActiveTransition(false);
            }
          }

          const combinedRms = Math.max(micRmsRef.current, speakerRms);
          if (transportModeRef.current === 'websocket') {
            micRmsRef.current *= 0.84;
          }

          const smoothed = mapAndSmoothVocalLevel(smoothedLevelRef.current, combinedRms);
          smoothedLevelRef.current = smoothed;
          const quantized = Math.round(smoothed * 100) / 100;
          const nowMs = performance.now();
          const droppedToZero = quantized === 0 && lastReportedLevelRef.current !== 0;
          if (
            droppedToZero ||
            (nowMs - lastReportedLevelAtRef.current >= 46 &&
              Math.abs(quantized - lastReportedLevelRef.current) >= 0.025)
          ) {
            lastReportedLevelRef.current = quantized;
            lastReportedLevelAtRef.current = nowMs;
            setVoiceLevel(quantized);
          }
          meterRafRef.current = window.requestAnimationFrame(tickMeter);
        };
        meterRafRef.current = window.requestAnimationFrame(tickMeter);
      };

      const supervisor = new LiveTransportSupervisor({
        epoch: myEpoch,
        onHandshakeTimeout: ({ phase, timeoutMs }) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          const stalledSock = wsRef.current;
          if (stalledSock) {
            wsRef.current = null;
            try {
              stalledSock.onopen = null;
              stalledSock.onmessage = null;
              stalledSock.onerror = null;
              stalledSock.onclose = null;
              if (
                stalledSock.readyState === WebSocket.OPEN ||
                stalledSock.readyState === WebSocket.CONNECTING
              ) {
                stalledSock.close(4008, 'Handshake timeout');
              }
            } catch {
              // Ignore close race
            }
          }
          finishWsOpen(false);
          const errCode = phase === 'ws_open' ? 'ws_open_timeout' : 'live_ready_timeout';
          const reason =
            phase === 'ws_open'
              ? `Live voice WebSocket open timed out after ${timeoutMs}ms.`
              : `Live voice handshake timed out waiting for live.ready after ${timeoutMs}ms.`;
          supervisor.handleWebSocketDisconnect({
            code: 4008,
            reason,
            isTimeout: true,
            errorCode: errCode,
          });
        },
        onScheduleRetry: () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          upstreamReadyRef.current = false;
          fallbackSinkRef.current?.flush();
          webrtcSinkRef.current?.suppressForBargeIn();
          setStatus('connecting');
        },
        onRetryDue: ({ attempt, maxRetries, reason }) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          if (transportModeRef.current === 'webrtc') {
            openLiveWebSocket('websocket');
            if (!fallbackActivated && mediaStreamRef.current) {
              void activateWebSocketFallback(
                `ws_retry_${attempt}/${maxRetries}:${reason}`,
                false,
              );
            }
            return;
          }
          openLiveWebSocket('websocket');
        },
        onExhausted: ({ reason, code }) => {
          reportTerminalTransportError(code ?? 'ws_reconnect_exhausted', reason);
        },
      });
      transportSupervisorRef.current = supervisor;

      // Starts WebSocket + AudioWorklet + Local WebRTC Loopback (<audio> AEC3) fallback cleanly
      // reusing the already-acquired MediaStream & open Hub WebSocket.
      const activateWebSocketFallback = async (reason: string, notifyServer: boolean) => {
        if (fallbackActivated || startEpochRef.current !== myEpoch || !mountedRef.current) return;
        fallbackActivated = true;
        if (notifyServer) {
          supervisor.beginFallbackToWebSocket(reason);
        }
        transportModeRef.current = 'websocket';
        setActiveTransport('websocket');
        const fallbackEpoch = webrtcClientRef.current?.handshakeEpoch;
        pendingEarlyPreRollWavRef.current = null;
        // Preserve any speech already spoken during WebRTC handshake into WebSocket pre-open buffer
        const preRollChunks = webrtcPreRollBridgeRef.current?.drainCapturedPcm16kChunks() ?? [];
        for (const ab of preRollChunks) {
          preOpenMicBufferRef.current.push(ab);
        }
        teardownWebRtcPrimaryOnly();

        if (notifyServer) {
          upstreamReadyRef.current = false;
          const sentFallback = sendJsonSafe({
            type: 'webrtc.fallback',
            reason,
            ...(typeof fallbackEpoch === 'number' && fallbackEpoch > 0
              ? { handshakeEpoch: fallbackEpoch }
              : {}),
            ...(preRollChunks.length > 0 ? { prerollHandoff: 'client_pcm' } : {}),
          });
          if (sentFallback) {
            supervisor.beginLiveReadyDeadline();
          } else {
            openLiveWebSocket('websocket');
          }
        }
        if (wsRef.current?.readyState === WebSocket.OPEN && preOpenMicBufferRef.current.chunkCount > 0) {
          flushPreOpenMicBuffer();
        }

        const stream = mediaStreamRef.current;
        if (!AudioCtxCtor || (!stream && !bootstrapActiveRef.current)) {
          reportTerminalTransportError(
            'webaudio_unavailable',
            'WebAudio fallback is unavailable in this environment.',
          );
          return;
        }

        let ctx: AudioContext;
        try {
          if (fallbackCtxRef.current && fallbackCtxRef.current.state !== 'closed') {
            ctx = fallbackCtxRef.current;
          } else {
            ctx = new AudioCtxCtor();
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
          return;
        }
        fallbackCtxRef.current = ctx;
        attachAudioContextResumeGuard(ctx, {
          isActive: () =>
            startEpochRef.current === myEpoch &&
            mountedRef.current &&
            fallbackCtxRef.current === ctx,
          onStateChange: () => {
            sendClientAudioDiag('ctx_state');
          },
        });

        // Attach 16 kHz mic capture when a mic stream is available; in bootstrap mic-denied
        // or pre-permission-grant mode (`stream === null`), keep WebSocket audio playback & subtitles alive.
        if (stream && !micSourceRef.current) {
          attachFallbackMicStream(ctx, stream);
        }

        const sink = new LoopbackWebRtcPcmSink({
          audioCtx: ctx,
          initialVolume: readPersistedLiveVoiceVolume(),
          onPlaybackActiveChange: handlePlaybackActiveTransition,
        });
        const route = await sink.init();
        if (startEpochRef.current !== myEpoch || !mountedRef.current) {
          sink.dispose();
          return;
        }
        fallbackSinkRef.current = sink;

        if (preSinkOutputQueueRef.current.length > 0) {
          const queuedOut = preSinkOutputQueueRef.current.splice(
            0,
            preSinkOutputQueueRef.current.length,
          );
          for (const item of queuedOut) {
            enqueueFallbackOutputAudioChunk(item.rawPcm, item.sampleRateHz);
          }
        }

        sendClientAudioDiag(
          'fallback_init',
          `reason=${reason.slice(0, 64)} route=${route} prewarm=${Boolean(claimedPrewarm)}`,
        );
      };

      openLiveWebSocket = (transportForAttempt: LiveVoiceTransportMode): WebSocket => {
        if (wsRef.current) {
          const prevSock = wsRef.current;
          wsRef.current = null;
          try {
            prevSock.onopen = null;
            prevSock.onmessage = null;
            prevSock.onerror = null;
            prevSock.onclose = null;
            if (
              prevSock.readyState === WebSocket.OPEN ||
              prevSock.readyState === WebSocket.CONNECTING
            ) {
              prevSock.close(1000, 'Reconnecting Live Voice');
            }
          } catch {
            // Ignore close race
          }
        }

        upstreamReadyRef.current = false;
        const stillInBootstrap = bootstrapActiveRef.current;
        const wsUrl = buildManagedLiveWebSocketUrl(window.location.origin, {
          sessionId: stillInBootstrap ? null : sessionId,
          voice: serverConfirmedVoiceRef.current,
          model: targetModel,
          binary: true,
          transport: transportForAttempt,
          transcriptDelta: true,
          ...(stillInBootstrap ? { bootstrap: true, locale: bootstrapLocale } : {}),
        });
        const nextWs = new WebSocket(wsUrl);
        nextWs.binaryType = 'arraybuffer';
        wsRef.current = nextWs;
        supervisor.beginWsOpenDeadline();

        nextWs.onopen = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          finishWsOpen(true);
          supervisor.markWsOpened({
            startReadyDeadline: transportModeRef.current === 'websocket',
          });
          if (silentModeRef.current) {
            sendJsonSafe({ type: 'audio.mute_output', muted: true });
          }
          if (bootstrapActiveRef.current) {
            sendJsonSafe({ type: 'bootstrap.audio_ready' });
          }
          if (transportModeRef.current === 'websocket') {
            flushPreOpenMicBuffer();
          } else if (pendingEarlyPreRollWavRef.current) {
            const queuedWav = pendingEarlyPreRollWavRef.current;
            pendingEarlyPreRollWavRef.current = null;
            sendJsonSafe({
              type: 'webrtc.preroll_audio',
              audioBase64: queuedWav,
            });
          }
          sendActiveDeliverableContext();
        };

        nextWs.onmessage = (ev: MessageEvent) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }

        if (ev.data instanceof ArrayBuffer) {
          if (transportModeRef.current === 'websocket') {
            enqueueFallbackOutputAudioChunk(ev.data, outputSampleRateRef.current);
          }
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
          case 'webrtc.answer': {
            if (transportModeRef.current !== 'webrtc' || !webrtcClientRef.current) return;
            const handshakeEpoch =
              typeof msg.handshakeEpoch === 'number' && Number.isInteger(msg.handshakeEpoch)
                ? msg.handshakeEpoch
                : undefined;
            if (
              handshakeEpoch !== undefined &&
              handshakeEpoch !== webrtcClientRef.current.handshakeEpoch
            ) {
              return;
            }
            const answerSdp = typeof msg.answerSdp === 'string' ? msg.answerSdp : '';
            const interactionId = typeof msg.interactionId === 'string' ? msg.interactionId : '';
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
            if (answerSdp) {
              void webrtcClientRef.current.handleAnswer({
                interactionId,
                answerSdp,
                ...(handshakeEpoch !== undefined ? { handshakeEpoch } : {}),
              });
            }
            return;
          }
          case 'webrtc.error': {
            const errText =
              typeof msg.error === 'string' && msg.error ? msg.error : 'signaling_failed';
            const handshakeEpoch =
              typeof msg.handshakeEpoch === 'number' && Number.isInteger(msg.handshakeEpoch)
                ? msg.handshakeEpoch
                : undefined;
            webrtcClientRef.current?.handleSignalingError(errText, handshakeEpoch);
            return;
          }
          case 'webrtc.dc_send': {
            if (
              transportModeRef.current === 'webrtc' &&
              webrtcClientRef.current &&
              msg.payload &&
              typeof msg.payload === 'object' &&
              !Array.isArray(msg.payload)
            ) {
              const client = webrtcClientRef.current;
              dispatchWebRtcDataChannelSend({
                sendEvent: (payload) => client.sendEvent(payload),
                payload: msg.payload as Record<string, unknown>,
                onFallback: (reason) => {
                  if (fallbackActivated || !supervisor.beginFallbackToWebSocket(reason)) {
                    return false;
                  }
                  void activateWebSocketFallback(reason, true);
                  return true;
                },
                onFailure: (code, message) => {
                  reportTerminalTransportError(code, message);
                },
              });
            }
            return;
          }
          case 'webrtc.renegotiate': {
            if (transportModeRef.current !== 'webrtc' || !webrtcClientRef.current) return;
            const interactionId =
              typeof msg.interactionId === 'string' ? msg.interactionId.trim() : '';
            const announcePrompt =
              typeof msg.announcePrompt === 'string' ? msg.announcePrompt : undefined;
            if (interactionId) {
              void webrtcClientRef.current.renegotiate({
                interactionId,
                ...(announcePrompt ? { announcePrompt } : {}),
              });
            }
            return;
          }
          case 'live.ready': {
            upstreamReadyRef.current = true;
            supervisor.markLiveReady();
            const confirmedTransport: LiveVoiceTransportMode =
              msg.transport === 'webrtc' ? 'webrtc' : 'websocket';
            setActiveTransport(confirmedTransport);
            if (
              typeof msg.outputSampleRateHz === 'number' &&
              Number.isFinite(msg.outputSampleRateHz) &&
              msg.outputSampleRateHz >= 8_000
            ) {
              outputSampleRateRef.current = msg.outputSampleRateHz;
            }
            // On WebRTC, wait until Google's `interaction.connected` (`onReadyToListen`) actually fires
            // before switching the Spirit Orb from `connecting` -> `listening`, eliminating the ~1.9s fake-ready gap.
            if (confirmedTransport !== 'webrtc' || webrtcReadyToListenRef.current) {
              setStatus((prev) =>
                isOutputCurrentlyActive() ? 'speaking' : prev === 'error' ? prev : 'listening',
              );
            }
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
            sendClientAudioDiag('live_ready', `transport=${confirmedTransport}`);
            if (bootstrapActiveRef.current) {
              sendJsonSafe({ type: 'bootstrap.audio_ready' });
            }
            return;
          }
          case 'audio.output': {
            if (
              transportModeRef.current === 'websocket' &&
              typeof msg.data === 'string' &&
              msg.data
            ) {
              const rate =
                typeof msg.sampleRateHz === 'number'
                  ? msg.sampleRateHz
                  : outputSampleRateRef.current;
              enqueueFallbackOutputAudioChunk(msg.data, rate);
            }
            return;
          }
          case 'audio.barge_in': {
            if (transportModeRef.current === 'websocket') {
              preSinkOutputQueueRef.current.length = 0;
              fallbackSinkRef.current?.flush();
            } else {
              webrtcSinkRef.current?.suppressForBargeIn();
              if (remoteSpeakingRef.current) {
                remoteSpeakingRef.current = false;
                handlePlaybackActiveTransition(false);
              }
            }
            const now = Date.now();
            if (now - lastBargeInAppliedAtRef.current >= 250) {
              lastBargeInAppliedAtRef.current = now;
              audioDiagRef.current.bargeInCount += 1;
              assistantTurnFinalRef.current = true;
              assistantTranscriptStateRef.current = {
                ...assistantTranscriptStateRef.current,
                turnFinal: true,
              };
              finalizeAssistantCaption();
              setStatus('listening');
              sendClientAudioDiag('barge_in', 'reason=server_event');
            }
            stepWebRtcNarrationGuard(narrationGuardRef.current, { type: 'barge_in' });
            syncWebRtcNarrationGuardMute();
            return;
          }
          case 'transcript.input': {
            const rawInput = typeof msg.text === 'string' ? msg.text : '';
            const isFinal = Boolean(msg.final);
            const cleanFull = normalizeLiveSpeechTranscript(rawInput);
            stepWebRtcNarrationGuard(narrationGuardRef.current, {
              type: 'transcript_input',
              text: rawInput,
              final: isFinal,
            });
            syncWebRtcNarrationGuardMute();
            if (cleanFull) {
              const clearCompletedPrevAssistant = assistantTurnFinalRef.current;
              if (clearCompletedPrevAssistant) {
                assistantTurnFinalRef.current = false;
                assistantTranscriptStateRef.current = {
                  queryId: '',
                  rawText: '',
                  turnFinal: false,
                };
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
            if (isFinal && cleanFull && bootstrapActiveRef.current) {
              const stripped = cleanFull.replace(/[\s\p{P}]/gu, '');
              if (stripped.length >= 2) {
                setBootstrapSignal((prev) =>
                  prev.assistantTurnCompletedCount >= 1
                    ? {
                        ...prev,
                        userInteractionCount: prev.userInteractionCount + 1,
                      }
                    : prev,
                );
              }
            }
            return;
          }
          case 'transcript.output': {
            const { nextState, turnAssistantText, captionText, isFinal } =
              accumulateAssistantTranscriptOutput(
                {
                  ...assistantTranscriptStateRef.current,
                  turnFinal: assistantTurnFinalRef.current,
                },
                msg,
              );
            assistantTranscriptStateRef.current = nextState;
            assistantTurnFinalRef.current = isFinal;
            if (turnAssistantText) {
              const now = Date.now();
              setTurnTranscript((prev) => ({
                userText: prev?.userText ?? '',
                assistantText: turnAssistantText,
                updatedAt: now,
              }));
            }
            // Keep full multi-sentence turn intact (900 display units ≈ ~500 CJK chars) so
            // LiveSubtitleOverlay rolls smoothly line-by-line instead of abruptly erasing earlier words.
            if (captionText) {
              updateAssistantCaption('assistant', captionText, isFinal);
            } else if (isFinal) {
              finalizeAssistantCaption();
            }
            if (isFinal && bootstrapActiveRef.current) {
              setBootstrapSignal((prev) => ({
                ...prev,
                assistantTurnCompletedCount: prev.assistantTurnCompletedCount + 1,
              }));
            }
            if (isFinal) {
              const playbackActive =
                remoteSpeakingRef.current ||
                Boolean(webrtcSinkRef.current?.isAudiblyPlaying?.());
              stepWebRtcNarrationGuard(narrationGuardRef.current, {
                type: 'transcript_output_final',
                playbackActive,
              });
              syncWebRtcNarrationGuardMute();
            }
            return;
          }
          case 'bootstrap.identity_saved': {
            setBootstrapSignal((prev) => ({
              ...prev,
              identitySavedAt: Date.now(),
            }));
            return;
          }
          case 'bootstrap.dawn_applied': {
            setBootstrapSignal((prev) => ({
              ...prev,
              dawnAppliedAt: Date.now(),
            }));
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
          case 'live.listening_mode': {
            const rawMode = typeof msg.mode === 'string' ? msg.mode.trim().toLowerCase() : '';
            const nextMode: VoiceListeningMode =
              rawMode === 'narration_guard'
                ? 'narration_guard'
                : rawMode === 'standby'
                  ? 'standby'
                  : 'normal';
            stepWebRtcNarrationGuard(narrationGuardRef.current, {
              type: 'listening_mode',
              mode: nextMode,
              fromClient: false,
            });
            setListeningModeState(nextMode);
            syncWebRtcNarrationGuardMute();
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
          case 'live.stage_control': {
            if (
              msg.action === 'set_volume' &&
              typeof msg.volume === 'number' &&
              Number.isFinite(msg.volume)
            ) {
              const clamped = Math.max(0, Math.min(1, msg.volume));
              writePersistedLiveVoiceVolume(clamped);
              webrtcSinkRef.current?.setVolume(clamped);
              fallbackSinkRef.current?.setVolume(clamped);
            } else if (msg.action === 'end_voice') {
              pendingGracefulHangupRef.current = true;
              if (gracefulHangupTimerRef.current) {
                clearTimeout(gracefulHangupTimerRef.current);
              }
              const hasActiveAudio = isOutputCurrentlyActive();
              gracefulHangupTimerRef.current = setTimeout(
                () => {
                  gracefulHangupTimerRef.current = null;
                  if (pendingGracefulHangupRef.current) {
                    pendingGracefulHangupRef.current = false;
                    stopVoiceRef.current?.();
                  }
                },
                hasActiveAudio ? 6_500 : 2_800,
              );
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
            const rawSources = Array.isArray(msg.sources) ? msg.sources : [];
            const outputSources: LiveVoiceStageSource[] = [];
            for (const item of rawSources) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const url = typeof rec.url === 'string' ? rec.url.trim() : '';
              if (!url) continue;
              const domain =
                typeof rec.domain === 'string' && rec.domain.trim()
                  ? rec.domain.trim()
                  : (() => {
                      try {
                        return new URL(url).hostname.replace(/^www\./, '');
                      } catch {
                        return url;
                      }
                    })();
              const label =
                typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : domain;
              outputSources.push({ label, url, domain });
            }
            const isFinal = Boolean(msg.final);
            if (
              isFinal ||
              outputStatus === 'completed' ||
              outputStatus === 'cancelled' ||
              outputStatus === 'error'
            ) {
              setLiveActivityPhase((prev) => (prev === 'synthesizing' ? 'idle' : prev));
              setLiveCanvasActivity({ phase: 'idle' });
            }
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
              ...(outputSources.length > 0 ? { sources: outputSources } : {}),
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
              if (
                !nextText.trim() &&
                !nextHtml &&
                !nextPreviewUrl &&
                outputStatus !== 'synthesizing'
              ) {
                return prev;
              }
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
            setLiveActivityPhase(phase);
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
            const now = Date.now();
            stepWebRtcNarrationGuard(narrationGuardRef.current, { type: 'tool_call' });
            syncWebRtcNarrationGuardMute();
            const nextStatus: 'started' | 'completed' | 'error' =
              msg.status === 'started'
                ? 'started'
                : msg.status === 'error'
                  ? 'error'
                  : 'completed';
            let applied = false;
            setRecentToolCall((prev) => {
              const next = reduceLiveVoiceToolCallEvent(prev, msg, now);
              applied = next !== prev;
              return next;
            });
            if (!applied && !(typeof msg.name === 'string' && msg.name.trim())) {
              return;
            }
            if (toolCallFadeTimerRef.current) {
              clearTimeout(toolCallFadeTimerRef.current);
              toolCallFadeTimerRef.current = null;
            }
            const clearDelayMs =
              nextStatus === 'started'
                ? 45_000
                : nextStatus === 'error'
                  ? 1_600
                  : 900;
            toolCallFadeTimerRef.current = setTimeout(() => {
              toolCallFadeTimerRef.current = null;
              if (!mountedRef.current) return;
              setRecentToolCall((prev) => (prev && prev.updatedAt === now ? null : prev));
            }, clearDelayMs);
            return;
          }
          case 'live.error': {
            const code = typeof msg.code === 'string' ? msg.code : 'live_error';
            const errText =
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'Live Duplex Voice encountered an error.';
            if (isFatalLiveErrorCode(code)) {
              supervisor.markFatalError(code);
            }
            releaseAllResources();
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
            setStatus('error');
            setVoiceLevel(0);
            setActiveTransport(null);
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
            setActiveTransport(null);
            return;
          }
        }
      };

        nextWs.onerror = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          finishWsOpen(false);
        };

        nextWs.onclose = (ev: CloseEvent) => {
          finishWsOpen(false);
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          wsRef.current = null;
          const closeReason = ev.reason || `Live voice disconnected (${ev.code})`;
          const outcome = supervisor.handleWebSocketDisconnect({
            code: ev.code,
            reason: closeReason,
          });
          if (outcome === 'retrying' || outcome === 'ignored' || outcome === 'exhausted') {
            return;
          }
          if (outcome === 'fatal') {
            reportTerminalTransportError('live_error', closeReason);
            return;
          }
          releaseAllResources();
          abortUnfinishedSpatialDeliverable();
          setLiveCanvasActivity({ phase: 'idle' });
          setVoiceLevel(0);
          setActiveTransport(null);
          setStatus((prev) => (prev === 'error' ? 'error' : 'idle'));
        };

        return nextWs;
      };

      const ws = openLiveWebSocket(useWebRtcPrimary ? 'webrtc' : 'websocket');

      if (isSilentStart) {
        // Silent subtitle-only awakening: stay connected over WebSocket with zero mic prompt
        // and muted speaker output so user can converse via the native bottom capsule composer.
        return;
      }

      // In first-boot awakening (`isBootstrapStart`), initialize speaker playback + vocal RMS meter
      // immediately at t=0ms BEFORE awaiting `getUserMedia` so the greeting plays out loud and the
      // Spirit Orb pulses with voice energy even while a browser mic permission prompt is open.
      if (isBootstrapStart && !useWebRtcPrimary) {
        ensureVocalMeterStarted();
        void activateWebSocketFallback('bootstrap_immediate_output', false);
      }

      // Wait briefly for any previous AudioContext.close() to settle before calling getUserMedia()
      if (!claimedPrewarm && closingAudioCtxPromiseRef.current) {
        await Promise.race([
          closingAudioCtxPromiseRef.current,
          new Promise<void>((resolve) => setTimeout(resolve, 180)),
        ]);
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      }

      let stream: MediaStream;
      try {
        if (
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices?.getUserMedia
        ) {
          throw new Error('Microphone capture is not available in this environment.');
        }
        if (claimedPrewarm && !claimedPrewarm.cancelled) {
          stream = claimedPrewarm.stream ?? (await claimedPrewarm.promise);
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS },
          });
        }
      } catch (err) {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        if (isBootstrapStart) {
          // Graceful degradation when mic permission is denied or unavailable during first-boot:
          // preserve the open Live WebSocket, speaker audio output, and subtitles so the user
          // hears the greeting and can reply via the bottom capsule composer without getting stuck.
          sendClientAudioDiag('mic_denied_bootstrap_fallback');
          ensureVocalMeterStarted();
          void activateWebSocketFallback('bootstrap_mic_denied', useWebRtcPrimary);
          return;
        }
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
      micDisconnectCleanupRef.current = attachMicDisconnectRecovery({
        initialStream: stream,
        mediaDevices: navigator.mediaDevices,
        isActive: () => startEpochRef.current === myEpoch && mountedRef.current,
        onStreamReplaced: async (nextStream, _prevStream, reason) => {
          mediaStreamRef.current = nextStream;
          if (transportModeRef.current === 'webrtc') {
            if (webrtcClientRef.current) {
              await webrtcClientRef.current.replaceLocalMediaStream(nextStream);
            }
            const pCtx = passiveMicCtxRef.current;
            const pAnalyser = passiveMicAnalyserRef.current;
            if (pCtx && pCtx.state !== 'closed' && pAnalyser) {
              if (passiveMicSourceRef.current) {
                try {
                  passiveMicSourceRef.current.disconnect();
                } catch {
                  // Ignore
                }
              }
              const nextPassiveSource = pCtx.createMediaStreamSource(nextStream);
              nextPassiveSource.connect(pAnalyser);
              passiveMicSourceRef.current = nextPassiveSource;
            }
          } else {
            const fCtx = fallbackCtxRef.current;
            if (fCtx && fCtx.state !== 'closed') {
              if (micSourceRef.current) {
                try {
                  micSourceRef.current.disconnect();
                } catch {
                  // Ignore
                }
              }
              const nextMicSource = fCtx.createMediaStreamSource(nextStream);
              if (workletNodeRef.current) {
                nextMicSource.connect(workletNodeRef.current);
              }
              if (legacyProcessorRef.current) {
                nextMicSource.connect(legacyProcessorRef.current);
              }
              micSourceRef.current = nextMicSource;
            }
          }
          sendClientAudioDiag('mic_recovered', `reason=${reason}`);
        },
        onRecoveryFailed: (err, reason) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          sendClientAudioDiag('mic_disconnected', `reason=${reason}`);
          releaseAllResources();
          abortUnfinishedSpatialDeliverable();
          setLiveCanvasActivity({ phase: 'idle' });
          setStatus('error');
          setVoiceLevel(0);
          setActiveTransport(null);
          setErrorCode('mic_disconnected');
          setError(
            err instanceof Error && err.message ? err.message : 'Microphone was disconnected.',
          );
        },
      });

      if (useWebRtcPrimary) {
        webrtcReadyToListenRef.current = false;
        pendingEarlyPreRollWavRef.current = null;
        const supportsFastPreRollTextTurn = targetModel !== 'gemini-live-duplex-1';
        // Start capturing pre-connect speech IMMEDIATELY at t=0ms (BEFORE even waiting for WS/SDP)
        // so words spoken right after clicking the Spirit Orb ("晚上好") are transcribed in parallel
        // via `gemini-transcribe-1` during handshake and injected at 0 ms on `interaction.connected`.
        let preRollBridge: WebRtcPreRollAudioBridge | null = null;
        if (AudioCtxCtor) {
          try {
            const pCtx = new AudioCtxCtor();
            passiveMicCtxRef.current = pCtx;
            attachAudioContextResumeGuard(pCtx, {
              isActive: () =>
                startEpochRef.current === myEpoch &&
                mountedRef.current &&
                passiveMicCtxRef.current === pCtx,
              onStateChange: () => {
                sendClientAudioDiag('passive_ctx_state');
              },
            });
            preRollBridge = new WebRtcPreRollAudioBridge({
              audioCtx: pCtx,
              rawMicStream: stream,
              ...(supportsFastPreRollTextTurn
                ? {
                    onEarlySpeechReady: ({ wavBase64, frames, durationMs }) => {
                      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
                      if (transportModeRef.current !== 'webrtc') return;
                      const sent = sendJsonSafe({
                        type: 'webrtc.preroll_audio',
                        audioBase64: wavBase64,
                      });
                      if (!sent) {
                        pendingEarlyPreRollWavRef.current = wavBase64;
                      }
                      sendClientAudioDiag(
                        'preroll_early_stt',
                        `frames=${frames} durMs=${durationMs}`,
                      );
                    },
                  }
                : {}),
            });
            webrtcPreRollBridgeRef.current = preRollBridge;
          } catch {
            // Fall back to direct mic stream without pre-roll bridge if WebAudio fails
            preRollBridge = null;
          }
        }

        // Wait for local loopback control WS to open (typically <5ms) before sending SDP offer
        const wsReady =
          ws.readyState === WebSocket.OPEN ? true : await wsOpenPromise;
        if (!wsReady || startEpochRef.current !== myEpoch || !mountedRef.current) return;

        const webrtcSink = new WebRtcAudioPlaybackSink(readPersistedLiveVoiceVolume());
        webrtcSinkRef.current = webrtcSink;
        syncWebRtcNarrationGuardMute();

        const webrtcClient = new GeminiLiveWebRtcClient({
          mediaStream: stream,
          ...(preRollBridge ? { initialOutboundStream: preRollBridge.outboundStream } : {}),
          audioSink: webrtcSink,
          sendSignaling: sendJsonSafe,
          turnBasedBargeIn: targetModel !== 'gemini-live-duplex-1',
          onImmediateBargeIn: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            const now = Date.now();
            if (remoteSpeakingRef.current) {
              remoteSpeakingRef.current = false;
              handlePlaybackActiveTransition(false);
            }
            if (now - lastBargeInAppliedAtRef.current >= 250) {
              lastBargeInAppliedAtRef.current = now;
              audioDiagRef.current.bargeInCount += 1;
              assistantTurnFinalRef.current = true;
              assistantTranscriptStateRef.current = {
                ...assistantTranscriptStateRef.current,
                turnFinal: true,
              };
              finalizeAssistantCaption();
              setStatus('listening');
              sendClientAudioDiag('barge_in', `reason=dc_${reason}`);
            }
          },
          onDataChannelOpen: ({ renegotiated }) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            setActiveTransport('webrtc');
            sendClientAudioDiag(
              renegotiated ? 'webrtc_renegotiated' : 'webrtc_connected',
              `prewarm=${Boolean(claimedPrewarm)}`,
            );
          },
          onReadyToListen: ({ renegotiated, reason }) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            webrtcReadyToListenRef.current = true;
            setStatus((prev) =>
              isOutputCurrentlyActive() ? 'speaking' : prev === 'error' ? prev : 'listening',
            );
            if (renegotiated) return;
            const bridge = webrtcPreRollBridgeRef.current;
            if (!bridge) return;
            const sender = webrtcClientRef.current?.getAudioSender() ?? null;
            if (supportsFastPreRollTextTurn) {
              pendingEarlyPreRollWavRef.current = null;
              const result = bridge.commitForFastTranscribe(sender);
              sendJsonSafe({
                type: 'webrtc.preroll_commit',
                mode: result.mode,
                ...(result.wavBase64 ? { audioBase64: result.wavBase64 } : {}),
              });
              sendClientAudioDiag(
                'preroll_commit',
                `reason=${reason} mode=${result.mode} frames=${result.frames} durMs=${result.durationMs}`,
              );
              return;
            }
            const result = bridge.commitToSender(sender);
            sendClientAudioDiag(
              'preroll_commit',
              `reason=${reason} speech=${result.replayedSpeech} frames=${result.frames} durMs=${result.durationMs}`,
            );
          },
          onFallbackNeeded: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            supervisor.beginFallbackToWebSocket(reason);
            void activateWebSocketFallback(reason, true);
          },
          onRuntimeError: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            releaseAllResources();
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
            setStatus('error');
            setVoiceLevel(0);
            setActiveTransport(null);
            setErrorCode('webrtc_disconnected');
            setError(`Live WebRTC connection lost (${reason}).`);
          },
        });
        webrtcClientRef.current = webrtcClient;
        void webrtcClient.start();
      } else {
        await activateWebSocketFallback(
          resolvePreferredLiveTransport() === 'websocket'
            ? 'preferred_websocket'
            : 'webrtc_unsupported',
          false,
        );
        if (fallbackCtxRef.current && fallbackCtxRef.current.state !== 'closed') {
          attachFallbackMicStream(fallbackCtxRef.current, stream);
        }
      }

      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;

      ensureVocalMeterStarted();
    },
    [
      configured,
      enqueueFallbackOutputAudioChunk,
      finalizeAssistantCaption,
      handlePlaybackActiveTransition,
      isOutputCurrentlyActive,
      onOpenAgentSettings,
      preferredModel,
      releaseAllResources,
      sampleCurrentSpeakerRms,
      sendClientAudioDiag,
      sessionId,
      status,
      teardownWebRtcPrimaryOnly,
      syncWebRtcNarrationGuardMute,
      updateAssistantCaption,
      updateUserCaption,
    ],
  );

  // Keep active Live Voice socket synced with open Spatial Canvas interactive apps & live app events
  useEffect(() => {
    const syncContext = () => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const ready = getSpatialDeliverables().filter((d) =>
        Boolean(d.previewUrl || d.html || d.document),
      );
      const cur = ready[ready.length - 1] ?? null;
      try {
        if (cur) {
          sock.send(
            JSON.stringify({
              type: 'app.context',
              active: true,
              outputId: cur.outputId,
              kind: cur.kind,
              title: cur.title || cur.document?.title || 'Interactive App',
              cards: ready.map((d) => ({
                outputId: d.outputId,
                kind: d.kind,
                title: d.title || d.document?.title || 'Interactive Card',
              })),
            }),
          );
        } else {
          sock.send(JSON.stringify({ type: 'app.context', active: false, cards: [] }));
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
      preferredModel === 'gemini-live-duplex-1' ? 'gemini-live-1' : 'gemini-live-duplex-1';
    setPreferredModel(nextModel);
  }, [preferredModel, setPreferredModel]);

  const setListeningMode = useCallback(
    (mode: VoiceListeningMode, reason?: string) => {
      stepWebRtcNarrationGuard(narrationGuardRef.current, {
        type: 'listening_mode',
        mode,
        fromClient: true,
      });
      setListeningModeState(mode);
      syncWebRtcNarrationGuardMute();
      const sock = wsRef.current;
      if (sock && sock.readyState === WebSocket.OPEN) {
        try {
          sock.send(
            JSON.stringify({
              type: 'voice.listening_mode',
              mode,
              ...(reason ? { reason } : {}),
            }),
          );
        } catch {
          // Ignore send race
        }
      }
    },
    [syncWebRtcNarrationGuardMute],
  );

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

  const sendTextTurn = useCallback(
    (text: string, opts?: { muteReplyAudio?: boolean }): boolean => {
      const clean = text.trim();
      const sock = wsRef.current;
      if (!clean || !sock || sock.readyState !== WebSocket.OPEN) return false;
      stepWebRtcNarrationGuard(narrationGuardRef.current, { type: 'text_input' });
      syncWebRtcNarrationGuardMute();
      try {
        sock.send(
          JSON.stringify({
            type: 'text.input',
            text: clean,
            muteReplyAudio: opts?.muteReplyAudio ?? silentModeRef.current,
          }),
        );
        if (bootstrapActiveRef.current) {
          setBootstrapSignal((prev) => ({
            ...prev,
            userInteractionCount: prev.userInteractionCount + 1,
          }));
        }
        return true;
      } catch {
        return false;
      }
    },
    [syncWebRtcNarrationGuardMute],
  );

  const setOutputMuted = useCallback((muted: boolean) => {
    silentModeRef.current = muted;
    setSilentMode(muted);
    const sock = wsRef.current;
    if (sock && sock.readyState === WebSocket.OPEN) {
      try {
        sock.send(JSON.stringify({ type: 'audio.mute_output', muted }));
      } catch {
        // Ignore send race
      }
    }
  }, []);

  const sendBootstrapProgress = useCallback((ready: boolean): boolean => {
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    try {
      sock.send(JSON.stringify({ type: 'bootstrap.progress', ready }));
      return true;
    } catch {
      return false;
    }
  }, []);

  const sendBootstrapStageCue = useCallback(
    (cue: 'ready' | 'quiet_pause' | 'mission_running', mission?: string): boolean => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return false;
      try {
        sock.send(
          JSON.stringify({
            type: 'bootstrap.stage_cue',
            cue,
            ...(mission ? { mission } : {}),
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const launchBootstrapMission = useCallback(
    (instruction: string, label?: string): boolean => {
      const cleanInstruction = instruction.trim();
      const sock = wsRef.current;
      if (!cleanInstruction || !sock || sock.readyState !== WebSocket.OPEN) return false;
      try {
        sock.send(
          JSON.stringify({
            type: 'bootstrap.launch_mission',
            instruction: cleanInstruction,
            ...(label?.trim() ? { label: label.trim() } : {}),
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const completeBootstrap = useCallback(() => {
    bootstrapActiveRef.current = false;
    const sock = wsRef.current;
    if (sock && sock.readyState === WebSocket.OPEN) {
      try {
        sock.send(JSON.stringify({ type: 'bootstrap.complete' }));
      } catch {
        // Ignore send race
      }
    }
  }, []);

  const active =
    status === 'connecting' || status === 'listening' || status === 'speaking';

  return useMemo(
    () => ({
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
      liveActivityPhase,
      error,
      errorCode,
      activeModel,
      activeTransport,
      listeningMode,
      setListeningMode,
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
      prepareBootstrapAudio,
      cancelBootstrapAudioPrep,
      sendTextTurn,
      setOutputMuted,
      sendBootstrapProgress,
      sendBootstrapStageCue,
      launchBootstrapMission,
      completeBootstrap,
      bootstrapSignal,
      silentMode,
    }),
    [
      active,
      activeModel,
      activeTransport,
      assistantCaption,
      bootstrapSignal,
      cancelBootstrapAudioPrep,
      cancelPrewarmMic,
      caption,
      clearLiveOutput,
      completeBootstrap,
      error,
      errorCode,
      launchBootstrapMission,
      liveActivityPhase,
      liveOutput,
      liveSources,
      listeningMode,
      preferredModel,
      preferredVoice,
      prepareBootstrapAudio,
      prewarmMic,
      recentToolCall,
      sendBootstrapProgress,
      sendBootstrapStageCue,
      sendTextTurn,
      setListeningMode,
      setOutputMuted,
      setPreferredModel,
      silentMode,
      start,
      status,
      stop,
      subtitleStyle,
      toggle,
      togglePreferredModel,
      turnTranscript,
      userCaption,
      voiceLevel,
    ],
  );
}
