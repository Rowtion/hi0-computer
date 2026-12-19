import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Layers,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { Badge, Button, SegmentedControl, Tooltip } from '../ui';
import { useI18n } from '../i18n';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import { StageModelPopover } from './StageModelPopover';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
} from './types';
import './managed-stage.css';

export interface ManagedStageBarProps {
  visible: boolean;
  dockVisible?: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
  activeModelLabel?: string;
  lastError?: string | null;
  hasOutputs?: boolean;
  liveActivityTail?: readonly string[];
  onSteer: (text: string) => void | Promise<unknown>;
  onSendPrompt: (text: string, mode?: ManagedInputMode) => void | Promise<unknown>;
  onCancel: () => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => void | Promise<unknown>;
  onOpenSession: (sessionId: string) => void;
  onOpenOutputs?: () => void;
  onOpenAgentSettings?: () => void;
  onDismiss: () => void;
}

export function ManagedStageBar({
  visible,
  dockVisible = false,
  session,
  streaming,
  activeModelLabel,
  lastError = null,
  hasOutputs = false,
  liveActivityTail = [],
  onSteer,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onOpenSession,
  onOpenOutputs,
  onOpenAgentSettings,
  onDismiss,
}: ManagedStageBarProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [runInputMode, setRunInputMode] = useState<'steer' | 'followup'>('steer');
  const [folded, setFolded] = useState(false);
  const [submittingQuestion, setSubmittingQuestion] = useState(false);
  const [sentNotice, setSentNotice] = useState<'steer' | 'followup' | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUpRef = useRef(false);

  const isRunning = Boolean(
    session &&
      (session.status === 'running' ||
        session.status === 'waiting_question' ||
        session.status === 'waiting_human'),
  );

  const latestAssistantText = useMemo(() => {
    if (!session) return '';
    if ('messages' in session && Array.isArray(session.messages)) {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const m = session.messages[i];
        if (m.role === 'assistant' && m.text.trim()) {
          return m.text.trim();
        }
      }
    }
    return session.lastMessagePreview?.trim() || '';
  }, [session]);

  const activeTool = useMemo(() => {
    const tools = streaming?.tools ?? [];
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      if (tools[i].status === 'running') return tools[i];
    }
    return tools.length > 0 ? tools[tools.length - 1] : null;
  }, [streaming?.tools]);

  const modeOptions = useMemo(
    () => [
      { value: 'steer', label: t('managed.mode.steer') },
      { value: 'followup', label: t('managed.mode.followup') },
    ],
    [t],
  );

  const streamingText = streaming?.text.trim() || '';
  const toolPreview =
    activeTool?.outputPreview?.trim() ||
    activeTool?.inputPreview?.trim() ||
    (liveActivityTail.length > 0 ? liveActivityTail.join('\n') : '');

  const bodyText = !session
    ? ''
    : isRunning
      ? streamingText || toolPreview
      : session.status === 'error'
        ? lastError || session.lastMessagePreview || ''
        : latestAssistantText;

  const bodyIsMono = isRunning && !streamingText && Boolean(toolPreview);

  // Automatically unfold when a new session or newly completed reply arrives
  useEffect(() => {
    setFolded(false);
    userScrolledUpRef.current = false;
  }, [session?.id, session?.status]);

  // Smoothly auto-follow streaming text unless the user scrolled up to read earlier paragraphs
  useEffect(() => {
    if (!isRunning || folded || !streamingText) return;
    const el = readerRef.current;
    if (!el || userScrolledUpRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [isRunning, folded, streamingText]);

  // Global Escape dismisses the settled Spotlight Drawer cleanly (returning the Dock)
  useEffect(() => {
    if (!visible || isRunning) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (draft.trim().length > 0) return;
      // Don't hijack Escape if a child model popover dialog is currently open
      if (rootRef.current?.querySelector('[role="dialog"], [role="listbox"]')) return;
      ev.preventDefault();
      onDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, isRunning, draft, onDismiss]);

  if (!visible || !session) return null;

  const pendingQuestion = session.pendingQuestion ?? null;

  const dotTone =
    session.status === 'running'
      ? 'running'
      : session.status === 'waiting_question' || session.status === 'waiting_human'
        ? 'waiting'
        : session.status === 'error'
          ? 'error'
          : session.status === 'cancelled'
            ? 'cancelled'
            : 'completed';

  const statusLabel =
    session.status === 'running'
      ? t('managed.status.running')
      : session.status === 'waiting_question'
        ? t('managed.status.waitingQuestion')
        : session.status === 'waiting_human'
          ? t('managed.status.waitingHuman')
          : session.status === 'error'
            ? t('managed.status.error')
            : session.status === 'cancelled'
              ? t('managed.status.cancelled')
              : t('managed.status.completed');

  const handleSubmitInline = () => {
    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    if (isRunning) {
      if (runInputMode === 'steer') {
        void onSteer(clean);
        setSentNotice('steer');
      } else {
        void onSendPrompt(clean, 'followup');
        setSentNotice('followup');
      }
      window.setTimeout(() => setSentNotice(null), 1600);
    } else {
      setFolded(false);
      userScrolledUpRef.current = false;
      void onSendPrompt(clean, 'prompt');
    }
  };

  const hasBody = Boolean(bodyText);

  return (
    <div
      ref={rootRef}
      className="hi0-mstage-anchor"
      data-dock-visible={dockVisible ? 'true' : 'false'}
      role="region"
      aria-label={t('managed.capsuleAria')}
    >
      {pendingQuestion ? (
        <ManagedQuestionCard
          key={pendingQuestion.requestId}
          request={pendingQuestion}
          submitting={submittingQuestion}
          onAnswer={async (requestId, answers) => {
            setSubmittingQuestion(true);
            try {
              await onAnswerQuestion(requestId, answers, 'answered');
            } finally {
              setSubmittingQuestion(false);
            }
          }}
          onDecline={async (requestId) => {
            setSubmittingQuestion(true);
            try {
              await onAnswerQuestion(requestId, {}, 'declined');
            } finally {
              setSubmittingQuestion(false);
            }
          }}
        />
      ) : null}

      <div
        className="hi0-mstage"
        data-status={session.status}
        data-folded={folded ? 'true' : 'false'}
        data-has-body={hasBody && !folded ? 'true' : 'false'}
      >
        {/* Quiet Single-Line Spotlight Header */}
        <div className="hi0-mstage__head">
          <div className="hi0-mstage__head-left">
            <span
              className="hi0-mstage__dot"
              data-tone={dotTone}
              title={statusLabel}
              aria-label={statusLabel}
            />

            <span className="hi0-mstage__title">
              {session.title.trim() || statusLabel}
            </span>

            {isRunning && activeTool ? (
              <span className="hi0-mstage__tool-chip">
                <Terminal size={11} aria-hidden="true" />
                <span>{activeTool.toolName}</span>
                {streaming && streaming.tools.length > 1 ? (
                  <span>· {streaming.tools.length}</span>
                ) : null}
              </span>
            ) : null}

            {sentNotice ? (
              <Badge size="sm" tone="success" icon={<Check size={11} />}>
                {sentNotice === 'steer' ? t('managed.steerSent') : t('managed.followupQueued')}
              </Badge>
            ) : null}
          </div>

          <div className="hi0-mstage__head-actions">
            {!isRunning && hasOutputs && onOpenOutputs ? (
              <Tooltip content={t('managed.openOutputs')}>
                <button
                  type="button"
                  className="hi0-mstage__icon-btn"
                  aria-label={t('managed.openOutputs')}
                  onClick={onOpenOutputs}
                >
                  <Layers size={13.5} aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}

            {hasBody ? (
              <Tooltip content={folded ? t('managed.expandReply') : t('managed.collapseReply')}>
                <button
                  type="button"
                  className="hi0-mstage__icon-btn"
                  aria-label={folded ? t('managed.expandReply') : t('managed.collapseReply')}
                  aria-expanded={!folded}
                  onClick={() => setFolded((prev) => !prev)}
                >
                  {folded ? (
                    <ChevronUp size={14.5} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={14.5} aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            ) : null}

            <Tooltip content={t('managed.openSession')}>
              <button
                type="button"
                className="hi0-mstage__icon-btn"
                aria-label={t('managed.openSession')}
                onClick={() => onOpenSession(session.id)}
              >
                <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            </Tooltip>

            {!isRunning ? (
              <Tooltip content={t('managed.dismissReplyAria')}>
                <button
                  type="button"
                  className="hi0-mstage__icon-btn"
                  aria-label={t('managed.dismissReplyAria')}
                  onClick={onDismiss}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}
          </div>
        </div>

        {/* Full Editorial Markdown Reading Sheet (Zero 3-Line Clamping!) */}
        {hasBody && !folded ? (
          bodyIsMono ? (
            <div className="hi0-mstage__mono-strip">{bodyText}</div>
          ) : session.status === 'error' ? (
            <div className="hi0-mstage__error-body">{bodyText}</div>
          ) : (
            <div
              ref={readerRef}
              className="hi0-mstage__reader"
              onScroll={(ev) => {
                const el = ev.currentTarget;
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 28;
                userScrolledUpRef.current = !nearBottom;
              }}
            >
              <ManagedMarkdown text={bodyText} />
            </div>
          )
        ) : null}

        {/* Seamless Flush Composer Footer (Zero Nested Input Border Box) */}
        <div className="hi0-mstage__composer">
          {isRunning ? (
            <div className="hi0-mstage__mode-switch">
              <SegmentedControl
                label={t('managed.capsuleAria')}
                options={modeOptions}
                value={runInputMode}
                onValueChange={(v) => setRunInputMode(v as 'steer' | 'followup')}
              />
            </div>
          ) : (
            <StageModelPopover
              placement="top"
              compact
              modelLabel={activeModelLabel || session.model}
              onManageProviders={onOpenAgentSettings}
            />
          )}

          <input
            type="text"
            className="hi0-mstage__bare-input"
            aria-label={t('managed.composerAria')}
            value={draft}
            placeholder={
              isRunning
                ? runInputMode === 'steer'
                  ? t('managed.steerPlaceholder')
                  : t('managed.followupPlaceholder')
                : t('managed.continuePlaceholder')
            }
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                handleSubmitInline();
              } else if (ev.key === 'Escape' && !draft.trim() && !isRunning) {
                ev.preventDefault();
                onDismiss();
              }
            }}
          />

          <div className="hi0-mstage__composer-actions">
            {isRunning ? (
              <>
                {draft.trim() ? (
                  <Button size="sm" variant="primary" onClick={handleSubmitInline}>
                    <CornerDownLeft size={13} aria-hidden="true" />
                  </Button>
                ) : null}
                <Button size="sm" variant="danger" onClick={() => void onCancel()}>
                  <Square size={11.5} aria-hidden="true" />
                  <span>{t('managed.stopAction')}</span>
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={!draft.trim()}
                onClick={handleSubmitInline}
              >
                <CornerDownLeft size={13} aria-hidden="true" />
                <span>{t('managed.sendAction')}</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
