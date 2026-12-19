import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Layers,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { Badge, Button, Input, SegmentedControl } from '../ui';
import { useI18n } from '../i18n';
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
  const [expanded, setExpanded] = useState(false);
  const [submittingQuestion, setSubmittingQuestion] = useState(false);
  const [sentNotice, setSentNotice] = useState<'steer' | 'followup' | null>(null);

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

  if (!visible || !session) return null;

  const pendingQuestion = session.pendingQuestion ?? null;

  const statusTone =
    session.status === 'running'
      ? ('info' as const)
      : session.status === 'waiting_question' || session.status === 'waiting_human'
        ? ('warning' as const)
        : session.status === 'error'
          ? ('danger' as const)
          : session.status === 'cancelled'
            ? ('neutral' as const)
            : ('success' as const);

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

  const streamingText = streaming?.text.trim() || '';
  const toolPreview =
    activeTool?.outputPreview?.trim() ||
    activeTool?.inputPreview?.trim() ||
    (liveActivityTail.length > 0 ? liveActivityTail.join('\n') : '');

  const bodyText = isRunning
    ? streamingText || toolPreview
    : session.status === 'error'
      ? lastError || session.lastMessagePreview || ''
      : latestAssistantText;

  const bodyIsMono = isRunning && !streamingText && Boolean(toolPreview);
  const canExpand = !isRunning && bodyText.length > 180;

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
      void onSendPrompt(clean, 'prompt');
    }
  };

  return (
    <div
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

      <div className="hi0-mstage" data-status={session.status}>
        <div className="hi0-mstage__head">
          <div className="hi0-mstage__head-left">
            <Badge size="sm" tone={statusTone} icon={<Bot size={11.5} />}>
              {statusLabel}
            </Badge>

            {session.title.trim() ? (
              <span className="hi0-mstage__title">{session.title}</span>
            ) : null}

            <StageModelPopover
              placement="top"
              compact
              modelLabel={activeModelLabel || session.model}
              onManageProviders={onOpenAgentSettings}
            />

            {isRunning && activeTool ? (
              <span className="hi0-mstage__tool-meta">
                <Terminal size={11.5} aria-hidden="true" />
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
            {canExpand ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronUp size={13} aria-hidden="true" />
                )}
                <span>{expanded ? t('managed.collapseReply') : t('managed.expandReply')}</span>
              </Button>
            ) : null}

            {!isRunning && hasOutputs && onOpenOutputs ? (
              <Button size="sm" variant="ghost" onClick={onOpenOutputs}>
                <Layers size={12.5} aria-hidden="true" />
                <span>{t('managed.openOutputs')}</span>
              </Button>
            ) : null}

            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpenSession(session.id)}
            >
              <span>{t('managed.openSession')}</span>
              <ArrowUpRight size={12.5} aria-hidden="true" />
            </Button>

            {!isRunning ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('managed.dismissReplyAria')}
                onClick={onDismiss}
              >
                <X size={13.5} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>

        {bodyText ? (
          <div
            className={[
              'hi0-mstage__body',
              bodyIsMono ? 'hi0-mstage__body--mono' : '',
              session.status === 'error' ? 'hi0-mstage__body--error' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-expanded={expanded ? 'true' : 'false'}
          >
            {bodyText}
          </div>
        ) : null}

        <div className="hi0-mstage__controls">
          {isRunning ? (
            <div className="hi0-mstage__mode-switch">
              <SegmentedControl
                label={t('managed.capsuleAria')}
                options={modeOptions}
                value={runInputMode}
                onValueChange={(v) => setRunInputMode(v as 'steer' | 'followup')}
              />
            </div>
          ) : null}

          <div className="hi0-mstage__input-slot">
            <Input
              label={t('managed.composerAria')}
              hideLabel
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
                }
              }}
            />
          </div>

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
  );
}
