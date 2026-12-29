import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Home,
  LayoutGrid,
  Plus,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type { ManagedDesktopDigestItem, ManagedSessionSummary } from '@hi0/protocol';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Button, ChromeButton, InertLayer } from '../ui';
import {
  collapseExecutionFlowSteps,
  resolveLiveTaskPhaseLabel,
} from './task-stage-phase';
import type { ManagedStreamingTurnState, ManagedTurnHeartbeat } from './types';
import './hi0-workspace-strip.css';

const ProviderBrandIcon = lazy(() =>
  import('./ProviderBrandIcon').then((mod) => ({ default: mod.ProviderBrandIcon })),
);

function mapExternalClientToProviderIcon(client: string): string | null {
  const low = client.trim().toLowerCase();
  if (low.includes('claude')) return 'anthropic';
  if (low.includes('codex')) return 'codex';
  if (low.includes('openai') || low.includes('chatgpt')) return 'openai';
  if (low.includes('gemini') || low.includes('antigravity')) return 'gemini';
  if (low.includes('grok')) return 'grok';
  if (low.includes('deepseek')) return 'deepseek';
  if (low.includes('qwen')) return 'qwen';
  return null;
}

function formatElapsedClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Compresses verbose prompt-derived task titles (e.g. `"现在全力以最快速度冲击最高分，把 2048 刷爆"`)
 * into a crisp, scan-friendly desktop tag (`"2048"`, `"Hacker News"`, `"竞品调研"`) for the
 * left desktop tab strip while preserving the full title on hover tooltips and popovers.
 */
function summarizeCompactDesktopLabel(rawTitle: string): string {
  const clean = rawTitle.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  // Prefer crisp known app/game/product token when embedded inside a verbose Chinese/English prompt
  const tokenMatch = clean.match(
    /\b(2048|Tetris|Chess|Snake|Spotify|GitHub|Figma|Notion|Linear|Slack|YouTube|Twitter|X|PDF|CSV|SQL|JSON|React|Python|Docker|Hacker\s*News|YouTube\s*Music)\b/i,
  );
  if (tokenMatch?.[1] && clean.length > 10) {
    return tokenMatch[1].trim();
  }
  const stripped = clean
    .replace(
      /^(?:现在|请|帮我|帮忙|麻烦|立刻|马上|赶紧|全力以最快速度|开个?(?:新|后台)?(?:任务)?桌面|新建一个?(?:桌面)?|写(?:个|一个)?脚本|把|去|用)\s*/g,
      '',
    )
    .replace(/[，。！？,.!?;；：:]+.*$/, '')
    .trim();
  const base = stripped || clean;
  // Compact to <= 8 CJK chars or <= 14 Latin chars
  const hasCjk = /[\u4e00-\u9fff]/.test(base);
  const maxLen = hasCjk ? 8 : 14;
  return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base;
}

function isRunningOrWaitingStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting_human' || status === 'waiting_question';
}

export interface Hi0WorkspaceStripProps {
  visible: boolean;
  receded?: boolean;
  activeDesktopId: 'home' | string;
  taskDesktops: readonly ManagedSessionSummary[];
  externalDesktops: readonly ManagedDesktopDigestItem[];
  artifactSessionIds: ReadonlySet<string>;
  artifactTitlesBySessionId?: ReadonlyMap<string, string>;
  artifactThumbUrlsBySessionId?: ReadonlyMap<string, string>;
  streamingBySession?: Readonly<Record<string, ManagedStreamingTurnState | null | undefined>>;
  heartbeatsBySession?: Readonly<Record<string, ManagedTurnHeartbeat | null | undefined>>;
  wallpaperUrl?: string | null;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
  onCancelTask?: (sessionId: string) => void;
  onAnswerQuestion?: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string,
  ) => void;
  onNewTask?: () => void;
  onPopoverOpenChange?: (open: boolean) => void;
}

/**
 * Top Floating Agent-Task Spaces Bar + Calm Matte Execution Flow Popover
 * + macOS Mission Control Spaces Overview (`⊞` / `Ctrl+↑`).
 *
 * Design invariants:
 * - Strictly centered (`left: 50%`); never shifts left when Right IM Drawer opens.
 * - Hidden completely when idle/alone on Home (`主空间`).
 * - Unified Cloud × Abyss + M3 frosted OS shell material (`--hi0-os-pill-bg`, `--hi0-os-surface-blur`, `0.5px` top rim light) with ZERO rainbow borders.
 * - ZERO duplicate `••` Spirit Orb icons (Home uses `<Home />` + semantic label `主空间`).
 */
export const Hi0WorkspaceStrip = memo(function Hi0WorkspaceStrip({
  visible,
  receded = false,
  activeDesktopId,
  taskDesktops,
  externalDesktops,
  artifactSessionIds,
  artifactTitlesBySessionId,
  artifactThumbUrlsBySessionId,
  streamingBySession,
  heartbeatsBySession,
  wallpaperUrl,
  onSelectDesktop,
  onCloseTaskDesktop,
  onCancelTask,
  onAnswerQuestion,
  onNewTask,
  onPopoverOpenChange,
}: Hi0WorkspaceStripProps) {
  const { t } = useI18n();
  const translate = t as unknown as (key: string, params?: Record<string, string | number>) => string;
  const hostRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const [flowPopoverOpen, setFlowPopoverOpen] = useState(false);
  const [selectedFlowSessionId, setSelectedFlowSessionId] = useState<string | null>(null);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [confirmCloseSessionId, setConfirmCloseSessionId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const visibleExternal = externalDesktops.slice(0, 4);
  const hasDynamicDesktops = taskDesktops.length > 0 || visibleExternal.length > 0;

  const activeTasks = useMemo(
    () => taskDesktops.filter((s) => isRunningOrWaitingStatus(s.status)),
    [taskDesktops],
  );

  // Keep a valid focused task for the Execution Flow Popover even when all tasks have finished
  // so the user can always inspect recent execution flow logs from the persistent center segment.
  const resolvedFlowTask = useMemo(() => {
    const pool = activeTasks.length > 0 ? activeTasks : taskDesktops;
    if (pool.length === 0) return null;
    if (selectedFlowSessionId) {
      const exact = pool.find((s) => s.id === selectedFlowSessionId);
      if (exact) return exact;
    }
    const viewing = pool.find((s) => s.id === activeDesktopId);
    return viewing ?? pool[0] ?? null;
  }, [activeDesktopId, activeTasks, selectedFlowSessionId, taskDesktops]);

  // Auto-close popover only when all task desktops are closed
  useEffect(() => {
    if (taskDesktops.length === 0 && flowPopoverOpen) {
      setFlowPopoverOpen(false);
    }
  }, [flowPopoverOpen, taskDesktops.length]);

  // Live 1s elapsed clock ONLY while popover or overview is open and tasks are running
  useEffect(() => {
    if ((!flowPopoverOpen && !overviewOpen) || activeTasks.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeTasks.length, flowPopoverOpen, overviewOpen]);

  // Close popover on outside click
  useEffect(() => {
    if (!flowPopoverOpen && !confirmCloseSessionId) return;
    const onPointerDown = (ev: PointerEvent) => {
      const host = hostRef.current;
      if (host && ev.target instanceof Node && !host.contains(ev.target)) {
        setFlowPopoverOpen(false);
        setConfirmCloseSessionId(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [confirmCloseSessionId, flowPopoverOpen]);

  // Dismiss open popovers, close confirmations, and Mission Control overview when receding behind a modal
  useEffect(() => {
    if (!receded) return;
    setFlowPopoverOpen(false);
    setConfirmCloseSessionId(null);
    setOverviewOpen(false);
  }, [receded]);

  // Ctrl+ArrowUp toggles macOS Mission Control Spaces Overview
  useEffect(() => {
    if (!visible || receded || !hasDynamicDesktops) return;
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key === 'ArrowUp') {
        ev.preventDefault();
        setFlowPopoverOpen(false);
        setConfirmCloseSessionId(null);
        setOverviewOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasDynamicDesktops, receded, visible]);

  useEscapeLayer(
    !receded && (overviewOpen || flowPopoverOpen || Boolean(confirmCloseSessionId)),
    ESCAPE_LAYER_PRIORITY.LAUNCHER,
    () => {
    if (confirmCloseSessionId) {
      setConfirmCloseSessionId(null);
      return true;
    }
    if (overviewOpen) {
      setOverviewOpen(false);
      return true;
    }
    if (flowPopoverOpen) {
      setFlowPopoverOpen(false);
      return true;
    }
    return false;
  });

  const handleTabKeyDown = useCallback((ev: KeyboardEvent<HTMLDivElement>) => {
    const key = ev.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') {
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)'),
    );
    if (tabs.length <= 1) return;
    const currentIdx = tabs.findIndex((el) => el === document.activeElement);
    if (currentIdx < 0) return;

    ev.preventDefault();
    let nextIdx = currentIdx;
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (key === 'Home') nextIdx = 0;
    else if (key === 'End') nextIdx = tabs.length - 1;

    const target = tabs[nextIdx];
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, []);

  const getTaskDisplayTitle = useCallback(
    (sess: ManagedSessionSummary): string =>
      artifactTitlesBySessionId?.get(sess.id)?.trim() ||
      sess.title?.trim() ||
      t('managed.reopenSessionFallback'),
    [artifactTitlesBySessionId, t],
  );

  const handleRequestCloseTask = useCallback(
    (sess: ManagedSessionSummary) => {
      if (isRunningOrWaitingStatus(sess.status)) {
        setConfirmCloseSessionId(sess.id);
        return;
      }
      setConfirmCloseSessionId(null);
      onCloseTaskDesktop(sess.id);
    },
    [onCloseTaskDesktop],
  );

  const handleConfirmStopAndClose = useCallback(
    (sessionId: string) => {
      setConfirmCloseSessionId(null);
      onCancelTask?.(sessionId);
      onCloseTaskDesktop(sessionId);
    },
    [onCancelTask, onCloseTaskDesktop],
  );

  const confirmTargetTask = confirmCloseSessionId
    ? taskDesktops.find((s) => s.id === confirmCloseSessionId) ?? null
    : null;

  const effectiveConfirmTargetTask = !receded ? confirmTargetTask : null;
  const effectiveFlowPopoverOpen = !receded && flowPopoverOpen;
  const effectiveOverviewOpen = !receded && overviewOpen;

  const anyTopPopoverOpen = Boolean(
    visible &&
      !receded &&
      hasDynamicDesktops &&
      ((effectiveFlowPopoverOpen && resolvedFlowTask && !effectiveConfirmTargetTask) ||
        effectiveConfirmTargetTask ||
        effectiveOverviewOpen),
  );

  const onPopoverOpenChangeRef = useRef(onPopoverOpenChange);
  onPopoverOpenChangeRef.current = onPopoverOpenChange;

  useEffect(() => {
    onPopoverOpenChangeRef.current?.(anyTopPopoverOpen);
  }, [anyTopPopoverOpen]);

  useEffect(
    () => () => {
      onPopoverOpenChangeRef.current?.(false);
    },
    [],
  );

  if (!visible || !hasDynamicDesktops) return null;

  const homeActive = activeDesktopId === 'home';
  const flowStreaming = resolvedFlowTask ? (streamingBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowHeartbeat = resolvedFlowTask ? (heartbeatsBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowPhaseLabel = resolvedFlowTask
    ? resolveLiveTaskPhaseLabel(flowStreaming, flowHeartbeat, translate)
    : '';
  const flowStartedAt = flowStreaming?.startedAt || resolvedFlowTask?.updatedAt || nowMs;
  const flowElapsedMs = Math.max(flowHeartbeat?.elapsedMs ?? 0, nowMs - flowStartedAt);
  const flowSteps = collapseExecutionFlowSteps(flowStreaming?.tools ?? [], translate, 5);

  return (
    <>
      <InertLayer
        ref={hostRef}
        active={receded}
        className="hi0-workspace-strip-host"
        data-workspace-strip="true"
        data-receded={receded ? 'true' : undefined}
        data-popover-open={anyTopPopoverOpen ? 'true' : undefined}
      >
        <div className="hi0-workspace-strip-shell">
          <div
            ref={listRef}
            className="hi0-workspace-strip"
            role="tablist"
            aria-label={t('workspaceStrip.aria' as never)}
            onKeyDown={handleTabKeyDown}
          >
            <ChromeButton
              role="tab"
              aria-selected={homeActive}
              tabIndex={homeActive ? 0 : -1}
              className="hi0-workspace-strip__tab hi0-workspace-strip__tab--home"
              data-desktop-id="home"
              data-active={homeActive ? 'true' : undefined}
              title={t('shellRail.homeAria' as never)}
              onClick={() => {
                setFlowPopoverOpen(false);
                setConfirmCloseSessionId(null);
                onSelectDesktop('home');
              }}
            >
              <Home size={14} strokeWidth={homeActive ? 2.15 : 1.8} aria-hidden="true" />
              <span className="hi0-workspace-strip__label">
                {t('workspaceStrip.homeLabel' as never)}
              </span>
            </ChromeButton>

            {taskDesktops.map((sess, idx) => {
              const slot = sess.desktopSlot && sess.desktopSlot > 0 ? sess.desktopSlot : idx + 1;
              const isActive = activeDesktopId === sess.id;
              const isRunning = sess.status === 'running';
              const isWaiting =
                sess.status === 'waiting_human' || sess.status === 'waiting_question';
              const hasArtifact = artifactSessionIds.has(sess.id);
              const dotStatus = isRunning
                ? 'running'
                : isWaiting
                  ? 'waiting_human'
                  : sess.status === 'error'
                    ? 'error'
                    : hasArtifact
                      ? 'delivered'
                      : 'idle';
              const label = getTaskDisplayTitle(sess);

              return (
                <div
                  key={sess.id}
                  className="hi0-workspace-strip__item"
                  data-active={isActive ? 'true' : undefined}
                  data-status={dotStatus}
                >
                  <ChromeButton
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    className="hi0-workspace-strip__tab"
                    data-desktop-id={sess.id}
                    data-desktop-slot={slot}
                    data-active={isActive ? 'true' : undefined}
                    data-status={dotStatus !== 'idle' ? dotStatus : undefined}
                    title={label}
                    onClick={() => {
                      setConfirmCloseSessionId(null);
                      if (isActive && (isRunning || isWaiting)) {
                        setSelectedFlowSessionId(sess.id);
                        setFlowPopoverOpen((prev) => !prev);
                      } else {
                        setFlowPopoverOpen(false);
                        onSelectDesktop(sess.id);
                      }
                    }}
                  >
                    <span
                      className="hi0-workspace-strip__dot"
                      data-status={dotStatus}
                      aria-hidden="true"
                    />
                    <span className="hi0-workspace-strip__label">
                      {summarizeCompactDesktopLabel(label)}
                    </span>
                  </ChromeButton>

                  <ChromeButton
                    className="hi0-workspace-strip__close"
                    aria-label={t('workspaceStrip.closeSpaceAria' as never, { title: label })}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      handleRequestCloseTask(sess);
                    }}
                  >
                    <X size={12} strokeWidth={2.2} aria-hidden="true" />
                  </ChromeButton>
                </div>
              );
            })}

            {visibleExternal.length > 0 ? (
              <>
                <span className="hi0-workspace-strip__divider" aria-hidden="true" />
                {visibleExternal.map((ext) => {
                  const extId = ext.sessionId.startsWith('ext:')
                    ? ext.sessionId
                    : `ext:${ext.client ?? ext.sessionId}`;
                  const isActive = activeDesktopId === extId;
                  const brandId = mapExternalClientToProviderIcon(ext.client ?? ext.title);
                  const name = ext.displayName || ext.title || ext.client || 'Agent';
                  const dotStyle = ext.color
                    ? ({ '--hi0-ext-dot-color': ext.color } as CSSProperties)
                    : undefined;

                  return (
                    <ChromeButton
                      key={extId}
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={isActive ? 0 : -1}
                      className="hi0-workspace-strip__tab hi0-workspace-strip__tab--external"
                      data-desktop-id={extId}
                      data-external-client={ext.client ?? ext.title}
                      data-active={isActive ? 'true' : undefined}
                      title={t('shellRail.externalDesktopAria' as never, { name })}
                      onClick={() => {
                        setFlowPopoverOpen(false);
                        setConfirmCloseSessionId(null);
                        onSelectDesktop(extId);
                      }}
                    >
                      <span className="hi0-workspace-strip__brand" aria-hidden="true">
                        {brandId ? (
                          <Suspense fallback={<Bot size={14} strokeWidth={1.8} aria-hidden="true" />}>
                            <ProviderBrandIcon providerId={brandId} size={14} />
                          </Suspense>
                        ) : (ext.client ?? '').toLowerCase().includes('terminal') ? (
                          <Terminal size={14} strokeWidth={1.8} aria-hidden="true" />
                        ) : (
                          <Bot size={14} strokeWidth={1.8} aria-hidden="true" />
                        )}
                      </span>
                      <span className="hi0-workspace-strip__label">{name}</span>
                      <span
                        className="hi0-workspace-strip__dot"
                        data-status={ext.status === 'running' ? 'running' : 'external'}
                        style={dotStyle}
                        aria-hidden="true"
                      />
                    </ChromeButton>
                  );
                })}
              </>
            ) : null}

            <span className="hi0-workspace-strip__divider" aria-hidden="true" />

            {resolvedFlowTask ? (
              <ChromeButton
                className="hi0-workspace-strip__flow-pill"
                data-execution-flow-trigger="true"
                data-running={isRunningOrWaitingStatus(resolvedFlowTask.status) ? 'true' : undefined}
                data-open={flowPopoverOpen ? 'true' : undefined}
                aria-label={t('workspaceStrip.executionFlowAria' as never)}
                aria-expanded={flowPopoverOpen}
                title={flowPhaseLabel || getTaskDisplayTitle(resolvedFlowTask)}
                onClick={() => {
                  setConfirmCloseSessionId(null);
                  setOverviewOpen(false);
                  setFlowPopoverOpen((prev) => !prev);
                }}
              >
                <span
                  className="hi0-workspace-strip__dot"
                  data-status={
                    resolvedFlowTask.status === 'running'
                      ? 'running'
                      : resolvedFlowTask.status === 'waiting_human' ||
                          resolvedFlowTask.status === 'waiting_question'
                        ? 'waiting_human'
                        : resolvedFlowTask.status === 'error'
                          ? 'error'
                          : artifactSessionIds.has(resolvedFlowTask.id)
                            ? 'delivered'
                            : 'idle'
                  }
                  aria-hidden="true"
                />
                <span className="hi0-workspace-strip__flow-text">
                  {isRunningOrWaitingStatus(resolvedFlowTask.status)
                    ? flowPhaseLabel
                    : artifactSessionIds.has(resolvedFlowTask.id)
                      ? t('workspaceStrip.deliveredLabel' as never)
                      : t('workspaceStrip.completedLabel' as never)}
                </span>
                {activeTasks.length > 1 ? (
                  <span className="hi0-workspace-strip__count tabular-nums">
                    {activeTasks.length}
                  </span>
                ) : null}
                <ChevronDown size={13} strokeWidth={2.1} aria-hidden="true" />
              </ChromeButton>
            ) : null}

            <span className="hi0-workspace-strip__divider" aria-hidden="true" />

            <ChromeButton
              className="hi0-workspace-strip__icon-btn"
              data-mission-control-trigger="true"
              data-open={overviewOpen ? 'true' : undefined}
              aria-label={t('workspaceStrip.overviewAria' as never)}
              aria-expanded={overviewOpen}
              title={t('workspaceStrip.overviewAria' as never)}
              onClick={() => {
                setFlowPopoverOpen(false);
                setConfirmCloseSessionId(null);
                setOverviewOpen((prev) => !prev);
              }}
            >
              <LayoutGrid size={14} strokeWidth={1.95} aria-hidden="true" />
            </ChromeButton>
          </div>

          {/* Running-task close guard confirmation bar (calm matte surface) */}
          {effectiveConfirmTargetTask ? (
            <div
              className="hi0-workspace-confirm-popover"
              role="alertdialog"
              aria-label={t('workspaceStrip.confirmCloseRunningTitle' as never)}
            >
              <span className="hi0-workspace-confirm-popover__text">
                {t('workspaceStrip.confirmCloseRunningBody' as never, {
                  title: getTaskDisplayTitle(effectiveConfirmTargetTask),
                })}
              </span>
              <div className="hi0-workspace-confirm-popover__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setConfirmCloseSessionId(null)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => handleConfirmStopAndClose(effectiveConfirmTargetTask.id)}
                >
                  {t('workspaceStrip.stopAndClose' as never)}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Option A: Calm Matte Execution Flow Popover (ZERO rainbow border!) */}
          {effectiveFlowPopoverOpen && resolvedFlowTask && !effectiveConfirmTargetTask ? (
            <section
              className="hi0-execution-popover"
              data-execution-flow-popover="true"
              aria-label={t('workspaceStrip.executionFlowAria' as never)}
            >
              {activeTasks.length > 1 ? (
                <div className="hi0-execution-popover__switcher">
                  {activeTasks.map((task) => {
                    const selected = task.id === resolvedFlowTask.id;
                    return (
                      <ChromeButton
                        key={task.id}
                        className="hi0-execution-popover__chip"
                        data-active={selected ? 'true' : undefined}
                        onClick={() => setSelectedFlowSessionId(task.id)}
                      >
                        <span
                          className="hi0-workspace-strip__dot"
                          data-status={task.status === 'running' ? 'running' : 'waiting_human'}
                          aria-hidden="true"
                        />
                        <span>{getTaskDisplayTitle(task)}</span>
                      </ChromeButton>
                    );
                  })}
                </div>
              ) : null}

              <div className="hi0-execution-popover__head">
                <div className="hi0-execution-popover__title-wrap">
                  <span
                    className="hi0-workspace-strip__dot"
                    data-status={
                      resolvedFlowTask.status === 'running' ? 'running' : 'waiting_human'
                    }
                    aria-hidden="true"
                  />
                  <h3 className="hi0-execution-popover__title">
                    {getTaskDisplayTitle(resolvedFlowTask)}
                  </h3>
                </div>
                <span className="hi0-execution-popover__clock tabular-nums">
                  {formatElapsedClock(flowElapsedMs)}
                </span>
              </div>

              <p className="hi0-execution-popover__phase">{flowPhaseLabel}</p>

              {flowSteps.length > 0 ? (
                <ol className="hi0-execution-popover__steps">
                  {flowSteps.map((step) => (
                    <li
                      key={step.key}
                      className="hi0-execution-popover__step"
                      data-status={step.status}
                    >
                      <span className="hi0-execution-popover__step-icon" aria-hidden="true">
                        {step.status === 'completed' ? (
                          <Check size={12} strokeWidth={2.4} />
                        ) : step.status === 'failed' ? (
                          <AlertCircle size={12} strokeWidth={2.2} />
                        ) : (
                          <span className="hi0-execution-popover__step-dot" />
                        )}
                      </span>
                      <span className="hi0-execution-popover__step-label">{step.label}</span>
                      {step.count > 1 ? (
                        <span className="hi0-execution-popover__step-count tabular-nums">
                          ×{step.count}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ol>
              ) : null}

              {resolvedFlowTask.pendingQuestion ? (
                <div className="hi0-execution-popover__question">
                  <p className="hi0-execution-popover__question-text">
                    {resolvedFlowTask.pendingQuestion.questions?.[0]?.question ||
                      t('workspaceStrip.needsInputFallback' as never)}
                  </p>
                  {resolvedFlowTask.pendingQuestion.questions?.[0]?.options?.length ? (
                    <div className="hi0-execution-popover__question-options">
                      {resolvedFlowTask.pendingQuestion.questions[0].options
                        .slice(0, 3)
                        .map((opt) => (
                          <Button
                            key={opt.label}
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              const q = resolvedFlowTask.pendingQuestion?.questions?.[0];
                              if (!resolvedFlowTask.pendingQuestion || !q) return;
                              onAnswerQuestion?.(
                                resolvedFlowTask.pendingQuestion.requestId,
                                { [q.id]: opt.label },
                                'answered',
                                resolvedFlowTask.id,
                              );
                            }}
                          >
                            {opt.label}
                          </Button>
                        ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="hi0-execution-popover__footer">
                {activeDesktopId !== resolvedFlowTask.id ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setFlowPopoverOpen(false);
                      onSelectDesktop(resolvedFlowTask.id);
                    }}
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                    <span>{t('workspaceStrip.openSpace' as never)}</span>
                  </Button>
                ) : (
                  <span className="hi0-execution-popover__hint">
                    {t('taskStage.deliverableAutoOpenHint' as never)}
                  </span>
                )}
                {onCancelTask ? (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => {
                      onCancelTask(resolvedFlowTask.id);
                      setFlowPopoverOpen(false);
                    }}
                  >
                    <Square size={11} aria-hidden="true" />
                    <span>{t('managed.stopAction')}</span>
                  </Button>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>
      </InertLayer>

      {/* macOS Mission Control Spaces Overview (`⊞` or `Ctrl+↑`) */}
      {effectiveOverviewOpen ? (
        <div
          className="hi0-mission-backdrop"
          data-mission-control="true"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) setOverviewOpen(false);
          }}
        >
          <div
            className="hi0-mission-band"
            role="region"
            aria-label={t('workspaceStrip.overviewAria' as never)}
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="hi0-mission-band__track">
              {/* Slot 0: Home Space */}
              <div className="hi0-mission-card-wrap">
                <ChromeButton
                  className="hi0-mission-card"
                  data-active={homeActive ? 'true' : undefined}
                  aria-label={t('shellRail.homeAria' as never)}
                  onClick={() => {
                    setOverviewOpen(false);
                    onSelectDesktop('home');
                  }}
                >
                  <div
                    className="hi0-mission-card__preview"
                    style={
                      wallpaperUrl
                        ? { backgroundImage: `url("${wallpaperUrl}")` }
                        : undefined
                    }
                  >
                    <span className="hi0-mission-card__badge">
                      <Home size={12} strokeWidth={2} aria-hidden="true" />
                    </span>
                  </div>
                  <span className="hi0-mission-card__label">
                    {t('workspaceStrip.homeLabel' as never)}
                  </span>
                </ChromeButton>
              </div>

              {/* Hi0 Agent Task Spaces */}
              {taskDesktops.map((sess) => {
                const isActive = activeDesktopId === sess.id;
                const isRunning = isRunningOrWaitingStatus(sess.status);
                const thumbUrl = artifactThumbUrlsBySessionId?.get(sess.id) ?? null;
                const title = getTaskDisplayTitle(sess);
                const stream = streamingBySession?.[sess.id] ?? null;
                const hb = heartbeatsBySession?.[sess.id] ?? null;
                const phase = isRunning ? resolveLiveTaskPhaseLabel(stream, hb, translate) : null;

                return (
                  <div key={sess.id} className="hi0-mission-card-wrap">
                    <ChromeButton
                      className="hi0-mission-card"
                      data-active={isActive ? 'true' : undefined}
                      aria-label={title}
                      onClick={() => {
                        setOverviewOpen(false);
                        onSelectDesktop(sess.id);
                      }}
                    >
                      <div
                        className="hi0-mission-card__preview"
                        style={
                          !thumbUrl && wallpaperUrl
                            ? { backgroundImage: `url("${wallpaperUrl}")` }
                            : undefined
                        }
                      >
                        {thumbUrl ? (
                          <img
                            src={thumbUrl}
                            alt={title}
                            className="hi0-mission-card__thumb"
                            loading="lazy"
                          />
                        ) : isRunning ? (
                          <div className="hi0-mission-card__running-overlay">
                            <span
                              className="hi0-workspace-strip__dot"
                              data-status={sess.status === 'running' ? 'running' : 'waiting_human'}
                              aria-hidden="true"
                            />
                            <span className="hi0-mission-card__phase">{phase}</span>
                          </div>
                        ) : null}
                      </div>
                      <span className="hi0-mission-card__label">
                        <span
                          className="hi0-workspace-strip__dot"
                          data-status={
                            isRunning
                              ? sess.status === 'running'
                                ? 'running'
                                : 'waiting_human'
                              : artifactSessionIds.has(sess.id)
                                ? 'delivered'
                                : 'idle'
                          }
                          aria-hidden="true"
                        />
                        <span>{title}</span>
                      </span>
                    </ChromeButton>

                    <ChromeButton
                      className="hi0-mission-card__close"
                      aria-label={t('workspaceStrip.closeSpaceAria' as never, { title })}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (isRunning) {
                          setOverviewOpen(false);
                          setConfirmCloseSessionId(sess.id);
                        } else {
                          onCloseTaskDesktop(sess.id);
                        }
                      }}
                    >
                      <X size={11} strokeWidth={2.4} aria-hidden="true" />
                    </ChromeButton>
                  </div>
                );
              })}

              {/* External MCP Agent Spaces */}
              {visibleExternal.map((ext) => {
                const extId = ext.sessionId.startsWith('ext:')
                  ? ext.sessionId
                  : `ext:${ext.client ?? ext.sessionId}`;
                const isActive = activeDesktopId === extId;
                const brandId = mapExternalClientToProviderIcon(ext.client ?? ext.title);
                const name = ext.displayName || ext.title || ext.client || 'Agent';

                return (
                  <div key={extId} className="hi0-mission-card-wrap">
                    <ChromeButton
                      className="hi0-mission-card"
                      data-active={isActive ? 'true' : undefined}
                      aria-label={t('shellRail.externalDesktopAria' as never, { name })}
                      onClick={() => {
                        setOverviewOpen(false);
                        onSelectDesktop(extId);
                      }}
                    >
                      <div
                        className="hi0-mission-card__preview"
                        style={
                          wallpaperUrl
                            ? { backgroundImage: `url("${wallpaperUrl}")` }
                            : undefined
                        }
                      >
                        <span className="hi0-mission-card__badge">
                          {brandId ? (
                            <Suspense fallback={<Bot size={14} aria-hidden="true" />}>
                              <ProviderBrandIcon providerId={brandId} size={14} />
                            </Suspense>
                          ) : (
                            <Bot size={14} aria-hidden="true" />
                          )}
                        </span>
                      </div>
                      <span className="hi0-mission-card__label">{name}</span>
                    </ChromeButton>
                  </div>
                );
              })}

              {/* Far-right + New Space Card */}
              {onNewTask ? (
                <div className="hi0-mission-card-wrap">
                  <ChromeButton
                    className="hi0-mission-card hi0-mission-card--add"
                    aria-label={t('workspaceStrip.newSpaceAria' as never)}
                    onClick={() => {
                      setOverviewOpen(false);
                      onNewTask();
                    }}
                  >
                    <div className="hi0-mission-card__preview hi0-mission-card__preview--add">
                      <Plus size={20} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <span className="hi0-mission-card__label">
                      {t('workspaceStrip.newSpaceLabel' as never)}
                    </span>
                  </ChromeButton>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
});
