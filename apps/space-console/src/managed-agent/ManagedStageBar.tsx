import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Grid2x2,
  KeyRound,
  Layers,
  MessageSquareText,
  Plus,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type { WindowEntry } from 'wland/client';
import type { GuestAppInfo } from '../app-catalog';
import { Badge, Button, SegmentedControl, Tooltip } from '../ui';
import { useI18n } from '../i18n';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  buildSpotlightCommandCatalog,
  filterSpotlightSlashItems,
  SpotlightQuickLauncher,
} from './SpotlightQuickLauncher';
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
  configured?: boolean;
  /** Whether the upward Reading/Running Drawer above the bottom Spotlight bar is open. Defaults to `Boolean(session)`. */
  drawerOpen?: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  recentSessions?: readonly ManagedSessionSummary[];
  streaming: ManagedStreamingTurnState | null;
  activeModelLabel?: string;
  lastError?: string | null;
  hasOutputs?: boolean;
  unseenOutputsCount?: number;
  hasUpdateAvailable?: boolean;
  liveActivityTail?: readonly string[];
  apps?: readonly GuestAppInfo[];
  windows?: readonly WindowEntry[];
  onSteer: (text: string) => void | Promise<unknown>;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    opts?: { forceNewSession?: boolean },
  ) => void | Promise<unknown>;
  onCancel: () => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => void | Promise<unknown>;
  onOpenSession: (sessionId: string) => void;
  onReopenStageSession?: (sessionId: string) => void;
  onOpenOutputs?: () => void;
  onOpenAgentSettings?: () => void;
  onOpenSystemSettings?: () => void;
  onOpenActivity?: () => void;
  onOpenAllApps?: () => void;
  onLaunchBrowser?: () => void;
  onLaunchTerminal?: () => void;
  onLaunchApp?: (app: GuestAppInfo) => void;
  onDismiss: () => void;
}

export function ManagedStageBar({
  visible,
  dockVisible = false,
  configured = true,
  drawerOpen,
  session,
  recentSessions = [],
  streaming,
  activeModelLabel,
  lastError = null,
  hasOutputs = false,
  unseenOutputsCount = 0,
  hasUpdateAvailable = false,
  liveActivityTail = [],
  apps = [],
  windows = [],
  onSteer,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onOpenSession,
  onReopenStageSession,
  onOpenOutputs,
  onOpenAgentSettings,
  onOpenSystemSettings,
  onOpenActivity,
  onOpenAllApps,
  onLaunchBrowser,
  onLaunchTerminal,
  onLaunchApp,
  onDismiss,
}: ManagedStageBarProps) {
  const { t, locale } = useI18n();
  const [draft, setDraft] = useState('');
  const [runInputMode, setRunInputMode] = useState<'steer' | 'followup'>('steer');
  const [folded, setFolded] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [submittingQuestion, setSubmittingQuestion] = useState(false);
  const [sentNotice, setSentNotice] = useState<'steer' | 'followup' | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const userScrolledUpRef = useRef(false);

  const isDrawerOpen = Boolean(session && (drawerOpen ?? true));

  const isRunning = Boolean(
    isDrawerOpen &&
      session &&
      (session.status === 'running' ||
        session.status === 'waiting_question' ||
        session.status === 'waiting_human'),
  );

  const slashQuery = useMemo(() => {
    if (isRunning) return null;
    if (!draft.startsWith('/')) return null;
    return draft.slice(1);
  }, [draft, isRunning]);

  const slashCatalog = useMemo(
    () =>
      buildSpotlightCommandCatalog({
        t,
        locale,
        apps,
        windows,
        unseenOutputsCount,
        hasUpdateAvailable,
        onLaunchApp: (app) => onLaunchApp?.(app),
        onLaunchBrowser: () => onLaunchBrowser?.(),
        onLaunchTerminal: () => onLaunchTerminal?.(),
        onOpenOutputs: () => onOpenOutputs?.(),
        onOpenSettings: () => (onOpenSystemSettings ?? onOpenAgentSettings)?.(),
        onOpenActivity: () => onOpenActivity?.(),
        onOpenAllApps: () => onOpenAllApps?.(),
      }),
    [
      t,
      locale,
      apps,
      windows,
      unseenOutputsCount,
      hasUpdateAvailable,
      onLaunchApp,
      onLaunchBrowser,
      onLaunchTerminal,
      onOpenOutputs,
      onOpenSystemSettings,
      onOpenAgentSettings,
      onOpenActivity,
      onOpenAllApps,
    ],
  );

  const filteredSlashItems = useMemo(
    () => filterSpotlightSlashItems(slashCatalog.slashItems, slashQuery),
    [slashCatalog.slashItems, slashQuery],
  );

  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery]);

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

  const bodyText =
    !isDrawerOpen || !session
      ? ''
      : isRunning
        ? streamingText || toolPreview
        : session.status === 'error'
          ? lastError || session.lastMessagePreview || ''
          : latestAssistantText;

  const bodyIsMono = isRunning && !streamingText && Boolean(toolPreview);

  useEffect(() => {
    setFolded(false);
    userScrolledUpRef.current = false;
  }, [session?.id, session?.status]);

  useEffect(() => {
    if (!isRunning || folded || !streamingText) return;
    const el = readerRef.current;
    if (!el || userScrolledUpRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [isRunning, folded, streamingText]);

  // Global Escape closes launcher popover first, then collapses Reading Drawer back to 1-line Spotlight bar
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (launcherOpen || slashQuery !== null) {
        ev.preventDefault();
        setLauncherOpen(false);
        if (slashQuery !== null) setDraft('');
        return;
      }
      if (!isDrawerOpen || isRunning) return;
      if (draft.trim().length > 0) return;
      if (rootRef.current?.querySelector('[role="dialog"], [role="listbox"]')) return;
      ev.preventDefault();
      onDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, launcherOpen, slashQuery, isDrawerOpen, isRunning, draft, onDismiss]);

  if (!visible) return null;
  // Preserve legacy contract when neither drawerOpen nor launcher callbacks are supplied and session is null
  if (drawerOpen === undefined && !session) return null;

  const pendingQuestion = isDrawerOpen ? session?.pendingQuestion ?? null : null;

  const dotTone =
    !session || session.status === 'idle'
      ? 'completed'
      : session.status === 'running'
        ? 'running'
        : session.status === 'waiting_question' || session.status === 'waiting_human'
          ? 'waiting'
          : session.status === 'error'
            ? 'error'
            : 'cancelled';

  const statusLabel =
    !session || session.status === 'idle'
      ? t('managed.status.completed')
      : session.status === 'running'
        ? t('managed.status.running')
        : session.status === 'waiting_question'
          ? t('managed.status.waitingQuestion')
          : session.status === 'waiting_human'
            ? t('managed.status.waitingHuman')
            : session.status === 'error'
              ? t('managed.status.error')
              : t('managed.status.cancelled');

  const handleSubmitInline = () => {
    if (slashQuery !== null) {
      const picked =
        filteredSlashItems[slashIndex % Math.max(1, filteredSlashItems.length)];
      if (picked) {
        setDraft('');
        setLauncherOpen(false);
        picked.run();
      }
      return;
    }

    if (!configured) {
      onOpenAgentSettings?.();
      return;
    }

    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    setLauncherOpen(false);

    if (isRunning) {
      if (runInputMode === 'steer') {
        void onSteer(clean);
        setSentNotice('steer');
      } else {
        void onSendPrompt(clean, 'followup');
        setSentNotice('followup');
      }
      window.setTimeout(() => setSentNotice(null), 1600);
    } else if (isDrawerOpen && session) {
      setFolded(false);
      userScrolledUpRef.current = false;
      void onSendPrompt(clean, 'prompt');
    } else {
      setFolded(false);
      userScrolledUpRef.current = false;
      void onSendPrompt(clean, 'prompt', { forceNewSession: true });
    }
  };

  const hasBody = Boolean(isDrawerOpen && bodyText);
  const hasLauncherSupport = Boolean(
    onLaunchBrowser || onLaunchTerminal || onOpenSystemSettings || onOpenOutputs || onOpenAllApps,
  );
  const showQuickLauncher = hasLauncherSupport && (launcherOpen || slashQuery !== null);
  const latestHistorySession = recentSessions[0] ?? session ?? null;

  return (
    <div
      ref={rootRef}
      className="hi0-mstage-anchor"
      data-dock-visible={dockVisible ? 'true' : 'false'}
      data-mode={isDrawerOpen ? 'drawer' : 'capsule'}
      role="region"
      aria-label={t('managed.capsuleAria')}
    >
      {showQuickLauncher ? (
        <SpotlightQuickLauncher
          open={showQuickLauncher}
          slashQuery={slashQuery}
          highlightIndex={slashIndex}
          apps={apps}
          windows={windows}
          recentSessions={recentSessions}
          unseenOutputsCount={unseenOutputsCount}
          hasUpdateAvailable={hasUpdateAvailable}
          onClose={() => setLauncherOpen(false)}
          onLaunchApp={(app) => onLaunchApp?.(app)}
          onLaunchBrowser={() => onLaunchBrowser?.()}
          onLaunchTerminal={() => onLaunchTerminal?.()}
          onOpenOutputs={() => onOpenOutputs?.()}
          onOpenSettings={() => (onOpenSystemSettings ?? onOpenAgentSettings)?.()}
          onOpenActivity={() => onOpenActivity?.()}
          onOpenAllApps={() => onOpenAllApps?.()}
          onSelectSession={(sid) => {
            if (onReopenStageSession) {
              onReopenStageSession(sid);
            } else {
              onOpenSession(sid);
            }
          }}
        />
      ) : null}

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
        data-status={isDrawerOpen && session ? session.status : 'resting'}
        data-drawer-open={isDrawerOpen ? 'true' : 'false'}
        data-folded={folded ? 'true' : 'false'}
        data-has-body={hasBody && !folded ? 'true' : 'false'}
      >
        {/* Upward Spotlight Header + Markdown Reading Sheet (only when drawerOpen) */}
        {isDrawerOpen && session ? (
          <>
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
                {!isRunning ? (
                  <Tooltip content={t('managed.newSessionAction')}>
                    <button
                      type="button"
                      className="hi0-mstage__icon-btn"
                      aria-label={t('managed.newSessionAction')}
                      onClick={() => {
                        onDismiss();
                        window.requestAnimationFrame(() => inputRef.current?.focus());
                      }}
                    >
                      <Plus size={14} aria-hidden="true" />
                    </button>
                  </Tooltip>
                ) : null}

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
          </>
        ) : null}

        {/* Permanent Bottom Spotlight Command Capsule Row */}
        <div
          className={
            isDrawerOpen
              ? 'hi0-mstage__composer'
              : 'hi0-mstage__composer hi0-mstage__composer--resting'
          }
        >
          {hasLauncherSupport ? (
            <>
              <Tooltip content={t('managed.launcherAria')}>
                <button
                  type="button"
                  className="hi0-mstage__launcher-btn"
                  data-action="spotlight-launcher-toggle"
                  data-open={launcherOpen ? 'true' : 'false'}
                  aria-label={t('managed.launcherAria')}
                  aria-expanded={showQuickLauncher}
                  onClick={() => setLauncherOpen((prev) => !prev)}
                >
                  <Grid2x2 size={15} strokeWidth={1.9} aria-hidden="true" />
                  {unseenOutputsCount > 0 || hasUpdateAvailable ? (
                    <span className="hi0-mstage__launcher-dot" aria-hidden="true" />
                  ) : null}
                </button>
              </Tooltip>
              <span className="hi0-mstage__vsep" aria-hidden="true" />
            </>
          ) : null}

          {isRunning ? (
            <div className="hi0-mstage__mode-switch">
              <SegmentedControl
                label={t('managed.capsuleAria')}
                options={modeOptions}
                value={runInputMode}
                onValueChange={(v) => setRunInputMode(v as 'steer' | 'followup')}
              />
            </div>
          ) : configured ? (
            <StageModelPopover
              placement="top"
              compact
              modelLabel={activeModelLabel || session?.model}
              onManageProviders={onOpenAgentSettings}
            />
          ) : (
            <Button size="sm" variant="secondary" onClick={onOpenAgentSettings}>
              <KeyRound size={12.5} aria-hidden="true" />
              <span>{t('managed.configureModel')}</span>
            </Button>
          )}

          <input
            ref={inputRef}
            type="text"
            className="hi0-mstage__bare-input"
            aria-label={t('managed.composerAria')}
            value={draft}
            placeholder={
              !configured
                ? t('managed.composerUnconfiguredPlaceholder')
                : isRunning
                  ? runInputMode === 'steer'
                    ? t('managed.steerPlaceholder')
                    : t('managed.followupPlaceholder')
                  : isDrawerOpen
                    ? t('managed.continuePlaceholder')
                    : t('managed.spotlightPlaceholder')
            }
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (slashQuery !== null && filteredSlashItems.length > 0) {
                if (ev.key === 'ArrowDown') {
                  ev.preventDefault();
                  setSlashIndex((idx) => (idx + 1) % filteredSlashItems.length);
                  return;
                }
                if (ev.key === 'ArrowUp') {
                  ev.preventDefault();
                  setSlashIndex(
                    (idx) =>
                      (idx - 1 + filteredSlashItems.length) % filteredSlashItems.length,
                  );
                  return;
                }
              }
              if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                handleSubmitInline();
              } else if (ev.key === 'Escape' && !draft.trim() && isDrawerOpen && !isRunning) {
                ev.preventDefault();
                onDismiss();
              }
            }}
          />

          <div className="hi0-mstage__composer-actions">
            {!isDrawerOpen && latestHistorySession && onReopenStageSession && !draft.trim() ? (
              <Tooltip
                content={t('managed.reopenLastReply', {
                  title:
                    latestHistorySession.title.trim() || t('managed.reopenSessionFallback'),
                })}
              >
                <button
                  type="button"
                  className="hi0-mstage__icon-btn"
                  data-action="reopen-last-reply"
                  aria-label={t('managed.reopenLastReply', {
                    title:
                      latestHistorySession.title.trim() || t('managed.reopenSessionFallback'),
                  })}
                  onClick={() => onReopenStageSession(latestHistorySession.id)}
                >
                  <MessageSquareText size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}

            {!isDrawerOpen && !draft.trim() ? (
              <kbd className="hi0-mstage__kbd" aria-hidden="true">
                ⌘J
              </kbd>
            ) : null}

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
            ) : isDrawerOpen || draft.trim() ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!draft.trim() && slashQuery === null}
                onClick={handleSubmitInline}
              >
                <CornerDownLeft size={13} aria-hidden="true" />
                {isDrawerOpen ? <span>{t('managed.sendAction')}</span> : null}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
