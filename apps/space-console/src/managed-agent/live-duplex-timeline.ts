import type { LiveVoiceCaption } from './useLiveDuplexVoice';

/** Google-spec maximum WebAudio pre-scheduled horizon (`240 ms`) for continuous full-duplex timelines. */
export const MAX_SCHEDULED_AHEAD_SEC = 0.24;
/** Tiny initial jitter cushion (`25 ms`) when starting playback from a dry WebAudio graph. */
export const INITIAL_JITTER_CUSHION_SEC = 0.025;
/** Minimum coalesced pump slice (`15 ms`) when pending queue still holds more audio than remaining budget. */
export const MIN_PUMP_SLICE_SEC = 0.015;
/** User-space scheduler pump cadence (`20 ms`). */
export const PLAYBACK_PUMP_INTERVAL_MS = 20;

/** Minimum absolute mic RMS required above room noise floor to register user vocal speech. */
export const ECHO_FLOOR_MIN_MIC_RMS = 0.022;
/** Dynamic speaker-bleed rejection ratio (`micRms > Math.max(0.022, speakerRms * 0.55)`). */
export const ECHO_FLOOR_SPEAKER_RATIO = 0.55;

/** Stage 1 conversational ducking target gain (`0.32`) for brief overlapping backchannels (`0–240 ms`). */
export const DUCKED_PLAYBACK_GAIN = 0.32;
export const DUCK_ATTACK_TIME_CONSTANT_SEC = 0.025;
export const DUCK_RELEASE_TIME_CONSTANT_SEC = 0.06;

/** Stage 2 sustained user speech threshold (`> 260 ms`) that triggers instant stale-tail flush. */
export const BARGE_IN_SUSTAINED_SPEECH_MS = 260;
/** Repeat flush cadence while sustained user speech continues over straggling pre-interruption packets. */
export const BARGE_IN_REPEAT_FLUSH_INTERVAL_MS = 160;
/** Inter-syllable plosive gap tolerance (`140 ms`) before resetting sustained speech & restoring ducked gain. */
export const VAD_SILENCE_HANGOVER_MS = 140;
/** Click-free micro-fade stop window (`24 ms`, well within `< 40 ms` target). */
export const BARGE_IN_FADE_OUT_SEC = 0.024;

/** Auto-fade TTL (`4.5 s`) for completed caption tracks so finished lines clear cleanly. */
export const LIVE_CAPTION_COMPLETED_TTL_MS = 4_500;

const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24_000;

export interface WebAudioParamLike {
  value: number;
  cancelScheduledValues?: (cancelTime: number) => unknown;
  setValueAtTime?: (value: number, startTime: number) => unknown;
  setTargetAtTime?: (target: number, startTime: number, timeConstant: number) => unknown;
}

export interface WebAudioGainNodeLike {
  readonly gain: WebAudioParamLike;
}

export interface WebAudioBufferLike {
  readonly duration: number;
  readonly length: number;
  readonly sampleRate: number;
  getChannelData: (channel: number) => Float32Array;
}

export interface WebAudioBufferSourceNodeLike {
  buffer: WebAudioBufferLike | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onended: ((this: any, ev: any) => any) | null;
  connect: (destination: any) => unknown;
  disconnect: () => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
}

export interface WebAudioContextLike {
  readonly currentTime: number;
  readonly state?: string;
  createBuffer: (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => WebAudioBufferLike;
  createBufferSource: () => WebAudioBufferSourceNodeLike;
}

export type DuplexBargeInReason = 'sustained_speech' | 'asr_transcript' | 'server_event';

export interface LiveDuplexAudioSchedulerOptions {
  getContext: () => WebAudioContextLike | null;
  getOutputGain: () => WebAudioGainNodeLike | null;
  onPlaybackActiveChange?: (active: boolean) => void;
  onBargeIn?: (reason: DuplexBargeInReason) => void;
}

interface PendingPcmSlice {
  samples: Float32Array;
  sampleRateHz: number;
  offset: number;
}

/** Dynamic echo-aware vocal speech gate:
 * requires real user vocal energy above both room/ambient floor (`max(0.022, ambientFloorRms * 2.5 + 0.012)`)
 * and `55%` of speaker output RMS so laptop speaker bleed and steady ambient room noise never self-interrupt model playback.
 */
export function isEffectiveUserSpeechAboveEcho(
  micRms: number,
  speakerRms: number,
  ambientFloorRms = 0,
): boolean {
  if (!Number.isFinite(micRms) || micRms <= 0) return false;
  const safeSpeaker = Number.isFinite(speakerRms) && speakerRms > 0 ? speakerRms : 0;
  const safeAmbient = Number.isFinite(ambientFloorRms) && ambientFloorRms > 0 ? ambientFloorRms : 0;
  const minFloor = Math.max(ECHO_FLOOR_MIN_MIC_RMS, safeAmbient * 2.5 + 0.012);
  const threshold = Math.max(minFloor, safeSpeaker * ECHO_FLOOR_SPEAKER_RATIO);
  return micRms > threshold;
}

/**
 * Counts CJK characters (Han, Hiragana, Katakana, Hangul) and non-CJK lexical words
 * (treating hyphenated/apostrophe tokens like `"uh-huh"` or `"don't"` as a single word).
 */
export function countSpeechUnits(raw: string): { cjkChars: number; words: number } {
  if (!raw) return { cjkChars: 0, words: 0 };
  const cjkRegex = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
  const cjkMatches = raw.match(cjkRegex);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;
  const withoutCjk = raw.replace(cjkRegex, ' ');
  const wordMatches = withoutCjk.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu);
  const words = wordMatches ? wordMatches.length : 0;
  return { cjkChars, words };
}

/**
 * Returns `true` when `nextText` advances beyond `baselineText` by a genuine conversational
 * interruption (`>= 3` CJK chars, `>= 2` non-CJK words, or `>= 3` mixed CJK+word units),
 * ignoring brief backchannels (`"嗯"`, `"好"`, `"好的"`, `"yeah"`, `"uh-huh"`, `"ok"`).
 */
export function hasSubstantiveBargeInTranscriptAdvance(
  baselineText: string,
  nextText: string,
): boolean {
  const cleanBase = baselineText.trim();
  const cleanNext = nextText.trim();
  if (!cleanNext) return false;

  let deltaCjk = 0;
  let deltaWords = 0;

  if (!cleanBase) {
    const units = countSpeechUnits(cleanNext);
    deltaCjk = units.cjkChars;
    deltaWords = units.words;
  } else if (cleanNext.startsWith(cleanBase)) {
    const suffix = cleanNext.slice(cleanBase.length);
    const units = countSpeechUnits(suffix);
    deltaCjk = units.cjkChars;
    deltaWords = units.words;
  } else {
    const baseUnits = countSpeechUnits(cleanBase);
    const nextUnits = countSpeechUnits(cleanNext);
    deltaCjk = Math.max(0, nextUnits.cjkChars - baseUnits.cjkChars);
    deltaWords = Math.max(0, nextUnits.words - baseUnits.words);
  }

  return (
    deltaCjk >= 3 ||
    deltaWords >= 2 ||
    (deltaCjk >= 1 && deltaWords >= 1 && deltaCjk + deltaWords >= 3)
  );
}

const CJK_CAPTION_CHAR_TEST =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const INTRA_CJK_WHITESPACE_REGEX =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;
const LIVE_CAPTION_CONTROL_TAG_RE =
  /<\/?(?:hidden|noise|silence|inaudible|music|laughter|cough|applause|breathing|sigh|ctrl\d+)[^>]*>/gi;

function measureCaptionDisplayUnits(str: string): number {
  let units = 0;
  for (const ch of str) {
    units += CJK_CAPTION_CHAR_TEST.test(ch) ? 1.8 : 1;
  }
  return units;
}

/**
 * Formats live streaming ASR / model speech transcripts for compact single-line rolling display:
 * - Strips Google Live internal control tags (`<hidden>`, `<noise>`, `<ctrl\d+>`, etc.).
 * - Removes spurious spaces inserted between adjacent CJK characters by Google Live WordPiece ASR
 *   (e.g. `"请 问 量子 计算"` -> `"请问量子计算"`) while keeping Latin & number spacing intact.
 * - Rolls forward to the newest clause/tail (`<= maxUnits`) so continuous multi-sentence
 *   `gemini-live-duplex-1` transcripts never freeze visually on old opening words.
 */
export function formatRollingLiveCaption(raw: string, maxUnits = 54): string {
  const clean = raw
    .replace(LIVE_CAPTION_CONTROL_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .replace(INTRA_CJK_WHITESPACE_REGEX, '$1')
    .trim();
  if (!clean) return '';
  if (measureCaptionDisplayUnits(clean) <= maxUnits) {
    return clean;
  }

  const boundaryRegex = /[。！？!?；;，,]\s*|\.\s+/g;
  let match: RegExpExecArray | null;
  while ((match = boundaryRegex.exec(clean)) !== null) {
    const tail = clean.slice(match.index + match[0].length).trim();
    if (tail && measureCaptionDisplayUnits(tail) <= maxUnits - 2) {
      return `…${tail}`;
    }
  }

  const chars = Array.from(clean);
  let units = 0;
  let startIdx = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const w = CJK_CAPTION_CHAR_TEST.test(chars[i]!) ? 1.8 : 1;
    if (units + w > maxUnits - 2) break;
    units += w;
    startIdx = i;
  }
  return `…${chars.slice(startIdx).join('').trimStart()}`;
}

/**
 * Resolves visible concurrent dual-track captions (`userCaption` & `assistantCaption`) with
 * automatic `4.5s` TTL expiry for completed lines and seamless fallback to legacy single-slot
 * `fallbackCaption` props.
 */
export function resolveVisibleDualTrackCaptions(input: {
  userCaption?: LiveVoiceCaption | null;
  assistantCaption?: LiveVoiceCaption | null;
  fallbackCaption?: LiveVoiceCaption | null;
  now?: number;
  completedTtlMs?: number;
}): {
  userTrack: LiveVoiceCaption | null;
  assistantTrack: LiveVoiceCaption | null;
  primaryTrack: LiveVoiceCaption | null;
  isDualTrack: boolean;
} {
  const now = input.now ?? Date.now();
  const ttl = input.completedTtlMs ?? LIVE_CAPTION_COMPLETED_TTL_MS;

  const isFresh = (cap: LiveVoiceCaption | null | undefined): cap is LiveVoiceCaption => {
    if (!cap || !cap.text.trim()) return false;
    if (cap.final && now - cap.updatedAt > ttl) return false;
    if (!cap.final && now - cap.updatedAt > ttl * 2.5) return false;
    return true;
  };

  let userTrack = isFresh(input.userCaption) ? input.userCaption : null;
  let assistantTrack = isFresh(input.assistantCaption) ? input.assistantCaption : null;

  if (!userTrack && !assistantTrack && isFresh(input.fallbackCaption)) {
    if (input.fallbackCaption.speaker === 'user') {
      userTrack = input.fallbackCaption;
    } else {
      assistantTrack = input.fallbackCaption;
    }
  }

  const isDualTrack = Boolean(userTrack && assistantTrack);
  let primaryTrack: LiveVoiceCaption | null = null;
  if (userTrack && assistantTrack) {
    primaryTrack =
      userTrack.updatedAt >= assistantTrack.updatedAt ? userTrack : assistantTrack;
  } else {
    primaryTrack = assistantTrack ?? userTrack ?? null;
  }

  return {
    userTrack,
    assistantTrack,
    primaryTrack,
    isDualTrack,
  };
}

/**
 * User-Space Pending PCM Ring-Queue + `<= 240ms` Paced WebAudio Scheduler +
 * Two-Stage Client-Side Acoustic & ASR Full-Duplex Barge-In Controller.
 */
export class LiveDuplexAudioScheduler {
  private readonly opts: LiveDuplexAudioSchedulerOptions;
  private readonly pendingQueue: PendingPcmSlice[] = [];
  private readonly scheduledSources = new Set<WebAudioBufferSourceNodeLike>();
  private readonly dyingSources = new Set<WebAudioBufferSourceNodeLike>();
  private readonly dyingCleanupTimers = new Set<ReturnType<typeof setTimeout>>();

  private nextPlayTimeSec = 0;
  private fadeRestoreUntilSec = 0;
  private ducked = false;
  private wasOutputActive = false;

  private activeSpeechAccumMs = 0;
  private lastBargeInAtAccumMs = 0;
  private silenceGapMs = 0;
  private speakerEchoEnvelope = 0;
  private ambientFloorRms = 0;
  private ambientInitialized = false;

  private inputTranscriptAnchor = '';
  private lastInputTranscriptWasFinal = true;

  constructor(options: LiveDuplexAudioSchedulerOptions) {
    this.opts = options;
  }

  get isDucked(): boolean {
    return this.ducked;
  }

  get sustainedSpeechMs(): number {
    return this.activeSpeechAccumMs;
  }

  get scheduledSourceCount(): number {
    return this.scheduledSources.size;
  }

  get ambientNoiseFloorRms(): number {
    return this.ambientFloorRms;
  }

  isOutputActive(): boolean {
    return this.scheduledSources.size > 0 || this.pendingQueue.length > 0;
  }

  getScheduledAheadSec(): number {
    const ctx = this.opts.getContext();
    if (!ctx || this.scheduledSources.size === 0) return 0;
    return Math.max(0, this.nextPlayTimeSec - ctx.currentTime);
  }

  getPendingQueuedSec(): number {
    let total = 0;
    for (const item of this.pendingQueue) {
      total += (item.samples.length - item.offset) / item.sampleRateHz;
    }
    return total;
  }

  /**
   * Enqueues decoded `Float32` PCM samples into the user-space pending queue and immediately
   * pumps at most `MAX_SCHEDULED_AHEAD_SEC` (`240ms`) into WebAudio.
   */
  enqueuePcm(samples: Float32Array, sampleRateHz: number): void {
    if (samples.length === 0) return;
    const ctx = this.opts.getContext();
    const outGain = this.opts.getOutputGain();
    if (!ctx || !outGain || ctx.state === 'closed') return;

    const safeRate =
      Number.isFinite(sampleRateHz) && sampleRateHz >= 8_000 && sampleRateHz <= 96_000
        ? sampleRateHz
        : DEFAULT_OUTPUT_SAMPLE_RATE_HZ;

    const previouslyActive = this.isOutputActive();
    if (!previouslyActive) {
      // Starting a brand-new AI spoken response: never carry over pre-reply mic speech accumulation
      // from the user's own preceding question or ambient room sound into an instant self-barge-in!
      this.activeSpeechAccumMs = 0;
      this.lastBargeInAtAccumMs = 0;
      this.silenceGapMs = 0;
    }
    this.pendingQueue.push({
      samples,
      sampleRateHz: safeRate,
      offset: 0,
    });

    this.pump();

    if (!previouslyActive && this.isOutputActive()) {
      this.wasOutputActive = true;
      this.opts.onPlaybackActiveChange?.(true);
    }
  }

  /**
   * Drains pending user-space PCM slices into WebAudio `AudioBufferSourceNode`s up to
   * `ctx.currentTime + MAX_SCHEDULED_AHEAD_SEC` (`240ms`), coalescing fine-grained upstream
   * packets into smooth gapless buffers while keeping all future audio discardable in `0ms`.
   */
  pump(): number {
    const ctx = this.opts.getContext();
    const outGain = this.opts.getOutputGain();
    if (!ctx || !outGain || ctx.state === 'closed') return 0;
    if (this.pendingQueue.length === 0) return 0;

    let totalScheduledSamples = 0;

    while (this.pendingQueue.length > 0) {
      const now = ctx.currentTime;
      const minDryStart = Math.max(now + INITIAL_JITTER_CUSHION_SEC, this.fadeRestoreUntilSec);
      const isDryOrUnderrun =
        this.scheduledSources.size === 0 || this.nextPlayTimeSec < now + 0.002;
      const startAt = isDryOrUnderrun
        ? Math.max(minDryStart, this.nextPlayTimeSec)
        : this.nextPlayTimeSec;

      const horizonEnd = now + MAX_SCHEDULED_AHEAD_SEC;
      const budgetSec = horizonEnd - startAt;
      if (budgetSec <= 0.001) {
        break;
      }

      const totalQueuedSec = this.getPendingQueuedSec();
      if (budgetSec < MIN_PUMP_SLICE_SEC && totalQueuedSec > budgetSec) {
        break;
      }

      const headRate = this.pendingQueue[0]!.sampleRateHz;
      const maxSamples = Math.floor(budgetSec * headRate);
      if (maxSamples <= 0) {
        break;
      }

      const merged = this.drainCoalescedSamples(headRate, maxSamples);
      if (merged.length === 0) {
        break;
      }

      const audioBuffer = ctx.createBuffer(1, merged.length, headRate);
      audioBuffer.getChannelData(0).set(merged);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(outGain);

      this.nextPlayTimeSec = startAt + audioBuffer.duration;
      this.scheduledSources.add(source);
      totalScheduledSamples += merged.length;

      source.onended = () => {
        this.scheduledSources.delete(source);
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect race
        }
        this.pump();
        if (!this.isOutputActive()) {
          this.wasOutputActive = false;
          if (this.ducked) {
            this.restoreDuckGain();
          }
          this.opts.onPlaybackActiveChange?.(false);
        }
      };

      source.start(startAt);
    }

    return totalScheduledSamples;
  }

  private drainCoalescedSamples(targetRateHz: number, maxSamples: number): Float32Array {
    const first = this.pendingQueue[0];
    if (!first || first.sampleRateHz !== targetRateHz) {
      return new Float32Array(0);
    }

    const firstAvailable = first.samples.length - first.offset;
    // Fast zero-copy path when a single whole chunk satisfies or completes the slice
    if (
      first.offset === 0 &&
      firstAvailable <= maxSamples &&
      (this.pendingQueue.length === 1 ||
        firstAvailable === maxSamples ||
        this.pendingQueue[1]?.sampleRateHz !== targetRateHz)
    ) {
      this.pendingQueue.shift();
      return first.samples;
    }

    let takeSamples = 0;
    for (const item of this.pendingQueue) {
      if (item.sampleRateHz !== targetRateHz) break;
      const avail = item.samples.length - item.offset;
      takeSamples += Math.min(avail, maxSamples - takeSamples);
      if (takeSamples >= maxSamples) break;
    }
    if (takeSamples <= 0) {
      return new Float32Array(0);
    }

    const out = new Float32Array(takeSamples);
    let writeOffset = 0;
    while (writeOffset < takeSamples && this.pendingQueue.length > 0) {
      const head = this.pendingQueue[0]!;
      if (head.sampleRateHz !== targetRateHz) break;
      const avail = head.samples.length - head.offset;
      const need = takeSamples - writeOffset;
      if (avail <= need) {
        out.set(head.samples.subarray(head.offset), writeOffset);
        writeOffset += avail;
        this.pendingQueue.shift();
      } else {
        out.set(head.samples.subarray(head.offset, head.offset + need), writeOffset);
        head.offset += need;
        writeOffset += need;
      }
    }
    return out;
  }

  /**
   * Evaluates a live microphone + speaker RMS window (`dtMs`) for Two-Stage Full-Duplex Barge-In:
   * - Stage 1 (`0–240ms` short overlap / backchannel): smoothly ducks playback gain to `0.32`.
   * - Stage 2 (`> 260ms` sustained vocal speech above echo floor): immediately flushes all queued
   *   future packets and micro-fades scheduled `<= 240ms` WebAudio nodes in `< 40ms`.
   */
  observeAudioFrame(input: { micRms: number; speakerRms: number; dtMs: number }): {
    effectiveUserSpeech: boolean;
    stage: 'none' | 'ducking' | 'barge_in';
  } {
    const safeMic = Number.isFinite(input.micRms) && input.micRms >= 0 ? input.micRms : 0;
    const safeSpeaker =
      Number.isFinite(input.speakerRms) && input.speakerRms > 0 ? input.speakerRms : 0;
    const outputActiveOrDying = this.isOutputActive() || this.dyingSources.size > 0;
    if (outputActiveOrDying) {
      this.speakerEchoEnvelope = Math.max(safeSpeaker, this.speakerEchoEnvelope * 0.82);
    } else {
      this.speakerEchoEnvelope = Math.max(safeSpeaker, this.speakerEchoEnvelope * 0.45);
    }

    const effectiveUserSpeech = isEffectiveUserSpeechAboveEcho(
      safeMic,
      this.speakerEchoEnvelope,
      this.ambientFloorRms,
    );

    // Update adaptive ambient room noise floor AFTER evaluating current frame:
    // fast downward tracking to quiet valleys, slow upward drift (~1.5s) on steady fan/AC hum when AI is silent.
    if (!this.ambientInitialized) {
      if (!outputActiveOrDying && safeMic > 0) {
        this.ambientFloorRms = Math.min(0.06, safeMic);
        this.ambientInitialized = true;
      }
    } else if (safeMic < this.ambientFloorRms) {
      this.ambientFloorRms = this.ambientFloorRms * 0.72 + safeMic * 0.28;
    } else if (!outputActiveOrDying && safeMic <= 0.085) {
      this.ambientFloorRms = Math.min(
        0.085,
        this.ambientFloorRms + (safeMic - this.ambientFloorRms) * 0.025,
      );
    }
    const safeDtMs = Math.max(1, Math.min(120, Number.isFinite(input.dtMs) ? input.dtMs : 20));

    if (effectiveUserSpeech) {
      this.silenceGapMs = 0;
      this.activeSpeechAccumMs += safeDtMs;

      if (this.isOutputActive()) {
        if (this.activeSpeechAccumMs > BARGE_IN_SUSTAINED_SPEECH_MS) {
          const isFirstFlushInBurst = this.lastBargeInAtAccumMs === 0;
          const shouldRepeatFlush =
            this.activeSpeechAccumMs - this.lastBargeInAtAccumMs >=
            BARGE_IN_REPEAT_FLUSH_INTERVAL_MS;

          if (isFirstFlushInBurst || shouldRepeatFlush) {
            this.lastBargeInAtAccumMs = this.activeSpeechAccumMs;
            this.flushStalePlayback({ microFade: true });
            if (isFirstFlushInBurst) {
              this.opts.onBargeIn?.('sustained_speech');
            }
            return { effectiveUserSpeech: true, stage: 'barge_in' };
          }
        } else {
          this.applyDuckGain();
          return { effectiveUserSpeech: true, stage: 'ducking' };
        }
      }
      return {
        effectiveUserSpeech: true,
        stage: this.ducked ? 'ducking' : 'none',
      };
    }

    this.silenceGapMs += safeDtMs;
    if (this.silenceGapMs >= VAD_SILENCE_HANGOVER_MS) {
      this.activeSpeechAccumMs = 0;
      this.lastBargeInAtAccumMs = 0;
      if (this.ducked) {
        this.restoreDuckGain();
      }
    }

    return {
      effectiveUserSpeech: false,
      stage: this.ducked ? 'ducking' : 'none',
    };
  }

  /**
   * Complements acoustic VAD with server-confirmed Google upstream ASR (`transcript.input`):
   * triggers Stage 2 stale-tail flush when user ASR advances by `>= 3` CJK chars or `>= 2` words
   * while model audio is playing or queued, while ignoring brief backchannels (`"嗯"`, `"yeah"`).
   */
  observeInputTranscript(text: string, isFinal: boolean): boolean {
    const clean = text.trim();
    if (!clean) {
      if (isFinal) {
        this.lastInputTranscriptWasFinal = true;
        this.inputTranscriptAnchor = '';
      }
      return false;
    }

    if (this.lastInputTranscriptWasFinal) {
      this.inputTranscriptAnchor = '';
      this.lastInputTranscriptWasFinal = false;
    }

    if (!this.isOutputActive()) {
      this.inputTranscriptAnchor = isFinal ? '' : clean;
      this.lastInputTranscriptWasFinal = isFinal;
      return false;
    }

    const triggered = hasSubstantiveBargeInTranscriptAdvance(this.inputTranscriptAnchor, clean);
    if (triggered) {
      this.inputTranscriptAnchor = isFinal ? '' : clean;
      this.lastInputTranscriptWasFinal = isFinal;
      this.flushStalePlayback({ microFade: true });
      this.opts.onBargeIn?.('asr_transcript');
      return true;
    }

    if (isFinal) {
      this.inputTranscriptAnchor = '';
      this.lastInputTranscriptWasFinal = true;
    }
    return false;
  }

  /**
   * Handles an explicit server `audio.barge_in` event (emitted by legacy turn-based models or
   * echoed on `audio.interrupt`), flushing any remaining scheduled/queued output immediately.
   */
  handleServerBargeIn(): void {
    const hadActive = this.isOutputActive();
    this.flushStalePlayback({ microFade: true });
    if (hadActive) {
      this.opts.onBargeIn?.('server_event');
    }
  }

  private applyDuckGain(): void {
    const ctx = this.opts.getContext();
    const outGain = this.opts.getOutputGain();
    if (!ctx || !outGain || ctx.state === 'closed') return;
    if (this.ducked) return;
    this.ducked = true;
    const now = ctx.currentTime;
    if (now < this.fadeRestoreUntilSec) return;
    outGain.gain.cancelScheduledValues?.(now);
    if (typeof outGain.gain.setTargetAtTime === 'function') {
      outGain.gain.setTargetAtTime(DUCKED_PLAYBACK_GAIN, now, DUCK_ATTACK_TIME_CONSTANT_SEC);
    } else {
      outGain.gain.value = DUCKED_PLAYBACK_GAIN;
    }
  }

  private restoreDuckGain(): void {
    this.ducked = false;
    const ctx = this.opts.getContext();
    const outGain = this.opts.getOutputGain();
    if (!ctx || !outGain || ctx.state === 'closed') return;
    const now = ctx.currentTime;
    if (now < this.fadeRestoreUntilSec) return;
    outGain.gain.cancelScheduledValues?.(now);
    if (typeof outGain.gain.setTargetAtTime === 'function') {
      outGain.gain.setTargetAtTime(1.0, now, DUCK_RELEASE_TIME_CONSTANT_SEC);
    } else {
      outGain.gain.value = 1.0;
    }
  }

  /**
   * Immediately clears all unplayed user-space PCM packets (`0ms`) and stops currently scheduled
   * `<= 240ms` WebAudio sources (with a click-free `24ms` micro-fade when `microFade: true`).
   */
  flushStalePlayback(options?: { microFade?: boolean }): void {
    const wasActive = this.isOutputActive();
    this.pendingQueue.length = 0;
    this.nextPlayTimeSec = 0;
    this.ducked = false;
    this.wasOutputActive = false;

    const sourcesToStop = Array.from(this.scheduledSources);
    this.scheduledSources.clear();

    const ctx = this.opts.getContext();
    const outGain = this.opts.getOutputGain();

    if (
      options?.microFade &&
      sourcesToStop.length > 0 &&
      ctx &&
      outGain &&
      ctx.state !== 'closed' &&
      typeof outGain.gain.setTargetAtTime === 'function'
    ) {
      const now = ctx.currentTime;
      const stopAt = now + BARGE_IN_FADE_OUT_SEC;
      this.fadeRestoreUntilSec = stopAt + 0.002;

      outGain.gain.cancelScheduledValues?.(now);
      outGain.gain.setTargetAtTime(0.0001, now, 0.006);
      outGain.gain.setTargetAtTime(1.0, stopAt + 0.001, 0.006);

      for (const src of sourcesToStop) {
        src.onended = null;
        this.dyingSources.add(src);
        try {
          src.stop(stopAt);
        } catch {
          try {
            src.stop(0);
          } catch {
            // Ignore already-stopped source
          }
        }
      }

      const timer = setTimeout(() => {
        this.dyingCleanupTimers.delete(timer);
        for (const src of sourcesToStop) {
          this.dyingSources.delete(src);
          try {
            src.disconnect();
          } catch {
            // Ignore disconnect race
          }
        }
      }, Math.ceil(BARGE_IN_FADE_OUT_SEC * 1_000) + 12);
      (timer as { unref?: () => void }).unref?.();
      this.dyingCleanupTimers.add(timer);
    } else {
      for (const timer of this.dyingCleanupTimers) {
        clearTimeout(timer);
      }
      this.dyingCleanupTimers.clear();

      for (const src of [...sourcesToStop, ...this.dyingSources]) {
        try {
          src.onended = null;
          src.stop(0);
        } catch {
          // Ignore already-stopped source
        }
        try {
          src.disconnect();
        } catch {
          // Ignore disconnect race
        }
      }
      this.dyingSources.clear();
      this.fadeRestoreUntilSec = 0;

      if (outGain) {
        if (ctx) {
          outGain.gain.cancelScheduledValues?.(ctx.currentTime);
        }
        outGain.gain.value = 1.0;
      }
    }

    if (wasActive) {
      this.opts.onPlaybackActiveChange?.(false);
    }
  }

  /** Full synchronous teardown of all pending buffers, timers, and WebAudio nodes. */
  reset(): void {
    this.flushStalePlayback({ microFade: false });
    this.activeSpeechAccumMs = 0;
    this.lastBargeInAtAccumMs = 0;
    this.silenceGapMs = 0;
    this.speakerEchoEnvelope = 0;
    this.ambientFloorRms = 0;
    this.ambientInitialized = false;
    this.inputTranscriptAnchor = '';
    this.lastInputTranscriptWasFinal = true;
  }
}
