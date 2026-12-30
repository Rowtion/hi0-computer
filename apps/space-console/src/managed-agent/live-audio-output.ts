/**
 * Production browser audio output sinks for Hi0 Live Voice:
 *
 * 1. `WebRtcAudioPlaybackSink` (Primary — Google Gemini Live Native WebRTC):
 *    Binds remote Opus audio tracks directly to a real DOM `<audio autoplay playsinline>` element
 *    so Chromium / WebKit's native C++ AEC3 engine cancels speaker playback sample-for-sample from
 *    `getUserMedia({ echoCancellation: true })`. Uses a strictly passive `AnalyserNode` (NEVER
 *    connected to `ctx.destination`) solely for visual Spirit Orb vocal animation.
 *
 * 2. `LoopbackWebRtcPcmSink` (Automatic Fallback — WebSocket PCM with Native Chromium AEC3):
 *    When external UDP/ICE WebRTC is blocked (e.g. HTTP-only proxy without UDP TUN), decodes
 *    24 kHz PCM chunks inside a lock-free `AudioWorklet` ring-buffer player (0 ms barge-in flush,
 *    smooth resampling, click-free micro-fades) and routes audio through a zero-network localhost
 *    `RTCPeerConnection` loopback (`pc1 <-> pc2`) into a real DOM `<audio>` element. Routing WebAudio
 *    through a WebRTC `<audio>` sink solves Chromium Bug #687574 and activates real browser C++ AEC3
 *    without fragile JS RMS echo gates or macOS CoreAudio `AudioContext.destination` muting.
 */

import {
  computeRmsEnergy,
  startLiveMicCapture,
  type LiveMicCaptureController,
} from './live-mic-capture';

export type LiveAudioOutputRoute =
  | 'webrtc_remote'
  | 'webrtc_loopback'
  | 'direct_destination';

const LIVE_PCM_PLAYER_WORKLET_URL = '/worklets/live-pcm-player.js';
/** Grace window for transient loopback ICE `disconnected` before falling back to `direct_destination`. */
const LOOPBACK_ICE_DISCONNECTED_GRACE_MS = 2_500;
export const PCM_PREBUFFER_TARGET_MS = 140;
export const PCM_PREBUFFER_SAMPLES_24K = 3_360;
export const PCM_PREBUFFER_TIMEOUT_MS = 180;

/**
 * Returns `true` for Gemini Live's leading `<= 4`-byte (<= 2-sample) all-zero 24 kHz PCM chunks
 * that precede real vocal onset and must be dropped before TTFA measurement & audio playback.
 */
export function isLeadingZeroPcmChunk(
  pcm: Uint8Array | Int16Array | Float32Array | ArrayBuffer,
): boolean {
  if (pcm instanceof ArrayBuffer) {
    if (pcm.byteLength === 0 || pcm.byteLength > 4) return false;
    const view = new Uint8Array(pcm);
    for (let i = 0; i < view.length; i += 1) {
      if (view[i] !== 0) return false;
    }
    return true;
  }
  if (pcm instanceof Float32Array) {
    if (pcm.length === 0 || pcm.length > 2) return false;
    for (let i = 0; i < pcm.length; i += 1) {
      if (Math.abs(pcm[i]!) >= 1e-6) return false;
    }
    return true;
  }
  if (pcm instanceof Int16Array) {
    if (pcm.byteLength === 0 || pcm.byteLength > 4) return false;
    for (let i = 0; i < pcm.length; i += 1) {
      if (pcm[i] !== 0) return false;
    }
    return true;
  }
  if (pcm.byteLength === 0 || pcm.byteLength > 4) return false;
  for (let i = 0; i < pcm.length; i += 1) {
    if (pcm[i] !== 0) return false;
  }
  return true;
}

/**
 * Deterministic sample-count (`120ms` = 2,880 samples @ 24 kHz) + `180ms` timeout dual-threshold
 * `Prebuffer` state machine (mirroring `live-pcm-player.js` AudioWorkletProcessor) with automatic
 * re-prebuffering on hardware underrun.
 */
export class PcmPrebufferGate {
  readonly sampleRateHz: number;
  readonly targetSamples: number;
  readonly timeoutMs: number;

  private bufferedSamples = 0;
  private firstChunkAtMs: number | null = null;
  private playing = false;
  private underrunCount = 0;

  constructor(options?: { sampleRateHz?: number; targetMs?: number; timeoutMs?: number }) {
    this.sampleRateHz = options?.sampleRateHz ?? 24_000;
    const targetMs = options?.targetMs ?? PCM_PREBUFFER_TARGET_MS;
    this.targetSamples = Math.max(1, Math.round((this.sampleRateHz * targetMs) / 1000));
    this.timeoutMs = options?.timeoutMs ?? PCM_PREBUFFER_TIMEOUT_MS;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get bufferedSampleCount(): number {
    return this.bufferedSamples;
  }

  get underruns(): number {
    return this.underrunCount;
  }

  pushSamples(count: number, nowMs: number): boolean {
    if (count <= 0) return this.playing;
    if (this.firstChunkAtMs === null) {
      this.firstChunkAtMs = nowMs;
    }
    this.bufferedSamples += count;
    if (!this.playing && this.bufferedSamples >= this.targetSamples) {
      this.playing = true;
    }
    return this.playing;
  }

  pollTimeout(nowMs: number): boolean {
    if (
      !this.playing &&
      this.bufferedSamples > 0 &&
      this.firstChunkAtMs !== null &&
      nowMs - this.firstChunkAtMs >= this.timeoutMs
    ) {
      this.playing = true;
    }
    return this.playing;
  }

  consumeSamples(count: number): { played: number; underrun: boolean } {
    if (!this.playing || count <= 0) {
      return { played: 0, underrun: false };
    }
    if (this.bufferedSamples >= count) {
      this.bufferedSamples -= count;
      return { played: count, underrun: false };
    }
    const played = this.bufferedSamples;
    this.bufferedSamples = 0;
    this.playing = false;
    this.firstChunkAtMs = null;
    this.underrunCount += 1;
    return { played, underrun: true };
  }

  flush(): void {
    this.bufferedSamples = 0;
    this.firstChunkAtMs = null;
    this.playing = false;
  }
}
const PRE_ROLL_TARGET_RATE_HZ = 16_000;
const PRE_ROLL_MAX_FRAMES = 500; // 10s @ 20ms (16kHz mono Int16LE = 320 KB cap)
const PRE_ROLL_SPEECH_RMS_THRESHOLD = 0.012;
const PRE_ROLL_MIN_VOICED_FRAMES = 4; // ~80ms voiced speech (filters transient mouse clicks)
const PRE_ROLL_EARLY_SILENCE_FRAMES = 22; // ~440ms silence triggers parallel STT during WebRTC handshake
const PRE_ROLL_MAX_EARLY_EMITS = 2;

function clampVolume(volume: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1.0));
}

/**
 * True on Apple WebKit engines (macOS `WKWebView` / Safari / iOS WebKit) — excludes Chromium
 * (`Chrome`, `Chromium`, `Edg`, `CriOS`).
 *
 * Apple WebKit routes `AudioContext.destination` natively through CoreAudio `VoiceProcessingIO`
 * (hardware AEC) when `getUserMedia({ echoCancellation: true })` is active, so it does NOT suffer
 * from Chromium Bug #687574. Conversely, same-page localhost `RTCPeerConnection` loopback in
 * macOS `WKWebView` obfuscates host candidates to `.local` mDNS and stalls at `checking` with 0
 * transmitted audio bytes — so Apple WebKit MUST use lossless `direct_destination`.
 */
function isAppleWebKitBrowser(): boolean {
  if (typeof window !== 'undefined') {
    const nativePlatform = (
      window as unknown as { hi0Native?: { platform?: string } }
    ).hi0Native?.platform;
    if (nativePlatform === 'macos') return true;
  }
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (!/AppleWebKit/i.test(ua)) return false;
  if (/Chrome|Chromium|Edg|CriOS|FxiOS|OPR|Android/i.test(ua)) return false;
  return true;
}

/** Creates an off-layout DOM `<audio>` element bound into `document.body` for native browser AEC3 output. */
function createAttachedLiveAudioElement(initialVolume: number): HTMLAudioElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  const el = document.createElement('audio');
  el.autoplay = true;
  (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
  el.muted = false;
  el.volume = clampVolume(initialVolume);
  el.setAttribute('data-hi0-live-audio', 'true');
  el.style.position = 'fixed';
  el.style.width = '0';
  el.style.height = '0';
  el.style.opacity = '0';
  el.style.pointerEvents = 'none';
  document.body.appendChild(el);
  return el;
}

function disposeLiveAudioElement(el: HTMLAudioElement | null): void {
  if (!el) return;
  try {
    el.pause();
  } catch {
    // Ignore pause race
  }
  try {
    el.srcObject = null;
  } catch {
    // Ignore detach race
  }
  try {
    el.remove();
  } catch {
    // Ignore DOM detach race
  }
}

interface WebRtcAudioPlaybackSinkOptions {
  onPlaybackBlockedChange?: (blocked: boolean, error?: unknown) => void;
}

/** True when a browser rejects `HTMLAudioElement.play()` due to autoplay policy gating. */
export function isAudioAutoplayBlockedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'NotAllowedError';
}

/**
 * Retries blocked `<audio>` playback on active WebRTC / loopback sinks and resumes any
 * suspended/interrupted `AudioContext`s synchronously within a user-gesture click handler
 * before awaiting completion. Returns `true` only when active sinks play and all resumed
 * `AudioContext` instances reach `running`.
 */
export async function resumeBlockedVoicePlayback(opts: {
  webrtcSink?: Pick<WebRtcAudioPlaybackSink, 'resumePlayback'> | null;
  fallbackSink?: Pick<LoopbackWebRtcPcmSink, 'resumePlayback'> | null;
  audioContexts?: ReadonlyArray<Pick<AudioContext, 'state' | 'resume'> | null | undefined>;
}): Promise<boolean> {
  const resumePromises: Promise<unknown>[] = [];
  const resumedContexts: Array<Pick<AudioContext, 'state' | 'resume'>> = [];
  if (opts.audioContexts) {
    for (const ctx of opts.audioContexts) {
      if (ctx && (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted')) {
        resumedContexts.push(ctx);
        try {
          resumePromises.push(Promise.resolve(ctx.resume()).catch(() => undefined));
        } catch {
          // Ignore synchronous AudioContext resume race; state check below will reflect failure
        }
      }
    }
  }
  const webrtcPromise = opts.webrtcSink
    ? opts.webrtcSink.resumePlayback()
    : Promise.resolve(true);
  const fallbackPromise = opts.fallbackSink
    ? opts.fallbackSink.resumePlayback()
    : Promise.resolve(true);
  const [webrtcPlayed, fallbackPlayed] = await Promise.all([
    webrtcPromise,
    fallbackPromise,
    Promise.all(resumePromises),
  ]);
  const contextsRunning = resumedContexts.every((ctx) => ctx.state === 'running');
  return webrtcPlayed && fallbackPlayed && contextsRunning;
}

/**
 * Attempts to resume a stalled `AudioContext` and reports `true` if it fails to reach
 * `running` (including when a browser leaves a non-gesture `resume()` promise pending).
 */
export async function probeStalledAudioContext(
  ctx: Pick<AudioContext, 'state' | 'resume'>,
  timeoutMs = 150,
): Promise<boolean> {
  if (ctx.state === 'closed') return false;
  if (ctx.state === 'running') return false;
  let resumePromise: Promise<unknown>;
  try {
    resumePromise = Promise.resolve(ctx.resume()).catch(() => undefined);
  } catch {
    return (ctx.state as string) !== 'running' && (ctx.state as string) !== 'closed';
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([resumePromise, timeoutPromise]);
  if (timer) {
    clearTimeout(timer);
  }
  return (ctx.state as string) !== 'running' && (ctx.state as string) !== 'closed';
}

/**
 * Primary native WebRTC playback sink:
 * Plays Google Gemini Live's remote Opus track directly through `<audio>` (full browser C++ AEC3)
 * and reads RMS passively for visual Spirit Orb animation without routing audio into `ctx.destination`.
 */
export class WebRtcAudioPlaybackSink {
  readonly route: LiveAudioOutputRoute = 'webrtc_remote';
  private audioEl: HTMLAudioElement | null;
  private remoteStream: MediaStream | null = null;
  private meterCtx: AudioContext | null = null;
  private meterSource: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuf: Float32Array | null = null;
  private volume: number;
  private suppressedForBargeIn = false;
  private playbackBlocked = false;
  private readonly onPlaybackBlockedChange?: (blocked: boolean, error?: unknown) => void;
  private bargeInDrainTimer: ReturnType<typeof setInterval> | null = null;
  private bargeInSafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private bargeInFadeTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(initialVolume: number, options?: WebRtcAudioPlaybackSinkOptions) {
    this.volume = clampVolume(initialVolume);
    this.onPlaybackBlockedChange = options?.onPlaybackBlockedChange;
    this.audioEl = createAttachedLiveAudioElement(this.volume);
  }

  get currentVolume(): number {
    return this.volume;
  }

  get isSuppressedForBargeIn(): boolean {
    return this.suppressedForBargeIn;
  }

  get isPlaybackBlocked(): boolean {
    return this.playbackBlocked;
  }

  get audioElement(): HTMLAudioElement | null {
    return this.audioEl;
  }

  private setPlaybackBlocked(blocked: boolean, error?: unknown): void {
    if (this.playbackBlocked === blocked) return;
    this.playbackBlocked = blocked;
    this.onPlaybackBlockedChange?.(blocked, error);
  }

  attachRemoteStream(stream: MediaStream): void {
    if (this.disposed) return;
    this.remoteStream = stream;
    if (!this.audioEl) {
      this.audioEl = createAttachedLiveAudioElement(this.suppressedForBargeIn ? 0 : this.volume);
    }
    if (this.audioEl) {
      this.audioEl.volume = this.suppressedForBargeIn ? 0 : this.volume;
      if (this.audioEl.srcObject !== stream) {
        this.audioEl.srcObject = stream;
      }
      try {
        const playRes = this.audioEl.play();
        if (playRes && typeof playRes.then === 'function') {
          void playRes.then(
            () => {
              if (!this.disposed) {
                this.setPlaybackBlocked(false);
              }
            },
            (err: unknown) => {
              if (!this.disposed && isAudioAutoplayBlockedError(err)) {
                this.setPlaybackBlocked(true, err);
              }
            },
          );
        } else {
          this.setPlaybackBlocked(false);
        }
      } catch (err: unknown) {
        if (isAudioAutoplayBlockedError(err)) {
          this.setPlaybackBlocked(true, err);
        }
      }
    }

    // Attach a strictly passive AnalyserNode (NOT connected to ctx.destination) for Orb vocal level
    this.attachPassiveMeter(stream);
  }

  /**
   * Retries `audioEl.play()` and resumes any suspended passive meter `AudioContext`
   * within a user click gesture. Clears blocked state once playback succeeds.
   */
  async resumePlayback(): Promise<boolean> {
    if (this.disposed) return false;
    const meterResume =
      this.meterCtx && this.meterCtx.state === 'suspended'
        ? Promise.resolve(this.meterCtx.resume()).catch(() => undefined)
        : null;

    if (!this.audioEl) {
      if (meterResume) await meterResume;
      if (!this.disposed) {
        this.setPlaybackBlocked(false);
      }
      return !this.disposed;
    }

    try {
      const playRes = this.audioEl.play();
      if (playRes && typeof playRes.then === 'function') {
        await playRes;
      }
      if (meterResume) await meterResume;
      if (!this.disposed) {
        this.setPlaybackBlocked(false);
      }
      return !this.disposed;
    } catch (err: unknown) {
      if (meterResume) await meterResume;
      if (!this.disposed && isAudioAutoplayBlockedError(err)) {
        this.setPlaybackBlocked(true, err);
      }
      return false;
    }
  }

  private attachPassiveMeter(stream: MediaStream): void {
    if (this.disposed || typeof window === 'undefined') return;
    const AudioCtxCtor = window.AudioContext;
    if (!AudioCtxCtor) return;

    this.teardownPassiveMeter();
    try {
      const ctx = new AudioCtxCtor();
      if (ctx.state !== 'running') {
        void ctx.resume().catch(() => undefined);
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);
      // Intentionally NEVER connect `analyser` to `ctx.destination`!
      this.meterCtx = ctx;
      this.meterSource = source;
      this.analyser = analyser;
      this.analyserBuf = new Float32Array(analyser.fftSize);
    } catch {
      this.teardownPassiveMeter();
    }
  }

  private teardownPassiveMeter(): void {
    if (this.meterSource) {
      try {
        this.meterSource.disconnect();
      } catch {
        // Ignore
      }
      this.meterSource = null;
    }
    if (this.analyser) {
      try {
        this.analyser.disconnect();
      } catch {
        // Ignore
      }
      this.analyser = null;
    }
    this.analyserBuf = null;
    if (this.meterCtx) {
      const ctx = this.meterCtx;
      this.meterCtx = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => undefined);
      }
    }
  }

  private clearBargeInReleaseTimers(): void {
    if (this.bargeInFadeTimer) {
      clearInterval(this.bargeInFadeTimer);
      this.bargeInFadeTimer = null;
    }
    if (this.bargeInDrainTimer) {
      clearInterval(this.bargeInDrainTimer);
      this.bargeInDrainTimer = null;
    }
    if (this.bargeInSafetyTimer) {
      clearTimeout(this.bargeInSafetyTimer);
      this.bargeInSafetyTimer = null;
    }
  }

  /**
   * Smooth 15ms click-free fade-out barge-in cut-off for WebRTC remote playback (`output.interrupted`):
   * Ramps `audioEl.volume` smoothly to 0 over 15ms so Chromium's NetEQ jitter buffer drains any
   * already-received burst packets silently without an abrupt click, then AUTOMATICALLY restores
   * volume as soon as NetEQ drains to silence (or max 1.2s / next `output.audio.start`).
   */
  suppressForBargeIn(): void {
    if (this.disposed) return;
    this.suppressedForBargeIn = true;
    this.clearBargeInReleaseTimers();
    if (this.audioEl) {
      const startVol = this.audioEl.volume;
      if (startVol <= 0.01) {
        this.audioEl.volume = 0;
      } else {
        // 2-step click-free ramp completing in <= 6ms (smooth drop, zero audio click)
        this.audioEl.volume = startVol * 0.4;
        let done = false;
        this.bargeInFadeTimer = setInterval(() => {
          if (this.bargeInFadeTimer) {
            clearInterval(this.bargeInFadeTimer);
            this.bargeInFadeTimer = null;
          }
          if (done || this.disposed || !this.suppressedForBargeIn || !this.audioEl) {
            return;
          }
          done = true;
          this.audioEl.volume = 0;
        }, 4);
      }
    }
    let quietTicks = 0;
    if (this.analyser && this.remoteStream) {
      this.bargeInDrainTimer = setInterval(() => {
        if (this.disposed || !this.suppressedForBargeIn) {
          this.clearBargeInReleaseTimers();
          return;
        }
        const rawRms = this.sampleRawSpeakerRms();
        if (rawRms < 0.004) {
          quietTicks += 1;
          if (quietTicks >= 3) {
            this.resumeForModelAudio();
          }
        } else {
          quietTicks = 0;
        }
      }, 40);
    }
    this.bargeInSafetyTimer = setTimeout(() => {
      this.resumeForModelAudio();
    }, 1_200);
  }

  /** Restores normal playback volume immediately when the next model turn begins or NetEQ drains. */
  resumeForModelAudio(): void {
    this.clearBargeInReleaseTimers();
    if (this.disposed || !this.suppressedForBargeIn) return;
    this.suppressedForBargeIn = false;
    if (this.audioEl) {
      this.audioEl.volume = this.volume;
    }
  }

  setVolume(volume: number): void {
    this.volume = clampVolume(volume);
    if (this.suppressedForBargeIn && this.bargeInFadeTimer) {
      clearInterval(this.bargeInFadeTimer);
      this.bargeInFadeTimer = null;
    }
    if (this.audioEl) {
      this.audioEl.volume = this.suppressedForBargeIn ? 0 : this.volume;
    }
  }

  /** Reads raw decoded NetEQ audio RMS directly from the remote MediaStream (unaffected by `audioEl.volume`). */
  sampleRawSpeakerRms(): number {
    if (!this.analyser || !this.remoteStream) return 0;
    let buf = this.analyserBuf;
    if (!buf || buf.length !== this.analyser.fftSize) {
      buf = new Float32Array(this.analyser.fftSize);
      this.analyserBuf = buf;
    }
    this.analyser.getFloatTimeDomainData(buf as Float32Array<ArrayBuffer>);
    return computeRmsEnergy(buf);
  }

  /** True when the remote WebRTC stream is actively outputting audible speech right now. */
  isAudiblyPlaying(): boolean {
    return !this.suppressedForBargeIn && this.sampleRawSpeakerRms() >= 0.012;
  }

  sampleSpeakerRms(): number {
    if (this.suppressedForBargeIn) return 0;
    return this.sampleRawSpeakerRms();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.setPlaybackBlocked(false);
    this.clearBargeInReleaseTimers();
    this.remoteStream = null;
    this.teardownPassiveMeter();
    disposeLiveAudioElement(this.audioEl);
    this.audioEl = null;
  }
}

export interface LoopbackWebRtcPcmSinkOptions {
  audioCtx: AudioContext;
  initialVolume: number;
  onPlaybackActiveChange?: (active: boolean) => void;
  onPlaybackBlockedChange?: (blocked: boolean, error?: unknown) => void;
  /** Optional grace window (ms) before promoting a stalled `disconnected` loopback peer to `direct_destination`. */
  iceDisconnectedGraceMs?: number;
}

/**
 * Fallback WebSocket PCM playback sink backed by:
 * - Real-time `AudioWorklet` ring-buffer player (`0 ms` barge-in flush, gapless resampling)
 * - Zero-network localhost `RTCPeerConnection` loopback (`pc1 <-> pc2`) into a DOM `<audio>` element
 *   so Chromium's C++ AEC3 cancels AI playback cleanly from the user's mic even over WebSockets.
 */
export class LoopbackWebRtcPcmSink {
  private readonly ctx: AudioContext;
  private readonly onPlaybackActiveChange?: (active: boolean) => void;
  private readonly onPlaybackBlockedChange?: (blocked: boolean, error?: unknown) => void;
  private readonly iceDisconnectedGraceMs: number;
  private readonly masterVolumeGain: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly analyserBuf: Float32Array;
  private readonly pendingBeforeWorklet: Array<{ samples: Float32Array; sampleRateHz: number }> = [];

  private workletNode: AudioWorkletNode | null = null;
  private workletUnavailable = false;
  private mediaDest: MediaStreamAudioDestinationNode | null = null;
  private pc1: RTCPeerConnection | null = null;
  private pc2: RTCPeerConnection | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private activeRoute: LiveAudioOutputRoute = 'direct_destination';
  private outputRouteReady = false;
  private cancelPendingLoopback: (() => void) | null = null;
  private loopbackDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackActive = false;
  private playbackBlocked = false;
  private workletBufferedMs = 0;
  private workletUnderrunCount = 0;
  private disposed = false;
  private volume: number;
  private fallbackNextPlaySec = 0;
  private readonly fallbackSources = new Set<AudioBufferSourceNode>();
  private ctxStateChangeListener: (() => void) | null = null;
  private audioPlayingListener: (() => void) | null = null;

  constructor(options: LoopbackWebRtcPcmSinkOptions) {
    this.ctx = options.audioCtx;
    this.onPlaybackActiveChange = options.onPlaybackActiveChange;
    this.onPlaybackBlockedChange = options.onPlaybackBlockedChange;
    const configuredGraceMs =
      typeof options.iceDisconnectedGraceMs === 'number' &&
      Number.isFinite(options.iceDisconnectedGraceMs)
        ? options.iceDisconnectedGraceMs
        : LOOPBACK_ICE_DISCONNECTED_GRACE_MS;
    this.iceDisconnectedGraceMs = Math.max(50, configuredGraceMs);
    this.volume = clampVolume(options.initialVolume);

    this.masterVolumeGain = this.ctx.createGain();
    this.masterVolumeGain.gain.value = this.volume;

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.5;
    this.analyserBuf = new Float32Array(this.analyser.fftSize);

    this.masterVolumeGain.connect(this.analyser);
    this.attachCtxStateListener();
  }

  get route(): LiveAudioOutputRoute {
    return this.activeRoute;
  }

  get currentVolume(): number {
    return this.volume;
  }

  get isPlaybackBlocked(): boolean {
    return this.playbackBlocked;
  }

  get audioElement(): HTMLAudioElement | null {
    return this.audioEl;
  }

  get underrunCount(): number {
    return this.workletUnderrunCount;
  }

  private setPlaybackBlocked(blocked: boolean, error?: unknown): void {
    if (this.playbackBlocked === blocked) return;
    this.playbackBlocked = blocked;
    this.onPlaybackBlockedChange?.(blocked, error);
  }

  private attachCtxStateListener(): void {
    if (typeof this.ctx.addEventListener !== 'function') return;
    const onStateChange = () => {
      if (this.disposed || !this.playbackBlocked || this.ctx.state !== 'running') return;
      if (!this.audioEl) {
        this.setPlaybackBlocked(false);
        return;
      }
      if (this.audioEl.paused === false) {
        this.setPlaybackBlocked(false);
        return;
      }
      try {
        const playRes = this.audioEl.play();
        if (playRes && typeof playRes.then === 'function') {
          void playRes.then(
            () => {
              if (!this.disposed && this.ctx.state === 'running') {
                this.setPlaybackBlocked(false);
              }
            },
            () => undefined,
          );
        } else if (!this.disposed && this.ctx.state === 'running') {
          this.setPlaybackBlocked(false);
        }
      } catch {
        // Remain blocked until user gesture unlocks playback
      }
    };
    this.ctxStateChangeListener = onStateChange;
    try {
      this.ctx.addEventListener('statechange', onStateChange);
    } catch {
      this.ctxStateChangeListener = null;
    }
  }

  private detachCtxStateListener(): void {
    if (this.ctxStateChangeListener && typeof this.ctx.removeEventListener === 'function') {
      try {
        this.ctx.removeEventListener('statechange', this.ctxStateChangeListener);
      } catch {
        // Ignore
      }
    }
    this.ctxStateChangeListener = null;
  }

  private attachAudioPlayingListener(audioEl: HTMLAudioElement): void {
    if (typeof audioEl.addEventListener !== 'function') return;
    const onPlaying = () => {
      if (!this.disposed && this.playbackBlocked && this.ctx.state === 'running') {
        this.setPlaybackBlocked(false);
      }
    };
    this.audioPlayingListener = onPlaying;
    try {
      audioEl.addEventListener('playing', onPlaying);
    } catch {
      this.audioPlayingListener = null;
    }
  }

  private detachAudioPlayingListener(audioEl: HTMLAudioElement | null): void {
    if (
      audioEl &&
      this.audioPlayingListener &&
      typeof audioEl.removeEventListener === 'function'
    ) {
      try {
        audioEl.removeEventListener('playing', this.audioPlayingListener);
      } catch {
        // Ignore
      }
    }
    this.audioPlayingListener = null;
  }

  /**
   * Retries `audioEl.play()` and resumes the underlying `AudioContext` synchronously
   * within a user click gesture. Clears blocked state only when playback succeeds and
   * `AudioContext` reaches `running`.
   */
  async resumePlayback(): Promise<boolean> {
    if (this.disposed || this.isCtxClosed()) return false;

    let ctxResumePromise: Promise<unknown> | null = null;
    if (this.ctx.state !== 'running') {
      try {
        ctxResumePromise = Promise.resolve(this.ctx.resume()).catch(() => undefined);
      } catch {
        ctxResumePromise = null;
      }
    }

    let playPromise: Promise<unknown> | null = null;
    let playSyncFailed = false;
    let playSyncErr: unknown = null;
    if (this.audioEl) {
      try {
        const playRes = this.audioEl.play();
        if (playRes && typeof playRes.then === 'function') {
          playPromise = playRes;
        }
      } catch (err: unknown) {
        playSyncFailed = true;
        playSyncErr = err;
      }
    }

    if (playSyncFailed) {
      if (ctxResumePromise) await ctxResumePromise;
      if (!this.disposed && isAudioAutoplayBlockedError(playSyncErr)) {
        this.setPlaybackBlocked(true, playSyncErr);
      }
      return false;
    }

    try {
      if (playPromise) {
        await playPromise;
      }
      if (ctxResumePromise) {
        await ctxResumePromise;
      }
      if (!this.disposed && !this.isCtxClosed() && this.ctx.state === 'running') {
        this.setPlaybackBlocked(false);
        return true;
      }
      return false;
    } catch (err: unknown) {
      if (ctxResumePromise) {
        await ctxResumePromise;
      }
      if (!this.disposed && isAudioAutoplayBlockedError(err)) {
        this.setPlaybackBlocked(true, err);
      }
      return false;
    }
  }

  isOutputActive(): boolean {
    return this.playbackActive || this.fallbackSources.size > 0;
  }

  /**
   * Estimated real playout latency (ms) until a PCM frame enqueued *now* reaches the speaker.
   * Combines the AudioWorklet ring-buffer / fallback AudioBufferSource backlog plus the
   * localhost WebRTC Opus/jitter overhead when `activeRoute === 'webrtc_loopback'`.
   */
  getEstimatedPlayoutLatencyMs(): number {
    if (this.disposed || this.isCtxClosed()) return 0;
    const routeOverheadMs = this.activeRoute === 'webrtc_loopback' ? 120 : 24;
    if (this.workletNode) {
      return Math.max(0, this.workletBufferedMs) + routeOverheadMs;
    }
    if (this.fallbackNextPlaySec > this.ctx.currentTime) {
      return Math.round((this.fallbackNextPlaySec - this.ctx.currentTime) * 1000) + routeOverheadMs;
    }
    return routeOverheadMs;
  }

  private isCtxClosed(): boolean {
    return this.ctx.state === 'closed';
  }

  /**
   * Initializes both the `AudioWorklet` ring-buffer player and the local WebRTC loopback `<audio>` sink.
   * Gracefully falls back to `ctx.destination` / `AudioBufferSourceNode` only when browser APIs are absent.
   */
  async init(): Promise<LiveAudioOutputRoute> {
    if (this.disposed || this.isCtxClosed()) {
      return this.activeRoute;
    }

    const [loopbackReady] = await Promise.all([
      this.setupLocalWebRtcLoopback(),
      this.setupPlayerWorklet(),
    ]);

    if (this.disposed || this.isCtxClosed()) {
      this.pendingBeforeWorklet.length = 0;
      this.outputRouteReady = false;
      if (this.workletNode) {
        try {
          this.workletNode.port.onmessage = null;
          this.workletNode.disconnect();
        } catch {
          // Ignore
        }
        this.workletNode = null;
      }
      this.teardownLoopbackOnly();
      return this.activeRoute;
    }

    if (!loopbackReady) {
      this.activeRoute = 'direct_destination';
      try {
        this.analyser.connect(this.ctx.destination);
      } catch {
        // Ignore
      }
      if (
        !this.disposed &&
        (this.ctx.state === 'suspended' || (this.ctx.state as string) === 'interrupted')
      ) {
        const stalled = await probeStalledAudioContext(this.ctx);
        if (!this.disposed && stalled) {
          this.setPlaybackBlocked(true);
        }
      }
    }

    this.outputRouteReady = true;
    this.drainPendingPcm();
    return this.activeRoute;
  }

  private promoteToDirectDestination(): void {
    if (this.disposed || this.isCtxClosed()) return;
    if (this.activeRoute === 'direct_destination') return;
    this.teardownLoopbackOnly();
    this.activeRoute = 'direct_destination';
    try {
      this.analyser.connect(this.ctx.destination);
    } catch {
      // Ignore
    }
    if (this.ctx.state === 'suspended' || (this.ctx.state as string) === 'interrupted') {
      void probeStalledAudioContext(this.ctx).then((stalled) => {
        if (this.disposed || this.isCtxClosed()) return;
        this.setPlaybackBlocked(stalled);
      });
    } else {
      this.setPlaybackBlocked(false);
    }
  }

  private clearLoopbackDisconnectedTimer(): void {
    if (this.loopbackDisconnectedTimer !== null) {
      clearTimeout(this.loopbackDisconnectedTimer);
      this.loopbackDisconnectedTimer = null;
    }
  }

  private teardownLoopbackOnly(): void {
    this.clearLoopbackDisconnectedTimer();
    if (this.mediaDest) {
      try {
        this.analyser.disconnect(this.mediaDest);
      } catch {
        // Ignore
      }
      try {
        for (const track of this.mediaDest.stream.getTracks()) {
          track.stop();
        }
      } catch {
        // Ignore
      }
      this.mediaDest = null;
    }
    if (this.pc1) {
      try {
        this.pc1.oniceconnectionstatechange = null;
        this.pc1.onconnectionstatechange = null;
        this.pc1.close();
      } catch {
        // Ignore
      }
      this.pc1 = null;
    }
    if (this.pc2) {
      try {
        this.pc2.oniceconnectionstatechange = null;
        this.pc2.onconnectionstatechange = null;
        this.pc2.close();
      } catch {
        // Ignore
      }
      this.pc2 = null;
    }
    this.detachAudioPlayingListener(this.audioEl);
    disposeLiveAudioElement(this.audioEl);
    this.audioEl = null;
  }

  private async setupLocalWebRtcLoopback(): Promise<boolean> {
    if (
      this.disposed ||
      isAppleWebKitBrowser() ||
      typeof RTCPeerConnection === 'undefined' ||
      typeof this.ctx.createMediaStreamDestination !== 'function' ||
      typeof document === 'undefined' ||
      !document.body
    ) {
      return false;
    }

    let pc1: RTCPeerConnection | null = null;
    let pc2: RTCPeerConnection | null = null;
    let audioEl: HTMLAudioElement | null = null;
    let mediaDest: MediaStreamAudioDestinationNode | null = null;
    let cancelLoopbackWait: () => void = () => undefined;
    const cleanupLocalLoopback = () => {
      if (pc1) {
        try {
          pc1.onicecandidate = null;
          pc1.oniceconnectionstatechange = null;
          pc1.onconnectionstatechange = null;
          pc1.close();
        } catch {
          // Ignore
        }
      }
      if (pc2) {
        try {
          pc2.onicecandidate = null;
          pc2.oniceconnectionstatechange = null;
          pc2.onconnectionstatechange = null;
          pc2.ontrack = null;
          pc2.close();
        } catch {
          // Ignore
        }
      }
      if (mediaDest) {
        try {
          for (const track of mediaDest.stream.getTracks()) {
            track.stop();
          }
        } catch {
          // Ignore
        }
      }
      disposeLiveAudioElement(audioEl);
    };
    try {
      mediaDest = this.ctx.createMediaStreamDestination();
      const tracks = mediaDest.stream.getAudioTracks();
      if (tracks.length === 0) {
        cleanupLocalLoopback();
        return false;
      }

      audioEl = createAttachedLiveAudioElement(1.0); // Volume already applied via `masterVolumeGain`
      if (!audioEl) {
        cleanupLocalLoopback();
        return false;
      }

      pc1 = new RTCPeerConnection({ iceServers: [] });
      pc2 = new RTCPeerConnection({ iceServers: [] });

      pc1.onicecandidate = (ev) => {
        if (ev.candidate && pc2 && pc2.signalingState !== 'closed') {
          void pc2.addIceCandidate(ev.candidate).catch(() => undefined);
        }
      };
      pc2.onicecandidate = (ev) => {
        if (ev.candidate && pc1 && pc1.signalingState !== 'closed') {
          void pc1.addIceCandidate(ev.candidate).catch(() => undefined);
        }
      };

      const isIceConnected = (pc: RTCPeerConnection | null): boolean => {
        if (!pc) return false;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        return ice === 'connected' || ice === 'completed' || conn === 'connected';
      };

      // Require BOTH `ontrack` AND real ICE media connection (when ICE state is implemented).
      // Treat autoplay `NotAllowedError` from `audioEl.play()` separately from ICE/setup failures
      // so Chromium retains the `webrtc_loopback` AEC3 route and surfaces the unlock prompt.
      const loopbackReady = new Promise<{ ok: boolean; blockedError?: unknown }>((resolve) => {
        let settled = false;
        let hasTrack = false;
        let playAttempted = false;
        let playOk = false;
        let autoplayBlockedError: unknown = undefined;
        const finish = (result: { ok: boolean; blockedError?: unknown }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this.cancelPendingLoopback === cancel) {
            this.cancelPendingLoopback = null;
          }
          resolve(result);
        };
        const cancel = () => finish({ ok: false });
        cancelLoopbackWait = cancel;
        this.cancelPendingLoopback = cancel;
        const maybeResolve = () => {
          if (!hasTrack || !playAttempted || !playOk) return;
          const supportsIceState =
            typeof pc1?.iceConnectionState === 'string' && pc1.iceConnectionState.length > 0;
          if (!supportsIceState || isIceConnected(pc1) || isIceConnected(pc2)) {
            finish({ ok: true, blockedError: autoplayBlockedError });
          }
        };
        const timer = setTimeout(() => finish({ ok: false }), 1_200);
        const onIceChange = () => {
          if (
            pc1?.iceConnectionState === 'failed' ||
            pc2?.iceConnectionState === 'failed' ||
            pc1?.connectionState === 'failed' ||
            pc2?.connectionState === 'failed'
          ) {
            finish({ ok: false });
            return;
          }
          maybeResolve();
        };
        pc1!.oniceconnectionstatechange = onIceChange;
        pc2!.oniceconnectionstatechange = onIceChange;
        pc2!.ontrack = (ev) => {
          hasTrack = true;
          const remoteStream = ev.streams?.[0] ?? new MediaStream([ev.track]);
          if (!audioEl) {
            finish({ ok: false });
            return;
          }
          audioEl.srcObject = remoteStream;
          try {
            const p = audioEl.play();
            if (p && typeof p.then === 'function') {
              void p
                .then(() => {
                  playAttempted = true;
                  playOk = true;
                  autoplayBlockedError = undefined;
                  maybeResolve();
                })
                .catch((err: unknown) => {
                  playAttempted = true;
                  if (isAudioAutoplayBlockedError(err)) {
                    playOk = true;
                    autoplayBlockedError = err;
                    maybeResolve();
                  } else {
                    playOk = false;
                    finish({ ok: false });
                  }
                });
            } else {
              playAttempted = true;
              playOk = true;
              autoplayBlockedError = undefined;
              maybeResolve();
            }
          } catch (err: unknown) {
            playAttempted = true;
            if (isAudioAutoplayBlockedError(err)) {
              playOk = true;
              autoplayBlockedError = err;
              maybeResolve();
            } else {
              playOk = false;
              finish({ ok: false });
            }
          }
        };
      });

      for (const track of tracks) {
        pc1.addTrack(track, mediaDest.stream);
      }

      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);

      if (this.disposed || this.isCtxClosed()) {
        cancelLoopbackWait?.();
      }

      const result = await loopbackReady;
      if (!result.ok || this.disposed || this.isCtxClosed()) {
        cleanupLocalLoopback();
        return false;
      }

      const isPeerTerminal = (pc: RTCPeerConnection | null): boolean => {
        if (!pc) return false;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        return ice === 'failed' || ice === 'closed' || conn === 'failed' || conn === 'closed';
      };
      const isPeerDisconnected = (pc: RTCPeerConnection | null): boolean => {
        if (!pc) return false;
        return pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected';
      };
      const isPeerHealthy = (pc: RTCPeerConnection | null): boolean => {
        if (!pc) return false;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        if (
          ice === 'disconnected' ||
          ice === 'failed' ||
          ice === 'closed' ||
          conn === 'disconnected' ||
          conn === 'failed' ||
          conn === 'closed'
        ) {
          return false;
        }
        return ice === 'connected' || ice === 'completed' || conn === 'connected';
      };

      const watchDrop = () => {
        if (
          this.disposed ||
          this.isCtxClosed() ||
          this.activeRoute !== 'webrtc_loopback' ||
          this.pc1 !== pc1 ||
          this.pc2 !== pc2
        ) {
          return;
        }
        if (isPeerTerminal(this.pc1) || isPeerTerminal(this.pc2)) {
          this.clearLoopbackDisconnectedTimer();
          this.promoteToDirectDestination();
          return;
        }
        if (isPeerDisconnected(this.pc1) || isPeerDisconnected(this.pc2)) {
          if (this.loopbackDisconnectedTimer === null) {
            this.loopbackDisconnectedTimer = setTimeout(() => {
              this.loopbackDisconnectedTimer = null;
              if (
                this.disposed ||
                this.isCtxClosed() ||
                this.activeRoute !== 'webrtc_loopback' ||
                this.pc1 !== pc1 ||
                this.pc2 !== pc2
              ) {
                return;
              }
              if (
                isPeerTerminal(this.pc1) ||
                isPeerTerminal(this.pc2) ||
                isPeerDisconnected(this.pc1) ||
                isPeerDisconnected(this.pc2)
              ) {
                this.promoteToDirectDestination();
              }
            }, this.iceDisconnectedGraceMs);
          }
          return;
        }
        if (isPeerHealthy(this.pc1) && isPeerHealthy(this.pc2)) {
          this.clearLoopbackDisconnectedTimer();
        }
      };
      pc1.oniceconnectionstatechange = watchDrop;
      pc2.oniceconnectionstatechange = watchDrop;
      pc1.onconnectionstatechange = watchDrop;
      pc2.onconnectionstatechange = watchDrop;

      this.mediaDest = mediaDest;
      this.pc1 = pc1;
      this.pc2 = pc2;
      this.audioEl = audioEl;
      this.attachAudioPlayingListener(audioEl);
      this.analyser.connect(mediaDest);
      this.activeRoute = 'webrtc_loopback';
      if (result.blockedError !== undefined) {
        this.setPlaybackBlocked(true, result.blockedError);
      }
      return true;
    } catch {
      cancelLoopbackWait?.();
      cleanupLocalLoopback();
      return false;
    }
  }

  private async setupPlayerWorklet(): Promise<void> {
    if (this.disposed || this.isCtxClosed()) {
      return;
    }
    if (!this.ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      this.workletUnavailable = true;
      return;
    }

    try {
      await this.ctx.audioWorklet.addModule(LIVE_PCM_PLAYER_WORKLET_URL);
      if (this.disposed || this.isCtxClosed()) return;
      const node = new AudioWorkletNode(this.ctx, 'hi0-live-pcm-player', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      node.port.onmessage = (
        ev: MessageEvent<{
          type?: string;
          playing?: boolean;
          bufferedMs?: number;
          underrunCount?: number;
        }>,
      ) => {
        if (this.disposed) return;
        if (typeof ev.data?.bufferedMs === 'number' && Number.isFinite(ev.data.bufferedMs)) {
          this.workletBufferedMs = Math.max(0, ev.data.bufferedMs);
        }
        if (
          typeof ev.data?.underrunCount === 'number' &&
          Number.isFinite(ev.data.underrunCount)
        ) {
          this.workletUnderrunCount = Math.max(0, Math.trunc(ev.data.underrunCount));
        }
        if (ev.data?.type === 'state') {
          const next = Boolean(ev.data.playing);
          if (!next) {
            this.workletBufferedMs = 0;
          }
          if (next !== this.playbackActive) {
            this.playbackActive = next;
            this.onPlaybackActiveChange?.(next);
          }
        }
      };
      node.connect(this.masterVolumeGain);
      this.workletNode = node;
    } catch {
      // Fallback BufferSource path handles enqueuePcm transparently if AudioWorklet is unavailable
      this.workletUnavailable = true;
    }
  }

  private drainPendingPcm(): void {
    if (this.disposed || this.isCtxClosed()) {
      this.pendingBeforeWorklet.length = 0;
      return;
    }
    if (this.pendingBeforeWorklet.length === 0) return;
    const queued = this.pendingBeforeWorklet.splice(0, this.pendingBeforeWorklet.length);
    if (this.workletNode) {
      for (const item of queued) {
        this.postPcmToWorklet(item.samples, item.sampleRateHz);
      }
      return;
    }
    for (const item of queued) {
      this.enqueueFallbackBufferSource(item.samples, item.sampleRateHz);
    }
  }

  private postPcmToWorklet(samples: Float32Array, sampleRateHz: number): void {
    if (!this.workletNode) return;
    // Transfer backing ArrayBuffer directly with zero copy when `samples` owns the entire buffer
    // (every decoded chunk from `decodePcm16ToFloat32`), cloning only for shared sub-views.
    const payload =
      samples.byteOffset === 0 && samples.byteLength === samples.buffer.byteLength
        ? samples
        : samples.slice(0);
    this.workletNode.port.postMessage(
      { type: 'pcm', samples: payload, sampleRateHz },
      [payload.buffer],
    );
  }

  private enqueueFallbackBufferSource(samples: Float32Array, sampleRateHz: number): void {
    if (this.disposed || this.ctx.state === 'closed' || samples.length === 0) return;
    const safeRate =
      Number.isFinite(sampleRateHz) && sampleRateHz >= 8_000 && sampleRateHz <= 96_000
        ? sampleRateHz
        : 24_000;
    const buf = this.ctx.createBuffer(1, samples.length, safeRate);
    buf.getChannelData(0).set(samples);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.masterVolumeGain);
    const now = this.ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.fallbackNextPlaySec);
    this.fallbackNextPlaySec = startAt + buf.duration;
    const wasActive = this.isOutputActive();
    this.fallbackSources.add(src);
    src.onended = () => {
      this.fallbackSources.delete(src);
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
      if (!this.isOutputActive() && this.playbackActive) {
        this.playbackActive = false;
        this.onPlaybackActiveChange?.(false);
      }
    };
    src.start(startAt);
    if (!wasActive) {
      this.playbackActive = true;
      this.onPlaybackActiveChange?.(true);
    }
  }

  enqueuePcm(samples: Float32Array, sampleRateHz: number): void {
    if (this.disposed || this.ctx.state === 'closed' || samples.length === 0) return;
    if (this.ctx.state !== 'running' && !this.playbackBlocked) {
      void this.ctx.resume().catch(() => undefined);
    }
    if (!this.outputRouteReady) {
      if (this.pendingBeforeWorklet.length < 256) {
        this.pendingBeforeWorklet.push({ samples, sampleRateHz });
      }
      return;
    }
    if (this.workletNode) {
      this.postPcmToWorklet(samples, sampleRateHz);
      return;
    }
    if (
      !this.workletUnavailable &&
      this.ctx.audioWorklet &&
      typeof AudioWorkletNode !== 'undefined'
    ) {
      if (this.pendingBeforeWorklet.length < 256) {
        this.pendingBeforeWorklet.push({ samples, sampleRateHz });
      }
      return;
    }
    this.enqueueFallbackBufferSource(samples, sampleRateHz);
  }

  /** Instant 0 ms barge-in flush (clears ring buffer with click-free 8 ms fade-out). */
  flush(): void {
    this.pendingBeforeWorklet.length = 0;
    this.workletBufferedMs = 0;
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'flush' });
      } catch {
        // Ignore
      }
    }
    for (const src of Array.from(this.fallbackSources)) {
      try {
        src.onended = null;
        src.stop(0);
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    this.fallbackSources.clear();
    this.fallbackNextPlaySec = 0;
    if (this.playbackActive) {
      this.playbackActive = false;
      this.onPlaybackActiveChange?.(false);
    }
  }

  setVolume(volume: number): void {
    this.volume = clampVolume(volume);
    if (this.disposed || this.ctx.state === 'closed') return;
    try {
      this.masterVolumeGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.04);
    } catch {
      this.masterVolumeGain.gain.value = this.volume;
    }
  }

  sampleSpeakerRms(): number {
    if (this.disposed || !this.isOutputActive()) return 0;
    this.analyser.getFloatTimeDomainData(this.analyserBuf as Float32Array<ArrayBuffer>);
    return computeRmsEnergy(this.analyserBuf);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.outputRouteReady = false;
    this.clearLoopbackDisconnectedTimer();
    this.cancelPendingLoopback?.();
    this.cancelPendingLoopback = null;
    this.detachCtxStateListener();
    this.detachAudioPlayingListener(this.audioEl);
    this.setPlaybackBlocked(false);
    this.flush();
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // Ignore
      }
      this.workletNode = null;
    }
    try {
      this.masterVolumeGain.disconnect();
    } catch {
      // Ignore
    }
    try {
      this.analyser.disconnect();
    } catch {
      // Ignore
    }
    if (this.mediaDest) {
      try {
        for (const track of this.mediaDest.stream.getTracks()) {
          track.stop();
        }
      } catch {
        // Ignore
      }
      this.mediaDest = null;
    }
    if (this.pc1) {
      try {
        this.pc1.oniceconnectionstatechange = null;
        this.pc1.onconnectionstatechange = null;
        this.pc1.close();
      } catch {
        // Ignore
      }
      this.pc1 = null;
    }
    if (this.pc2) {
      try {
        this.pc2.oniceconnectionstatechange = null;
        this.pc2.onconnectionstatechange = null;
        this.pc2.close();
      } catch {
        // Ignore
      }
      this.pc2 = null;
    }
    disposeLiveAudioElement(this.audioEl);
    this.audioEl = null;
  }
}

export interface WebRtcPreRollEarlySpeechPayload {
  wavBase64: string;
  frames: number;
  durationMs: number;
}

export interface WebRtcPreRollAudioBridgeOptions {
  audioCtx: AudioContext;
  rawMicStream: MediaStream;
  /**
   * Optional callback fired during WebRTC handshake as soon as the user finishes speaking
   * an opening utterance (~440ms pause), enabling parallel `gemini-transcribe-1` STT so
   * the transcript is already ready at `0 ms` when `interaction.connected` arrives.
   */
  onEarlySpeechReady?: (payload: WebRtcPreRollEarlySpeechPayload) => void;
  /** Optional bounded safety timeout (ms) to restore the raw mic track if preroll replay stalls. */
  replaySafetyTimeoutMs?: number;
}

const PRE_ROLL_REPLAY_SAFETY_MARGIN_MS = 1_500;
const PRE_ROLL_MAX_REPLAY_SAFETY_TIMEOUT_MS = 12_000;

export interface WebRtcPreRollCommitResult {
  replayedSpeech: boolean;
  frames: number;
  durationMs: number;
}

export interface WebRtcPreRollFastCommitResult {
  mode: 'none' | 'use_early' | 'transcribe_now';
  wavBase64?: string;
  frames: number;
  durationMs: number;
}

export function encodePcm16FramesToWavBase64(
  frames: readonly Int16Array[],
  sampleRateHz = PRE_ROLL_TARGET_RATE_HZ,
): string {
  let totalSamples = 0;
  for (const f of frames) {
    totalSamples += f.length;
  }
  if (totalSamples === 0) return '';
  const dataBytes = totalSamples * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      wav[offset + i] = str.charCodeAt(i);
    }
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let byteOffset = 44;
  for (const f of frames) {
    for (let i = 0; i < f.length; i += 1) {
      view.setInt16(byteOffset, f[i] ?? 0, true);
      byteOffset += 2;
    }
  }

  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < wav.length; i += CHUNK) {
    const slice = wav.subarray(i, Math.min(wav.length, i + CHUNK));
    binary += String.fromCharCode(...slice);
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(wav).toString('base64');
}

/**
 * Captures speech spoken immediately after clicking the Spirit Orb (`t = 0ms`) during the
 * WebRTC signaling + ICE/DTLS + `interaction.connected` cold-start window:
 * - While connecting, records 20ms 16 kHz Int16LE frames and supplies a silent WebRTC
 *   `MediaStreamAudioDestinationNode` track so RTP negotiation completes cleanly.
 * - The instant Google signals `interaction.connected`:
 *   - If the user stayed quiet: swaps `RTCRtpSender.replaceTrack(rawMicTrack)` in 0 ms
 *     (zero WebAudio hop for the entire call).
 *   - If the user ALREADY spoke (e.g. "晚上好"): plays the trimmed speech clip into the
 *     WebRTC track cleanly and then swaps seamlessly to `rawMicTrack` via `replaceTrack`.
 * - If WebRTC falls back to WebSocket before committing, exports all captured 16 kHz PCM
 *   frames into `PreOpenMicAudioBuffer` so zero opening syllables are lost on fallback either.
 */
export class WebRtcPreRollAudioBridge {
  private readonly ctx: AudioContext;
  private rawMicStream: MediaStream;
  private readonly onEarlySpeechReady?: (payload: WebRtcPreRollEarlySpeechPayload) => void;
  private readonly replaySafetyTimeoutMs?: number;
  private micSource: MediaStreamAudioSourceNode;
  private readonly analyser: AnalyserNode;
  private readonly analyserBuf: Float32Array;
  private readonly frames: Array<{ pcm: Int16Array; rms: number }> = [];

  private txDest: MediaStreamAudioDestinationNode | null = null;
  private keepaliveOsc: OscillatorNode | null = null;
  private keepaliveGain: GainNode | null = null;
  private micCapture: LiveMicCaptureController | null = null;
  private replaySource: AudioBufferSourceNode | null = null;
  private replaySafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private earlyEmitCount = 0;
  private earlyLastVoicedSeq = -1;
  private frameSeq = 0;
  private voicedCount = 0;
  private lastVoicedSeq = -1;
  private trailingSilenceFrames = 0;
  private committed = false;
  private disposed = false;

  constructor(options: WebRtcPreRollAudioBridgeOptions) {
    this.ctx = options.audioCtx;
    this.rawMicStream = options.rawMicStream;
    this.onEarlySpeechReady = options.onEarlySpeechReady;
    this.replaySafetyTimeoutMs = options.replaySafetyTimeoutMs;

    this.micSource = this.ctx.createMediaStreamSource(this.rawMicStream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.5;
    this.analyserBuf = new Float32Array(this.analyser.fftSize);
    this.micSource.connect(this.analyser);

    if (typeof this.ctx.createMediaStreamDestination === 'function') {
      try {
        const dest = this.ctx.createMediaStreamDestination();
        const oscGain = this.ctx.createGain();
        oscGain.gain.value = 0; // Pure digital silence (zero oscillator bleed) while keeping track live
        if (typeof this.ctx.createConstantSource === 'function') {
          const silentSrc = this.ctx.createConstantSource();
          silentSrc.offset.value = 0;
          silentSrc.connect(oscGain);
          oscGain.connect(dest);
          silentSrc.start();
          this.keepaliveOsc = silentSrc as unknown as OscillatorNode;
        } else {
          const osc = this.ctx.createOscillator();
          osc.connect(oscGain);
          oscGain.connect(dest);
          osc.start();
          this.keepaliveOsc = osc;
        }
        this.txDest = dest;
        this.keepaliveGain = oscGain;
      } catch {
        this.teardownTxPipeline();
      }
    }

    this.startPreRollCapture();
  }

  get outboundStream(): MediaStream {
    return this.txDest?.stream ?? this.rawMicStream;
  }

  get isPreRollOutboundActive(): boolean {
    return !this.disposed && this.txDest !== null;
  }

  private getLiveRawMicTrack(): MediaStreamTrack | null {
    const tracks = this.rawMicStream.getAudioTracks();
    for (const track of tracks) {
      if (track && track.readyState !== 'ended') {
        return track;
      }
    }
    return null;
  }

  /**
   * Rebinds the pre-roll bridge to a replacement microphone stream after hardware
   * disconnect or `devicechange` recovery without creating a new `AudioContext`.
   */
  replaceRawMicStream(nextStream: MediaStream): void {
    if (this.disposed || this.ctx.state === 'closed') return;
    if (this.rawMicStream === nextStream) return;
    this.rawMicStream = nextStream;

    let nextMicSource: MediaStreamAudioSourceNode;
    try {
      nextMicSource = this.ctx.createMediaStreamSource(nextStream);
    } catch {
      return;
    }

    const prevMicSource = this.micSource;
    this.micSource = nextMicSource;
    this.micCapture?.replaceSource(nextMicSource);
    try {
      prevMicSource.disconnect();
    } catch {
      // Ignore
    }
    try {
      nextMicSource.connect(this.analyser);
    } catch {
      // Ignore
    }
  }

  private pushCapturedFrame(pcm: Int16Array, rms: number): void {
    if (this.disposed || this.committed || pcm.length === 0) return;
    this.frameSeq += 1;
    this.frames.push({ pcm, rms });
    while (this.frames.length > PRE_ROLL_MAX_FRAMES) {
      this.frames.shift();
    }
    if (rms >= PRE_ROLL_SPEECH_RMS_THRESHOLD) {
      this.voicedCount += 1;
      this.lastVoicedSeq = this.frameSeq;
      this.trailingSilenceFrames = 0;
    } else if (this.voicedCount > 0) {
      this.trailingSilenceFrames += 1;
    }

    if (
      this.onEarlySpeechReady &&
      this.earlyEmitCount < PRE_ROLL_MAX_EARLY_EMITS &&
      this.voicedCount >= PRE_ROLL_MIN_VOICED_FRAMES &&
      this.trailingSilenceFrames >= PRE_ROLL_EARLY_SILENCE_FRAMES &&
      this.lastVoicedSeq > this.earlyLastVoicedSeq + 2
    ) {
      const trimmed = this.extractTrimmedSpeechFrames(this.frames);
      if (trimmed) {
        const wavBase64 = encodePcm16FramesToWavBase64(trimmed.pcmFrames);
        if (wavBase64) {
          this.earlyEmitCount += 1;
          this.earlyLastVoicedSeq = this.lastVoicedSeq;
          try {
            this.onEarlySpeechReady({
              wavBase64,
              frames: trimmed.pcmFrames.length,
              durationMs: trimmed.durationMs,
            });
          } catch {
            // Isolate callback errors
          }
        }
      }
    }
  }

  private extractTrimmedSpeechFrames(
    captured: ReadonlyArray<{ pcm: Int16Array; rms: number }>,
  ): { pcmFrames: Int16Array[]; speechSamples: number; durationMs: number } | null {
    let voicedCount = 0;
    let firstVoicedIdx = -1;
    let lastVoicedIdx = -1;
    for (let i = 0; i < captured.length; i += 1) {
      if ((captured[i]?.rms ?? 0) >= PRE_ROLL_SPEECH_RMS_THRESHOLD) {
        voicedCount += 1;
        if (firstVoicedIdx < 0) firstVoicedIdx = i;
        lastVoicedIdx = i;
      }
    }
    if (voicedCount < PRE_ROLL_MIN_VOICED_FRAMES || firstVoicedIdx < 0) {
      return null;
    }
    const startIdx = Math.max(0, firstVoicedIdx - 10);
    const endIdx = Math.min(captured.length - 1, lastVoicedIdx + 12);
    const selected = captured.slice(startIdx, endIdx + 1);
    const pcmFrames: Int16Array[] = [];
    let speechSamples = 0;
    for (const f of selected) {
      pcmFrames.push(f.pcm);
      speechSamples += f.pcm.length;
    }
    if (speechSamples === 0) return null;
    const durationMs = Math.round((speechSamples / PRE_ROLL_TARGET_RATE_HZ) * 1_000);
    return { pcmFrames, speechSamples, durationMs };
  }

  private startPreRollCapture(): void {
    if (this.disposed || this.committed || this.ctx.state === 'closed') return;

    this.micCapture = startLiveMicCapture({
      audioCtx: this.ctx,
      source: this.micSource,
      legacyBufferSize: 1024,
      targetSampleRateHz: PRE_ROLL_TARGET_RATE_HZ,
      isActive: () => !this.disposed && !this.committed && this.ctx.state !== 'closed',
      onFrame: (pcm, rms) => {
        this.pushCapturedFrame(pcm, rms);
      },
    });
  }

  private stopPreRollCapture(): void {
    if (this.micCapture) {
      this.micCapture.dispose();
      this.micCapture = null;
    }
  }

  private clearReplaySafetyTimer(): void {
    if (this.replaySafetyTimer !== null) {
      clearTimeout(this.replaySafetyTimer);
      this.replaySafetyTimer = null;
    }
  }

  private teardownTxPipeline(): void {
    this.clearReplaySafetyTimer();
    if (this.replaySource) {
      try {
        this.replaySource.onended = null;
        this.replaySource.stop(0);
        this.replaySource.disconnect();
      } catch {
        // Ignore
      }
      this.replaySource = null;
    }
    if (this.keepaliveOsc) {
      try {
        this.keepaliveOsc.stop(0);
        this.keepaliveOsc.disconnect();
      } catch {
        // Ignore
      }
      this.keepaliveOsc = null;
    }
    if (this.keepaliveGain) {
      try {
        this.keepaliveGain.disconnect();
      } catch {
        // Ignore
      }
      this.keepaliveGain = null;
    }
    if (this.txDest) {
      try {
        for (const t of this.txDest.stream.getTracks()) {
          t.stop();
        }
      } catch {
        // Ignore
      }
      this.txDest = null;
    }
  }

  /**
   * Zero-wait fast commit for `gemini-live-1` WebRTC:
   * Immediately hot-swaps the WebRTC audio sender to the native hardware microphone (`0 ms` mic lock)
   * and returns either `mode: 'use_early'` (transcript already computed in parallel by `gemini-transcribe-1`
   * during handshake!) or `mode: 'transcribe_now'` with a trimmed 16 kHz mono WAV clip.
   */
  commitForFastTranscribe(sender: RTCRtpSender | null): WebRtcPreRollFastCommitResult {
    if (this.disposed || this.committed) {
      return { mode: 'none', frames: 0, durationMs: 0 };
    }
    this.committed = true;
    this.stopPreRollCapture();

    const captured = this.frames.splice(0, this.frames.length);
    const rawMicTrack = this.getLiveRawMicTrack();
    if (sender && rawMicTrack && typeof sender.replaceTrack === 'function') {
      void sender.replaceTrack(rawMicTrack).catch(() => undefined);
    }
    this.teardownTxPipeline();

    const trimmed = this.extractTrimmedSpeechFrames(captured);
    if (!trimmed) {
      return { mode: 'none', frames: 0, durationMs: 0 };
    }

    if (this.earlyEmitCount > 0 && this.lastVoicedSeq <= this.earlyLastVoicedSeq + 2) {
      return {
        mode: 'use_early',
        frames: trimmed.pcmFrames.length,
        durationMs: trimmed.durationMs,
      };
    }

    const wavBase64 = encodePcm16FramesToWavBase64(trimmed.pcmFrames);
    if (!wavBase64) {
      return { mode: 'none', frames: 0, durationMs: 0 };
    }
    return {
      mode: 'transcribe_now',
      wavBase64,
      frames: trimmed.pcmFrames.length,
      durationMs: trimmed.durationMs,
    };
  }

  /**
   * Commits any pre-connect speech captured during handshake into the active WebRTC audio sender
   * via real-time audio replay (used for `gemini-live-duplex-1` where discrete `input` turns are unsupported),
   * then hot-swaps directly to the native hardware microphone track via `replaceTrack`.
   */
  commitToSender(sender: RTCRtpSender | null): WebRtcPreRollCommitResult {
    if (this.disposed || this.committed) {
      return { replayedSpeech: false, frames: 0, durationMs: 0 };
    }
    this.committed = true;
    this.stopPreRollCapture();

    const captured = this.frames.splice(0, this.frames.length);
    let swapped = false;
    const swapToRawMic = () => {
      if (swapped || this.disposed) return;
      swapped = true;
      this.clearReplaySafetyTimer();
      const rawMicTrack = this.getLiveRawMicTrack();
      if (sender && rawMicTrack && typeof sender.replaceTrack === 'function') {
        void sender.replaceTrack(rawMicTrack).catch(() => undefined);
      }
      this.teardownTxPipeline();
    };

    const trimmed = this.extractTrimmedSpeechFrames(captured);
    if (!trimmed || !this.txDest || this.ctx.state === 'closed') {
      swapToRawMic();
      return { replayedSpeech: false, frames: 0, durationMs: 0 };
    }

    const { pcmFrames: selected, speechSamples, durationMs } = trimmed;
    // Pure full-duplex `gemini-live-duplex-1`: minimal 80ms crossfade tail (replacing the old 950ms
    // turn-based VAD silence stall) so opening speech flows straight into the live hardware mic!
    const tailSilenceSamples = Math.round(PRE_ROLL_TARGET_RATE_HZ * 0.08);
    const totalSamples = speechSamples + tailSilenceSamples;

    try {
      if (this.ctx.state !== 'running') {
        void this.ctx.resume().catch(() => undefined);
      }
      const audioBuf = this.ctx.createBuffer(1, totalSamples, PRE_ROLL_TARGET_RATE_HZ);
      const out = audioBuf.getChannelData(0);
      let cursor = 0;
      for (const pcm of selected) {
        for (let i = 0; i < pcm.length; i += 1) {
          out[cursor++] = (pcm[i] ?? 0) / 32768;
        }
      }
      // Subtle 8ms fade-in/fade-out avoids edge clicks
      const fadeSamples = Math.min(128, Math.floor(speechSamples / 4));
      for (let i = 0; i < fadeSamples; i += 1) {
        const gain = i / fadeSamples;
        out[i] = (out[i] ?? 0) * gain;
        const tailIdx = speechSamples - 1 - i;
        out[tailIdx] = (out[tailIdx] ?? 0) * gain;
      }

      const src = this.ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.txDest);
      this.replaySource = src;
      src.onended = () => {
        if (this.replaySource === src) {
          this.replaySource = null;
        }
        try {
          src.disconnect();
        } catch {
          // Ignore
        }
        swapToRawMic();
      };
      src.start();
      const expectedReplayMs = Math.round((totalSamples / PRE_ROLL_TARGET_RATE_HZ) * 1_000);
      const safetyTimeoutMs =
        typeof this.replaySafetyTimeoutMs === 'number' && Number.isFinite(this.replaySafetyTimeoutMs)
          ? Math.max(50, Math.min(PRE_ROLL_MAX_REPLAY_SAFETY_TIMEOUT_MS, this.replaySafetyTimeoutMs))
          : Math.min(
              PRE_ROLL_MAX_REPLAY_SAFETY_TIMEOUT_MS,
              expectedReplayMs + PRE_ROLL_REPLAY_SAFETY_MARGIN_MS,
            );
      this.clearReplaySafetyTimer();
      this.replaySafetyTimer = setTimeout(() => {
        this.replaySafetyTimer = null;
        swapToRawMic();
      }, safetyTimeoutMs);
      return { replayedSpeech: true, frames: selected.length, durationMs };
    } catch {
      swapToRawMic();
      return { replayedSpeech: false, frames: 0, durationMs: 0 };
    }
  }

  /** Exports buffered 16 kHz Int16LE chunks if WebRTC falls back to WebSocket before commit. */
  drainCapturedPcm16kChunks(): ArrayBuffer[] {
    const out: ArrayBuffer[] = [];
    for (const f of this.frames.splice(0, this.frames.length)) {
      const copy = new Int16Array(f.pcm);
      out.push(copy.buffer as ArrayBuffer);
    }
    return out;
  }

  sampleMicRms(): number {
    if (this.disposed) return 0;
    this.analyser.getFloatTimeDomainData(this.analyserBuf as Float32Array<ArrayBuffer>);
    return computeRmsEnergy(this.analyserBuf);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.committed = true;
    this.frames.length = 0;
    this.stopPreRollCapture();
    this.teardownTxPipeline();
    try {
      this.micSource.disconnect();
    } catch {
      // Ignore
    }
    try {
      this.analyser.disconnect();
    } catch {
      // Ignore
    }
  }
}
