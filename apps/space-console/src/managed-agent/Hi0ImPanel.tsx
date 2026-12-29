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
  ArrowUpRight,
  Image as ImageIcon,
  Layers,
  Loader2,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { Button, ChromeButton, Textarea } from '../ui';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import { MessageInlineEditor, MessageTurnActions } from './MessageBranchControls';
import { resolveLiveTaskPhaseLabel } from './task-stage-phase';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
} from './types';
import { getStableMessageRowKey, type LedgerManagedMessage } from './thread-state-ledger';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import './hi0-im-panel.css';

const INTRA_CJK_WS_RE =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;
const CJK_BEFORE_PUNCT_WS_RE =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+([，。！？、：；,.!?;:])/g;
const CJK_AFTER_PUNCT_WS_RE =
  /([，。！？、：；])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g;

/**
 * Strips spurious intra-CJK WordPiece spaces emitted by live voice ASR/TTS transcripts
 * (`"全力以 最快速度 冲刺"` -> `"全力以最快速度冲刺"`) while preserving English/numeric spacing
 * and leaving user-typed `text` messages untouched.
 */
export function formatImDisplayMessageText(
  raw: string,
  channel?: 'voice' | 'text',
): string {
  const trimmed = raw.trim();
  if (!trimmed || channel !== 'voice') return trimmed;
  return trimmed
    .replace(INTRA_CJK_WS_RE, '$1')
    .replace(CJK_BEFORE_PUNCT_WS_RE, '$1$2')
    .replace(CJK_AFTER_PUNCT_WS_RE, '$1');
}

export interface Hi0ImLinkedArtifactInfo {
  sessionId: string;
  artifactId: string;
  title: string;
  previewUrl?: string | null;
  thumbUrl?: string | null;
}

export interface Hi0ImPanelProps {
  configured: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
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
  onEditMessage?: (
    sessionId: string,
    messageId: string,
    text: string,
  ) => void | Promise<unknown>;
  onRegenerateMessage?: (
    sessionId: string,
    messageId: string,
  ) => void | Promise<unknown>;
  onSwitchBranch?: (
    sessionId: string,
    messageId: string,
  ) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

const TIME_DIVIDER_GAP_MS = 10 * 60_000;

function formatImTimeDivider(ts: number, locale: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;

  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return locale === 'en' ? `Today ${timeStr}` : `今天 ${timeStr}`;
  }
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYesterday) {
    return locale === 'en' ? `Yesterday ${timeStr}` : `昨天 ${timeStr}`;
  }
  return locale === 'en'
    ? `${d.getMonth() + 1}/${d.getDate()} ${timeStr}`
    : `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`;
}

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

/**
 * Pure Standalone Right IM Conversation Panel (`Hi0ImPanel`).
 * Completely decoupled from `ManagedSessionDetailView`.
 *
 * Design invariants:
 * - Zero top title / zero top divider / zero pinned task monitor cards inside chat.
 * - Top-aligned natural conversation flow (eliminates empty top chasm).
 * - Right-aligned user bubbles, clean left-aligned Hi0 prose, compact 16:10 clickable Artifact cards.
 * - Fixed pinned bottom single-line pill composer isolated in `Hi0ImComposer` so typing never re-renders chat history.
 */
export const Hi0ImPanel = memo(function Hi0ImPanel({
  configured,
  session,
  streaming,
  artifactsBySessionId,
  focusInputSeq = 0,
  prefillDraft = null,
  sending = false,
  lastError = null,
  onDismissError,
  onOpenArtifact,
  onSendPrompt,
  onCancel,
  onEditMessage,
  onRegenerateMessage,
  onSwitchBranch,
  onAnswerQuestion,
  onOpenAgentSettings,
}: Hi0ImPanelProps) {
  const { t, locale } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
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
  const streamingText = streaming?.text?.trim() ?? '';
  const pendingQuestion = session?.pendingQuestion ?? null;

  // Smoothly keep latest reply or pending question in view when messages, streaming text, or prompts change
  const pendingQuestionId = pendingQuestion?.requestId ?? '';
  const messageTailKey = `${messages.length}:${messages[messages.length - 1]?.id ?? ''}:${streamingText.length}:${pendingQuestionId}`;
  useEffect(() => {
    const isNewQuestion = Boolean(pendingQuestionId) && pendingQuestionId !== prevQuestionIdRef.current;
    prevQuestionIdRef.current = pendingQuestionId;
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom || messages.length <= 4 || isNewQuestion) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messageTailKey, messages.length, pendingQuestionId]);

  const scrollToBottom = useCallback(() => {
    window.requestAnimationFrame(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
  }, []);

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
                {t('shellRail.settingsAria' as never)}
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
              const showArtifactCard =
                Boolean(linkedArt) &&
                latestAssistantMsgIdByArtifactId.get(linkedArt!.artifactId) === msg.id;

              return (
                <div key={getStableMessageRowKey(msg as LedgerManagedMessage)} className="hi0-im__turn">
                  {showTimeDivider ? (
                    <div className="hi0-im__time-divider" aria-hidden="true">
                      <span>{formatImTimeDivider(msg.createdAt, locale)}</span>
                    </div>
                  ) : null}

                  {msg.role === 'user' ? (() => {
                    const displayText = formatImDisplayMessageText(msg.text, msg.channel);
                    const imageCount =
                      typeof msg.imageCount === 'number' && msg.imageCount > 0 ? msg.imageCount : 0;
                    return (
                      <div className="hi0-im__row hi0-im__row--user">
                        {editingMessageId === msg.id && session?.id && onEditMessage ? (
                          <MessageInlineEditor
                            initialText={msg.text}
                            disabled={isMainRunning}
                            compact
                            onCancel={() => setEditingMessageId(null)}
                            onSave={async (nextText) => {
                              await onEditMessage(session.id, msg.id, nextText);
                              setEditingMessageId(null);
                            }}
                          />
                        ) : (
                          <div className="hi0-im__bubble-user">
                            {imageCount > 0 ? (
                              <div className="hi0-im__attachments-grid">
                                <span className="hi0-im__img-badge">
                                  <ImageIcon size={13} strokeWidth={2} aria-hidden="true" />
                                  <span>
                                    {imageCount === 1
                                      ? t('companionDrawer.imageBadgeOne' as never)
                                      : t('companionDrawer.imageBadgeMany' as never, {
                                          count: imageCount,
                                        })}
                                  </span>
                                </span>
                              </div>
                            ) : null}
                            {displayText ? <p className="hi0-im__user-text">{displayText}</p> : null}
                          </div>
                        )}
                        {session?.id ? (
                          <MessageTurnActions
                            msg={msg}
                            disabled={isMainRunning}
                            compact
                            editing={editingMessageId === msg.id}
                            onStartEdit={
                              onEditMessage ? () => setEditingMessageId(msg.id) : undefined
                            }
                            onSwitchBranch={
                              onSwitchBranch
                                ? (targetId) => onSwitchBranch(session.id, targetId)
                                : undefined
                            }
                          />
                        ) : null}
                      </div>
                    );
                  })() : (
                    <div className="hi0-im__row hi0-im__row--assistant">
                      <div className="hi0-im__prose">
                        <ManagedMarkdown
                          text={formatImDisplayMessageText(msg.text, msg.channel)}
                        />
                      </div>
                      {showArtifactCard && linkedArt ? (
                        <ChromeButton
                          className="hi0-im__artifact-card"
                          aria-label={t('artifactsLibrary.openDesktopAria' as never, {
                            title: linkedArt.title,
                          })}
                          onClick={() =>
                            onOpenArtifact?.(linkedArt.artifactId, {
                              title: linkedArt.title,
                              previewUrl: linkedArt.previewUrl ?? null,
                            })
                          }
                        >
                          <div className="hi0-im__artifact-thumb">
                            {linkedArt.thumbUrl ? (
                              <img
                                src={linkedArt.thumbUrl}
                                alt={linkedArt.title}
                                loading="lazy"
                              />
                            ) : (
                              <span className="hi0-im__artifact-fallback" aria-hidden="true">
                                <Layers size={18} strokeWidth={1.6} />
                              </span>
                            )}
                          </div>
                          <div className="hi0-im__artifact-foot">
                            <span className="hi0-im__artifact-title">{linkedArt.title}</span>
                            <ArrowUpRight size={14} strokeWidth={2} aria-hidden="true" />
                          </div>
                        </ChromeButton>
                      ) : null}
                      {session?.id ? (
                        <MessageTurnActions
                          msg={msg}
                          disabled={isMainRunning}
                          compact
                          onRegenerate={
                            onRegenerateMessage
                              ? () => onRegenerateMessage(session.id, msg.id)
                              : undefined
                          }
                          onSwitchBranch={
                            onSwitchBranch
                              ? (targetId) => onSwitchBranch(session.id, targetId)
                              : undefined
                          }
                        />
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}

            {isMainRunning ? (() => {
              const tools = streaming?.tools ?? [];
              const hasActiveTool = tools.some((tr) => tr.status === 'running');
              const translate = t as unknown as (
                key: string,
                params?: Record<string, string | number>,
              ) => string;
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
            })() : null}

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
