import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Loader2,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { Button, ChromeButton, Textarea } from '../ui';
import {
  Hi0ImMessageRow,
  formatImDisplayMessageText,
  type Hi0ImLinkedArtifactInfo,
} from './Hi0ImMessageRow';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import { resolveLiveTaskPhaseLabel } from './task-stage-phase';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
} from './types';
import { getStableMessageRowKey, type LedgerManagedMessage } from './thread-state-ledger';
import {
  useManagedSessionStreaming,
  type ManagedPromptImageAttachment,
} from './useManagedAgent';
import './hi0-im-panel.css';

export { formatImDisplayMessageText, type Hi0ImLinkedArtifactInfo };

export interface Hi0ImPanelProps {
  configured: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  /** Optional streaming override (used by unit tests); when omitted, `Hi0ImStreamingTail` subscribes locally. */
  streaming?: ManagedStreamingTurnState | null;
  /** Keeps live streaming subscription inactive while the enclosing drawer is closed. Defaults to `true`. */
  streamingActive?: boolean;
  artifactsBySessionId?: ReadonlyMap<string, Hi0ImLinkedArtifactInfo>;
  focusInputSeq?: number;
  prefillDraft?: { text: string; seq: number } | null;
  sending?: boolean;
  lastError?: string | null;
  onDismissError?: () => void;
  onOpenArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
    images?: readonly ManagedPromptImageAttachment[],
  ) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

const TIME_DIVIDER_GAP_MS = 10 * 60_000;
const NEAR_BOTTOM_THRESHOLD_PX = 140;

function readBlobAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(file);
  });
}

interface Hi0ImComposerHandle {
  retrySend: () => void;
}

interface Hi0ImComposerProps {
  configured: boolean;
  isMainRunning: boolean;
  sending: boolean;
  sessionId: string | null;
  focusInputSeq: number;
  prefillDraft: { text: string; seq: number } | null;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
    images?: readonly ManagedPromptImageAttachment[],
  ) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onAfterSend: () => void;
}

const Hi0ImRunningStatus = memo(function Hi0ImRunningStatus({
  startedAt,
  phaseLabel,
  stepCount = 0,
  followup = false,
}: {
  startedAt?: number;
  phaseLabel: string;
  stepCount?: number;
  followup?: boolean;
}) {
  const { t } = useI18n();
  const [elapsedSec, setElapsedSec] = useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0,
  );

  useEffect(() => {
    const base = startedAt || Date.now();
    const sync = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    sync();
    const id = window.setInterval(sync, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  const clock = `${mins}:${secs.toString().padStart(2, '0')}`;

  return (
    <div
      className={followup ? 'hi0-im__typing hi0-im__typing--followup' : 'hi0-im__typing'}
      role="status"
      aria-live="polite"
      aria-label={phaseLabel}
      data-im-running-status="true"
    >
      <span className="hi0-im__typing-pulse" aria-hidden="true" />
      <span className="hi0-im__typing-phase">{phaseLabel}</span>
      {stepCount > 0 ? (
        <span className="hi0-im__typing-steps tabular-nums">
          {t('imRunning.stepsCount' as never, { count: stepCount })}
        </span>
      ) : null}
      {elapsedSec >= 1 ? (
        <span className="hi0-im__typing-clock tabular-nums">{clock}</span>
      ) : null}
    </div>
  );
});

const MAX_IM_PENDING_IMAGES = 4;

const Hi0ImComposer = memo(
  forwardRef<Hi0ImComposerHandle, Hi0ImComposerProps>(function Hi0ImComposer(
    {
      configured,
      isMainRunning,
      sending,
      sessionId,
      focusInputSeq,
      prefillDraft,
      onSendPrompt,
      onCancel,
      onAfterSend,
    },
    ref,
  ) {
    const { t } = useI18n();
    const [draft, setDraft] = useState('');
    const [pendingImages, setPendingImages] = useState<
      Array<ManagedPromptImageAttachment & { id: string; name: string; previewUrl: string }>
    >([]);
    const [pasteNotice, setPasteNotice] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const pendingImagesCountRef = useRef(0);
    pendingImagesCountRef.current = pendingImages.length;
    const lastPrefillSeqRef = useRef<number>(0);
    const lastCompositionEndAtRef = useRef<number | null>(null);

    useEffect(() => {
      if (focusInputSeq <= 0) return;
      const raf = window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }, [focusInputSeq]);

    useEffect(() => {
      if (!prefillDraft || prefillDraft.seq === lastPrefillSeqRef.current) return;
      lastPrefillSeqRef.current = prefillDraft.seq;
      setDraft(prefillDraft.text);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }, [prefillDraft]);

    const handlePaste = useCallback(
      async (ev: ClipboardEvent<HTMLTextAreaElement>) => {
        const items = ev.clipboardData?.items;
        if (!items || items.length === 0) return;
        const imageFiles: File[] = [];
        for (const item of Array.from(items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const f = item.getAsFile();
            if (f) imageFiles.push(f);
          }
        }
        if (imageFiles.length === 0) return;
        ev.preventDefault();
        const remainingSlots = Math.max(0, MAX_IM_PENDING_IMAGES - pendingImagesCountRef.current);
        const exceededLimit = imageFiles.length > remainingSlots;
        const filesToDecode = imageFiles.slice(0, remainingSlots);
        const additions: Array<
          ManagedPromptImageAttachment & { id: string; name: string; previewUrl: string }
        > = [];
        let decodeFailed = false;
        for (const file of filesToDecode) {
          try {
            const dataUrl = await readBlobAsDataUrl(file);
            const commaIdx = dataUrl.indexOf(',');
            if (commaIdx < 0) {
              decodeFailed = true;
              continue;
            }
            const base64 = dataUrl.slice(commaIdx + 1);
            additions.push({
              id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name: file.name || 'image.png',
              mimeType: file.type || 'image/png',
              data: base64,
              previewUrl: dataUrl,
            });
          } catch {
            decodeFailed = true;
          }
        }
        if (additions.length > 0) {
          setPendingImages((prev) => [...prev, ...additions].slice(0, MAX_IM_PENDING_IMAGES));
        }
        if (exceededLimit) {
          setPasteNotice(t('companionDrawer.pasteLimitNotice' as never));
        } else if (decodeFailed) {
          setPasteNotice(t('companionDrawer.pasteDecodeErrorNotice' as never));
        } else {
          setPasteNotice(null);
        }
      },
      [t],
    );

    const handleSend = useCallback(async () => {
      const clean = draft.trim();
      if ((!clean && pendingImages.length === 0) || submitting || sending) return;
      const imgsToSend: ManagedPromptImageAttachment[] = pendingImages.map(
        ({ mimeType, data }) => ({ mimeType, data }),
      );
      setSubmitting(true);
      try {
        const result = await onSendPrompt(
          clean,
          'auto',
          sessionId,
          imgsToSend.length > 0 ? imgsToSend : undefined,
        );
        if (result != null && result !== false) {
          setDraft('');
          setPendingImages([]);
          setPasteNotice(null);
          onAfterSend();
        }
      } catch {
        // Keep draft and pendingImages intact so the user can retry
      } finally {
        setSubmitting(false);
      }
    }, [draft, onAfterSend, onSendPrompt, pendingImages, sending, sessionId, submitting]);

    useImperativeHandle(
      ref,
      () => ({
        retrySend: () => {
          void handleSend();
        },
      }),
      [handleSend],
    );

    const handleKeyDown = useCallback(
      (ev: KeyboardEvent<HTMLTextAreaElement>) => {
        if (ev.key !== 'Enter' || ev.shiftKey) return;
        if (ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229) return;
        const lastEnd = lastCompositionEndAtRef.current;
        if (lastEnd !== null && Math.abs(ev.nativeEvent.timeStamp - lastEnd) < 120) return;
        ev.preventDefault();
        void handleSend();
      },
      [handleSend],
    );

    const isBusy = submitting || sending;
    const hasInput = draft.trim().length > 0 || pendingImages.length > 0;
    const canSend = hasInput && !isBusy;

    return (
      <div className="hi0-im__composer-wrap">
        {pasteNotice ? (
          <div className="hi0-im__paste-notice" role="status">
            <span className="hi0-im__paste-notice-text">{pasteNotice}</span>
            <ChromeButton
              className="hi0-im__pending-remove"
              aria-label={t('companionDrawer.dismiss' as never)}
              onClick={() => setPasteNotice(null)}
            >
              <X size={11} strokeWidth={2.2} aria-hidden="true" />
            </ChromeButton>
          </div>
        ) : null}

        {pendingImages.length > 0 ? (
          <div className="hi0-im__pending-images">
            {pendingImages.map((img) => (
              <span key={img.id} className="hi0-im__pending-chip">
                <img src={img.previewUrl} alt={img.name} className="hi0-im__pending-thumb" />
                <span className="hi0-im__pending-name">{img.name}</span>
                <ChromeButton
                  className="hi0-im__pending-remove"
                  aria-label={t('common.remove' as never)}
                  onClick={() =>
                    setPendingImages((prev) => prev.filter((item) => item.id !== img.id))
                  }
                >
                  <X size={11} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              </span>
            ))}
          </div>
        ) : null}

        <div className="hi0-im__composer">
          <div className="hi0-im__input-wrap">
            <Textarea
              ref={textareaRef}
              label={t('companionDrawer.placeholder' as never)}
              hideLabel
              rows={1}
              autoGrow
              maxHeightPx={128}
              value={draft}
              disabled={!configured}
              placeholder={t('companionDrawer.placeholder' as never)}
              onChange={(ev) => setDraft(ev.target.value)}
              onKeyDown={handleKeyDown}
              onCompositionEnd={(ev) => {
                lastCompositionEndAtRef.current = ev.nativeEvent.timeStamp;
              }}
              onPaste={(ev) => void handlePaste(ev)}
            />
          </div>

          {isMainRunning && !hasInput && !isBusy ? (
            <ChromeButton
              className="hi0-im__send-btn hi0-im__send-btn--stop"
              aria-label={t('managed.stopAction')}
              onClick={() => void onCancel(sessionId)}
            >
              <Square size={12} strokeWidth={2.2} aria-hidden="true" />
            </ChromeButton>
          ) : (
            <ChromeButton
              className="hi0-im__send-btn"
              data-ready={canSend ? 'true' : undefined}
              data-busy={isBusy ? 'true' : undefined}
              aria-busy={isBusy || undefined}
              disabled={!canSend}
              aria-label={t('managed.sendAction' as never)}
              onClick={() => void handleSend()}
            >
              {isBusy ? (
                <Loader2
                  size={15}
                  strokeWidth={2.3}
                  className="hi0-im__send-spinner"
                  aria-hidden="true"
                />
              ) : (
                <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
              )}
            </ChromeButton>
          )}
        </div>
      </div>
    );
  }),
);

interface Hi0ImStreamingTailProps {
  sessionId: string | null;
  sessionStatus: ManagedSessionSummary['status'] | undefined;
  streamingActive: boolean;
  streamingOverride: ManagedStreamingTurnState | null | undefined;
  onContentChange: () => void;
}

const Hi0ImStreamingTail = memo(function Hi0ImStreamingTail({
  sessionId,
  sessionStatus,
  streamingActive,
  streamingOverride,
  onContentChange,
}: Hi0ImStreamingTailProps) {
  const { t } = useI18n();
  const translate = useCallback(
    (key: string, params?: Record<string, string | number>) => t(key as never, params),
    [t],
  );
  const liveStreaming = useManagedSessionStreaming(
    streamingActive && streamingOverride === undefined ? sessionId : null,
  );
  const streaming = streamingActive
    ? streamingOverride !== undefined
      ? streamingOverride
      : liveStreaming
    : null;

  const isRunning = sessionStatus === 'running' || Boolean(streaming);
  const streamingText = streaming?.text?.trim() ?? '';
  const tools = streaming?.tools ?? [];
  const hasActiveTool = tools.some((tr) => tr.status === 'running');

  const tailKey =
    streamingActive && isRunning
      ? `${streamingText.length}:${tools.length}:${hasActiveTool ? 1 : 0}`
      : '';
  const prevTailKeyRef = useRef(tailKey);

  useEffect(() => {
    if (tailKey === prevTailKeyRef.current) return;
    prevTailKeyRef.current = tailKey;
    if (tailKey) {
      onContentChange();
    }
  }, [onContentChange, tailKey]);

  if (!streamingActive || !isRunning) return null;

  const localizedPhase = hasActiveTool
    ? resolveLiveTaskPhaseLabel(streaming, null, translate)
    : streaming?.latestThoughtHeading?.trim() ||
      (streaming?.thought?.trim()
        ? t('managed.stage.thinking')
        : resolveLiveTaskPhaseLabel(streaming, null, translate));

  return (
    <div className="hi0-im__row hi0-im__row--assistant">
      {streamingText ? (
        <div className="hi0-im__prose">
          <ManagedMarkdown text={streamingText} />
        </div>
      ) : null}
      {!streamingText || hasActiveTool ? (
        <Hi0ImRunningStatus
          startedAt={streaming?.startedAt}
          phaseLabel={localizedPhase}
          stepCount={tools.length}
          followup={Boolean(streamingText)}
        />
      ) : null}
    </div>
  );
});

/**
 * Pure Standalone Right IM Conversation Panel (`Hi0ImPanel`).
 * Completely decoupled from `ManagedSessionDetailView`.
 *
 * Design invariants:
 * - Zero top title / zero top divider / zero pinned task monitor cards inside chat.
 * - Top-aligned natural conversation flow (eliminates empty top chasm).
 * - Right-aligned user bubbles, clean left-aligned Hi0 prose, compact 16:10 clickable Artifact cards.
 * - Fixed pinned bottom single-line pill composer isolated in `Hi0ImComposer` so typing never re-renders chat history.
 * - Live streaming tail isolated in `Hi0ImStreamingTail` so `text.delta` chunks never re-render historical rows.
 */
export const Hi0ImPanel = memo(function Hi0ImPanel({
  configured,
  session,
  streaming,
  streamingActive = true,
  artifactsBySessionId,
  focusInputSeq = 0,
  prefillDraft = null,
  sending = false,
  lastError = null,
  onDismissError,
  onOpenArtifact,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onOpenAgentSettings,
}: Hi0ImPanelProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const forceScrollRef = useRef(false);
  const prevQuestionIdRef = useRef<string>('');
  const composerRef = useRef<Hi0ImComposerHandle | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  useEffect(() => {
    if (!lastError || lastError !== dismissedError) {
      setDismissedError(null);
    }
  }, [dismissedError, lastError]);

  const visibleError = lastError && lastError !== dismissedError ? lastError : null;

  const handleDismissError = useCallback(() => {
    if (lastError) {
      setDismissedError(lastError);
    }
    onDismissError?.();
  }, [lastError, onDismissError]);

  const messages = useMemo(() => {
    if (!session || !('messages' in session) || !Array.isArray(session.messages)) {
      return [];
    }
    return session.messages.filter((m) => {
      if (m.sidecar) return false;
      // Voice turns remain in shared backend Agent memory, but the Right IM Drawer renders
      // pure text IM conversation so noisy voice ASR fragments never clutter the chat window.
      if (m.channel === 'voice') return false;
      if (m.role !== 'user' && m.role !== 'assistant') return false;
      const hasText = typeof m.text === 'string' && m.text.trim().length > 0;
      const hasImages = typeof m.imageCount === 'number' && m.imageCount > 0;
      return hasText || hasImages;
    });
  }, [session]);

  const isMainRunning = session?.status === 'running' || Boolean(streaming);
  const pendingQuestion = session?.pendingQuestion ?? null;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleScroll = () => {
      nearBottomRef.current =
        el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_THRESHOLD_PX;
    };
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', handleScroll);
    };
  }, []);

  const scheduleScrollToBottom = useCallback((force = false) => {
    if (force) {
      forceScrollRef.current = true;
      nearBottomRef.current = true;
    }
    if (!force && !nearBottomRef.current) return;
    if (scrollRafRef.current !== null || typeof window === 'undefined') return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const shouldForce = forceScrollRef.current;
      forceScrollRef.current = false;
      const el = scrollRef.current;
      if (!el) return;
      if (shouldForce || nearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  // Smoothly keep latest reply or pending question in view when messages or questions change
  const pendingQuestionId = pendingQuestion?.requestId ?? '';
  const messageTailKey = `${messages.length}:${messages[messages.length - 1]?.id ?? ''}:${pendingQuestionId}`;
  useEffect(() => {
    const isNewQuestion = Boolean(pendingQuestionId) && pendingQuestionId !== prevQuestionIdRef.current;
    prevQuestionIdRef.current = pendingQuestionId;
    scheduleScrollToBottom(messages.length <= 4 || isNewQuestion);
  }, [messageTailKey, messages.length, pendingQuestionId, scheduleScrollToBottom]);

  const scrollToBottom = useCallback(() => {
    scheduleScrollToBottom(true);
  }, [scheduleScrollToBottom]);

  const handleStreamingContentChange = useCallback(() => {
    scheduleScrollToBottom(false);
  }, [scheduleScrollToBottom]);

  // Deduplicate Artifact card rendering so each delivered Artifact shows once cleanly below its completion message
  const latestAssistantMsgIdByArtifactId = useMemo(() => {
    const map = new Map<string, string>();
    if (!artifactsBySessionId || artifactsBySessionId.size === 0) return map;
    for (const msg of messages) {
      if (msg.role !== 'assistant' || !msg.linkedSessionId) continue;
      const art = artifactsBySessionId.get(msg.linkedSessionId);
      if (art) {
        map.set(art.artifactId, msg.id);
      }
    }
    return map;
  }, [artifactsBySessionId, messages]);

  return (
    <div className="hi0-im" data-im-panel="true">
      <div className="hi0-im__top-fade" aria-hidden="true" />

      <div ref={scrollRef} className="hi0-im__scroll">
        {!configured ? (
          <div className="hi0-im__empty">
            <p className="hi0-im__empty-title">{t('companionDrawer.unconfiguredTitle' as never)}</p>
            <p className="hi0-im__empty-hint">{t('companionDrawer.unconfiguredHint' as never)}</p>
            {onOpenAgentSettings ? (
              <Button size="sm" variant="primary" onClick={onOpenAgentSettings}>
                {t('activity.managed.configureAction')}
              </Button>
            ) : null}
          </div>
        ) : messages.length === 0 && !isMainRunning && !pendingQuestion ? (
          <div className="hi0-im__empty">
            <p className="hi0-im__empty-title">{t('companionDrawer.emptyTitle' as never)}</p>
            <p className="hi0-im__empty-hint">{t('companionDrawer.emptyHint' as never)}</p>
          </div>
        ) : (
          <div className="hi0-im__messages">
            {messages.map((msg, idx) => {
              const prev = idx > 0 ? messages[idx - 1] : null;
              const showTimeDivider =
                !prev || Math.abs(msg.createdAt - prev.createdAt) >= TIME_DIVIDER_GAP_MS;
              const linkedArt =
                msg.role === 'assistant' && msg.linkedSessionId
                  ? artifactsBySessionId?.get(msg.linkedSessionId) ?? null
                  : null;
              const resolvedArtifact =
                linkedArt && latestAssistantMsgIdByArtifactId.get(linkedArt.artifactId) === msg.id
                  ? linkedArt
                  : null;

              return (
                <Hi0ImMessageRow
                  key={getStableMessageRowKey(msg as LedgerManagedMessage)}
                  msg={msg}
                  showTimeDivider={showTimeDivider}
                  linkedArtifact={resolvedArtifact}
                  onOpenArtifact={onOpenArtifact}
                />
              );
            })}

            <Hi0ImStreamingTail
              sessionId={session?.id ?? null}
              sessionStatus={session?.status}
              streamingActive={streamingActive}
              streamingOverride={streaming}
              onContentChange={handleStreamingContentChange}
            />

            {pendingQuestion ? (
              <ManagedQuestionCard
                key={pendingQuestion.requestId}
                inline
                request={pendingQuestion}
                onAnswer={(requestId, answers) =>
                  onAnswerQuestion(requestId, answers, 'answered', session?.id ?? null)
                }
                onDecline={(requestId) =>
                  onAnswerQuestion(requestId, {}, 'declined', session?.id ?? null)
                }
              />
            ) : null}
          </div>
        )}
      </div>

      {visibleError ? (
        <div className="hi0-im__error" role="alert">
          <AlertTriangle
            size={15}
            strokeWidth={2}
            className="hi0-im__error-icon"
            aria-hidden="true"
          />
          <p className="hi0-im__error-text">{visibleError}</p>
          <div className="hi0-im__error-actions">
            <ChromeButton
              className="hi0-im__error-btn hi0-im__error-btn--retry"
              onClick={() => composerRef.current?.retrySend()}
            >
              {t('companionDrawer.retry' as never)}
            </ChromeButton>
            <ChromeButton
              className="hi0-im__error-btn hi0-im__error-btn--dismiss"
              onClick={handleDismissError}
            >
              {t('companionDrawer.dismiss' as never)}
            </ChromeButton>
          </div>
        </div>
      ) : null}

      {/* Fixed Pinned Bottom Single-Line Pill Composer */}
      <Hi0ImComposer
        ref={composerRef}
        configured={configured}
        isMainRunning={isMainRunning}
        sending={sending}
        sessionId={session?.id ?? null}
        focusInputSeq={focusInputSeq}
        prefillDraft={prefillDraft}
        onSendPrompt={onSendPrompt}
        onCancel={onCancel}
        onAfterSend={scrollToBottom}
      />
    </div>
  );
});
