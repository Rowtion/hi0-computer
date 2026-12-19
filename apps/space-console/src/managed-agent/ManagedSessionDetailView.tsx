import { useMemo, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  KeyRound,
  Plus,
  Send,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Input,
  SegmentedControl,
  Textarea,
} from '../ui';
import { useI18n } from '../i18n';
import { formatClockTime } from '../native-apps/activity-helpers';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
  ManagedToolTrace,
} from './types';
import './managed-stage.css';
import './managed-session-view.css';

export interface ManagedSessionDetailViewProps {
  configured: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
  sending?: boolean;
  lastError?: string | null;
  onCreateSession: () => void | Promise<unknown>;
  onDeleteSession: (sessionId: string) => void | Promise<unknown>;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onSteer: (text: string, sessionId?: string | null) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

function formatTraceDuration(trace: ManagedToolTrace): string {
  if (!trace.endedAt || !trace.startedAt || trace.endedAt < trace.startedAt) return '';
  const ms = Math.round(trace.endedAt - trace.startedAt);
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function ToolTracesList({ traces }: { traces: readonly ManagedToolTrace[] }) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  if (traces.length === 0) return null;

  return (
    <div className="hi0-msess__tools">
      {traces.map((tr) => {
        const hasDetails = Boolean(tr.inputPreview?.trim() || tr.outputPreview?.trim());
        const isOpen = Boolean(expandedIds[tr.callId]);
        const dur = formatTraceDuration(tr);
        const tone =
          tr.status === 'running'
            ? ('info' as const)
            : tr.status === 'failed' || tr.isError
              ? ('danger' as const)
              : ('neutral' as const);

        return (
          <div key={tr.callId} className="hi0-msess__tool-item">
            <div className="hi0-msess__tool-row">
              <span className="hi0-msess__tool-left">
                <Terminal size={12.5} aria-hidden="true" />
                <span>{tr.toolName}</span>
                <Badge size="sm" tone={tone}>
                  {tr.status}
                </Badge>
                {dur ? <span className="hi0-msess__tool-dur">{dur}</span> : null}
              </span>

              {hasDetails ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setExpandedIds((prev) => ({ ...prev, [tr.callId]: !isOpen }))
                  }
                >
                  {isOpen ? (
                    <ChevronDown size={12.5} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12.5} aria-hidden="true" />
                  )}
                </Button>
              ) : null}
            </div>

            {hasDetails && isOpen ? (
              <pre className="hi0-msess__tool-io">
                {[tr.inputPreview?.trim(), tr.outputPreview?.trim()]
                  .filter(Boolean)
                  .join('\n\n')}
              </pre>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function ManagedSessionDetailView({
  configured,
  session,
  streaming,
  sending = false,
  lastError = null,
  onCreateSession,
  onDeleteSession,
  onSendPrompt,
  onSteer,
  onCancel,
  onAnswerQuestion,
  onOpenAgentSettings,
}: ManagedSessionDetailViewProps) {
  const { t, tp } = useI18n();
  const [draft, setDraft] = useState('');
  const [liveMode, setLiveMode] = useState<'steer' | 'followup'>('steer');
  const [openThoughts, setOpenThoughts] = useState<Record<string, boolean>>({});
  const [submittingQuestion, setSubmittingQuestion] = useState(false);

  const modeOptions = useMemo(
    () => [
      { value: 'steer', label: t('managed.mode.steer') },
      { value: 'followup', label: t('managed.mode.followup') },
    ],
    [t],
  );

  if (!session) {
    return (
      <div className="hi0-msess__empty-wrap">
        <EmptyState
          icon={<Bot size={20} />}
          title={t('activity.managed.emptyTitle')}
        />
        {!configured && onOpenAgentSettings ? (
          <Button size="sm" variant="primary" onClick={onOpenAgentSettings}>
            <KeyRound size={13} aria-hidden="true" />
            <span>{t('activity.managed.configureAction')}</span>
          </Button>
        ) : (
          <Button size="sm" variant="primary" onClick={() => void onCreateSession()}>
            <Plus size={13} aria-hidden="true" />
            <span>{t('activity.managed.newSession')}</span>
          </Button>
        )}
      </div>
    );
  }

  const isRunning =
    session.status === 'running' ||
    session.status === 'waiting_question' ||
    session.status === 'waiting_human';

  const messages = 'messages' in session && Array.isArray(session.messages) ? session.messages : [];
  const updatedClock = formatClockTime(session.updatedAt, false);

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

  const handleSubmit = () => {
    if (!configured && onOpenAgentSettings) {
      onOpenAgentSettings();
      return;
    }
    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    if (isRunning) {
      if (liveMode === 'steer') {
        void onSteer(clean, session.id);
      } else {
        void onSendPrompt(clean, 'followup', session.id);
      }
    } else {
      void onSendPrompt(clean, 'prompt', session.id);
    }
  };

  return (
    <div className="hi0-msess">
      <header className="hi0-msess__header">
        <div className="hi0-msess__heading">
          <h1 className="hi0-msess__title">
            {session.title.trim() || t('activity.managed.untitled')}
          </h1>
          <div className="hi0-msess__meta">
            <Badge size="sm" tone={statusTone}>
              {statusLabel}
            </Badge>
            <Badge size="sm" tone="neutral">
              {session.model || session.provider}
            </Badge>
            {updatedClock ? <span>{updatedClock}</span> : null}
          </div>
        </div>

        <div className="hi0-msess__actions">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void onCreateSession()}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('activity.managed.newSession')}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void onDeleteSession(session.id)}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('activity.managed.deleteAction')}</span>
          </Button>
        </div>
      </header>

      <div className="hi0-msess__stream">
        {messages.map((msg) => {
          const roleLabel =
            msg.role === 'user'
              ? t('activity.managed.roleUser')
              : msg.role === 'system'
                ? t('activity.managed.roleSystem')
                : t('activity.managed.roleAssistant');
          const clock = formatClockTime(msg.createdAt, false);
          const thoughtOpen = Boolean(openThoughts[msg.id]);

          return (
            <article key={msg.id} className="hi0-msess__turn" data-role={msg.role}>
              <div className="hi0-msess__turn-head">
                <span className="hi0-msess__role">{roleLabel}</span>
                {msg.mode === 'steer' ? (
                  <Badge size="sm" tone="info">
                    {t('activity.managed.modeSteer')}
                  </Badge>
                ) : msg.mode === 'followup' ? (
                  <Badge size="sm" tone="neutral">
                    {t('activity.managed.modeFollowup')}
                  </Badge>
                ) : null}
                {msg.toolTraces && msg.toolTraces.length > 0 ? (
                  <span>{tp('activity.managed.toolsCount', msg.toolTraces.length)}</span>
                ) : null}
                {clock ? <span>{clock}</span> : null}
              </div>

              {msg.thought?.trim() ? (
                <div className="hi0-msess__thought-box">
                  <div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setOpenThoughts((prev) => ({ ...prev, [msg.id]: !thoughtOpen }))
                      }
                    >
                      {thoughtOpen ? (
                        <ChevronDown size={12.5} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={12.5} aria-hidden="true" />
                      )}
                      <span>{t('activity.managed.thoughtLabel')}</span>
                    </Button>
                  </div>
                  {thoughtOpen ? (
                    <pre className="hi0-msess__thought-pre">{msg.thought.trim()}</pre>
                  ) : null}
                </div>
              ) : null}

              {msg.toolTraces && msg.toolTraces.length > 0 ? (
                <ToolTracesList traces={msg.toolTraces} />
              ) : null}

              {msg.text.trim() ? (
                msg.role === 'user' ? (
                  <p className="hi0-msess__text">{msg.text}</p>
                ) : (
                  <ManagedMarkdown text={msg.text} className="hi0-msess__markdown" />
                )
              ) : null}
            </article>
          );
        })}

        {/* Live streaming assistant turn */}
        {streaming &&
        (streaming.text.trim() || streaming.thought.trim() || streaming.tools.length > 0) ? (
          <article className="hi0-msess__turn" data-role="assistant" data-streaming="true">
            <div className="hi0-msess__turn-head">
              <span className="hi0-msess__role">{t('activity.managed.roleAssistant')}</span>
              <Badge size="sm" tone="info">
                {t('managed.status.running')}
              </Badge>
            </div>
            {streaming.thought.trim() ? (
              <pre className="hi0-msess__thought-pre">{streaming.thought.trim()}</pre>
            ) : null}
            {streaming.tools.length > 0 ? <ToolTracesList traces={streaming.tools} /> : null}
            {streaming.text.trim() ? (
              <ManagedMarkdown text={streaming.text} className="hi0-msess__markdown" />
            ) : null}
          </article>
        ) : null}

        {session.pendingQuestion ? (
          <ManagedQuestionCard
            key={session.pendingQuestion.requestId}
            inline
            request={session.pendingQuestion}
            submitting={submittingQuestion}
            onAnswer={async (requestId, answers) => {
              setSubmittingQuestion(true);
              try {
                await onAnswerQuestion(requestId, answers, 'answered', session.id);
              } finally {
                setSubmittingQuestion(false);
              }
            }}
            onDecline={async (requestId) => {
              setSubmittingQuestion(true);
              try {
                await onAnswerQuestion(requestId, {}, 'declined', session.id);
              } finally {
                setSubmittingQuestion(false);
              }
            }}
          />
        ) : null}

        {session.status === 'error' && lastError ? (
          <Alert tone="danger" title={lastError} />
        ) : null}
      </div>

      <div className="hi0-msess__composer">
        {isRunning ? (
          <div className="hi0-msess__composer-row">
            <SegmentedControl
              label={t('managed.capsuleAria')}
              options={modeOptions}
              value={liveMode}
              onValueChange={(v) => setLiveMode(v as 'steer' | 'followup')}
            />
            <div className="hi0-msess__live-input">
              <Input
                label={t('activity.managed.composerLabel')}
                hideLabel
                value={draft}
                placeholder={
                  liveMode === 'steer'
                    ? t('managed.steerPlaceholder')
                    : t('managed.followupPlaceholder')
                }
                onChange={(ev) => setDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                    ev.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </div>
            {draft.trim() ? (
              <Button size="sm" variant="primary" onClick={handleSubmit}>
                <CornerDownLeft size={13} aria-hidden="true" />
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              onClick={() => void onCancel(session.id)}
            >
              <Square size={11.5} aria-hidden="true" />
              <span>{t('managed.stopAction')}</span>
            </Button>
          </div>
        ) : (
          <>
            <Textarea
              label={t('activity.managed.composerLabel')}
              hideLabel
              autoGrow
              rows={2}
              maxHeightPx={150}
              value={draft}
              disabled={sending}
              placeholder={
                configured
                  ? t('activity.managed.resumePlaceholder')
                  : t('managed.composerUnconfiguredPlaceholder')
              }
              onChange={(ev) => setDraft(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  handleSubmit();
                }
              }}
            />
            <div className="hi0-msess__composer-row">
              {!configured ? (
                <span className="hi0-agset__field-label">{t('managed.noModelConfigured')}</span>
              ) : (
                <span />
              )}
              <Button
                size="sm"
                variant="primary"
                loading={sending}
                disabled={configured ? !draft.trim() : false}
                onClick={handleSubmit}
              >
                {configured ? (
                  <Send size={13} aria-hidden="true" />
                ) : (
                  <KeyRound size={13} aria-hidden="true" />
                )}
                <span>
                  {configured ? t('managed.sendAction') : t('activity.managed.configureAction')}
                </span>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
