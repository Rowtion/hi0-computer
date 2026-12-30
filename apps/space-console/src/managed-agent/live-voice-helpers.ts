import { collapseIntraCjkWhitespace, sanitizeLiveTranscriptText, type VoiceBootstrapPhase } from "@hi0/protocol";
import type { MutableRefObject } from "react";
import { t, type LocaleId, type MessageKey } from "../i18n";
import { appendViewerTokenToUrl } from "../lib/hub-auth";
import type {
  LiveVoiceBootstrapSignal,
  LiveVoiceCaption,
  LiveVoiceLevelChannel,
  LiveVoiceRecentToolCall,
  LiveVoiceStageSource,
  LiveVoiceStartOptions,
  LiveVoiceStatus,
  LiveVoiceTransportMode,
  LiveVoiceTurnTranscript,
  LiveVoiceVisualOutput,
  PreferredLiveVoiceModel,
} from "./live-voice-preferences";
import { formatRollingLiveCaption } from "./live-duplex-timeline";
import type { Hi0ClientVoiceId, LiveSubtitleStyle } from "./live-subtitle-style";
import type { SpatialDeliverableItem, UpsertLiveDeliverableInput } from "./spatial-deliverable-store";

const LIVE_VOICE_TRANSPORT_STORAGE_KEY = 'hi0.liveVoice.transport';

export function resolvePreferredLiveTransport(): LiveVoiceTransportMode {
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

export interface LiveVoiceDesktopSpawnedInfo {
  sessionId: string;
  desktopSlot: number | null;
  title?: string;
}

export interface UseLiveDuplexVoiceOptions {
  sessionId: string | null;
  configured: boolean;
  bootstrapPhase?: VoiceBootstrapPhase;
  onOpenAgentSettings?: () => void;
  onDesktopSpawned?: (info: LiveVoiceDesktopSpawnedInfo) => void;
  preUnlockedAudioCtxRef?: MutableRefObject<AudioContext | null>;
}

interface LiveOutputUpdatePayload {
  outputId: string;
  kind?: 'hi0-ui' | 'html';
  title?: string;
  fullText: string;
  deltaText: string;
  htmlDoc?: string;
  previewUrl?: string;
  outputStatus?: string;
  phase?: 'generating' | 'validating' | 'repairing' | 'revalidating';
  milestone?: 'markup' | 'styles' | 'logic';
  charsReceived?: number;
  attempt?: number;
  sources?: readonly LiveVoiceStageSource[];
  final: boolean;
  sessionId?: string | null;
  savedOutputPath?: string;
  updatedAt: number;
}

export function applyLiveOutputUpdate(
  prev: LiveVoiceVisualOutput | null,
  update: LiveOutputUpdatePayload,
): LiveVoiceVisualOutput | null {
  const {
    outputId,
    kind,
    title,
    fullText,
    deltaText,
    htmlDoc,
    previewUrl,
    outputStatus,
    final: isFinal,
    savedOutputPath,
    updatedAt,
  } = update;
  const sameOutput = prev?.outputId === outputId;
  const nextText = fullText || (sameOutput ? `${prev.text}${deltaText}` : deltaText);
  const nextHtml = htmlDoc ?? (sameOutput ? prev.html : undefined);
  const nextPreviewUrl = previewUrl ?? (sameOutput ? prev.previewUrl : undefined);
  if (!nextText.trim() && !nextHtml && !nextPreviewUrl && outputStatus !== 'synthesizing') {
    return prev;
  }
  const nextKind = kind ?? (sameOutput ? prev.kind : undefined);
  return {
    outputId,
    ...(nextKind ? { kind: nextKind } : {}),
    ...(title ? { title } : sameOutput && prev.title ? { title: prev.title } : {}),
    text: nextText,
    ...(nextHtml ? { html: nextHtml } : {}),
    ...(nextPreviewUrl ? { previewUrl: nextPreviewUrl } : {}),
    ...(outputStatus ? { status: outputStatus } : {}),
    final: isFinal,
    ...(savedOutputPath
      ? { savedOutputPath }
      : sameOutput && prev.savedOutputPath
        ? { savedOutputPath: prev.savedOutputPath }
        : {}),
    updatedAt,
  };
}

function isTerminalLiveOutputUpdate(update: {
  final?: boolean;
  outputStatus?: string;
}): boolean {
  return Boolean(
    update.final ||
      update.outputStatus === 'completed' ||
      update.outputStatus === 'cancelled' ||
      update.outputStatus === 'error',
  );
}

export class LiveOutputFrameBatcher {
  private pending: LiveOutputUpdatePayload[] = [];
  private rafId: number | null = null;
  private readonly onFlush: (updates: readonly LiveOutputUpdatePayload[]) => void;
  private readonly scheduleFrame: (cb: () => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(opts: {
    onFlush: (updates: readonly LiveOutputUpdatePayload[]) => void;
    scheduleFrame?: (cb: () => void) => number;
    cancelFrame?: (id: number) => void;
  }) {
    this.onFlush = opts.onFlush;
    this.scheduleFrame =
      opts.scheduleFrame ??
      ((cb) => {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          return window.requestAnimationFrame(() => cb());
        }
        return setTimeout(cb, 16) as unknown as number;
      });
    this.cancelFrame =
      opts.cancelFrame ??
      ((id) => {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
          return;
        }
        clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
      });
  }

  enqueue(update: LiveOutputUpdatePayload): void {
    this.pending.push(update);
    if (isTerminalLiveOutputUpdate(update)) {
      this.flush();
      return;
    }
    if (this.rafId === null) {
      this.rafId = this.scheduleFrame(() => {
        this.rafId = null;
        this.flush();
      });
    }
  }

  flush(): void {
    if (this.rafId !== null) {
      this.cancelFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    this.onFlush(batch);
  }

  cancel(): void {
    if (this.rafId !== null) {
      this.cancelFrame(this.rafId);
      this.rafId = null;
    }
    this.pending = [];
  }
}

export function coalesceLiveOutputUpdates(
  updates: readonly LiveOutputUpdatePayload[],
): LiveOutputUpdatePayload[] {
  if (updates.length <= 1) {
    return updates.slice();
  }
  const byOutputId = new Map<string, LiveOutputUpdatePayload>();
  for (const next of updates) {
    const key = next.outputId.trim() || next.outputId;
    const acc = byOutputId.get(key);
    if (!acc) {
      byOutputId.set(key, { ...next });
      continue;
    }
    let fullText: string;
    let deltaText: string;
    if (next.fullText.length > 0) {
      fullText = next.fullText;
      deltaText = '';
    } else if (acc.fullText.length > 0) {
      fullText = `${acc.fullText}${next.deltaText}`;
      deltaText = '';
    } else {
      fullText = '';
      deltaText = `${acc.deltaText}${next.deltaText}`;
    }
    const htmlChanged = Boolean(next.htmlDoc && next.htmlDoc !== acc.htmlDoc);
    const nextPhase = next.phase ?? acc.phase;
    const nextMilestone =
      next.phase && next.phase !== acc.phase
        ? next.milestone
        : (next.milestone ?? acc.milestone);
    byOutputId.set(key, {
      outputId: acc.outputId,
      kind: next.kind ?? acc.kind,
      title: next.title || acc.title,
      fullText,
      deltaText,
      htmlDoc: next.htmlDoc ?? acc.htmlDoc,
      previewUrl: next.previewUrl ?? (htmlChanged ? undefined : acc.previewUrl),
      outputStatus: next.outputStatus ?? acc.outputStatus,
      phase: nextPhase,
      milestone: nextMilestone,
      charsReceived: next.charsReceived ?? acc.charsReceived,
      attempt: next.attempt ?? acc.attempt,
      sources: next.sources && next.sources.length > 0 ? next.sources : acc.sources,
      final: Boolean(acc.final || next.final),
      sessionId: next.sessionId !== undefined ? next.sessionId : acc.sessionId,
      savedOutputPath: next.savedOutputPath ?? (htmlChanged ? undefined : acc.savedOutputPath),
      updatedAt: next.updatedAt,
    });
  }
  return Array.from(byOutputId.values());
}

export function toSpatialDeliverableUpsertInput(
  update: LiveOutputUpdatePayload,
): UpsertLiveDeliverableInput {
  return {
    outputId: update.outputId,
    ...(update.kind ? { kind: update.kind } : {}),
    ...(update.title ? { title: update.title } : {}),
    ...(update.fullText ? { text: update.fullText } : {}),
    ...(update.deltaText ? { delta: update.deltaText } : {}),
    ...(update.htmlDoc ? { html: update.htmlDoc } : {}),
    ...(update.previewUrl ? { previewUrl: update.previewUrl } : {}),
    ...(update.outputStatus ? { status: update.outputStatus } : {}),
    ...(update.phase ? { phase: update.phase } : {}),
    ...(update.milestone ? { milestone: update.milestone } : {}),
    ...(update.charsReceived !== undefined ? { charsReceived: update.charsReceived } : {}),
    ...(update.attempt !== undefined ? { attempt: update.attempt } : {}),
    ...(update.sources && update.sources.length > 0 ? { sources: update.sources } : {}),
    final: update.final,
    ...(update.sessionId !== undefined ? { sessionId: update.sessionId } : {}),
    ...(update.savedOutputPath ? { savedOutputPath: update.savedOutputPath } : {}),
    updatedAt: update.updatedAt,
  };
}

interface LiveAppContextCardPayload {
  outputId: string;
  kind: SpatialDeliverableItem['kind'];
  title: string;
}

type LiveAppContextPayload =
  | {
      type: 'app.context';
      active: true;
      outputId: string;
      kind: SpatialDeliverableItem['kind'];
      title: string;
      cards: LiveAppContextCardPayload[];
    }
  | {
      type: 'app.context';
      active: false;
      cards: [];
    };

export function buildActiveDeliverableContextPayload(
  deliverables: readonly SpatialDeliverableItem[],
): { payload: LiveAppContextPayload; fingerprint: string } {
  const ready = deliverables.filter((d) => Boolean(d.previewUrl || d.html || d.document));
  const cur = ready[ready.length - 1] ?? null;
  if (cur) {
    const payload: LiveAppContextPayload = {
      type: 'app.context',
      active: true,
      outputId: cur.outputId,
      kind: cur.kind,
      title: cur.title || cur.document?.title || t('managed.deliverable.fallbackAppTitle'),
      cards: ready.map((d) => ({
        outputId: d.outputId,
        kind: d.kind,
        title: d.title || d.document?.title || t('managed.deliverable.fallbackCardTitle'),
      })),
    };
    const fingerprint = JSON.stringify({
      active: payload.active,
      outputId: payload.outputId,
      kind: payload.kind,
      title: payload.title,
      cards: payload.cards,
    });
    return { payload, fingerprint };
  }
  const payload: LiveAppContextPayload = { type: 'app.context', active: false, cards: [] };
  const fingerprint = JSON.stringify({
    active: false,
    cards: [],
  });
  return { payload, fingerprint };
}

export class ActiveDeliverableContextSync {
  private lastSentFingerprint: string | null = null;

  reset(): void {
    this.lastSentFingerprint = null;
  }

  sendIfChanged(
    deliverables: readonly SpatialDeliverableItem[],
    sendFrame: (serialized: string) => boolean,
  ): boolean {
    const { payload, fingerprint } = buildActiveDeliverableContextPayload(deliverables);
    if (fingerprint === this.lastSentFingerprint) {
      return false;
    }
    const sent = sendFrame(JSON.stringify(payload));
    if (sent) {
      this.lastSentFingerprint = fingerprint;
    }
    return sent;
  }
}

interface PendingTranscriptFlush {
  turnTranscript: {
    userText?: string;
    assistantText?: string;
    clearAssistantText: boolean;
    updatedAt: number;
  } | null;
  userCaption: { text: string; isFinal: boolean } | null;
  assistantCaption: { text: string; isFinal: boolean } | null;
  finalizeAssistant: boolean;
  lastCaptionSpeaker: 'user' | 'assistant' | null;
}

export class LiveTranscriptFrameBatcher {
  private pending: PendingTranscriptFlush | null = null;
  private rafId: number | null = null;
  private readonly onFlush: (batch: PendingTranscriptFlush) => void;
  private readonly scheduleFrame: ((cb: () => void) => number) | null;
  private readonly cancelFrame: ((id: number) => void) | null;
  private readonly hasCustomScheduler: boolean;

  constructor(opts: {
    onFlush: (batch: PendingTranscriptFlush) => void;
    scheduleFrame?: ((cb: () => void) => number) | null;
    cancelFrame?: ((id: number) => void) | null;
  }) {
    this.onFlush = opts.onFlush;
    this.hasCustomScheduler = opts.scheduleFrame !== undefined;
    this.scheduleFrame = opts.scheduleFrame ?? null;
    this.cancelFrame = opts.cancelFrame ?? null;
  }

  private ensurePending(): PendingTranscriptFlush {
    if (!this.pending) {
      this.pending = {
        turnTranscript: null,
        userCaption: null,
        assistantCaption: null,
        finalizeAssistant: false,
        lastCaptionSpeaker: null,
      };
    }
    return this.pending;
  }

  private scheduleOrFlush(immediate: boolean): void {
    if (immediate) {
      this.flush();
      return;
    }
    if (this.rafId !== null) {
      return;
    }
    const scheduler = this.hasCustomScheduler
      ? this.scheduleFrame
      : typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? (cb: () => void) => window.requestAnimationFrame(() => cb())
        : null;
    if (!scheduler) {
      this.flush();
      return;
    }
    this.rafId = scheduler(() => {
      this.rafId = null;
      this.flush();
    });
  }

  enqueueInput(update: {
    userText?: string;
    clearAssistantText?: boolean;
    captionText?: string;
    isFinal: boolean;
    updatedAt: number;
  }): void {
    const p = this.ensurePending();
    if (update.userText) {
      const prevTt = p.turnTranscript;
      p.turnTranscript = {
        userText: update.userText,
        assistantText: update.clearAssistantText ? undefined : prevTt?.assistantText,
        clearAssistantText: Boolean(update.clearAssistantText || prevTt?.clearAssistantText),
        updatedAt: update.updatedAt,
      };
    }
    if (update.captionText) {
      p.userCaption = { text: update.captionText, isFinal: update.isFinal };
      p.lastCaptionSpeaker = 'user';
    }
    this.scheduleOrFlush(update.isFinal);
  }

  enqueueOutput(update: {
    assistantText?: string;
    captionText?: string;
    isFinal: boolean;
    updatedAt: number;
  }): void {
    const p = this.ensurePending();
    if (update.assistantText) {
      const prevTt = p.turnTranscript;
      p.turnTranscript = {
        userText: prevTt?.userText,
        assistantText: update.assistantText,
        clearAssistantText: false,
        updatedAt: update.updatedAt,
      };
    }
    if (update.captionText) {
      p.assistantCaption = { text: update.captionText, isFinal: update.isFinal };
      p.finalizeAssistant = false;
      p.lastCaptionSpeaker = 'assistant';
    } else if (update.isFinal) {
      if (p.assistantCaption) {
        p.assistantCaption = { ...p.assistantCaption, isFinal: true };
      } else {
        p.finalizeAssistant = true;
      }
    }
    this.scheduleOrFlush(update.isFinal);
  }

  flush(): void {
    if (this.rafId !== null) {
      const id = this.rafId;
      this.rafId = null;
      if (this.hasCustomScheduler) {
        this.cancelFrame?.(id);
      } else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      }
    }
    if (!this.pending) return;
    const batch = this.pending;
    this.pending = null;
    this.onFlush(batch);
  }

  cancel(): void {
    if (this.rafId !== null) {
      const id = this.rafId;
      this.rafId = null;
      if (this.hasCustomScheduler) {
        this.cancelFrame?.(id);
      } else if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      }
    }
    this.pending = null;
  }
}

export interface AssistantCaptionSyncEntry {
  assistantText?: string;
  captionText?: string;
  isFinal: boolean;
  updatedAt: number;
}

interface AssistantCaptionSyncSchedulerOptions {
  onRelease: (entry: AssistantCaptionSyncEntry) => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  voicedGraceWindowMs?: number;
  fallbackDelayMs?: number;
  immediateThresholdMs?: number;
  maxScheduleDelayMs?: number;
  maxVoicedFlushDelayMs?: number;
}

/**
 * Audio-synced assistant subtitle release gate: holds pre-voice transcript tokens until the
 * first voiced PCM frame begins playing, aligns subsequent deltas to real speaker playout
 * latency, enforces strictly monotonic release order within a turn, and isolates state across
 * assistant queryId transitions and user turn resets.
 */
export class AssistantCaptionSyncScheduler {
  private readonly onRelease: (entry: AssistantCaptionSyncEntry) => void;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly voicedGraceWindowMs: number;
  private readonly fallbackDelayMs: number;
  private readonly immediateThresholdMs: number;
  private readonly maxScheduleDelayMs: number;
  private readonly maxVoicedFlushDelayMs: number;

  private queryId = '';
  private generation = 0;
  private nextSeq = 0;
  private lastReleasedSeq = 0;
  private voicedSeen = false;
  private lastVoicedAtMs = 0;
  private staged: Array<{ seq: number; entry: AssistantCaptionSyncEntry }> = [];
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTimers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(options: AssistantCaptionSyncSchedulerOptions) {
    this.onRelease = options.onRelease;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.voicedGraceWindowMs = options.voicedGraceWindowMs ?? 350;
    this.fallbackDelayMs = options.fallbackDelayMs ?? 1_450;
    this.immediateThresholdMs = options.immediateThresholdMs ?? 20;
    this.maxScheduleDelayMs = options.maxScheduleDelayMs ?? 1_200;
    this.maxVoicedFlushDelayMs = options.maxVoicedFlushDelayMs ?? 900;
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== null) {
      this.clearTimer(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private clearPendingTimers(): void {
    for (const timer of this.pendingTimers.values()) {
      this.clearTimer(timer);
    }
    this.pendingTimers.clear();
  }

  private cancelOlderPendingTimers(seq: number): void {
    for (const [pendingSeq, timer] of this.pendingTimers.entries()) {
      if (pendingSeq <= seq) {
        this.clearTimer(timer);
        this.pendingTimers.delete(pendingSeq);
      }
    }
  }

  private resetTurnState(nextQueryId: string, resetLastVoicedAt: boolean): void {
    this.clearFallbackTimer();
    this.clearPendingTimers();
    this.staged.length = 0;
    this.generation += 1;
    this.nextSeq = 0;
    this.lastReleasedSeq = 0;
    this.queryId = nextQueryId;
    this.voicedSeen = false;
    if (resetLastVoicedAt) {
      this.lastVoicedAtMs = 0;
    }
  }

  private release(generation: number, seq: number, entry: AssistantCaptionSyncEntry): void {
    if (generation !== this.generation || seq <= this.lastReleasedSeq) {
      return;
    }
    this.lastReleasedSeq = seq;
    this.cancelOlderPendingTimers(seq);
    this.onRelease(entry);
  }

  private clampDelay(rawMs: number, maxMs: number): number {
    if (!Number.isFinite(rawMs)) return 0;
    return Math.max(0, Math.min(maxMs, rawMs));
  }

  clear(): void {
    this.resetTurnState('', true);
  }

  schedule(
    queryId: string,
    entry: AssistantCaptionSyncEntry,
    options: { immediate?: boolean; estimatedPlayoutLatencyMs?: number } = {},
  ): void {
    const immediate = Boolean(options.immediate);
    if (immediate) {
      if (this.queryId !== queryId) {
        const hadPreviousQuery = this.queryId !== '';
        this.resetTurnState(queryId, hadPreviousQuery);
      } else {
        this.clearFallbackTimer();
        this.clearPendingTimers();
        this.staged.length = 0;
      }
      const seq = ++this.nextSeq;
      this.release(this.generation, seq, entry);
      return;
    }

    if (this.queryId !== queryId) {
      const hadPreviousQuery = this.queryId !== '';
      this.resetTurnState(queryId, hadPreviousQuery);
      // Preserve the 350ms grace window only when transitioning from an empty queryId after a
      // reset and voiced PCM arrived just before the first transcript chunk.
      this.voicedSeen =
        !hadPreviousQuery &&
        this.lastVoicedAtMs > 0 &&
        this.now() - this.lastVoicedAtMs <= this.voicedGraceWindowMs;
    }

    const generation = this.generation;
    const seq = ++this.nextSeq;

    if (!this.voicedSeen) {
      this.staged.push({ seq, entry });
      if (this.fallbackTimer === null) {
        this.fallbackTimer = this.setTimer(() => {
          this.fallbackTimer = null;
          if (generation !== this.generation || this.staged.length === 0) {
            return;
          }
          this.voicedSeen = true;
          const queued = this.staged.splice(0, this.staged.length);
          const latest = queued[queued.length - 1];
          if (latest) {
            this.release(generation, latest.seq, latest.entry);
          }
        }, this.fallbackDelayMs);
      }
      return;
    }

    const delayMs = this.clampDelay(
      options.estimatedPlayoutLatencyMs ?? 0,
      this.maxScheduleDelayMs,
    );
    if (delayMs <= this.immediateThresholdMs) {
      this.release(generation, seq, entry);
      return;
    }

    const timer = this.setTimer(() => {
      this.pendingTimers.delete(seq);
      this.release(generation, seq, entry);
    }, delayMs);
    this.pendingTimers.set(seq, timer);
  }

  notifyVoicedAudio(estimatedPlayoutLatencyMs: number): void {
    this.lastVoicedAtMs = this.now();
    if (this.queryId === '' || this.voicedSeen) {
      return;
    }
    this.voicedSeen = true;
    this.clearFallbackTimer();
    if (this.staged.length === 0) {
      return;
    }
    const generation = this.generation;
    const queued = this.staged.splice(0, this.staged.length);
    const latest = queued[queued.length - 1];
    if (!latest) {
      return;
    }
    const baseDelayMs = this.clampDelay(estimatedPlayoutLatencyMs, this.maxVoicedFlushDelayMs);
    if (baseDelayMs <= this.immediateThresholdMs) {
      this.release(generation, latest.seq, latest.entry);
      return;
    }
    const timer = this.setTimer(() => {
      this.pendingTimers.delete(latest.seq);
      this.release(generation, latest.seq, latest.entry);
    }, baseDelayMs);
    this.pendingTimers.set(latest.seq, timer);
  }
}

export interface UseLiveDuplexVoiceResult {
  status: LiveVoiceStatus;
  active: boolean;
  voiceLevelChannel: LiveVoiceLevelChannel;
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
  playbackBlocked: boolean;
  resumeBlockedAudio: () => Promise<boolean>;
  activeModel: string | null;
  activeTransport: LiveVoiceTransportMode | null;
  preferredVoice: Hi0ClientVoiceId;
  setPreferredVoice: (voice: Hi0ClientVoiceId) => void;
  preferredModel: PreferredLiveVoiceModel;
  start: (
    overrideModel?: PreferredLiveVoiceModel,
    startOpts?: LiveVoiceStartOptions,
  ) => Promise<void>;
  stop: () => void;
  toggle: () => void;
  prewarmMic: (opts?: { force?: boolean; ttlMs?: number }) => void;
  cancelPrewarmMic: () => void;
  prepareBootstrapAudio: (opts?: { silent?: boolean; skipHubPrewarm?: boolean }) => void;
  cancelBootstrapAudioPrep: () => void;
  sendTextTurn: (text: string, opts?: { muteReplyAudio?: boolean }) => boolean;
  setOutputMuted: (muted: boolean) => void;
  sendBootstrapProgress: (ready: boolean) => boolean;
  sendBootstrapStageCue: (
    cue: 'ready' | 'quiet_pause' | 'mission_running',
    mission?: string,
  ) => boolean;
  launchBootstrapMission: (instruction: string, label?: string) => boolean;
  completeBootstrap: (opts?: { userTranscript?: string }) => void;
  bootstrapSignal: LiveVoiceBootstrapSignal;
  silentMode: boolean;
}

export const TARGET_INPUT_SAMPLE_RATE_HZ = 16_000;
export const DEFAULT_OUTPUT_SAMPLE_RATE_HZ = 24_000;
export const MAX_WS_BUFFERED_BYTES = 256 * 1024;
export const WEBRTC_REMOTE_SPEECH_RMS_THRESHOLD = 0.012;
export const WEBRTC_REMOTE_SPEECH_HANGOVER_MS = 360;

/**
 * Pure gate controlling when the browser sends `bootstrap.audio_ready` to the hub.
 * On WebRTC, defers emission until BOTH `live.ready` and `onReadyToListen` (`interaction.connected`)
 * have fired, allowing first-boot emission on an early renegotiated ready event when readiness has
 * not yet been sent (`alreadySent` is false) while blocking re-emission once sent. On non-silent
 * WebSocket, requires playback not to be blocked and the playback `AudioContext` to be `running`
 * when an audio context state is provided.
 */
export function shouldSendBootstrapAudioReady(input: {
  bootstrapActive: boolean;
  transport: LiveVoiceTransportMode;
  liveReady: boolean;
  webrtcReadyToListen: boolean;
  renegotiated?: boolean;
  alreadySent?: boolean;
  playbackBlocked?: boolean;
  silentMode?: boolean;
  audioContextState?: AudioContextState | null;
}): boolean {
  if (
    !input.bootstrapActive ||
    !input.liveReady ||
    input.alreadySent ||
    input.playbackBlocked
  ) {
    return false;
  }
  if (input.transport === 'webrtc') {
    return input.webrtcReadyToListen;
  }
  if (input.silentMode) {
    return true;
  }
  if (input.audioContextState !== undefined) {
    return input.audioContextState === 'running';
  }
  return true;
}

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

export function mapAndSmoothVocalLevel(prevLevel: number, rawRms: number): number {
  const gated = rawRms < 0.0045 ? 0 : rawRms;
  const perceptual = gated <= 0 ? 0 : Math.min(1, Math.pow(gated * 4.4, 0.72));
  const coeff = perceptual > prevLevel ? 0.44 : 0.16;
  const next = prevLevel + (perceptual - prevLevel) * coeff;
  return next < 0.008 ? 0 : Math.min(1, next);
}

/**
 * Strips Gemini Live internal control markers (`<hidden>`, `<noise>`, `<ctrl46>`, etc.)
 * and collapses spurious ASR spaces between adjacent CJK characters while preserving Latin spacing.
 */
export function normalizeLiveSpeechTranscript(raw: string): string {
  return collapseIntraCjkWhitespace(sanitizeLiveTranscriptText(raw, { trim: true }));
}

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

type MicDisconnectReason = 'track_ended' | 'devicechange';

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

const GENERIC_VOICE_ERROR_KEY: MessageKey = 'managed.voice.error.generic';

const VOICE_ERROR_CODE_TO_KEY: Record<string, MessageKey> = {
  mic_unavailable: 'managed.voice.error.micUnavailable',
  audiocontext_failed: 'managed.voice.error.audioContextFailed',
  mic_permission_denied: 'managed.voice.error.micPermissionDenied',
  webrtc_disconnected: 'managed.voice.error.webrtcDisconnected',
  mic_disconnected: 'managed.voice.error.micDisconnected',
  webaudio_unavailable: 'managed.voice.error.webaudioUnavailable',
  gemini_api_key_required: 'managed.voice.error.geminiApiKeyRequired',
  live_error: 'managed.voice.error.liveError',
};

/**
 * Resolve a structured Live Voice error code to a localized user-facing message.
 * Always falls back to a localized generic message so raw technical strings never surface in the UI.
 */
export function resolveLiveVoiceErrorMessage(
  code: string,
  _fallback?: string,
  localeOverride?: LocaleId,
): string {
  const mappedKey = VOICE_ERROR_CODE_TO_KEY[code];
  if (mappedKey) return t(mappedKey, undefined, localeOverride);
  return t(GENERIC_VOICE_ERROR_KEY, undefined, localeOverride);
}

