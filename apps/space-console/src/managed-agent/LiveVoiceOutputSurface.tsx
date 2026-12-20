import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ExternalLink,
  FolderDown,
  Globe,
  ImagePlus,
  Keyboard,
  Mic,
  MicOff,
  Minus,
  Settings,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { useIntelligentUiActions } from './IntelligentUiRenderer';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import type { AgentOrbStyle } from './orb-style';
import type {
  ManagedQuestionRequest,
  ManagedSidecarStreamEntry,
  ManagedStreamingTurnState,
  ManagedToolTrace,
} from './types';
import type {
  LiveVoiceCaption,
  LiveVoiceStageSource,
  LiveVoiceStatus,
  LiveVoiceTurnTranscript,
  LiveVoiceVisualOutput,
  PreferredLiveVoiceModel,
} from './useLiveDuplexVoice';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import { ZeroSpiritOrb, type ZeroOrbState } from './ZeroSpiritOrb';

export interface CompletedVoiceTurnVisualOutput {
  key: string;
  messageId: string;
  markdown: string;
  updatedAt: number;
}

export interface LiveVoiceOutputSurfaceProps {
  configured: boolean;
  orbVisualState: ZeroOrbState;
  orbStyle: AgentOrbStyle;
  liveVoiceActive: boolean;
  liveVoiceStatus: LiveVoiceStatus;
  voiceLevel: number;
  liveVoiceModel: PreferredLiveVoiceModel;
  voiceError: string | null;
  voiceErrorCode: string | null;
  userCaption: LiveVoiceCaption | null;
  assistantCaption: LiveVoiceCaption | null;
  turnTranscript: LiveVoiceTurnTranscript | null;
  liveOutput: LiveVoiceVisualOutput | null;
  liveSources: readonly LiveVoiceStageSource[];
  isRunning: boolean;
  sessionId: string | null;
  activeTurnKey?: string;
  activeTurnStartedAt?: number;
  completedTurnOutput?: CompletedVoiceTurnVisualOutput | null;
  activeTools: readonly ManagedToolTrace[];
  streaming: ManagedStreamingTurnState | null;
  latestSidecar: ManagedSidecarStreamEntry | null;
  pendingQuestion: ManagedQuestionRequest | null;
  lastError: string | null;
  draft: string;
  runningMode: 'ask' | 'steer';
  pendingImages: ReadonlyArray<
    ManagedPromptImageAttachment & { previewUrl: string; name: string }
  >;
  onDraftChange: (next: string) => void;
  onRunningModeChange: (mode: 'ask' | 'steer') => void;
  onRemovePendingImage: (index: number) => void;
  onAttachImageClick: () => void;
  onPasteImage: (ev: React.ClipboardEvent) => void;
  onSubmitText: (ev?: React.FormEvent) => void;
  onComposerFocusChange: (focused: boolean) => void;
  onToggleVoice: () => void;
  onToggleVoiceModel: () => void;
  onSwitchToTextCapsule: () => void;
  onClearLiveOutput: () => void;
  onDismissCompletedTurnOutput?: (messageId: string) => void;
  onDismissVoiceError: () => void;
  onCancelTask: () => void;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => Promise<unknown> | void;
  onOpenFullSession?: (sessionId: string) => void;
  onOpenAgentSettings: () => void;
  onCollapseToOrb: () => void;
}

const VOICE_BAR_WEIGHTS = [0.48, 0.82, 1.0, 0.76, 0.52] as const;

export function LiveVoiceOutputSurface({
  configured,
  orbVisualState,
  orbStyle,
  liveVoiceActive,
  liveVoiceStatus,
  voiceLevel,
  liveVoiceModel,
  voiceError,
  voiceErrorCode,
  userCaption,
  assistantCaption,
  turnTranscript,
  liveOutput,
  liveSources,
  isRunning,
  sessionId,
  activeTurnKey,
  activeTurnStartedAt = 0,
  completedTurnOutput = null,
  activeTools,
  streaming,
  latestSidecar,
  pendingQuestion,
  lastError,
  draft,
  runningMode,
  pendingImages,
  onDraftChange,
  onRunningModeChange,
  onRemovePendingImage,
  onAttachImageClick,
  onPasteImage,
  onSubmitText,
  onComposerFocusChange,
  onToggleVoice,
  onToggleVoiceModel,
  onSwitchToTextCapsule,
  onClearLiveOutput,
  onDismissCompletedTurnOutput,
  onDismissVoiceError,
  onCancelTask,
  onAnswerQuestion,
  onOpenFullSession,
  onOpenAgentSettings,
  onCollapseToOrb,
}: LiveVoiceOutputSurfaceProps) {
  const { t } = useI18n();
  const actions = useIntelligentUiActions();
  const [inlineComposerOpen, setInlineComposerOpen] = useState(false);
  const [savingOutput, setSavingOutput] = useState(false);
  const [savedPathByOutputKey, setSavedPathByOutputKey] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);

  const outputScrollRef = useRef<HTMLDivElement>(null);
  const inlineInputRef = useRef<HTMLTextAreaElement>(null);

  const resolvedUserSpeech =
    turnTranscript?.userText?.trim() || userCaption?.text?.trim() || '';
  const resolvedAssistantSpeech =
    turnTranscript?.assistantText?.trim() || assistantCaption?.text?.trim() || '';

  const activeVisualOutput = useMemo((): {
    key: string;
    title?: string;
    markdown: string;
    streaming: boolean;
    savedPath?: string;
    canClear: boolean;
    clearKind: 'live' | 'turn' | null;
    turnMessageId?: string;
    rankAt: number;
  } | null => {
    const candidates: Array<{
      key: string;
      title?: string;
      markdown: string;
      streaming: boolean;
      savedPath?: string;
      canClear: boolean;
      clearKind: 'live' | 'turn' | null;
      turnMessageId?: string;
      rankAt: number;
    }> = [];

    if (liveOutput && liveOutput.text.trim()) {
      candidates.push({
        key: `live:${liveOutput.outputId}`,
        title: liveOutput.title,
        markdown: liveOutput.text,
        streaming: !liveOutput.final,
        savedPath: liveOutput.savedOutputPath,
        canClear: liveOutput.final,
        clearKind: liveOutput.final ? 'live' : null,
        rankAt: liveOutput.updatedAt || 1,
      });
    }

    const streamText = streaming?.text?.trim() ?? '';
    if (isRunning && (streamText || activeTools.length > 0 || streaming?.thought)) {
      candidates.push({
        key: activeTurnKey ?? `turn:${streaming?.sessionId ?? sessionId ?? 'active'}`,
        markdown: streamText,
        streaming: true,
        canClear: false,
        clearKind: null,
        rankAt: Math.max(activeTurnStartedAt, 2),
      });
    } else if (!isRunning && completedTurnOutput && completedTurnOutput.markdown.trim()) {
      candidates.push({
        key: completedTurnOutput.key,
        markdown: completedTurnOutput.markdown,
        streaming: false,
        canClear: true,
        clearKind: 'turn',
        turnMessageId: completedTurnOutput.messageId,
        rankAt: Math.max(completedTurnOutput.updatedAt, 1),
      });
    }

    if (latestSidecar && (latestSidecar.answer || latestSidecar.status === 'streaming')) {
      candidates.push({
        key: `sidecar:${latestSidecar.queryId}`,
        title: latestSidecar.question,
        markdown: latestSidecar.answer || '',
        streaming: latestSidecar.status === 'streaming',
        canClear: false,
        clearKind: null,
        rankAt: latestSidecar.timestamp ?? 0,
      });
    }

    if (candidates.length === 0) return null;
    let best = candidates[0]!;
    for (const cand of candidates) {
      if (cand.rankAt > best.rankAt) {
        best = cand;
      }
    }
    return best;
  }, [
    activeTools.length,
    activeTurnKey,
    activeTurnStartedAt,
    completedTurnOutput,
    isRunning,
    latestSidecar,
    liveOutput,
    sessionId,
    streaming,
  ]);

  const hasRichCanvas = Boolean(
    activeVisualOutput || pendingQuestion || (lastError && !isRunning),
  );

  useEffect(() => {
    if (inlineComposerOpen) {
      requestAnimationFrame(() => inlineInputRef.current?.focus());
    }
  }, [inlineComposerOpen]);

  useLayoutEffect(() => {
    const el = outputScrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 110;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    activeVisualOutput?.markdown,
    activeTools.length,
    streaming?.thought,
    resolvedAssistantSpeech,
  ]);

  const effectiveSavedPath =
    (activeVisualOutput
      ? activeVisualOutput.savedPath || savedPathByOutputKey[activeVisualOutput.key]
      : undefined) ?? null;

  const handleSaveToOutputs = useCallback(async () => {
    if (!activeVisualOutput || !activeVisualOutput.markdown.trim() || savingOutput) return;
    if (effectiveSavedPath) {
      actions?.onOpenOutputs?.();
      return;
    }
    setSavingOutput(true);
    setSaveError(null);
    try {
      const res = await hubFetch('/api/outputs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(activeVisualOutput.title ? { title: activeVisualOutput.title } : {}),
          content: activeVisualOutput.markdown,
          ...(sessionId ? { sessionId } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        output?: { path?: string };
      };
      if (!res.ok || data.ok === false) {
        setSaveError(data.error || t('managed.status.error'));
        return;
      }
      const path = data.output?.path || '/workspace/out';
      setSavedPathByOutputKey((prev) => ({
        ...prev,
        [activeVisualOutput.key]: path,
      }));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('managed.status.error'));
    } finally {
      setSavingOutput(false);
    }
  }, [actions, activeVisualOutput, effectiveSavedPath, savingOutput, sessionId, t]);

  const handleTextEntryClick = () => {
    if (hasRichCanvas || resolvedUserSpeech || resolvedAssistantSpeech) {
      setInlineComposerOpen((prev) => !prev);
      return;
    }
    onSwitchToTextCapsule();
  };

  const statusText = !configured
    ? t('managed.noModelConfigured')
    : voiceError && !liveVoiceActive
      ? t('managed.status.error')
      : liveVoiceActive
        ? liveVoiceStatus === 'connecting'
          ? t('managed.voice.connecting')
          : liveVoiceStatus === 'speaking'
            ? t('managed.voice.speaking')
            : t('managed.voice.listening')
        : isRunning
          ? t('managed.stage.running')
          : t('managed.voice.paused');

  const needsSetup = !configured || voiceErrorCode === 'gemini_api_key_required';

  return (
    <div
      className="hi0-spirit-voice-surface"
      data-expanded={String(hasRichCanvas)}
      data-voice-active={String(liveVoiceActive)}
      data-voice-status={liveVoiceStatus}
    >
      {/* Row 1: Sculptural Orb Presence + Vocal Level + Voice/Text Controls */}
      <header className="hi0-spirit-voice-surface__head">
        <div className="hi0-spirit-voice-surface__presence">
          <button
            type="button"
            className="hi0-spirit-voice-surface__orb"
            onClick={onCollapseToOrb}
            aria-label={t('managed.orb.collapseAria')}
            title={t('managed.orb.collapseAria')}
          >
            <ZeroSpiritOrb
              state={orbVisualState}
              orbStyle={orbStyle}
              voiceLevel={voiceLevel}
              liveVoiceActive={liveVoiceActive}
              interactive={false}
            />
          </button>

          <div className="hi0-spirit-voice-surface__status-group">
            <span className="hi0-spirit-voice-surface__status-label" role="status" aria-live="polite">
              <span
                className="hi0-spirit-voice-surface__dot"
                data-status={voiceError && !liveVoiceActive ? 'error' : liveVoiceActive ? liveVoiceStatus : 'paused'}
                aria-hidden="true"
              />
              <span>{statusText}</span>
            </span>

            {liveVoiceActive ? (
              <span className="hi0-spirit-voice-surface__meter" aria-hidden="true">
                {VOICE_BAR_WEIGHTS.map((weight, idx) => {
                  const barScale = Math.max(0.22, Math.min(1, 0.22 + voiceLevel * weight * 0.92));
                  return (
                    <span
                      key={idx}
                      className="hi0-spirit-voice-surface__meter-bar"
                      style={{ transform: `scaleY(${barScale.toFixed(3)})` }}
                    />
                  );
                })}
              </span>
            ) : null}
          </div>
        </div>

        <div className="hi0-spirit-voice-surface__controls">
          {configured ? (
            <button
              type="button"
              className="hi0-spirit-live-caption__model"
              data-model={liveVoiceModel}
              onClick={onToggleVoiceModel}
              aria-label={t('managed.voice.switchModelAria')}
              title={
                liveVoiceModel === 'gemini-live-1'
                  ? t('managed.voice.modelLiveHint')
                  : t('managed.voice.modelDuplexHint')
              }
            >
              {liveVoiceModel === 'gemini-live-1'
                ? t('managed.voice.modelLive1')
                : t('managed.voice.modelDuplex1')}
            </button>
          ) : null}

          <button
            type="button"
            className="hi0-spirit-voice-surface__text-btn"
            data-active={String(inlineComposerOpen)}
            aria-pressed={inlineComposerOpen}
            onClick={handleTextEntryClick}
            aria-label={t('managed.voice.switchToTextAria')}
            title={t('managed.voice.switchToTextAria')}
          >
            <Keyboard size={13.5} strokeWidth={1.9} aria-hidden="true" />
            <span>{t('managed.voice.switchToText')}</span>
          </button>

          {configured ? (
            <button
              type="button"
              className="hi0-spirit-voice-surface__icon-btn hi0-spirit-voice-btn"
              data-active={liveVoiceActive}
              aria-pressed={liveVoiceActive}
              onClick={onToggleVoice}
              aria-label={
                liveVoiceActive ? t('managed.voice.stopAria') : t('managed.voice.startAria')
              }
              title={
                liveVoiceActive ? t('managed.voice.stopAria') : t('managed.voice.startAria')
              }
            >
              {liveVoiceActive ? (
                <MicOff size={14.5} aria-hidden="true" />
              ) : (
                <Mic size={14.5} aria-hidden="true" />
              )}
            </button>
          ) : null}

          {isRunning ? (
            <button
              type="button"
              className="hi0-spirit-capsule__stop-btn"
              onClick={onCancelTask}
              aria-label={t('managed.stage.stop')}
              title={t('managed.stage.stop')}
            >
              <Square size={10.5} fill="currentColor" aria-hidden="true" />
            </button>
          ) : null}

          <button
            type="button"
            className="hi0-spirit-voice-surface__icon-btn"
            onClick={onCollapseToOrb}
            aria-label={t('managed.orb.collapseAria')}
            title={t('managed.orb.collapseAria')}
          >
            <Minus size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Row 2: Multi-Line Speech Transcript / Setup Guidance */}
      <div className="hi0-spirit-voice-surface__transcript">
        {needsSetup ? (
          <div className="hi0-spirit-voice-surface__setup">
            <span className="hi0-spirit-voice-surface__setup-text">
              {voiceError || t('managed.stage.connectModelHint')}
            </span>
            <button
              type="button"
              className="hi0-spirit-voice-surface__setup-cta"
              onClick={onOpenAgentSettings}
            >
              <Settings size={13} aria-hidden="true" />
              <span>
                {voiceErrorCode === 'gemini_api_key_required'
                  ? t('managed.voice.configureKey')
                  : t('managed.configureModel')}
              </span>
            </button>
          </div>
        ) : voiceError && !liveVoiceActive ? (
          <div className="hi0-spirit-voice-surface__error" role="alert">
            <span>{voiceError}</span>
            <button
              type="button"
              className="hi0-spirit-live-caption__mute"
              aria-label={t('common.close')}
              onClick={onDismissVoiceError}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ) : resolvedUserSpeech || resolvedAssistantSpeech ? (
          <div className="hi0-spirit-voice-surface__utterances">
            {resolvedUserSpeech ? (
              <div className="hi0-spirit-voice-surface__line" data-speaker="user">
                <span className="hi0-spirit-live-caption__badge" data-speaker="user">
                  {t('managed.voice.youBadge')}
                </span>
                <p className="hi0-spirit-voice-surface__speech">{resolvedUserSpeech}</p>
              </div>
            ) : null}
            {resolvedAssistantSpeech ? (
              <div className="hi0-spirit-voice-surface__line" data-speaker="assistant">
                <span className="hi0-spirit-live-caption__badge" data-speaker="assistant">
                  {t('managed.voice.agentBadge')}
                </span>
                <p className="hi0-spirit-voice-surface__speech">{resolvedAssistantSpeech}</p>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="hi0-spirit-voice-surface__idle-hint">
            {t('managed.voice.readySpeakHint')}
          </p>
        )}

        {liveSources.length >= 2 ? (
          <div
            className="hi0-spirit-voice-surface__sources"
            role="group"
            aria-label={t('managed.voice.stagePagesAria')}
          >
            {liveSources.map((src, idx) => (
              <button
                key={src.url}
                type="button"
                className="hi0-spirit-voice-surface__source-pill"
                title={src.label !== src.domain ? `${src.label} (${src.domain})` : src.url}
                onPointerEnter={() => actions?.onHoverUrl?.(src.url)}
                onPointerLeave={() => actions?.onHoverUrl?.(null)}
                onFocus={() => actions?.onHoverUrl?.(src.url)}
                onBlur={() => actions?.onHoverUrl?.(null)}
                onClick={() => {
                  actions?.onHoverUrl?.(null);
                  actions?.onOpenUrl?.(src.url);
                }}
              >
                <span className="hi0-spirit-voice-surface__source-idx tabular-nums" aria-hidden="true">
                  {idx + 1}
                </span>
                <Globe size={11.5} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-spirit-voice-surface__source-host">{src.domain}</span>
                <ArrowUpRight size={11} strokeWidth={1.9} aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Row 3: Progressive General-Purpose Streaming Output Canvas (Markdown + hi0-ui + Outputs) */}
      {hasRichCanvas ? (
        <div className="hi0-spirit-voice-surface__canvas">
          {activeVisualOutput ? (
            <div className="hi0-spirit-voice-surface__canvas-bar">
              <div className="hi0-spirit-voice-surface__canvas-meta">
                {activeVisualOutput.streaming ? (
                  <span
                    className="hi0-spirit-voice-surface__stream-dot"
                    aria-hidden="true"
                  />
                ) : null}
                {activeVisualOutput.title ? (
                  <strong className="hi0-spirit-voice-surface__canvas-title">
                    {activeVisualOutput.title}
                  </strong>
                ) : null}
                {activeTools.length > 0 ? (
                  <div className="hi0-spirit-msg__traces">
                    {activeTools.slice(-3).map((tr) => (
                      <span
                        key={tr.callId}
                        className="hi0-spirit-trace-chip"
                        data-status={tr.status}
                      >
                        {tr.toolName === 'shell' ? (
                          <Terminal size={11} aria-hidden="true" />
                        ) : (
                          <Wrench size={11} aria-hidden="true" />
                        )}
                        <span>{tr.toolName}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="hi0-spirit-voice-surface__canvas-actions">
                {activeVisualOutput.markdown.trim().length > 0 ? (
                  <button
                    type="button"
                    className="hi0-spirit-voice-surface__save-btn"
                    data-saved={String(Boolean(effectiveSavedPath))}
                    disabled={savingOutput}
                    onClick={() => void handleSaveToOutputs()}
                    title={
                      effectiveSavedPath
                        ? t('managed.openOutputs')
                        : t('managed.voice.saveToOutputsHint')
                    }
                  >
                    {effectiveSavedPath ? (
                      <>
                        <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                        <span>{t('managed.voice.savedToOutputs')}</span>
                      </>
                    ) : (
                      <>
                        <FolderDown size={12.5} strokeWidth={1.9} aria-hidden="true" />
                        <span>{t('managed.voice.saveToOutputs')}</span>
                      </>
                    )}
                  </button>
                ) : null}

                {sessionId && onOpenFullSession ? (
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => onOpenFullSession(sessionId)}
                    aria-label={t('managed.stage.fullSession')}
                    title={t('managed.stage.fullSession')}
                  >
                    <ExternalLink size={13.5} aria-hidden="true" />
                  </button>
                ) : null}

                {activeVisualOutput.canClear ? (
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => {
                      if (
                        activeVisualOutput.clearKind === 'turn' &&
                        activeVisualOutput.turnMessageId
                      ) {
                        onDismissCompletedTurnOutput?.(activeVisualOutput.turnMessageId);
                        return;
                      }
                      onClearLiveOutput();
                    }}
                    aria-label={t('common.close')}
                    title={t('common.close')}
                  >
                    <X size={13.5} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {saveError ? (
            <div className="hi0-spirit-panel__error" role="alert">
              {saveError}
            </div>
          ) : null}

          <div ref={outputScrollRef} className="hi0-spirit-voice-surface__body">
            {activeVisualOutput ? (
              <>
                {streaming?.thought && !activeVisualOutput.markdown ? (
                  <div className="hi0-spirit-msg__thought">
                    {streaming.thought.slice(-220)}
                  </div>
                ) : null}
                {activeVisualOutput.markdown ? (
                  <ManagedMarkdown text={activeVisualOutput.markdown} />
                ) : null}
              </>
            ) : null}

            {pendingQuestion ? (
              <ManagedQuestionCard
                request={pendingQuestion}
                inline
                onAnswer={(reqId, answers) => onAnswerQuestion(reqId, answers, 'answered')}
                onDecline={(reqId) => onAnswerQuestion(reqId, {}, 'declined')}
              />
            ) : null}

            {lastError && !isRunning ? (
              <div className="hi0-spirit-panel__error" role="alert">
                {lastError}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Row 4: On-Demand Inline Text Composer when user clicks `Type` inside an active session */}
      {inlineComposerOpen && configured ? (
        <div className="hi0-spirit-voice-surface__composer-wrap">
          {pendingImages.length > 0 ? (
            <div className="hi0-spirit-panel__imgs">
              {pendingImages.map((img, idx) => (
                <span key={`${img.name}-${idx}`} className="hi0-spirit-capsule__img-chip">
                  <img src={img.previewUrl} alt="" />
                  <button
                    type="button"
                    onClick={() => onRemovePendingImage(idx)}
                    aria-label={t('common.close')}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {isRunning ? (
            <div className="hi0-spirit-panel__duplex-bar">
              <div
                className="hi0-spirit-duplex-switch hi0-spirit-duplex-switch--panel"
                role="group"
                aria-label={t('managed.duplex.modeAria')}
              >
                <button
                  type="button"
                  className="hi0-spirit-duplex-switch__btn"
                  data-mode-option="ask"
                  data-active={runningMode === 'ask'}
                  aria-pressed={runningMode === 'ask'}
                  onClick={() => onRunningModeChange('ask')}
                >
                  {t('managed.duplex.ask')}
                </button>
                <button
                  type="button"
                  className="hi0-spirit-duplex-switch__btn"
                  data-mode-option="steer"
                  data-active={runningMode === 'steer'}
                  aria-pressed={runningMode === 'steer'}
                  onClick={() => onRunningModeChange('steer')}
                >
                  {t('managed.duplex.steer')}
                </button>
              </div>
            </div>
          ) : null}

          <form className="hi0-spirit-panel__composer" onSubmit={onSubmitText}>
            <textarea
              ref={inlineInputRef}
              rows={1}
              className="hi0-spirit-panel__textarea"
              value={draft}
              onFocus={() => onComposerFocusChange(true)}
              onBlur={() => onComposerFocusChange(false)}
              onChange={(ev) => onDraftChange(ev.target.value)}
              onPaste={onPasteImage}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  onSubmitText();
                }
              }}
              placeholder={
                isRunning
                  ? runningMode === 'ask'
                    ? t('managed.duplex.askPlaceholder')
                    : t('managed.duplex.steerPlaceholder')
                  : t('managed.orb.askPlaceholder')
              }
              aria-label={t('managed.orb.askPlaceholder')}
            />
            <div className="hi0-spirit-panel__composer-btns">
              <button
                type="button"
                className="hi0-spirit-panel__attach-btn"
                onClick={onAttachImageClick}
                aria-label={t('managed.orb.attachImage')}
                title={t('managed.orb.attachImage')}
              >
                <ImagePlus size={15} aria-hidden="true" />
              </button>
              <button
                type="submit"
                className="hi0-spirit-panel__send-btn"
                data-send-mode={isRunning ? runningMode : 'prompt'}
                disabled={!draft.trim() && pendingImages.length === 0}
                aria-label={t('managed.stage.run')}
              >
                <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
