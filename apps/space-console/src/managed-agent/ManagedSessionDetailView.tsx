import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Download,
  FileCode2,
  FileText,
  KeyRound,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  ChromeButton,
  Dialog,
  DialogContent,
  DisclosureButton,
  DropdownMenu,
  EmptyState,
  focusProgrammatically,
  IconButton,
  Input,
  SegmentedControl,
  Textarea,
} from '../ui';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import { OutputThumbnail } from '../components/OutputThumbnail';
import { useI18n } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { buildOutputThumbUrl, isImageOutputItem, normalizeWorkspaceRel } from '../lib/outputs-model';
import {
  deliverableMicroBadge,
  parseManagedToolTrace,
  resolveTaskDisplayTitle,
} from '../lib/task-history-model';
import { formatByteSize, formatClockTime } from '../native-apps/activity-helpers';
import type { LiveWorkspaceOutput } from '../types/activity';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  buildStepScreenshotUrl,
  collectToolTraceReplayFrames,
  downloadSessionExport,
  type SessionReplayFrame,
} from './session-export';
import { StepReplayModal } from './StepReplayModal';
import {
  formatEstimatedUsd,
  formatTokenCount,
  sumTurnTokens,
  type ManagedHistorySearchItem,
  type ManagedInputMode,
  type ManagedMessage,
  type ManagedSessionBudget,
  type ManagedSessionDetail,
  type ManagedSessionHydrationStatus,
  type ManagedSessionStatus,
  type ManagedSessionSummary,
  type ManagedStreamingTurnState,
  type ManagedToolTrace,
} from './types';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import {
  buildPromptPayloadWithAttachments,
  openWorkspaceFilePicker,
  useWorkspaceAttachments,
} from './workspace-attachments';
// managed-stage.css is eagerly loaded by the root shell via SpiritOrbDock.tsx;
// avoiding a duplicate import here prevents lazy Activity routes from pulling managed-agent-orb.
import './managed-session-view.css';

interface LinkedTaskDesktopCardInfo {
  sessionId: string;
  desktopSlot: number | null;
  title: string;
  status: ManagedSessionStatus;
  phaseLabel?: string;
  startedAt?: number;
  artifactId?: string | null;
  artifactTitle?: string | null;
  artifactPreviewUrl?: string | null;
}

export interface ManagedSessionDetailViewProps {
  configured: boolean;
  /** Selected session ID when hydrating a session whose summary is outside the 50-item sidebar window. */
  sessionId?: string | null;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  /** Per-session hydration status from the managed-agent store. */
  hydrationStatus?: ManagedSessionHydrationStatus;
  /** User-readable reason when detail hydration failed. */
  hydrationError?: string | null;
  /** Optional FTS5 search-match metadata used to render header context before hydration finishes. */
  searchMatchMeta?: Pick<ManagedHistorySearchItem, 'sessionId' | 'sessionTitle' | 'createdAt'> | null;
  streaming: ManagedStreamingTurnState | null;
  /** Currently focused desktop id (`'home'`, task session id, or `'ext:<client>'`). */
  activeDesktopId?: 'home' | string;
  /** Live metadata map for task desktops referenced by `msg.linkedSessionId` in the persistent `main` IM thread. */
  linkedDesktopsById?: ReadonlyMap<string, LinkedTaskDesktopCardInfo>;
  /** Running task desktops (e.g. voice-spawned) not yet anchored to a message in the persistent stream. */
  runningUnlinkedDesktops?: readonly LinkedTaskDesktopCardInfo[];
  /** Increment to focus the single IM composer textarea immediately (e.g. from Spirit Orb keyboard button or Cmd+K). */
  focusInputSeq?: number;
  /** Optional prefill text pushed from a desktop quick-action. */
  prefillDraft?: { text: string; seq: number } | null;
  /** Deliverables strictly belonging to this task/session (matched by sessionId). */
  taskOutputs?: readonly LiveWorkspaceOutput[];
  /** Full workspace outputs map so per-step paths resolve to clickable Quick Look previews. */
  outputsByRel?: ReadonlyMap<string, LiveWorkspaceOutput>;
  sending?: boolean;
  lastError?: string | null;
  /** Hide legacy session CRUD header when embedded in the Right IM Venue Sheet. */
  compactCompanion?: boolean;
  /** Optional message ID to highlight and scroll into view once the session messages hydrate. */
  highlightMessageId?: string | null;
  /** Monotonic sequence counter so re-selecting the already highlighted match still scrolls, replays emphasis, and focuses it. */
  highlightJumpSeq?: number;
  /** Force-retry callback for failed session detail hydrations. */
  onRetryHydration?: () => void | Promise<unknown>;
  onOpenLinkedDesktop?: (sessionId: string) => void;
  onOpenLinkedArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
  onCancelLinkedSession?: (sessionId: string) => void;
  onCreateSession: () => void | Promise<unknown>;
  onDeleteSession: (sessionId: string) => void | Promise<unknown>;
  onRerunSession?: (promptText: string) => void | Promise<unknown>;
  onOpenOutput?: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
    images?: readonly ManagedPromptImageAttachment[],
  ) => void | Promise<unknown>;
  onSteer: (text: string, sessionId?: string | null) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onUpdateBudget?: (
    sessionId: string,
    budget: ManagedSessionBudget | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

function formatTraceDuration(trace: ManagedToolTrace): string {
  if (!trace.endedAt || !trace.startedAt || trace.endedAt < trace.startedAt) return '';
  const ms = Math.round(trace.endedAt - trace.startedAt);
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function cleanOutputTitle(item: LiveWorkspaceOutput): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  return item.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.[^.]+$/, '') || item.name;
}

function DeliverablePreviewChip({
  item,
  siblings,
  compact = false,
  onOpenOutput,
}: {
  item: LiveWorkspaceOutput;
  siblings: LiveWorkspaceOutput[];
  compact?: boolean;
  onOpenOutput?: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
}) {
  const rel = normalizeWorkspaceRel(item.path);
  const title = cleanOutputTitle(item);
  const isImg = isImageOutputItem(item);
  const badge = deliverableMicroBadge(item.name);

  return (
    <button
      type="button"
      className={compact ? 'hi0-msess__out-chip hi0-msess__out-chip--compact' : 'hi0-msess__out-chip'}
      data-kind={badge.kind}
      title={item.path}
      onClick={(ev) => {
        if (!onOpenOutput) return;
        const rect = ev.currentTarget.getBoundingClientRect();
        onOpenOutput(rel, siblings, {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        });
      }}
    >
      {isImg ? (
        <span className="hi0-msess__out-thumb" aria-hidden="true">
          <OutputThumbnail
            src={buildOutputThumbUrl(item.previewPath || rel, item.mtimeMs, 160)}
            name={item.name}
            isDirectory={item.isDirectory}
            iconSize={compact ? 13 : 16}
          />
        </span>
      ) : (
        <span className="hi0-msess__out-ext" data-kind={badge.kind} aria-hidden="true">
          {badge.ext}
        </span>
      )}

      <span className="hi0-msess__out-info">
        <span className="hi0-msess__out-name">{title}</span>
        {!compact && item.size > 0 ? (
          <span className="hi0-msess__out-size">{formatByteSize(item.size)}</span>
        ) : null}
      </span>

      <ArrowUpRight size={12.5} className="hi0-msess__out-arrow" aria-hidden="true" />
    </button>
  );
}

const ToolTracesList = memo(function ToolTracesList({
  sessionId,
  traces,
  outputsByRel,
  taskOutputs,
  frameIndexByKey,
  onOpenOutput,
  onOpenReplayAt,
}: {
  sessionId: string;
  traces: readonly ManagedToolTrace[];
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>;
  taskOutputs: LiveWorkspaceOutput[];
  frameIndexByKey: ReadonlyMap<string, number>;
  onOpenOutput?: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenReplayAt?: (frameIndex: number) => void;
}) {
  const { t, tp, locale } = useI18n();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(1400);

  if (traces.length === 0) return null;

  const handleCopy = (id: string, text: string) => {
    if (!text) return;
    void copyKey(id, text);
  };

  return (
    <div className="hi0-msess__steps" role="list">
      {traces.map((tr) => {
        const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
        const shots = tr.screenshots ?? [];
        const hasDetails = Boolean(
          parsed.inputBlock ||
            parsed.outputBlock ||
            parsed.producedOutputs.length > 0 ||
            shots.length > 0,
        );
        const isOpen = Boolean(expandedIds[tr.callId]);
        const dur = formatTraceDuration(tr);
        const statusKey =
          tr.status === 'running'
            ? 'running'
            : tr.status === 'failed' || tr.isError
              ? 'error'
              : 'done';
        const stepSiblings =
          taskOutputs.length > 0 ? taskOutputs : parsed.producedOutputs;

        return (
          <div
            key={tr.callId}
            role="listitem"
            className="hi0-msess__step"
            data-status={statusKey}
            data-open={isOpen ? 'true' : 'false'}
          >
            <button
              type="button"
              className="hi0-msess__step-bar"
              disabled={!hasDetails}
              aria-expanded={hasDetails ? isOpen : undefined}
              onClick={() => {
                if (!hasDetails) return;
                setExpandedIds((prev) => ({ ...prev, [tr.callId]: !isOpen }));
              }}
            >
              <span className="hi0-msess__step-dot" data-status={statusKey} aria-hidden="true" />
              <span className="hi0-msess__step-action">{parsed.actionLabel}</span>
              {parsed.summary ? (
                <span className="hi0-msess__step-summary">{parsed.summary}</span>
              ) : null}

              <span className="hi0-msess__step-right">
                {shots.length > 0 ? (
                  <span className="hi0-msess__step-shots-pill">
                    <Camera size={10.5} aria-hidden="true" />
                    <span>{tp('activity.managed.stepScreenshotsCount', shots.length)}</span>
                  </span>
                ) : null}
                {parsed.producedOutputs.length > 0 ? (
                  <span className="hi0-msess__step-files-pill">
                    {tp('activity.run.deliverables', parsed.producedOutputs.length)}
                  </span>
                ) : null}
                {dur ? <span className="hi0-msess__step-dur">{dur}</span> : null}
                {hasDetails ? (
                  isOpen ? (
                    <ChevronDown size={13} className="hi0-msess__step-chev" aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} className="hi0-msess__step-chev" aria-hidden="true" />
                  )
                ) : null}
              </span>
            </button>

            {/* Inline step screenshot thumbnails — click any thumbnail to open Replay at that frame */}
            {!isOpen && shots.length > 0 ? (
              <div className="hi0-msess__step-inline-shots">
                {shots.slice(0, 4).map((shot) => {
                  const frameIdx = frameIndexByKey.get(`${tr.callId}:${shot.id}`) ?? 0;
                  return (
                    <ChromeButton
                      key={shot.id}
                      className="hi0-msess__step-shot-thumb"
                      aria-label={t('activity.managed.openScreenshotAria')}
                      onClick={() => onOpenReplayAt?.(frameIdx)}
                    >
                      <img
                        src={buildStepScreenshotUrl(sessionId, shot.filename)}
                        alt=""
                        loading="lazy"
                      />
                    </ChromeButton>
                  );
                })}
              </div>
            ) : null}

            {/* Quick-access step deliverables visible inline even while step details are collapsed */}
            {!isOpen && parsed.producedOutputs.length > 0 ? (
              <div className="hi0-msess__step-inline-outputs">
                {parsed.producedOutputs.slice(0, 4).map((outItem) => (
                  <DeliverablePreviewChip
                    key={normalizeWorkspaceRel(outItem.path)}
                    item={outItem}
                    siblings={stepSiblings}
                    compact
                    onOpenOutput={onOpenOutput}
                  />
                ))}
              </div>
            ) : null}

            {/* Structured Step Input / Output / Screenshots / Produced Files */}
            {hasDetails && isOpen ? (
              <div className="hi0-msess__step-body">
                {shots.length > 0 ? (
                  <div className="hi0-msess__io-section">
                    <div className="hi0-msess__io-head">
                      <span className="hi0-msess__io-label">
                        {t('activity.managed.stepScreenshots')}
                      </span>
                    </div>
                    <div className="hi0-msess__step-shots-grid">
                      {shots.map((shot) => {
                        const frameIdx = frameIndexByKey.get(`${tr.callId}:${shot.id}`) ?? 0;
                        return (
                          <ChromeButton
                            key={shot.id}
                            className="hi0-msess__step-shot-thumb hi0-msess__step-shot-thumb--lg"
                            aria-label={t('activity.managed.openScreenshotAria')}
                            onClick={() => onOpenReplayAt?.(frameIdx)}
                          >
                            <img
                              src={buildStepScreenshotUrl(sessionId, shot.filename)}
                              alt=""
                              loading="lazy"
                            />
                          </ChromeButton>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
                {parsed.inputBlock ? (
                  <div className="hi0-msess__io-section">
                    <div className="hi0-msess__io-head">
                      <span className="hi0-msess__io-label">
                        {t('activity.historyPanel.stepInput')}
                      </span>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        className="hi0-msess__io-copy hi0-icon-hit-24"
                        aria-label={
                          copiedKeys[`in:${tr.callId}`]
                            ? t('common.copied')
                            : t('activity.historyPanel.copyStepInputAria')
                        }
                        onClick={() => handleCopy(`in:${tr.callId}`, parsed.inputBlock)}
                      >
                        {copiedKeys[`in:${tr.callId}`] ? (
                          <Check size={11.5} aria-hidden="true" />
                        ) : (
                          <Copy size={11.5} aria-hidden="true" />
                        )}
                      </IconButton>
                    </div>
                    <pre className="hi0-msess__io-pre">{parsed.inputBlock}</pre>
                  </div>
                ) : null}

                {parsed.outputBlock ? (
                  <div className="hi0-msess__io-section">
                    <div className="hi0-msess__io-head">
                      <span className="hi0-msess__io-label">
                        {t('activity.historyPanel.stepOutput')}
                      </span>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        className="hi0-msess__io-copy hi0-icon-hit-24"
                        aria-label={
                          copiedKeys[`out:${tr.callId}`]
                            ? t('common.copied')
                            : t('activity.historyPanel.copyStepOutputAria')
                        }
                        onClick={() => handleCopy(`out:${tr.callId}`, parsed.outputBlock)}
                      >
                        {copiedKeys[`out:${tr.callId}`] ? (
                          <Check size={11.5} aria-hidden="true" />
                        ) : (
                          <Copy size={11.5} aria-hidden="true" />
                        )}
                      </IconButton>
                    </div>
                    <pre className="hi0-msess__io-pre">{parsed.outputBlock}</pre>
                  </div>
                ) : null}

                {parsed.producedOutputs.length > 0 ? (
                  <div className="hi0-msess__io-section">
                    <div className="hi0-msess__io-head">
                      <span className="hi0-msess__io-label">
                        {t('activity.historyPanel.stepOutputs')}
                      </span>
                    </div>
                    <div className="hi0-msess__step-outputs">
                      {parsed.producedOutputs.map((outItem) => (
                        <DeliverablePreviewChip
                          key={normalizeWorkspaceRel(outItem.path)}
                          item={outItem}
                          siblings={stepSiblings}
                          onOpenOutput={onOpenOutput}
                        />
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
});

const EMPTY_DETAIL_MESSAGES: readonly ManagedMessage[] = [];
const EMPTY_REPLAY_FRAMES: SessionReplayFrame[] = [];

const ManagedHistoryTurnItem = memo(function ManagedHistoryTurnItem({
  sessionId,
  msg,
  thoughtOpen,
  onToggleThought,
  outputsByRel,
  taskOutputs,
  frameIndexByKey,
  compactCompanion = false,
  highlighted = false,
  onOpenOutput,
  onOpenReplayAt,
}: {
  sessionId: string;
  msg: ManagedMessage;
  thoughtOpen: boolean;
  onToggleThought: (msgId: string) => void;
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>;
  taskOutputs: LiveWorkspaceOutput[];
  frameIndexByKey: ReadonlyMap<string, number>;
  compactCompanion?: boolean;
  highlighted?: boolean;
  onOpenOutput?: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenReplayAt?: (frameIndex: number) => void;
}) {
  const { t, tp } = useI18n();
  const thoughtPanelId = useId();
  const roleLabel =
    msg.role === 'user'
      ? t('activity.managed.roleUser')
      : msg.role === 'system'
        ? t('activity.managed.roleSystem')
        : compactCompanion
          ? 'Hi0'
          : t('activity.managed.roleAssistant');
  const clock = formatClockTime(msg.createdAt, false);
  const turnTotalTokens = sumTurnTokens(msg.usage);
  const turnUsageBreakdown = useMemo(() => {
    if (!msg.usage || turnTotalTokens <= 0) return '';
    const parts: string[] = [
      t('managed.usage.turnSummary', {
        in: formatTokenCount(msg.usage.inputTokens ?? 0),
        out: formatTokenCount(msg.usage.outputTokens ?? 0),
      }),
    ];
    if (msg.usage.cacheReadTokens) {
      parts.push(t('managed.usage.cacheRead', { tokens: formatTokenCount(msg.usage.cacheReadTokens) }));
    }
    if (msg.usage.cacheWriteTokens) {
      parts.push(t('managed.usage.cacheWrite', { tokens: formatTokenCount(msg.usage.cacheWriteTokens) }));
    }
    if (msg.usage.reasoningTokens) {
      parts.push(t('managed.usage.reasoning', { tokens: formatTokenCount(msg.usage.reasoningTokens) }));
    }
    return parts.join(' · ');
  }, [msg.usage, turnTotalTokens, t]);

  return (
    <article
      className="hi0-msess__turn"
      data-role={msg.role}
      data-highlighted={highlighted ? 'true' : undefined}
    >
      <div className="hi0-msess__turn-head">
        <span className="hi0-msess__role">{roleLabel}</span>
        {highlighted ? (
          <Badge size="sm" tone="info">
            {t('activity.historyPanel.matchedBadge')}
          </Badge>
        ) : null}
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
        {msg.role === 'assistant' && turnTotalTokens > 0 ? (
          <span className="hi0-msess__turn-usage" title={turnUsageBreakdown}>
            <span>{t('managed.usage.tokens', { tokens: formatTokenCount(turnTotalTokens) })}</span>
            <span>·</span>
            <span>
              {typeof msg.estimatedCostUsd === 'number'
                ? t('managed.usage.estCost', { cost: formatEstimatedUsd(msg.estimatedCostUsd) })
                : t('managed.usage.costUnavailable')}
            </span>
          </span>
        ) : null}
        {clock ? <span>{clock}</span> : null}
      </div>

      {msg.thought?.trim() ? (
        <div className="hi0-msess__thought-box">
          <div>
            <DisclosureButton
              expanded={thoughtOpen}
              controlsId={thoughtPanelId}
              className="hi0-msess__thought-toggle"
              aria-label={
                thoughtOpen
                  ? t('activity.managed.hideThoughtAria')
                  : t('activity.managed.showThoughtAria')
              }
              onClick={() => onToggleThought(msg.id)}
            >
              {thoughtOpen ? (
                <ChevronDown size={12.5} aria-hidden="true" />
              ) : (
                <ChevronRight size={12.5} aria-hidden="true" />
              )}
              <span>{t('activity.managed.thoughtLabel')}</span>
            </DisclosureButton>
          </div>
          {thoughtOpen ? (
            <pre id={thoughtPanelId} className="hi0-msess__thought-pre">
              {msg.thought.trim()}
            </pre>
          ) : null}
        </div>
      ) : null}

      {msg.toolTraces && msg.toolTraces.length > 0 ? (
        <ToolTracesList
          sessionId={sessionId}
          traces={msg.toolTraces}
          outputsByRel={outputsByRel}
          taskOutputs={taskOutputs}
          frameIndexByKey={frameIndexByKey}
          onOpenOutput={onOpenOutput}
          onOpenReplayAt={onOpenReplayAt}
        />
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
});

function formatCompactDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

const LinkedTaskInlineCard = memo(function LinkedTaskInlineCard({
  info,
  isCurrentDesktop,
  onOpenDesktop,
  onOpenArtifact,
  onCancel,
}: {
  info: LinkedTaskDesktopCardInfo;
  isCurrentDesktop: boolean;
  onOpenDesktop?: (sessionId: string) => void;
  onOpenArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
  onCancel?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const isRunning =
    info.status === 'running' ||
    info.status === 'waiting_question' ||
    info.status === 'waiting_human';
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const cardStatus = isRunning
    ? 'running'
    : info.status === 'error'
      ? 'error'
      : info.artifactId
        ? 'delivered'
        : 'idle';

  const statusText = isRunning
    ? info.startedAt
      ? formatCompactDuration(nowMs - info.startedAt)
      : t('managed.status.running')
    : info.status === 'error'
      ? t('managed.status.error')
      : info.status === 'cancelled'
        ? t('managed.status.cancelled')
        : info.artifactId
          ? t('imTaskCard.delivered' as never)
          : t('managed.status.completed');

  const displayTitle = info.artifactTitle || info.title || t('managed.reopenSessionFallback');

  return (
    <div className="hi0-im-task-card" data-status={cardStatus} data-linked-session={info.sessionId}>
      <div className="hi0-im-task-card__head">
        <div className="hi0-im-task-card__title-row">
          <span className="hi0-im-task-card__dot" data-status={cardStatus} aria-hidden="true" />
          <span className="hi0-im-task-card__title" title={displayTitle}>
            {displayTitle}
          </span>
        </div>
        <span className="hi0-im-task-card__status tabular-nums">{statusText}</span>
      </div>

      {isRunning && info.phaseLabel ? (
        <p className="hi0-im-task-card__phase">{info.phaseLabel}</p>
      ) : null}

      <div className="hi0-im-task-card__actions">
        {info.artifactId && onOpenArtifact ? (
          <ChromeButton
            type="button"
            className="hi0-im-task-card__btn hi0-im-task-card__btn--primary"
            onClick={() =>
              onOpenArtifact(info.artifactId!, {
                title: info.artifactTitle ?? info.title,
                previewUrl: info.artifactPreviewUrl ?? null,
              })
            }
          >
            <ArrowUpRight size={12.5} aria-hidden="true" />
            <span>{t('imTaskCard.openArtifact' as never)}</span>
          </ChromeButton>
        ) : null}

        {onOpenDesktop && !isCurrentDesktop ? (
          <ChromeButton
            type="button"
            className="hi0-im-task-card__btn"
            onClick={() => onOpenDesktop(info.sessionId)}
          >
            <span>
              {info.desktopSlot
                ? t('imTaskCard.viewDesktopSlot' as never, { slot: String(info.desktopSlot) })
                : t('imTaskCard.viewDesktop' as never)}
            </span>
          </ChromeButton>
        ) : null}

        {isRunning && onCancel ? (
          <ChromeButton
            type="button"
            className="hi0-im-task-card__btn hi0-im-task-card__btn--danger"
            onClick={() => onCancel(info.sessionId)}
          >
            <Square size={10.5} aria-hidden="true" />
            <span>{t('managed.stopAction')}</span>
          </ChromeButton>
        ) : null}
      </div>
    </div>
  );
});

export function ManagedSessionDetailView({
  configured,
  sessionId = null,
  session,
  hydrationStatus = 'idle',
  hydrationError = null,
  searchMatchMeta = null,
  streaming,
  activeDesktopId = 'home',
  linkedDesktopsById,
  runningUnlinkedDesktops,
  focusInputSeq = 0,
  prefillDraft = null,
  taskOutputs = [],
  outputsByRel,
  sending = false,
  lastError = null,
  compactCompanion = false,
  highlightMessageId = null,
  highlightJumpSeq = 0,
  onRetryHydration,
  onOpenLinkedDesktop,
  onOpenLinkedArtifact,
  onCancelLinkedSession,
  onCreateSession,
  onDeleteSession,
  onRerunSession,
  onOpenOutput,
  onSendPrompt,
  onSteer,
  onCancel,
  onAnswerQuestion,
  onUpdateBudget,
  onOpenAgentSettings,
}: ManagedSessionDetailViewProps) {
  const { t, tp, locale } = useI18n();
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [liveMode, setLiveMode] = useState<'steer' | 'followup'>('steer');
  const [openThoughts, setOpenThoughts] = useState<Record<string, boolean>>({});
  const [submittingQuestion, setSubmittingQuestion] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayStartIndex, setReplayStartIndex] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const {
    pendingImages,
    pendingFiles,
    hasUploadingFiles,
    hasFailedAttachments,
    failedAttachmentNames,
    ingestFiles,
    retryImage,
    retryFile,
    removeImage,
    removeFile,
    clearAttachments,
  } = useWorkspaceAttachments();
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [maxStepsDraft, setMaxStepsDraft] = useState('');
  const [maxSpendDraft, setMaxSpendDraft] = useState('');
  const [savingBudget, setSavingBudget] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingSession, setDeletingSession] = useState(false);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const lastPrefillSeqRef = useRef<number>(0);
  const lastScrolledHighlightRef = useRef<string | null>(null);

  useEffect(() => {
    if (!prefillDraft || prefillDraft.seq === lastPrefillSeqRef.current) return;
    lastPrefillSeqRef.current = prefillDraft.seq;
    setDraft(prefillDraft.text);
  }, [prefillDraft]);

  useEffect(() => {
    if (!focusInputSeq) return;
    const focusNow = () => {
      const target =
        composerRef.current?.querySelector<HTMLTextAreaElement | HTMLInputElement>(
          'textarea, input',
        ) ?? null;
      if (target && !target.disabled) {
        target.focus({ preventScroll: true });
        try {
          const len = target.value.length;
          target.setSelectionRange(len, len);
        } catch {
          // Ignore selection error
        }
      }
    };
    const raf = window.requestAnimationFrame(focusNow);
    return () => window.cancelAnimationFrame(raf);
  }, [focusInputSeq]);

  const resolvedSessionId =
    session?.id ?? (sessionId && sessionId !== '__empty__' ? sessionId : null);

  useEffect(() => {
    const composerEl = composerRef.current;
    if (!composerEl) return;
    const scrollContainer = composerEl.closest<HTMLElement>('.hi0-act-sheet__scroll');
    if (!scrollContainer) return;

    const COMPOSER_CLEARANCE_PX = 12;
    const FALLBACK_SCROLL_PAD_PX = 132;

    const syncScrollPadding = () => {
      const rectHeight = composerEl.getBoundingClientRect().height;
      const measuredHeight = Math.ceil(rectHeight || composerEl.offsetHeight || 0);
      const nextPad =
        measuredHeight > 0 ? measuredHeight + COMPOSER_CLEARANCE_PX : FALLBACK_SCROLL_PAD_PX;
      scrollContainer.style.setProperty('--hi0-sheet-scroll-pad-end', `${nextPad}px`);
    };

    syncScrollPadding();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        syncScrollPadding();
      });
      observer.observe(composerEl);
    }

    return () => {
      observer?.disconnect();
      scrollContainer.style.removeProperty('--hi0-sheet-scroll-pad-end');
    };
  }, [resolvedSessionId]);

  const modeOptions = useMemo(
    () => [
      { value: 'steer', label: t('managed.mode.steer') },
      { value: 'followup', label: t('managed.mode.followup') },
    ],
    [t],
  );

  const resolvedOutputsMap = useMemo(() => {
    if (outputsByRel) return outputsByRel;
    const m = new Map<string, LiveWorkspaceOutput>();
    for (const o of taskOutputs) {
      if (!o.isDirectory) m.set(normalizeWorkspaceRel(o.path), o);
    }
    return m;
  }, [outputsByRel, taskOutputs]);

  const mutableTaskOutputs = useMemo(() => taskOutputs.slice(), [taskOutputs]);

  const hasHydratedMessages = Boolean(
    session && 'messages' in session && Array.isArray(session.messages),
  );
  const messages = hasHydratedMessages
    ? (session as ManagedSessionDetail).messages
    : EMPTY_DETAIL_MESSAGES;

  const historyReplayFrames = useMemo(() => {
    if (!resolvedSessionId || messages.length === 0) return EMPTY_REPLAY_FRAMES;
    const frames: SessionReplayFrame[] = [];
    for (const msg of messages) {
      if (!msg.toolTraces || msg.toolTraces.length === 0) continue;
      const msgFrames = collectToolTraceReplayFrames(
        resolvedSessionId,
        msg.toolTraces,
        resolvedOutputsMap,
        locale,
        frames.length,
      );
      for (const frame of msgFrames) {
        frames.push(frame);
      }
    }
    return frames.length > 0 ? frames : EMPTY_REPLAY_FRAMES;
  }, [resolvedSessionId, messages, resolvedOutputsMap, locale]);

  const historyFrameIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const frame of historyReplayFrames) {
      map.set(frame.key, frame.frameIndex);
    }
    return map;
  }, [historyReplayFrames]);

  const streamingTools =
    streaming && resolvedSessionId && streaming.sessionId === resolvedSessionId
      ? streaming.tools
      : undefined;

  const streamingReplayFrames = useMemo(() => {
    if (!resolvedSessionId || !streamingTools || streamingTools.length === 0) {
      return EMPTY_REPLAY_FRAMES;
    }
    const frames = collectToolTraceReplayFrames(
      resolvedSessionId,
      streamingTools,
      resolvedOutputsMap,
      locale,
      historyReplayFrames.length,
    );
    return frames.length > 0 ? frames : EMPTY_REPLAY_FRAMES;
  }, [resolvedSessionId, streamingTools, resolvedOutputsMap, locale, historyReplayFrames.length]);

  const replayFrames = useMemo(() => {
    if (streamingReplayFrames.length === 0) return historyReplayFrames;
    if (historyReplayFrames.length === 0) return streamingReplayFrames;
    return [...historyReplayFrames, ...streamingReplayFrames];
  }, [historyReplayFrames, streamingReplayFrames]);

  const frameIndexByKey = useMemo(() => {
    if (streamingReplayFrames.length === 0) return historyFrameIndexByKey;
    const map = new Map<string, number>(historyFrameIndexByKey);
    for (const frame of streamingReplayFrames) {
      map.set(frame.key, frame.frameIndex);
    }
    return map;
  }, [historyFrameIndexByKey, streamingReplayFrames]);

  const handleOpenReplayAt = useCallback((frameIndex: number) => {
    setReplayStartIndex(frameIndex);
    setReplayOpen(true);
  }, []);

  const handleToggleThought = useCallback((msgId: string) => {
    setOpenThoughts((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);

  // Map each linked task desktop ID to its LATEST message index in the persistent IM thread
  // so every delegated task displays one crisp, reactive status/deliverable card without duplicates.
  const latestMessageIdByLinkedSession = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages) {
      if (m.linkedSessionId) {
        map.set(m.linkedSessionId, m.id);
      }
    }
    return map;
  }, [messages]);

  useEffect(() => {
    if (!compactCompanion) return;
    streamEndRef.current?.scrollIntoView({ block: 'end', behavior: 'auto' });
  }, [compactCompanion, messages.length, runningUnlinkedDesktops?.length]);

  useEffect(() => {
    if (!highlightMessageId) {
      lastScrolledHighlightRef.current = null;
      return;
    }
    const scrollKey = `${resolvedSessionId ?? ''}:${highlightMessageId}:${highlightJumpSeq}`;
    if (lastScrolledHighlightRef.current === scrollKey) return;
    if (!messages.some((m) => m.id === highlightMessageId)) return;
    const container = streamRef.current;
    if (!container) return;
    const scrollToTarget = () => {
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(highlightMessageId)
          : highlightMessageId.replace(/["\\]/g, '\\$&');
      const target = container.querySelector<HTMLElement>(`[data-message-id="${escapedId}"]`);
      if (!target) return;
      lastScrolledHighlightRef.current = scrollKey;
      const prefersReduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({
          behavior: prefersReduced ? 'auto' : 'smooth',
          block: 'center',
        });
      }
      if (!prefersReduced) {
        target.removeAttribute('data-highlight-replay');
        void target.offsetWidth;
        target.setAttribute('data-highlight-replay', 'true');
      }
      focusProgrammatically(target);
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const raf = window.requestAnimationFrame(scrollToTarget);
      return () => window.cancelAnimationFrame(raf);
    }
    scrollToTarget();
    return undefined;
  }, [highlightMessageId, highlightJumpSeq, resolvedSessionId, messages]);

  const firstUserPrompt = useMemo(() => {
    const firstUser = messages.find((m) => m.role === 'user' && m.text.trim().length > 0);
    return firstUser?.text.trim() ?? '';
  }, [messages]);

  if (!resolvedSessionId) {
    return (
      <div className="hi0-msess__empty-wrap">
        <EmptyState
          icon={<Bot size={20} />}
          title={t('activity.historyPanel.emptyTasks')}
          description={t('activity.historyPanel.emptyTasksHint')}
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

  const isHydratingSkeleton =
    !hasHydratedMessages &&
    (hydrationStatus === 'loading' || (hydrationStatus === 'idle' && !session));
  const isHydrationError = !hasHydratedMessages && hydrationStatus === 'error';
  const isHydrationBlocked = isHydratingSkeleton || isHydrationError || !session;

  const isRunning = Boolean(
    session &&
      (session.status === 'running' ||
        session.status === 'waiting_question' ||
        session.status === 'waiting_human'),
  );

  const updatedClock = session
    ? formatClockTime(session.updatedAt, false)
    : searchMatchMeta?.createdAt
      ? formatClockTime(searchMatchMeta.createdAt, false)
      : '';
  const displayTitle = session
    ? resolveTaskDisplayTitle(session, taskOutputs, t('activity.managed.untitled'))
    : searchMatchMeta?.sessionTitle?.trim() || t('activity.managed.untitled');

  const statusTone = !session
    ? isHydrationError
      ? ('danger' as const)
      : ('neutral' as const)
    : session.status === 'running'
      ? ('info' as const)
      : session.status === 'waiting_question' || session.status === 'waiting_human'
        ? ('warning' as const)
        : session.status === 'error'
          ? ('danger' as const)
          : session.status === 'cancelled'
            ? ('neutral' as const)
            : ('success' as const);

  const statusLabel = !session
    ? isHydrationError
      ? t('managed.status.error')
      : t('activity.managed.loadingTranscript')
    : session.status === 'running'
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

  const hasPendingAttachments = pendingImages.length > 0 || pendingFiles.length > 0;
  const canSubmitIdle =
    !isHydrationBlocked &&
    !sending &&
    !submitting &&
    !hasUploadingFiles &&
    !hasFailedAttachments &&
    (Boolean(draft.trim()) || hasPendingAttachments);

  const handleRerun = () => {
    if (!firstUserPrompt) return;
    if (!configured && onOpenAgentSettings) {
      onOpenAgentSettings();
      return;
    }
    if (onRerunSession) {
      void onRerunSession(firstUserPrompt);
    }
  };

  const handleSubmit = async () => {
    if (isHydrationBlocked || !session) return;
    if (!configured && onOpenAgentSettings) {
      onOpenAgentSettings();
      return;
    }
    if (submitting || hasUploadingFiles || hasFailedAttachments) return;
    if (isRunning) {
      const clean = draft.trim();
      if (!clean) return;
      setSubmitting(true);
      try {
        const result =
          liveMode === 'steer'
            ? await onSteer(clean, session.id)
            : await onSendPrompt(clean, 'followup', session.id);
        if (result !== false && result != null) {
          setDraft('');
        }
      } catch {
        // Keep draft intact so the user can retry after a failed steer/follow-up
      } finally {
        setSubmitting(false);
      }
      return;
    }
    const payload = buildPromptPayloadWithAttachments({
      text: draft,
      images: pendingImages,
      files: pendingFiles,
      imageFallbackText: t('managed.orb.imagePromptFallback'),
      fileFallbackText: t('managed.orb.filePromptFallback'),
    });
    if (!payload) return;
    setSubmitting(true);
    try {
      const result = await onSendPrompt(
        payload.text,
        'prompt',
        session.id,
        payload.images.length > 0 ? payload.images : undefined,
      );
      if (result !== false && result != null) {
        setDraft('');
        clearAttachments();
      }
    } catch {
      // Keep draft and attachments intact so the user can retry after a failed send
    } finally {
      setSubmitting(false);
    }
  };

  const sessionTotalTokens = sumTurnTokens(session?.usage);
  const sessionUsageTitle = session?.usage
    ? [
        t('managed.usage.turnSummary', {
          in: formatTokenCount(session.usage.inputTokens ?? 0),
          out: formatTokenCount(session.usage.outputTokens ?? 0),
        }),
        session.usage.cacheReadTokens
          ? t('managed.usage.cacheRead', {
              tokens: formatTokenCount(session.usage.cacheReadTokens),
            })
          : null,
        session.usage.cacheWriteTokens
          ? t('managed.usage.cacheWrite', {
              tokens: formatTokenCount(session.usage.cacheWriteTokens),
            })
          : null,
        session.usage.reasoningTokens
          ? t('managed.usage.reasoning', {
              tokens: formatTokenCount(session.usage.reasoningTokens),
            })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  const hasBudgetCap = Boolean(session?.budget?.maxSteps || session?.budget?.maxSpendUsd);

  const handleToggleBudget = () => {
    if (!session) return;
    if (!budgetOpen) {
      setMaxStepsDraft(session.budget?.maxSteps ? String(session.budget.maxSteps) : '');
      setMaxSpendDraft(session.budget?.maxSpendUsd ? String(session.budget.maxSpendUsd) : '');
    }
    setBudgetOpen((prev) => !prev);
  };

  const handleSaveBudget = async () => {
    if (!session || !onUpdateBudget) return;
    const parsedSteps = maxStepsDraft.trim() ? Number.parseInt(maxStepsDraft.trim(), 10) : null;
    const parsedSpend = maxSpendDraft.trim() ? Number.parseFloat(maxSpendDraft.trim()) : null;
    const nextBudget: ManagedSessionBudget = {
      maxSteps: parsedSteps && Number.isFinite(parsedSteps) && parsedSteps > 0 ? parsedSteps : null,
      maxSpendUsd:
        parsedSpend && Number.isFinite(parsedSpend) && parsedSpend > 0 ? parsedSpend : null,
    };
    setSavingBudget(true);
    try {
      await onUpdateBudget(session.id, nextBudget);
      setBudgetOpen(false);
    } finally {
      setSavingBudget(false);
    }
  };

  const handleClearBudget = async () => {
    if (!session || !onUpdateBudget) return;
    setSavingBudget(true);
    try {
      await onUpdateBudget(session.id, null);
      setMaxStepsDraft('');
      setMaxSpendDraft('');
      setBudgetOpen(false);
    } finally {
      setSavingBudget(false);
    }
  };

  return (
    <div className="hi0-msess">
      <div className="hi0-msess__scroll">
        <div className="hi0-msess__inner">
      {!compactCompanion ? (
      <header className="hi0-msess__header">
        <div className="hi0-msess__heading">
          <h1 className="hi0-msess__title">{displayTitle}</h1>
          <div className="hi0-msess__meta">
            {isHydratingSkeleton ? (
              <span className="hi0-msess__loading-badge" data-hydration-badge="loading">
                <span className="hi0-msess__loading-dot" aria-hidden="true" />
                <span>{t('activity.managed.loadingTranscript')}</span>
              </span>
            ) : (
              <Badge size="sm" tone={statusTone}>
                {statusLabel}
              </Badge>
            )}
            {session && (session.model || session.provider) ? (
              <Badge size="sm" tone="neutral">
                {session.model || session.provider}
              </Badge>
            ) : null}
            {sessionTotalTokens > 0 ? (
              <span className="hi0-msess__usage-pill" title={sessionUsageTitle}>
                <span>{t('managed.usage.tokens', { tokens: formatTokenCount(sessionTotalTokens) })}</span>
                <span>·</span>
                <span>
                  {typeof session?.estimatedCostUsd === 'number'
                    ? t('managed.usage.estCost', {
                        cost: formatEstimatedUsd(session.estimatedCostUsd),
                      })
                    : t('managed.usage.costUnavailable')}
                </span>
              </span>
            ) : null}
            {session?.budget?.maxSteps ? (
              <Badge size="sm" tone="neutral">
                {t('managed.budget.stepsProgress', {
                  used: session.stepCount ?? 0,
                  cap: session.budget.maxSteps,
                })}
              </Badge>
            ) : null}
            {session?.budget?.maxSpendUsd ? (
              <Badge size="sm" tone="neutral">
                {t('managed.budget.spendProgress', {
                  spent: formatEstimatedUsd(session.estimatedCostUsd ?? 0),
                  cap: formatEstimatedUsd(session.budget.maxSpendUsd),
                })}
              </Badge>
            ) : null}
            {updatedClock || mutableTaskOutputs.length > 0 ? (
              <span className="hi0-msess__meta-item">
                {updatedClock ? <span>{updatedClock}</span> : null}
                {updatedClock && mutableTaskOutputs.length > 0 ? (
                  <span className="hi0-msess__meta-sep" aria-hidden="true">·</span>
                ) : null}
                {mutableTaskOutputs.length > 0 ? (
                  <span>{tp('activity.run.deliverables', mutableTaskOutputs.length)}</span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>

        <div className="hi0-msess__actions">
          {replayFrames.length > 0 ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => handleOpenReplayAt(0)}
            >
              <Play size={12.5} aria-hidden="true" />
              <span>{t('activity.managed.replayAction')}</span>
              <span className="hi0-msess__action-count tabular-nums">{replayFrames.length}</span>
            </Button>
          ) : null}

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button size="sm" variant="secondary" disabled={!session || isHydratingSkeleton}>
                <Download size={12.5} aria-hidden="true" />
                <span>{t('activity.managed.exportAction')}</span>
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="hi0-msess__export-menu"
                sideOffset={6}
                align="end"
              >
                <DropdownMenu.Item
                  className="hi0-msess__export-item"
                  onSelect={() => {
                    if (session) downloadSessionExport(session, mutableTaskOutputs, 'markdown');
                  }}
                >
                  <FileText size={13} aria-hidden="true" />
                  <span>{t('activity.managed.exportMarkdown')}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="hi0-msess__export-item"
                  onSelect={() => {
                    if (session) downloadSessionExport(session, mutableTaskOutputs, 'json');
                  }}
                >
                  <FileCode2 size={13} aria-hidden="true" />
                  <span>{t('activity.managed.exportJson')}</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          {onRerunSession && firstUserPrompt ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={sending}
              onClick={handleRerun}
            >
              <RotateCcw size={12.5} aria-hidden="true" />
              <span>{t('activity.managed.rerunAction')}</span>
            </Button>
          ) : null}

          {onUpdateBudget && session ? (
            <Button
              size="sm"
              variant={hasBudgetCap || budgetOpen ? 'primary' : 'secondary'}
              aria-expanded={budgetOpen}
              onClick={handleToggleBudget}
            >
              <SlidersHorizontal size={12.5} aria-hidden="true" />
              <span>{t('managed.budget.button')}</span>
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => void onCreateSession()}>
            <Plus size={13} aria-hidden="true" />
            <span>{t('activity.managed.newSession')}</span>
          </Button>
          {session ? (
            <Button
              size="sm"
              variant="ghost"
              className="hi0-msess__action-delete"
              onClick={() => setDeleteConfirmOpen(true)}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t('activity.managed.deleteAction')}</span>
            </Button>
          ) : null}
        </div>
      </header>
      ) : null}

      {budgetOpen && onUpdateBudget ? (
        <section className="hi0-msess__budget-panel" aria-label={t('managed.budget.title')}>
          <div className="hi0-msess__budget-fields">
            <div className="hi0-msess__budget-field">
              <Input
                label={t('managed.budget.maxStepsLabel')}
                type="number"
                min={1}
                step={1}
                value={maxStepsDraft}
                placeholder={t('managed.budget.maxStepsPlaceholder')}
                onChange={(ev) => setMaxStepsDraft(ev.target.value)}
              />
            </div>
            <div className="hi0-msess__budget-field">
              <Input
                label={t('managed.budget.maxSpendLabel')}
                type="number"
                min={0.01}
                step={0.1}
                value={maxSpendDraft}
                placeholder={t('managed.budget.maxSpendPlaceholder')}
                onChange={(ev) => setMaxSpendDraft(ev.target.value)}
              />
            </div>
            <div className="hi0-msess__budget-btns">
              <Button
                size="sm"
                variant="primary"
                disabled={savingBudget}
                onClick={() => void handleSaveBudget()}
              >
                {t('managed.budget.save')}
              </Button>
              {hasBudgetCap ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingBudget}
                  onClick={() => void handleClearBudget()}
                >
                  {t('managed.budget.clear')}
                </Button>
              ) : null}
            </div>
          </div>
          <p className="hi0-msess__budget-hint">{t('managed.budget.estimateHint')}</p>
        </section>
      ) : null}

      {/* Task-scoped Deliverables Strip — Click any artifact for instant Quick Look preview */}
      {mutableTaskOutputs.length > 0 ? (
        <section
          className="hi0-msess__deliverables-wrap"
          aria-label={t('activity.historyPanel.deliverablesTitle')}
        >
          <div className="hi0-msess__deliverables-head">
            <span className="hi0-msess__deliverables-title">
              {t('activity.historyPanel.deliverablesTitle')}
            </span>
            <span className="hi0-msess__deliverables-count tabular-nums">
              {mutableTaskOutputs.length}
            </span>
          </div>
          <div className="hi0-msess__deliverables">
            {mutableTaskOutputs.map((item) => (
              <DeliverablePreviewChip
                key={normalizeWorkspaceRel(item.path)}
                item={item}
                siblings={mutableTaskOutputs}
                onOpenOutput={onOpenOutput}
              />
            ))}
          </div>
        </section>
      ) : null}

      <div ref={streamRef} className="hi0-msess__stream">
        {isHydratingSkeleton ? (
          <div
            className="hi0-msess__skeleton"
            role="status"
            aria-busy="true"
            aria-label={t('activity.managed.loadingTranscript')}
            data-hydration-state="loading"
          >
            <div className="hi0-msess__skeleton-turn hi0-msess__skeleton-turn--user" aria-hidden="true">
              <span className="hi0-msess__skeleton-label" />
              <div className="hi0-msess__skeleton-bubble">
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--full" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--med" />
              </div>
            </div>
            <div className="hi0-msess__skeleton-turn" aria-hidden="true">
              <div className="hi0-msess__skeleton-head">
                <span className="hi0-msess__skeleton-avatar" />
                <span className="hi0-msess__skeleton-label hi0-msess__skeleton-label--wide" />
              </div>
              <div className="hi0-msess__skeleton-tool">
                <span className="hi0-msess__skeleton-tool-dot" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--tool" />
              </div>
              <div className="hi0-msess__skeleton-lines">
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--full" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--long" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--mid" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--short" />
              </div>
            </div>
            <div className="hi0-msess__skeleton-turn" aria-hidden="true">
              <div className="hi0-msess__skeleton-head">
                <span className="hi0-msess__skeleton-avatar" />
                <span className="hi0-msess__skeleton-label" />
              </div>
              <div className="hi0-msess__skeleton-lines">
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--full" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--long" />
                <span className="hi0-msess__skeleton-bar hi0-msess__skeleton-bar--short" />
              </div>
            </div>
          </div>
        ) : null}

        {isHydrationError ? (
          <div className="hi0-msess__hydration-error" data-hydration-state="error">
            <Alert tone="danger" title={t('activity.managed.hydrationErrorTitle')}>
              <p className="hi0-msess__hydration-error-msg">
                {hydrationError || t('activity.managed.hydrationErrorFallback')}
              </p>
              {onRetryHydration ? (
                <div className="hi0-msess__hydration-error-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    data-action="msess-retry-hydration"
                    onClick={() => void onRetryHydration()}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>{t('activity.managed.retryLoadAction')}</span>
                  </Button>
                </div>
              ) : null}
            </Alert>
          </div>
        ) : null}

        {compactCompanion &&
        !isHydratingSkeleton &&
        !isHydrationError &&
        messages.length === 0 &&
        !streaming &&
        !session?.pendingQuestion &&
        (!runningUnlinkedDesktops || runningUnlinkedDesktops.length === 0) ? (
          <div className="hi0-msess__companion-empty">
            <p className="hi0-msess__companion-empty-title">
              {t('companionDrawer.emptyTitle' as never)}
            </p>
            <p className="hi0-msess__companion-empty-hint">
              {t('companionDrawer.emptyHint' as never)}
            </p>
          </div>
        ) : null}

        {messages.map((msg) => {
          const linkedInfo =
            msg.linkedSessionId &&
            latestMessageIdByLinkedSession.get(msg.linkedSessionId) === msg.id
              ? linkedDesktopsById?.get(msg.linkedSessionId) ?? null
              : null;
          const isHighlighted = Boolean(highlightMessageId && msg.id === highlightMessageId);
          const turnRoleLabel =
            msg.role === 'user'
              ? t('activity.managed.roleUser')
              : msg.role === 'system'
                ? t('activity.managed.roleSystem')
                : compactCompanion
                  ? 'Hi0'
                  : t('activity.managed.roleAssistant');
          const turnGroupLabel = isHighlighted
            ? t('activity.managed.matchedTurnGroupAria', { role: turnRoleLabel })
            : t('activity.managed.turnGroupAria', { role: turnRoleLabel });
          return (
            <div
              key={msg.id}
              className="hi0-msess__turn-group"
              role="group"
              tabIndex={-1}
              aria-label={turnGroupLabel}
              data-message-id={msg.id}
              data-highlighted={isHighlighted ? 'true' : undefined}
            >
              <ManagedHistoryTurnItem
                sessionId={resolvedSessionId}
                msg={msg}
                thoughtOpen={Boolean(openThoughts[msg.id])}
                onToggleThought={handleToggleThought}
                outputsByRel={resolvedOutputsMap}
                taskOutputs={mutableTaskOutputs}
                frameIndexByKey={historyFrameIndexByKey}
                compactCompanion={compactCompanion}
                highlighted={isHighlighted}
                onOpenOutput={onOpenOutput}
                onOpenReplayAt={handleOpenReplayAt}
              />
              {linkedInfo ? (
                <LinkedTaskInlineCard
                  info={linkedInfo}
                  isCurrentDesktop={activeDesktopId === linkedInfo.sessionId}
                  onOpenDesktop={onOpenLinkedDesktop}
                  onOpenArtifact={onOpenLinkedArtifact}
                  onCancel={onCancelLinkedSession}
                />
              ) : null}
            </div>
          );
        })}

        {runningUnlinkedDesktops && runningUnlinkedDesktops.length > 0
          ? runningUnlinkedDesktops.map((info) => (
              <LinkedTaskInlineCard
                key={`unlinked:${info.sessionId}`}
                info={info}
                isCurrentDesktop={activeDesktopId === info.sessionId}
                onOpenDesktop={onOpenLinkedDesktop}
                onOpenArtifact={onOpenLinkedArtifact}
                onCancel={onCancelLinkedSession}
              />
            ))
          : null}

        {/* Live streaming assistant turn */}
        {streaming &&
        (streaming.text.trim() || streaming.thought.trim() || streaming.tools.length > 0) ? (
          <article className="hi0-msess__turn" data-role="assistant" data-streaming="true">
            <div className="hi0-msess__turn-head">
              <span className="hi0-msess__role">
                {compactCompanion ? 'Hi0' : t('activity.managed.roleAssistant')}
              </span>
              <Badge size="sm" tone="info">
                {t('managed.status.running')}
              </Badge>
            </div>
            {streaming.thought.trim() ? (
              <pre className="hi0-msess__thought-pre">{streaming.thought.trim()}</pre>
            ) : null}
            {streaming.tools.length > 0 ? (
              <ToolTracesList
                sessionId={resolvedSessionId}
                traces={streaming.tools}
                outputsByRel={resolvedOutputsMap}
                taskOutputs={mutableTaskOutputs}
                frameIndexByKey={frameIndexByKey}
                onOpenOutput={onOpenOutput}
                onOpenReplayAt={handleOpenReplayAt}
              />
            ) : null}
            {streaming.text.trim() ? (
              <ManagedMarkdown text={streaming.text} className="hi0-msess__markdown" />
            ) : null}
          </article>
        ) : null}

        {session?.pendingQuestion ? (
          <ManagedQuestionCard
            key={session.pendingQuestion.requestId}
            inline
            request={session.pendingQuestion}
            submitting={submittingQuestion}
            onAnswer={async (requestId, answers) => {
              setSubmittingQuestion(true);
              try {
                return await onAnswerQuestion(requestId, answers, 'answered', session.id);
              } finally {
                setSubmittingQuestion(false);
              }
            }}
            onDecline={async (requestId) => {
              setSubmittingQuestion(true);
              try {
                return await onAnswerQuestion(requestId, {}, 'declined', session.id);
              } finally {
                setSubmittingQuestion(false);
              }
            }}
          />
        ) : null}

        {lastError ? (
          <Alert tone="danger" title={lastError} />
        ) : null}
        <div ref={streamEndRef} aria-hidden="true" />
      </div>
        </div>
      </div>

      <div ref={composerRef} className="hi0-msess__composer-dock">
        <div className="hi0-msess__composer-inner">
        <div
          className="hi0-msess__composer"
          data-drag-active={dragActive ? 'true' : 'false'}
          onDragEnter={(ev) => {
            if (isRunning) return;
            if (ev.dataTransfer?.types?.includes('Files')) {
              ev.preventDefault();
              ev.stopPropagation();
              setDragActive(true);
            }
          }}
          onDragOver={(ev) => {
            if (isRunning) return;
            if (ev.dataTransfer?.types?.includes('Files')) {
              ev.preventDefault();
              ev.stopPropagation();
              setDragActive(true);
            }
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(ev) => {
            setDragActive(false);
            if (isRunning) return;
            if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
              ev.preventDefault();
              ev.stopPropagation();
              ingestFiles(ev.dataTransfer.files);
            }
          }}
        >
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
                    void handleSubmit();
                  }
                }}
              />
            </div>
            {draft.trim() ? (
              <IconButton
                size="sm"
                variant="primary"
                disabled={submitting}
                aria-busy={submitting || undefined}
                aria-label={
                  liveMode === 'steer'
                    ? t('managed.sendSteerAria')
                    : t('managed.sendFollowupAria')
                }
                onClick={() => void handleSubmit()}
              >
                <CornerDownLeft size={13} aria-hidden="true" />
              </IconButton>
            ) : null}
            <Button size="sm" variant="danger" onClick={() => void onCancel(resolvedSessionId)}>
              <Square size={11.5} aria-hidden="true" />
              <span>{t('managed.stopAction')}</span>
            </Button>
          </div>
        ) : (
          <>
            {hasPendingAttachments ? (
              <>
                <div className="hi0-msess__attachments">
                  {pendingImages.map((img) => {
                    const isError = img.status === 'error';
                    const isUploading = img.status === 'uploading';
                    return (
                      <span
                        key={img.id}
                        className="hi0-msess__att-chip hi0-msess__att-chip--img"
                        data-status={img.status}
                        data-uploading={isUploading ? 'true' : 'false'}
                        data-error={isError ? 'true' : 'false'}
                        title={isError ? img.errorMessage : img.workspacePath || img.name}
                      >
                        {isError ? (
                          <AlertTriangle
                            size={12}
                            aria-hidden="true"
                            className="hi0-msess__att-err-icon"
                          />
                        ) : img.previewUrl ? (
                          <img src={img.previewUrl} alt="" className="hi0-msess__att-thumb" />
                        ) : (
                          <Paperclip size={11.5} aria-hidden="true" />
                        )}
                        <span className="hi0-msess__att-name">{img.name}</span>
                        {isError ? (
                          <ChromeButton
                            type="button"
                            className="hi0-msess__att-retry"
                            aria-label={t('managed.attachment.retryAria', { name: img.name })}
                            onClick={() => retryImage(img.id)}
                          >
                            {t('managed.attachment.retry')}
                          </ChromeButton>
                        ) : null}
                        <ChromeButton
                          type="button"
                          className="hi0-msess__att-remove"
                          aria-label={t('activity.managed.removeAttachmentAria')}
                          onClick={() => removeImage(img.id)}
                        >
                          <X size={11} aria-hidden="true" />
                        </ChromeButton>
                      </span>
                    );
                  })}
                  {pendingFiles.map((file) => {
                    const isError = file.status === 'error';
                    return (
                      <span
                        key={file.id}
                        className="hi0-msess__att-chip"
                        data-status={file.status}
                        data-uploading={file.uploading ? 'true' : 'false'}
                        data-error={isError ? 'true' : 'false'}
                        title={isError ? file.errorMessage : file.path}
                      >
                        {isError ? (
                          <AlertTriangle
                            size={12}
                            aria-hidden="true"
                            className="hi0-msess__att-err-icon"
                          />
                        ) : (
                          <Paperclip size={11.5} aria-hidden="true" />
                        )}
                        <span className="hi0-msess__att-name">{file.name}</span>
                        {isError ? (
                          <ChromeButton
                            type="button"
                            className="hi0-msess__att-retry"
                            aria-label={t('managed.attachment.retryAria', { name: file.name })}
                            onClick={() => retryFile(file.id)}
                          >
                            {t('managed.attachment.retry')}
                          </ChromeButton>
                        ) : null}
                        <ChromeButton
                          type="button"
                          className="hi0-msess__att-remove"
                          aria-label={t('activity.managed.removeAttachmentAria')}
                          onClick={() => removeFile(file.id)}
                        >
                          <X size={11} aria-hidden="true" />
                        </ChromeButton>
                      </span>
                    );
                  })}
                </div>
                {hasFailedAttachments ? (
                  <p className="hi0-msess__att-error-caption" role="alert">
                    {failedAttachmentNames.length === 1
                      ? t('managed.attachment.uploadFailedCaption', {
                          name: failedAttachmentNames[0]!,
                        })
                      : t('managed.attachment.uploadFailedCaptionMultiple', {
                          count: failedAttachmentNames.length,
                        })}
                  </p>
                ) : null}
              </>
            ) : null}
            <Textarea
              label={t('activity.managed.composerLabel')}
              hideLabel
              autoGrow
              rows={2}
              maxHeightPx={150}
              value={draft}
              disabled={sending || isHydrationBlocked}
              placeholder={
                configured
                  ? compactCompanion
                    ? t('companionDrawer.placeholder' as never)
                    : t('activity.managed.resumePlaceholder')
                  : t('managed.composerUnconfiguredPlaceholder')
              }
              onChange={(ev) => setDraft(ev.target.value)}
              onPaste={(ev) => {
                const files = ev.clipboardData?.files;
                if (files && files.length > 0) {
                  ev.preventDefault();
                  ingestFiles(files);
                }
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                  ev.preventDefault();
                  handleSubmit();
                }
              }}
            />
            <div className="hi0-msess__composer-row">
              <IconButton
                size="sm"
                variant="ghost"
                disabled={sending || isHydrationBlocked}
                aria-label={t('activity.managed.attachFileAria')}
                onClick={() => openWorkspaceFilePicker(ingestFiles)}
              >
                <Paperclip size={14} aria-hidden="true" />
              </IconButton>
              <Button
                size="sm"
                variant="primary"
                disabled={!canSubmitIdle}
                onClick={handleSubmit}
              >
                <Send size={12.5} aria-hidden="true" />
                <span>{t('managed.sendAction')}</span>
              </Button>
            </div>
          </>
        )}
        </div>
        </div>
      </div>

      <StepReplayModal
        open={replayOpen}
        onOpenChange={setReplayOpen}
        sessionTitle={displayTitle}
        frames={replayFrames}
        initialIndex={replayStartIndex}
      />

      <Dialog
        open={deleteConfirmOpen}
        onOpenChange={(next) => {
          if (!deletingSession) setDeleteConfirmOpen(next);
        }}
      >
        <DialogContent
          title={t('activity.managed.deleteConfirmTitle')}
          description={t('activity.managed.deleteConfirmDesc', { title: displayTitle })}
          closeLabel={t('common.close')}
        >
          <div className="hi0-msess__confirm-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={deletingSession}
              onClick={() => setDeleteConfirmOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={deletingSession}
              data-action="msess-confirm-delete"
              onClick={() => {
                void (async () => {
                  setDeletingSession(true);
                  try {
                    await onDeleteSession(resolvedSessionId);
                    setDeleteConfirmOpen(false);
                  } finally {
                    setDeletingSession(false);
                  }
                })();
              }}
            >
              {t('activity.managed.deleteAction')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
