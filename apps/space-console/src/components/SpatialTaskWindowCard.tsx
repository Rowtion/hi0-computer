import { useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import type { ControlState } from '@hi0/protocol';
import {
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  Maximize2,
  Minus,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { classifyWorkspaceFile } from '../lib/file-types';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import { indexOutputsBySession } from '../lib/task-history-model';
import { formatByteSize, formatClockTime } from '../native-apps/activity-helpers';
import {
  ActivityTimeline,
  SpamSafeCopyButton,
  computeRingSegments,
  formatDurationMs,
} from '../agent-island/ActivityTimeline';
import {
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
} from '../agent-island/MotionPrimitives';
import { RunCompletionRing } from '../agent-island/PhaseGlyphs';
import {
  NeedsYouTray,
  countNeedsYouDecisions,
  type NeedsYouApprovalItem,
} from '../agent-island/NeedsYouTray';
import type {
  ManagedQuestionRequest,
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionSummary,
} from '../managed-agent/types';
import type {
  BlockedAgentNotice,
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
  LiveWorkspaceOutput,
} from '../types/activity';
import { MacScrollArea } from './MacScrollArea';
import { OutputFileIcon } from './OutputFileIcon';
import { OutputThumbnail } from './OutputThumbnail';
import type { SpatialWindowPlacement } from './spatial-browser-canvas';
import { ManagedLiveThought } from '../managed-agent/ManagedLiveThought';
import {
  ManagedSessionActionButtons,
  ManagedSessionBudgetBadges,
  ManagedSessionBudgetPanel,
  extractFirstUserPrompt,
  useSessionBudgetEditor,
} from '../managed-agent/ManagedSessionActionBar';
import { collectSessionReplayFrames } from '../managed-agent/session-export';
import { StepReplayModal } from '../managed-agent/StepReplayModal';
import { ChromeButton, InertLayer } from '../ui';
import '../native-apps/hi0-activity.css';
import '../managed-agent/managed-session-view.css';

export const SPATIAL_TASK_WINDOW_CARD_ID = '__hi0_task__:active';

export interface SpatialTaskWindowData {
  runId: string;
  sessionId?: string | null;
  session?: ManagedSessionDetail | ManagedSessionSummary | null;
  sending?: boolean;
  title: string;
  running: boolean;
  statusSummary?: string | null;
  liveThought?: string | null;
  finalSummary?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  controlState: ControlState;
  controlLocked?: boolean;
  entries: readonly LiveActivityEntry[];
  liveHierarchies: readonly LiveActivityHierarchy[];
  recentOutputs: readonly LiveWorkspaceOutput[];
  pendingQuestion?: ManagedQuestionRequest | null;
  onAnswerQuestion?: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => Promise<unknown> | void;
  takeoverReason?: string | null;
  pendingApprovals?: readonly NeedsYouApprovalItem[];
  decidingApprovalId?: string | null;
  onDecideApproval?: (
    id: string,
    decision: 'approve' | 'deny',
  ) => Promise<unknown> | void;
  blockedNotice?: BlockedAgentNotice | null;
  blockedEgressDomain?: string | null;
  allowingDomain?: boolean;
  onAllowDomain?: (domain: string) => void;
  onDismissDomain?: (domain: string) => void;
  onOpenNetworkSettings?: () => void;
  onDismissBlocked?: () => void;
  onHandback?: () => void;
  onUnlockHuman?: () => void;
  onStop?: () => void;
  onOpenInActivity?: (sessionId: string) => void;
  onRerunSession?: (promptText: string) => void | Promise<unknown>;
  onUpdateBudget?: (
    sessionId: string,
    budget: ManagedSessionBudget | null,
  ) => Promise<unknown> | void;
  onOpenOutput: (path: string) => void;
  onMinimize: () => void;
  onClose: () => void;
}

export interface SpatialTaskWindowCardProps {
  task: SpatialTaskWindowData;
  placement: SpatialWindowPlacement;
  screenTransform?: string | null;
  stripFocused: boolean;
  stripExpandedWide?: boolean;
  onFocusCard: () => void;
  onToggleWide?: () => void;
}

function buildOutputThumbUrl(relPath: string, mtimeMs?: number, maxPx = 160): string {
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  return appendViewerTokenToUrl(
    `/api/space/thumb?path=${encodeURIComponent(relPath)}&w=${maxPx}${qs}`,
  );
}

function collectEntryFilePaths(step: LiveActivityEntry): Array<{ rawPath: string; title?: string }> {
  const out: Array<{ rawPath: string; title?: string }> = [];
  if (step.deliveredOutputs) {
    for (const d of step.deliveredOutputs) {
      if (d.path) out.push({ rawPath: d.path, title: d.title });
    }
  }
  if (step.savedPath) out.push({ rawPath: step.savedPath });
  if (step.workspaceDiff) {
    for (const raw of step.workspaceDiff) {
      const clean = raw.replace(/^[+-~?]\s+/, '').trim();
      if (clean) out.push({ rawPath: clean });
    }
  }
  return out;
}

export function SpatialTaskWindowCard({
  task,
  placement,
  screenTransform = null,
  stripFocused,
  stripExpandedWide = false,
  onFocusCard,
  onToggleWide,
}: SpatialTaskWindowCardProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [replayOpen, setReplayOpen] = useState(false);
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(1600);
  const activeSession = task.session ?? null;
  const resolvedSessionId = task.sessionId ?? activeSession?.id ?? null;
  const budgetEditor = useSessionBudgetEditor({
    session: activeSession,
    onUpdateBudget: task.onUpdateBudget,
  });

  useEffect(() => {
    if (task.running) {
      setReplayOpen(false);
    }
  }, [task.running, resolvedSessionId]);

  useEffect(() => {
    if (!task.running || typeof window === 'undefined') return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => {
      setNowTick(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [task.running]);

  const triggerCopy = (key: string, text: string) => {
    if (!text) return;
    void copyKey(key, text);
  };

  // Build the exact same full-window RunStory structure as Hi0ActivityApp's `renderPrimaryRun`
  const primaryRun = useMemo(() => {
    const cutoff = task.startedAt - 2_000;
    const activeHierarchy =
      task.liveHierarchies.find((h) => h.turnStatus === 'running') ??
      task.liveHierarchies.find((h) => (h.turnStartedAt ?? 0) >= cutoff) ??
      null;

    const recentRunEntries = task.entries
      .filter((e) => e.startedAt >= cutoff || e.status === 'running')
      .sort((a, b) => a.startedAt - b.startedAt);

    let phases: LiveTracePhase[] = [];
    const stepsByPhase = new Map<string, LiveActivityEntry[]>();
    const ungroupedSteps: LiveActivityEntry[] = [];
    let matchedSteps: LiveActivityEntry[] = recentRunEntries;

    if (activeHierarchy) {
      const hierarchySteps = task.entries
        .filter((e) => {
          if (e.traceId && e.traceId === activeHierarchy.traceId) {
            if (e.turnId && activeHierarchy.turnId && e.turnId !== activeHierarchy.turnId) {
              return false;
            }
            return true;
          }
          return false;
        })
        .sort((a, b) => a.startedAt - b.startedAt);

      if (hierarchySteps.length > 0 || activeHierarchy.phases.length > 0) {
        phases = [...activeHierarchy.phases];
        matchedSteps = hierarchySteps.length > 0 ? hierarchySteps : recentRunEntries;
        const phaseIds = new Set(phases.map((p) => p.id));
        for (const s of matchedSteps) {
          if (s.phaseId && phaseIds.has(s.phaseId)) {
            const arr = stepsByPhase.get(s.phaseId) ?? [];
            arr.push(s);
            stepsByPhase.set(s.phaseId, arr);
          } else {
            ungroupedSteps.push(s);
          }
        }
      } else {
        ungroupedSteps.push(...recentRunEntries);
      }
    } else {
      ungroupedSteps.push(...recentRunEntries);
    }

    const outputByRel = new Map<string, LiveWorkspaceOutput>();
    for (const o of task.recentOutputs) {
      if (!o.isDirectory && !o.path.endsWith('/')) {
        outputByRel.set(normalizeWorkspaceRel(o.path), o);
      }
    }

    const seenRel = new Set<string>();
    const deliverables: Array<{
      relPath: string;
      rawPath: string;
      name: string;
      title?: string;
      size: number;
      mtimeMs?: number;
      tone: string;
      isImage: boolean;
    }> = [];

    const pushDeliverable = (rawPath: string, title?: string) => {
      const clean = rawPath.replace(/^[+-~?]\s+/, '').trim();
      if (!clean) return;
      const rel = normalizeWorkspaceRel(clean);
      if (!rel || seenRel.has(rel)) return;
      seenRel.add(rel);
      const hit = outputByRel.get(rel);
      const name = hit?.name || rel.split('/').pop() || rel;
      const cls = classifyWorkspaceFile(name);
      deliverables.push({
        relPath: rel,
        rawPath: clean,
        name,
        title: title && title !== name ? title : undefined,
        size: hit?.size ?? 0,
        mtimeMs: hit?.mtimeMs,
        tone: cls.deliverableKind,
        isImage: cls.deliverableKind === 'image',
      });
    };

    for (const s of matchedSteps) {
      for (const f of collectEntryFilePaths(s)) {
        pushDeliverable(f.rawPath, f.title);
      }
    }
    for (const p of phases) {
      for (const outPath of p.outputs ?? []) {
        pushDeliverable(outPath);
      }
    }
    for (const o of task.recentOutputs) {
      if (!o.isDirectory && !o.path.endsWith('/') && (o.mtimeMs ?? 0) >= cutoff) {
        pushDeliverable(o.path, o.title);
      }
    }

    const resolvedTitle =
      task.title.trim() ||
      activeHierarchy?.turnTitle?.trim() ||
      activeHierarchy?.traceTitle?.trim() ||
      t('activity.defaultRunTitle');

    return {
      runKey: activeHierarchy
        ? `${activeHierarchy.traceId}:${activeHierarchy.turnId || '0'}`
        : task.runId,
      title: resolvedTitle,
      startedAt: activeHierarchy?.turnStartedAt || task.startedAt,
      phases,
      stepsByPhase,
      ungroupedSteps,
      allSteps: matchedSteps,
      stepCount: Math.max(activeHierarchy?.stepCount ?? 0, matchedSteps.length),
      deliverables: deliverables.slice(0, 8),
    };
  }, [t, task.entries, task.liveHierarchies, task.recentOutputs, task.runId, task.startedAt, task.title]);

  const activateButtonRef = useRef<HTMLButtonElement | null>(null);

  const runningStep = useMemo(
    () => primaryRun.allSteps.find((s) => s.status === 'running') ?? null,
    [primaryRun.allSteps],
  );

  const elapsedMs = useMemo(() => {
    const end = task.running ? nowTick : (task.finishedAt ?? nowTick);
    return Math.max(0, end - primaryRun.startedAt);
  }, [nowTick, primaryRun.startedAt, task.finishedAt, task.running]);

  const elapsedText = formatDurationMs(elapsedMs, task.running);
  const startClock = formatClockTime(primaryRun.startedAt, false);
  const pixelVariant = resolvePixelVariantForPhase(runningStep?.phaseKind ?? null);

  const ringSegments = useMemo(
    () =>
      computeRingSegments(
        primaryRun.phases.length > 0 ? primaryRun.phases : primaryRun.allSteps,
      ),
    [primaryRun.allSteps, primaryRun.phases],
  );

  const hasNeedsYou =
    countNeedsYouDecisions({
      pendingQuestion: task.pendingQuestion ?? null,
      awaitingHuman: task.controlState === 'AWAITING_HUMAN',
      blockedNotice: task.controlState === 'HUMAN_TAKEOVER' ? task.blockedNotice ?? null : null,
      blockedEgressDomain: task.blockedEgressDomain ?? null,
      pendingApprovals: task.pendingApprovals ?? [],
    }) > 0;

  const copyLogPayload = useMemo(() => {
    if (primaryRun.allSteps.length === 0) return '';
    return primaryRun.allSteps
      .map((s) => {
        const sum = formatActivitySummary(s, locale);
        return s.command ? `${sum}\n$ ${s.command}` : sum;
      })
      .join('\n\n');
  }, [locale, primaryRun.allSteps]);

  const resolvedOutputsMap = useMemo(() => {
    const m = new Map<string, LiveWorkspaceOutput>();
    for (const o of task.recentOutputs) {
      if (!o.isDirectory && !o.path.endsWith('/')) {
        m.set(normalizeWorkspaceRel(o.path), o);
      }
    }
    return m;
  }, [task.recentOutputs]);

  const sessionOutputs = useMemo(() => {
    if (!resolvedSessionId) return [];
    const bySession = indexOutputsBySession(task.recentOutputs);
    return bySession.get(resolvedSessionId) ?? [];
  }, [resolvedSessionId, task.recentOutputs]);

  const replayFrames = useMemo(
    () => collectSessionReplayFrames(activeSession, null, resolvedOutputsMap, locale),
    [activeSession, resolvedOutputsMap, locale],
  );

  const firstUserPrompt = useMemo(
    () => extractFirstUserPrompt(activeSession),
    [activeSession],
  );

  const showPostRunActions = !task.running && Boolean(activeSession);

  const progressSummary =
    primaryRun.stepCount > 0
      ? tp('activity.run.steps', primaryRun.stepCount)
      : task.running
        ? t('drawer.state.agentManaging')
        : tp('activity.run.steps', 0);

  return (
    <article
      className="hi0-browser-spatial-card hi0-spatial-task-window"
      data-task-window-card="true"
      data-spatial-card-id={SPATIAL_TASK_WINDOW_CARD_ID}
      data-strip-focused={stripFocused ? 'true' : undefined}
      data-running={task.running ? 'true' : 'false'}
      style={
        screenTransform
          ? {
              left: '0px',
              top: '0px',
              width: `${placement.width}px`,
              height: `${placement.height}px`,
              transformOrigin: '0 0',
              transform: screenTransform,
            }
          : {
              left: `${placement.x}px`,
              top: `${placement.y}px`,
              width: `${placement.width}px`,
              height: `${placement.height}px`,
            }
      }
      onPointerDown={(ev) => {
        if (ev.button === 0) {
          ev.stopPropagation();
        }
      }}
    >
      <header className="hi0-spatial-deliverable__focused-bar hi0-spatial-deliverable__strip-bar hi0-spatial-task-window__bar">
        <span className="hi0-spatial-task-window__glyph" aria-hidden="true">
          {task.running ? (
            <PixelStatusMatrix variant={pixelVariant} size={12} />
          ) : (
            <CheckCircle2
              size={14}
              strokeWidth={2.1}
              className="hi0-spatial-task-window__done-icon"
            />
          )}
        </span>

        <span className="hi0-spatial-deliverable__bar-title">
          {t('apps.activity')}
        </span>

        <span className="hi0-browser-niri-col__spacer" />

        {task.running && task.onStop ? (
          <button
            type="button"
            className="hi0-spatial-task-window__stop-btn"
            aria-label={t('drawer.action.stop')}
            title={t('drawer.action.stop')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              task.onStop?.();
            }}
          >
            <Square size={9.5} fill="currentColor" aria-hidden="true" />
            <span>{t('drawer.action.stop')}</span>
          </button>
        ) : null}

        {resolvedSessionId && task.onOpenInActivity ? (
          <ChromeButton
            className="hi0-spatial-task-window__activity-btn"
            aria-label={t('activity.managed.openInActivity')}
            title={t('activity.managed.openInActivity')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              task.onOpenInActivity?.(resolvedSessionId);
            }}
          >
            <span className="hi0-spatial-task-window__activity-btn-label">
              {t('activity.managed.openInActivity')}
            </span>
            <ExternalLink size={12.5} strokeWidth={2} aria-hidden="true" />
          </ChromeButton>
        ) : null}

        {onToggleWide ? (
          <button
            type="button"
            className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
            aria-label={t('managed.deliverable.focusCard')}
            title={t('managed.deliverable.focusCard')}
            aria-pressed={stripExpandedWide}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onToggleWide();
            }}
          >
            <Maximize2 size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}

        <button
          type="button"
          className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
          aria-label={t('window.minimize')}
          title={t('window.minimize')}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.stopPropagation();
            task.onMinimize();
          }}
        >
          <Minus size={13.5} strokeWidth={2} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="hi0-browser-niri-col__close"
          aria-label={t('common.close')}
          title={t('common.close')}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.stopPropagation();
            task.onClose();
          }}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </header>

      <div className="hi0-spatial-task-window__body">
        <InertLayer
          active={!stripFocused}
          fallbackFocusRef={activateButtonRef}
          className="hi0-spatial-task-window__content"
        >
          {hasNeedsYou ? (
          <div className="hi0-spatial-task-window__needs-you">
            <NeedsYouTray
              pendingQuestion={task.pendingQuestion ?? null}
              onAnswerQuestion={task.onAnswerQuestion}
              awaitingHuman={task.controlState === 'AWAITING_HUMAN'}
              takeoverReason={task.takeoverReason ?? null}
              onHandback={() => task.onHandback?.()}
              blockedNotice={task.blockedNotice ?? null}
              controlLocked={Boolean(task.controlLocked)}
              onResolveBlockedNotice={() => {
                task.onDismissBlocked?.();
                if (task.controlLocked) {
                  (task.onUnlockHuman ?? task.onHandback)?.();
                } else {
                  task.onHandback?.();
                }
              }}
              onDismissBlocked={() => task.onDismissBlocked?.()}
              blockedEgressDomain={task.blockedEgressDomain ?? null}
              allowingDomain={Boolean(task.allowingDomain)}
              onAllowDomain={task.onAllowDomain}
              onDismissDomain={task.onDismissDomain}
              onOpenNetworkSettings={task.onOpenNetworkSettings}
              pendingApprovals={task.pendingApprovals ?? []}
              decidingApprovalId={task.decidingApprovalId ?? null}
              onDecideApproval={task.onDecideApproval}
            />
          </div>
        ) : null}

        <MacScrollArea className="hi0-spatial-task-window__scroll">
          <div className="hi0-spatial-task-window__sheet">
            <section
              className="hi0-act-primary"
              data-status={task.running ? 'running' : 'ok'}
            >
              <header className="hi0-act-primary__head">
                <div className="hi0-act-primary__heading">
                  <h1 className="hi0-act-primary__title">{primaryRun.title}</h1>
                  <div className="hi0-act-primary__sub">
                    <span>Hi0</span>
                    {startClock ? (
                      <>
                        <span className="hi0-act-primary__sep">·</span>
                        <span>{startClock}</span>
                      </>
                    ) : null}
                    <span className="hi0-act-primary__sep">·</span>
                    <span>{progressSummary}</span>
                  </div>
                </div>

                <div className="hi0-act-primary__status">
                  {elapsedText ? (
                    <span className="hi0-act-primary__elapsed" data-running={task.running}>
                      <RollingNumber value={elapsedText} />
                    </span>
                  ) : null}

                  {task.running ? (
                    <RunCompletionRing
                      segments={ringSegments}
                      status="running"
                      size={26}
                      reducedMotion={reducedMotion}
                    />
                  ) : null}

                  {copyLogPayload ? (
                    <SpamSafeCopyButton
                      copied={Boolean(copiedKeys[`run:${primaryRun.runKey}`])}
                      title={t('activity.run.copyLog')}
                      reducedMotion={reducedMotion}
                      onCopy={() => triggerCopy(`run:${primaryRun.runKey}`, copyLogPayload)}
                    />
                  ) : null}
                </div>
              </header>

              {primaryRun.deliverables.length > 0 ? (
                <div className="hi0-act-deliverables">
                  {primaryRun.deliverables.map((item) => (
                    <button
                      key={item.relPath}
                      type="button"
                      className="hi0-act-deliverable"
                      title={item.rawPath}
                      onPointerDown={(ev) => ev.stopPropagation()}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        task.onOpenOutput(item.rawPath);
                      }}
                    >
                      {item.isImage ? (
                        <span className="hi0-act-deliverable__thumb">
                          <OutputThumbnail
                            src={buildOutputThumbUrl(item.relPath, item.mtimeMs, 160)}
                            name={item.name}
                            iconSize={14.5}
                          />
                        </span>
                      ) : (
                        <span className="hi0-act-deliverable__icon" data-tone={item.tone}>
                          <OutputFileIcon name={item.name} size={14.5} />
                        </span>
                      )}
                      <span className="hi0-act-deliverable__info">
                        <span className="hi0-act-deliverable__name">
                          {item.title || item.name}
                        </span>
                        {item.size > 0 ? (
                          <span className="hi0-act-deliverable__size">
                            {formatByteSize(item.size)}
                          </span>
                        ) : null}
                      </span>
                      <ArrowUpRight
                        size={13}
                        className="hi0-act-deliverable__arrow"
                        aria-hidden="true"
                      />
                    </button>
                  ))}
                </div>
              ) : null}

              {!runningStep ? (
                <ManagedLiveThought
                  sessionId={task.sessionId ?? null}
                  thought={task.liveThought}
                  running={task.running}
                  maxChars={240}
                  variant="banner"
                />
              ) : null}

              {primaryRun.phases.length > 0 || primaryRun.ungroupedSteps.length > 0 ? (
                <ActivityTimeline
                  variant="full"
                  runId={primaryRun.runKey}
                  phases={primaryRun.phases}
                  stepsByPhase={primaryRun.stepsByPhase}
                  ungroupedSteps={primaryRun.ungroupedSteps}
                  showSegments={primaryRun.phases.length > 1}
                  copiedKeys={copiedKeys}
                  onCopy={triggerCopy}
                />
              ) : (
                <div className="hi0-spatial-task-window__empty">
                  {task.running ? (
                    <ManagedLiveThought
                      sessionId={task.sessionId ?? null}
                      thought={task.liveThought}
                      running={task.running}
                      maxChars={240}
                      variant="inline"
                      fallback={t('managed.stage.thinking')}
                    />
                  ) : (
                    task.finalSummary ?? t('drawer.state.hi0Ready')
                  )}
                </div>
              )}

              {!task.running && task.finalSummary ? (
                <div className="hi0-spatial-task-window__summary">
                  {task.finalSummary}
                </div>
              ) : null}

              {showPostRunActions && activeSession ? (
                <div className="hi0-spatial-task-window__post-run">
                  <div className="hi0-spatial-task-window__post-run-row">
                    <ManagedSessionActionButtons
                      session={activeSession}
                      taskOutputs={sessionOutputs}
                      replayFrameCount={replayFrames.length}
                      onOpenReplay={() => setReplayOpen(true)}
                      firstUserPrompt={firstUserPrompt}
                      sending={Boolean(task.sending)}
                      onRerun={
                        task.onRerunSession && firstUserPrompt
                          ? () => void task.onRerunSession?.(firstUserPrompt)
                          : undefined
                      }
                      budgetEditor={budgetEditor}
                      canUpdateBudget={Boolean(task.onUpdateBudget)}
                      exportMenuAlign="start"
                      className="hi0-spatial-task-window__post-run-actions"
                    />
                    {budgetEditor.hasBudgetCap ? (
                      <div className="hi0-spatial-task-window__budget-badges">
                        <ManagedSessionBudgetBadges session={activeSession} />
                      </div>
                    ) : null}
                  </div>
                  {budgetEditor.budgetOpen && task.onUpdateBudget ? (
                    <ManagedSessionBudgetPanel budgetEditor={budgetEditor} showTitle />
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        </MacScrollArea>
        </InertLayer>

        {!stripFocused ? (
          <button
            ref={activateButtonRef}
            type="button"
            className="hi0-wayland-spatial-card__activate"
            aria-label={primaryRun.title}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onFocusCard();
            }}
          />
        ) : null}
      </div>

      {replayFrames.length > 0 ? (
        <StepReplayModal
          open={replayOpen}
          onOpenChange={setReplayOpen}
          sessionTitle={primaryRun.title}
          frames={replayFrames}
          initialIndex={0}
        />
      ) : null}
    </article>
  );
}
