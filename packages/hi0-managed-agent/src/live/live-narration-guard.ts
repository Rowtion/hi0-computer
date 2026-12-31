import type { VoiceListeningMode } from '@hi0/protocol';
import type { ManagedDuplexAudioEvent, ManagedPcmAudioFrame } from '../duplex-sidecar.js';
import { redactSecrets } from '../secret-redaction.js';
import { sanitizeLiveTranscriptText } from './live-transcript-sanitizer.js';

const EXPLICIT_ZERO_ADDRESS_RE =
  /(?<!-)\b(?:(?:hi|hey|ok|okay)[\s,]+)?zero\b(?!-)|零号|(?:录完了|退出旁白|恢复正常对话|停止免打扰)/i;

const INSTANT_NARRATION_GUARD_ENTER_RE =
  /(?:旁白免打扰|旁白模式|开启旁白|进入旁白|仅点名响应|录(?:制)?[^\n]{0,20}(?:演示|视频)[^\n]{0,24}(?:不要|别|勿)[^\n]{0,22}(?:打断|插嘴|插话|出声)|(?:不要|别|勿)[^\n]{0,18}(?:说|讲)?旁白[^\n]{0,16}(?:打断|插嘴|插话|出声)|(?:说|讲)旁白[^\n]{0,22}(?:不要|别|勿)[^\n]{0,12}(?:打断|插嘴|插话|出声)|给观众(?:说|讲|听)[^\n]{0,22}(?:不要|别|勿)[^\n]{0,12}(?:打断|插嘴|插话|出声)|(?:narration\s*guard|addressed[\s-]*only(?:\s+mode)?|recording\s+a\s+(?:demo|video)[^\n]{0,40}(?:don'?t|do\s+not)\s+interrupt|(?:don'?t|do\s+not)\s+interrupt[^\n]{0,36}(?:narrat|audience)))/i;

const INSTANT_NARRATION_GUARD_EXIT_RE =
  /(?:录(?:制)?(?:完了|结束了|完成)|演示结束|退出旁白|关闭旁白|取消旁白|恢复正常(?:对话|聊天|模式)?|可以正常(?:聊天|对话|说话)了|\b(?:exit\s+narration|done\s+recording|recording\s+(?:is\s+)?(?:over|done|finished)|back\s+to\s+normal)\b)/i;

const INSTANT_STANDBY_ENTER_RE =
  /(?:先藏起来|藏起来吧|先隐藏(?:起来)?|隐身待命|进入待机|去休息吧|先休息吧|退下吧|\b(?:hide\s+yourself|go\s+to\s+standby|enter\s+standby|go\s+hide)\b)/i;

const MAX_BUFFERED_AUDIO_FRAMES = 750;
const MAX_BUFFERED_TRANSCRIPT_DELTAS = 1_000;

export function isExplicitlyAddressedToZero(transcript: string): boolean {
  const clean = sanitizeLiveTranscriptText(transcript, { trim: true });
  if (!clean) return false;
  return EXPLICIT_ZERO_ADDRESS_RE.test(clean);
}

/**
 * Deterministic sub-millisecond fast-reflex for voice listening modes
 * (`narration_guard`, `normal`, `standby`), arming server-side mute gating
 * immediately even if the cloud model delays or drops `set_voice_listening_mode`.
 */
export function matchInstantListeningModeReflex(
  rawTranscript: string,
  options?: { currentMode?: VoiceListeningMode; final?: boolean },
): { mode: VoiceListeningMode; reason: string } | null {
  const clean = rawTranscript.replace(/\s+/g, ' ').trim();
  if (clean.length < 3) return null;
  const compactZh = clean.replace(/\s+/g, '');
  const currentMode = options?.currentMode ?? 'normal';

  if (
    currentMode !== 'narration_guard' &&
    (INSTANT_NARRATION_GUARD_ENTER_RE.test(clean) ||
      INSTANT_NARRATION_GUARD_ENTER_RE.test(compactZh))
  ) {
    return {
      mode: 'narration_guard',
      reason: 'Local fast-reflex: user requested narration guard',
    };
  }

  if (
    options?.final &&
    currentMode === 'narration_guard' &&
    (INSTANT_NARRATION_GUARD_EXIT_RE.test(clean) ||
      INSTANT_NARRATION_GUARD_EXIT_RE.test(compactZh))
  ) {
    return {
      mode: 'normal',
      reason: 'Local fast-reflex: user exited narration guard',
    };
  }

  if (
    options?.final &&
    currentMode !== 'standby' &&
    (INSTANT_STANDBY_ENTER_RE.test(clean) || INSTANT_STANDBY_ENTER_RE.test(compactZh))
  ) {
    return {
      mode: 'standby',
      reason: 'Local fast-reflex: user requested standby hide',
    };
  }

  return null;
}

type LiveEventEmitter = (event: ManagedDuplexAudioEvent) => void;

interface PendingTranscriptDelta {
  sessionId: string;
  queryId?: string;
  delta: string;
  final: boolean;
  timestamp: number;
}

/**
 * Turn-level narration-guard gate for Gemini Live downstream speech and transcripts.
 *
 * During `narration_guard`, downstream speech audio and model transcripts are ONLY
 * released when the current turn was explicitly addressed to Zero/零号
 * (`currentTurnAddressedToZero`) or triggered by direct user text input
 * (`currentTurnFromDirectText`). Background / read-only tool calls NEVER breach
 * the mute gate.
 */
export class LiveNarrationGuardController {
  private voiceListeningMode: VoiceListeningMode = 'normal';
  private currentTurnAddressedToZero = false;
  private currentTurnFromDirectText = false;
  private modelAudioActive = false;
  private modelTranscriptActive = false;
  private modelTurnStartedThisTurn = false;
  private turnGatingResetBySpeechStart = false;
  private readonly pendingAudioFrames: Array<{
    sessionId: string;
    frame: ManagedPcmAudioFrame;
  }> = [];
  private readonly pendingTranscriptDeltas: PendingTranscriptDelta[] = [];

  get listeningMode(): VoiceListeningMode {
    return this.voiceListeningMode;
  }

  isTurnAuthorizedInNarrationGuard(): boolean {
    return (
      this.voiceListeningMode !== 'narration_guard' ||
      this.currentTurnAddressedToZero ||
      this.currentTurnFromDirectText
    );
  }

  setMode(
    mode: VoiceListeningMode,
    reason: string | undefined,
    options: { allowCurrentTurnResponse?: boolean } | undefined,
    sessionId: string,
    emit: LiveEventEmitter,
  ): void {
    const cleanReason = reason ? redactSecrets(reason).trim().slice(0, 160) : undefined;
    const prevMode = this.voiceListeningMode;
    if (prevMode === mode) {
      if (options?.allowCurrentTurnResponse) {
        this.currentTurnAddressedToZero = true;
        this.flushIfAuthorized(emit);
      }
      return;
    }
    this.voiceListeningMode = mode;
    if (mode === 'narration_guard' && options?.allowCurrentTurnResponse) {
      this.currentTurnAddressedToZero = true;
      this.flushIfAuthorized(emit);
    } else if (prevMode === 'narration_guard' && mode !== 'narration_guard') {
      if (mode === 'normal') {
        this.flushIfAuthorized(emit);
      } else {
        this.pendingAudioFrames.length = 0;
        this.pendingTranscriptDeltas.length = 0;
      }
    }
    emit({
      type: 'live.listening_mode',
      sessionId,
      mode,
      ...(cleanReason ? { reason: cleanReason } : {}),
      timestamp: Date.now(),
    });
  }

  handleListeningModeToolCall(
    args: Record<string, unknown>,
    sessionId: string,
    emit: LiveEventEmitter,
  ): Record<string, unknown> {
    const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
    if (rawMode !== 'normal' && rawMode !== 'narration_guard' && rawMode !== 'standby') {
      return { ok: false, error: 'invalid_voice_listening_mode' };
    }
    const reason =
      typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
    const enteringGuardFromOtherMode =
      this.voiceListeningMode !== 'narration_guard' && rawMode === 'narration_guard';
    this.setMode(
      rawMode,
      reason,
      enteringGuardFromOtherMode ? { allowCurrentTurnResponse: true } : undefined,
      sessionId,
      emit,
    );
    return {
      ok: true,
      mode: rawMode,
      ...(reason ? { reason } : {}),
    };
  }

  markDirectTextTurn(emit: LiveEventEmitter): void {
    this.currentTurnFromDirectText = true;
    this.flushIfAuthorized(emit);
  }

  handleControlEvent(eventType: string, emit: LiveEventEmitter): boolean {
    if (
      eventType === 'speech_start' ||
      eventType === 'input.speech.start' ||
      eventType === 'vad.speech_start'
    ) {
      this.onUserSpeechStart();
      return true;
    }
    if (
      eventType === 'turn_complete' ||
      eventType === 'interaction.turn_complete' ||
      eventType === 'output.turn.complete'
    ) {
      this.onModelTurnComplete(emit);
      return true;
    }
    return false;
  }

  onUserSpeechStart(): void {
    this.resetTurn();
    this.turnGatingResetBySpeechStart = true;
  }

  onTranscriptStart(source: 'user' | 'model'): void {
    if (source === 'user') {
      if (this.turnGatingResetBySpeechStart) {
        this.turnGatingResetBySpeechStart = false;
      } else if (
        this.modelTurnStartedThisTurn &&
        this.pendingAudioFrames.length === 0 &&
        this.pendingTranscriptDeltas.length === 0
      ) {
        this.resetTurn();
      }
      return;
    }
    this.modelTranscriptActive = true;
    this.modelTurnStartedThisTurn = true;
  }

  onUserTranscript(cleanTranscript: string, emit: LiveEventEmitter): void {
    if (isExplicitlyAddressedToZero(cleanTranscript)) {
      this.currentTurnAddressedToZero = true;
      this.flushIfAuthorized(emit);
    }
  }

  onModelAudioStart(): void {
    this.modelAudioActive = true;
    this.modelTurnStartedThisTurn = true;
  }

  onModelAudioStop(emit: LiveEventEmitter): void {
    this.modelAudioActive = false;
    if (!this.modelTranscriptActive) {
      this.finishModelTurn(emit);
    }
  }

  onModelTurnComplete(emit: LiveEventEmitter): void {
    this.modelAudioActive = false;
    this.modelTranscriptActive = false;
    this.turnGatingResetBySpeechStart = false;
    this.finishModelTurn(emit);
  }

  emitOrBufferAudio(
    sessionId: string,
    frame: ManagedPcmAudioFrame,
    emit: LiveEventEmitter,
  ): void {
    this.modelTurnStartedThisTurn = true;
    if (!this.isTurnAuthorizedInNarrationGuard()) {
      if (this.pendingAudioFrames.length < MAX_BUFFERED_AUDIO_FRAMES) {
        this.pendingAudioFrames.push({ sessionId, frame });
      }
      return;
    }
    emit({ type: 'audio.output', sessionId, frame });
  }

  emitOrBufferTranscript(
    sessionId: string,
    item: Omit<PendingTranscriptDelta, 'sessionId'>,
    emit: LiveEventEmitter,
  ): void {
    this.modelTurnStartedThisTurn = true;
    if (!this.isTurnAuthorizedInNarrationGuard()) {
      if (this.pendingTranscriptDeltas.length < MAX_BUFFERED_TRANSCRIPT_DELTAS) {
        this.pendingTranscriptDeltas.push({
          sessionId,
          ...(item.queryId ? { queryId: item.queryId } : {}),
          delta: item.delta,
          final: item.final,
          timestamp: item.timestamp,
        });
      }
      return;
    }
    emit({
      type: 'audio.transcript.output',
      sessionId,
      ...(item.queryId ? { queryId: item.queryId } : {}),
      delta: item.delta,
      final: item.final,
      timestamp: item.timestamp,
    });
  }

  onModelTranscriptStop(
    sessionId: string,
    queryId: string,
    emit: LiveEventEmitter,
  ): void {
    this.modelTranscriptActive = false;
    this.emitOrBufferTranscript(
      sessionId,
      { queryId, delta: '', final: true, timestamp: Date.now() },
      emit,
    );
    if (!this.modelAudioActive) {
      this.finishModelTurn(emit);
    }
  }

  resetTurn(): void {
    this.pendingAudioFrames.length = 0;
    this.pendingTranscriptDeltas.length = 0;
    this.currentTurnAddressedToZero = false;
    this.currentTurnFromDirectText = false;
    this.modelAudioActive = false;
    this.modelTranscriptActive = false;
    this.modelTurnStartedThisTurn = false;
  }

  resetAll(): void {
    this.voiceListeningMode = 'normal';
    this.turnGatingResetBySpeechStart = false;
    this.resetTurn();
  }

  private flushIfAuthorized(emit: LiveEventEmitter): void {
    if (!this.isTurnAuthorizedInNarrationGuard()) return;
    if (this.pendingAudioFrames.length > 0) {
      for (const item of this.pendingAudioFrames.splice(0, this.pendingAudioFrames.length)) {
        emit({ type: 'audio.output', sessionId: item.sessionId, frame: item.frame });
      }
    }
    if (this.pendingTranscriptDeltas.length > 0) {
      for (const item of this.pendingTranscriptDeltas.splice(
        0,
        this.pendingTranscriptDeltas.length,
      )) {
        emit({
          type: 'audio.transcript.output',
          sessionId: item.sessionId,
          ...(item.queryId ? { queryId: item.queryId } : {}),
          delta: item.delta,
          final: item.final,
          timestamp: item.timestamp,
        });
      }
    }
  }

  private finishModelTurn(emit: LiveEventEmitter): void {
    this.flushIfAuthorized(emit);
    this.resetTurn();
  }
}
