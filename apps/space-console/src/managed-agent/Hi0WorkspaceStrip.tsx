import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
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
import { OverlayDragStrip } from '../components/OverlayDragStrip';
import { useI18n } from '../i18n';
import {
  ESCAPE_LAYER_PRIORITY,
  hasHigherEscapeLayer,
  useEscapeLayer,
} from '../lib/escape-stack';
import {
  Button,
  ChromeButton,
  DisclosureButton,
  OverlayDialog,
  Tabs,
  VisuallyHidden,
} from '../ui';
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
 * Compresses verbose prompt-derived task titles (e.g. `"2048 冲高分"` or
 * `"现在全力以最快速度冲击最高分，把 2048 刷爆"`) into a crisp, scan-friendly desktop tag
 * (`"2048"`, `"暗夜幸存者"`, `"HN 调研看板"`) for the left desktop tab zone while preserving
 * the full title on hover tooltips and popovers.
 */
function summarizeCompactDesktopLabel(rawTitle: string): string {
  const clean = rawTitle.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  // Prefer crisp known app/game/product token when paired with action/goal words (e.g. "2048 冲高分" -> "2048")
  const tokenMatch = clean.match(
    /\b(2048|Tetris|Chess|Snake|Spotify|GitHub|Figma|Notion|Linear|Slack|YouTube\s*Music|YouTube|Twitter|Reddit|Wikipedia|Excalidraw|VS\s*Code|Hacker\s*News)\b/i,
  );
  if (tokenMatch?.[1]) {
    const matched = tokenMatch[1].trim();
    const rest = clean.replace(tokenMatch[0], '').trim();
    if (
      !rest ||
      clean.length > 10 ||
      /^(?:冲高分|刷高分|冲击最高分|刷爆|高分|游戏|试玩|挑战|自动玩|开局|play|game|high\s*score|run|open)$/i.test(
        rest,
      )
    ) {
      return matched;
    }
  }
  const stripped = clean
    .replace(
      /^(?:现在|请|帮我|帮忙|麻烦|立刻|马上|赶紧|全力以最快速度|开个?(?:新|后台)?(?:任务)?桌面|新建一个?(?:桌面)?|写(?:个|一个)?脚本|打开|去玩|玩一?(?:把|局)?|把|去|用|please\s+|help\s+me\s+|open\s+|play\s+|build\s+|create\s+|make\s+)\s*/gi,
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

function resolveSessionDotStatus(
  status: string | undefined,
  hasArtifact: boolean,
): 'running' | 'waiting_human' | 'error' | 'delivered' | 'idle' {
  if (status === 'running') return 'running';
  if (status === 'waiting_human' || status === 'waiting_question') return 'waiting_human';
  if (status === 'error') return 'error';
  if (hasArtifact) return 'delivered';
  return 'idle';
}

function isRunningOrWaitingStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting_human' || status === 'waiting_question';
}

export interface Hi0WorkspaceStripProps {
  visible: boolean;
  activeDesktopId: 'home' | string;
  taskDesktops: readonly ManagedSessionSummary[];
  externalDesktops: readonly ManagedDesktopDigestItem[];
  /** Optional active main-space session (non-null when main agent is running directly on Home). */
  mainRunningTask?: ManagedSessionSummary | null;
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
  activeDesktopId,
  taskDesktops,
  externalDesktops,
  mainRunningTask = null,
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
  const hostRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const flowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const flowPopoverRef = useRef<HTMLElement | null>(null);
  const missionControlTriggerRef = useRef<HTMLButtonElement | null>(null);
  const missionBackdropRef = useRef<HTMLDivElement | null>(null);
  const closeActiveBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmReturnFocusRef = useRef<HTMLElement | null>(null);
  const confirmCancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const flowPopoverId = useId();
  const closableTabHintId = useId();
  const confirmTitleId = useId();
  const confirmDescId = useId();

  const [flowPopoverOpen, setFlowPopoverOpen] = useState(false);
  const [selectedFlowSessionId, setSelectedFlowSessionId] = useState<string | null>(null);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [confirmCloseSessionId, setConfirmCloseSessionId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const visibleExternal = externalDesktops.slice(0, 4);
  const hasMainActive = Boolean(mainRunningTask && isRunningOrWaitingStatus(mainRunningTask.status));
  const hasDynamicDesktops =
    taskDesktops.length > 0 || visibleExternal.length > 0 || hasMainActive;

  const flowPool = useMemo(() => {
    const out: ManagedSessionSummary[] = [...taskDesktops];
    if (mainRunningTask && !out.some((s) => s.id === mainRunningTask.id)) {
      out.unshift(mainRunningTask);
    }
    return out;
  }, [mainRunningTask, taskDesktops]);

  const activeTasks = useMemo(
    () => flowPool.filter((s) => isRunningOrWaitingStatus(s.status)),
    [flowPool],
  );

  const activeTaskDesktop = useMemo(
    () => taskDesktops.find((s) => s.id === activeDesktopId) ?? null,
    [activeDesktopId, taskDesktops],
  );

  const confirmTargetTask = confirmCloseSessionId
    ? taskDesktops.find((s) => s.id === confirmCloseSessionId) ?? null
    : null;

  // Keep a valid focused task for the Execution Flow Popover even when all tasks have finished
  // so the user can always inspect recent execution flow logs from the persistent center segment.
  const resolvedFlowTask = useMemo(() => {
    const pool = activeTasks.length > 0 ? activeTasks : flowPool;
    if (pool.length === 0) return null;
    if (selectedFlowSessionId) {
      const exact = flowPool.find((s) => s.id === selectedFlowSessionId);
      if (exact) return exact;
    }
    const viewing = pool.find((s) => s.id === activeDesktopId);
    if (viewing) return viewing;
    if (activeDesktopId === 'home' && mainRunningTask) {
      return mainRunningTask;
    }
    return pool[0] ?? null;
  }, [activeDesktopId, activeTasks, flowPool, mainRunningTask, selectedFlowSessionId]);

  // Auto-close popover only when no spaces remain
  useEffect(() => {
    if (!hasDynamicDesktops && flowPopoverOpen) {
      setFlowPopoverOpen(false);
    }
  }, [flowPopoverOpen, hasDynamicDesktops]);

  // Live 1s elapsed clock ONLY while popover or overview is open and tasks are running
  useEffect(() => {
    if ((!flowPopoverOpen && !overviewOpen) || activeTasks.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeTasks.length, flowPopoverOpen, overviewOpen]);

  // Close execution flow popover on outside click (OverlayDialog handles Mission Control and confirm dialog)
  useEffect(() => {
    if (!flowPopoverOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const host = hostRef.current;
      if (host && ev.target instanceof Node && !host.contains(ev.target)) {
        setFlowPopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [flowPopoverOpen]);

  // Ctrl+ArrowUp toggles macOS Mission Control Spaces Overview
  useEffect(() => {
    if (!visible || !hasDynamicDesktops) return;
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
  }, [hasDynamicDesktops, visible]);

  useEscapeLayer(
    flowPopoverOpen && !overviewOpen && !confirmTargetTask,
    ESCAPE_LAYER_PRIORITY.LAUNCHER,
    () => {
      if (flowPopoverOpen) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const focusInsidePopover = Boolean(
          activeEl instanceof Node && flowPopoverRef.current?.contains(activeEl),
        );
        setFlowPopoverOpen(false);
        if (focusInsidePopover) {
          flowTriggerRef.current?.focus({ preventScroll: true });
        }
        return true;
      }
      return false;
    },
  );

  const handleSelectDesktop = useCallback(
    (desktopId: string) => {
      setFlowPopoverOpen(false);
      setConfirmCloseSessionId(null);
      onSelectDesktop(desktopId);
    },
    [onSelectDesktop],
  );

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

  const handleClosableTabKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLButtonElement>, sess: ManagedSessionSummary) => {
      if (
        (ev.key !== 'Delete' && ev.key !== 'Backspace') ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        ev.shiftKey
      ) {
        return;
      }
      ev.preventDefault();
      if (isRunningOrWaitingStatus(sess.status)) {
        confirmReturnFocusRef.current = ev.currentTarget;
        setConfirmCloseSessionId(sess.id);
        return;
      }
      const container = listRef.current;
      if (container) {
        const tabs = Array.from(
          container.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)'),
        );
        const currentIdx = tabs.indexOf(ev.currentTarget);
        const fallbackTab =
          (currentIdx > 0 ? tabs[currentIdx - 1] : tabs[currentIdx + 1]) ?? null;
        fallbackTab?.focus({ preventScroll: true });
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

  const anyTopPopoverOpen = Boolean(
    visible &&
      hasDynamicDesktops &&
      ((flowPopoverOpen && !confirmTargetTask) || confirmTargetTask || overviewOpen),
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
  const resolvedFlowRunning = Boolean(
    resolvedFlowTask && isRunningOrWaitingStatus(resolvedFlowTask.status),
  );
  const resolvedFlowHasArtifact = Boolean(
    resolvedFlowTask && artifactSessionIds.has(resolvedFlowTask.id),
  );
  const resolvedFlowDotStatus = resolvedFlowTask
    ? resolveSessionDotStatus(resolvedFlowTask.status, resolvedFlowHasArtifact)
    : visibleExternal.some((e) => e.status === 'running')
      ? 'running'
      : 'idle';
  const flowStreaming = resolvedFlowTask ? (streamingBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowHeartbeat = resolvedFlowTask ? (heartbeatsBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowPhaseLabel = resolvedFlowTask
    ? resolvedFlowRunning
      ? resolveLiveTaskPhaseLabel(flowStreaming, flowHeartbeat, translate)
      : resolvedFlowHasArtifact
        ? translate('workspaceStrip.deliveredPhase')
        : translate('workspaceStrip.completedPhase')
    : translate('workspaceStrip.flowIdleLabel');
  const flowPillLabel = resolvedFlowTask
    ? resolvedFlowRunning
      ? flowPhaseLabel
      : resolvedFlowHasArtifact
        ? translate('workspaceStrip.deliveredLabel')
        : translate('workspaceStrip.completedLabel')
    : translate('workspaceStrip.flowIdleLabel');
  const flowStartedAt = flowStreaming?.startedAt || resolvedFlowTask?.updatedAt || nowMs;
  const flowElapsedMs = Math.max(flowHeartbeat?.elapsedMs ?? 0, nowMs - flowStartedAt);
  const flowSteps = collapseExecutionFlowSteps(flowStreaming?.tools ?? [], translate, 6);
  const totalSpacesCount = 1 + taskDesktops.length + visibleExternal.length;

  return (
    <>
      <div
        ref={hostRef}
        className="hi0-workspace-strip-host"
        data-workspace-strip="true"
        data-popover-open={anyTopPopoverOpen ? 'true' : undefined}
      >
        <div className="hi0-workspace-strip-shell">
          <div
            className="hi0-workspace-strip"
            role="toolbar"
            aria-label={t('workspaceStrip.aria' as never)}
          >
            {/* Zone 1 (Left): Compact Desktop Tags */}
            <Tabs.Root
              value={activeDesktopId}
              onValueChange={handleSelectDesktop}
              className="hi0-workspace-strip__tabs-root hi0-workspace-strip__zone hi0-workspace-strip__zone--spaces"
            >
              <Tabs.List
                ref={listRef}
                className="hi0-workspace-strip__tablist"
                aria-label={t('workspaceStrip.aria' as never)}
              >
                <Tabs.Trigger
                  value="home"
                  aria-controls="hi0-main-content"
                  className="hi0-workspace-strip__tab hi0-workspace-strip__tab--home"
                  data-desktop-id="home"
                  data-active={homeActive ? 'true' : undefined}
                  title={t('shellRail.homeAria' as never)}
                >
                  <Home size={14} strokeWidth={homeActive ? 2.15 : 1.8} aria-hidden="true" />
                  <span className="hi0-workspace-strip__label">
                    {t('workspaceStrip.homeLabel' as never)}
                  </span>
                </Tabs.Trigger>

                {taskDesktops.map((sess, idx) => {
                  const slot = sess.desktopSlot && sess.desktopSlot > 0 ? sess.desktopSlot : idx + 1;
                  const isActive = activeDesktopId === sess.id;
                  const hasArtifact = artifactSessionIds.has(sess.id);
                  const dotStatus = resolveSessionDotStatus(sess.status, hasArtifact);
                  const label = getTaskDisplayTitle(sess);

                  return (
                    <Tabs.Trigger
                      key={sess.id}
                      value={sess.id}
                      aria-controls="hi0-main-content"
                      aria-describedby={closableTabHintId}
                      className="hi0-workspace-strip__tab"
                      data-desktop-id={sess.id}
                      data-desktop-slot={slot}
                      data-active={isActive ? 'true' : undefined}
                      data-status={dotStatus !== 'idle' ? dotStatus : undefined}
                      title={label}
                      onKeyDown={(ev) => handleClosableTabKeyDown(ev, sess)}
                    >
                      <span
                        className="hi0-workspace-strip__dot"
                        data-status={dotStatus}
                        aria-hidden="true"
                      />
                      <span className="hi0-workspace-strip__label">
                        {summarizeCompactDesktopLabel(label)}
                      </span>
                    </Tabs.Trigger>
                  );
                })}

                {visibleExternal.map((ext, extIdx) => {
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
                    <Tabs.Trigger
                      key={extId}
                      value={extId}
                      aria-controls="hi0-main-content"
                      className="hi0-workspace-strip__tab hi0-workspace-strip__tab--external"
                      data-desktop-id={extId}
                      data-external-client={ext.client ?? ext.title}
                      data-external-first={extIdx === 0 ? 'true' : undefined}
                      data-active={isActive ? 'true' : undefined}
                      title={t('shellRail.externalDesktopAria' as never, { name })}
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
                    </Tabs.Trigger>
                  );
                })}
              </Tabs.List>
            </Tabs.Root>

            <VisuallyHidden id={closableTabHintId}>
              {t('workspaceStrip.closableTabHint' as never)}
            </VisuallyHidden>

            <div className="hi0-workspace-strip__actions">
              {activeTaskDesktop ? (
                <ChromeButton
                  ref={closeActiveBtnRef}
                  className="hi0-workspace-strip__close"
                  data-close-active-space="true"
                  aria-label={t('workspaceStrip.closeSpaceAria' as never, {
                    title: getTaskDisplayTitle(activeTaskDesktop),
                  })}
                  title={t('workspaceStrip.closeSpaceAria' as never, {
                    title: getTaskDisplayTitle(activeTaskDesktop),
                  })}
                  onClick={() => {
                    confirmReturnFocusRef.current = closeActiveBtnRef.current;
                    handleRequestCloseTask(activeTaskDesktop);
                  }}
                >
                  <X size={12} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              ) : null}

              <span className="hi0-workspace-strip__divider" aria-hidden="true" />

              {/* Zone 2 (Center): Persistent Execution Status / Flow History Trigger */}
              <div className="hi0-workspace-strip__zone hi0-workspace-strip__zone--flow">
                <DisclosureButton
                  ref={flowTriggerRef}
                  expanded={flowPopoverOpen}
                  controlsId={flowPopoverId}
                  className="hi0-workspace-strip__flow-pill"
                  data-execution-flow-trigger="true"
                  data-running={resolvedFlowRunning ? 'true' : undefined}
                  data-open={flowPopoverOpen ? 'true' : undefined}
                  aria-label={t('workspaceStrip.executionFlowAria' as never)}
                  title={
                    resolvedFlowTask
                      ? `${getTaskDisplayTitle(resolvedFlowTask)} · ${flowPhaseLabel}`
                      : flowPhaseLabel
                  }
                  onClick={() => {
                    setConfirmCloseSessionId(null);
                    setOverviewOpen(false);
                    setFlowPopoverOpen((prev) => !prev);
                  }}
                >
                  <span
                    className="hi0-workspace-strip__dot"
                    data-status={resolvedFlowDotStatus}
                    aria-hidden="true"
                  />
                  <span className="hi0-workspace-strip__flow-text">{flowPillLabel}</span>
                  {activeTasks.length > 1 ? (
                    <span className="hi0-workspace-strip__count tabular-nums">
                      {activeTasks.length}
                    </span>
                  ) : null}
                  <ChevronDown size={13} strokeWidth={2.1} aria-hidden="true" />
                </DisclosureButton>
              </div>

              <span className="hi0-workspace-strip__divider" aria-hidden="true" />

              {/* Zone 3 (Right): Desktop Spaces Switcher Button */}
              <div className="hi0-workspace-strip__zone hi0-workspace-strip__zone--switcher">
                <DisclosureButton
                  ref={missionControlTriggerRef}
                  expanded={overviewOpen}
                  aria-haspopup="dialog"
                  className="hi0-workspace-strip__icon-btn"
                  data-mission-control-trigger="true"
                  data-open={overviewOpen ? 'true' : undefined}
                  aria-label={t('workspaceStrip.switchSpacesAria' as never)}
                  title={t('workspaceStrip.switchSpacesAria' as never)}
                  onClick={() => {
                    setFlowPopoverOpen(false);
                    setConfirmCloseSessionId(null);
                    setOverviewOpen((prev) => !prev);
                  }}
                >
                  <LayoutGrid size={14} strokeWidth={1.95} aria-hidden="true" />
                  {totalSpacesCount > 1 ? (
                    <span className="hi0-workspace-strip__switcher-count tabular-nums">
                      {totalSpacesCount}
                    </span>
                  ) : null}
                </DisclosureButton>
              </div>
            </div>
          </div>

          {/* Option A: Calm Matte Execution Flow Popover (ZERO rainbow border!) */}
          {flowPopoverOpen && !confirmTargetTask ? (
            <section
              ref={flowPopoverRef}
              id={flowPopoverId}
              className="hi0-execution-popover"
              data-execution-flow-popover="true"
              aria-label={t('workspaceStrip.executionFlowAria' as never)}
            >
              {flowPool.length > 1 && resolvedFlowTask ? (
                <div className="hi0-execution-popover__switcher">
                  {flowPool.map((task) => {
                    const selected = task.id === resolvedFlowTask.id;
                    const chipDot = resolveSessionDotStatus(
                      task.status,
                      artifactSessionIds.has(task.id),
                    );
                    return (
                      <ChromeButton
                        key={task.id}
                        className="hi0-execution-popover__chip"
                        data-active={selected ? 'true' : undefined}
                        onClick={() => setSelectedFlowSessionId(task.id)}
                      >
                        <span
                          className="hi0-workspace-strip__dot"
                          data-status={chipDot}
                          aria-hidden="true"
                        />
                        <span>{summarizeCompactDesktopLabel(getTaskDisplayTitle(task))}</span>
                      </ChromeButton>
                    );
                  })}
                </div>
              ) : null}

              <div className="hi0-execution-popover__head">
                <div className="hi0-execution-popover__title-wrap">
                  <span
                    className="hi0-workspace-strip__dot"
                    data-status={resolvedFlowDotStatus}
                    aria-hidden="true"
                  />
                  <h3 className="hi0-execution-popover__title">
                    {resolvedFlowTask
                      ? getTaskDisplayTitle(resolvedFlowTask)
                      : translate('workspaceStrip.flowIdleLabel')}
                  </h3>
                </div>
                {resolvedFlowRunning ? (
                  <span className="hi0-execution-popover__clock tabular-nums">
                    {formatElapsedClock(flowElapsedMs)}
                  </span>
                ) : null}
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
              ) : !resolvedFlowRunning ? (
                <p className="hi0-execution-popover__empty">
                  {translate('workspaceStrip.flowEmptySteps')}
                </p>
              ) : null}

              {resolvedFlowTask?.pendingQuestion ? (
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

              {resolvedFlowTask ? (
                <div className="hi0-execution-popover__footer">
                  {resolvedFlowTask.sessionKind !== 'main' &&
                  activeDesktopId !== resolvedFlowTask.id ? (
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
                  ) : resolvedFlowRunning ? (
                    <span className="hi0-execution-popover__hint">
                      {t('taskStage.deliverableAutoOpenHint' as never)}
                    </span>
                  ) : (
                    <span />
                  )}
                  {resolvedFlowRunning && onCancelTask ? (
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
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      {/* Running-task close guard modal alertdialog */}
      <OverlayDialog
        open={Boolean(confirmTargetTask)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmCloseSessionId(null);
        }}
        modal={true}
        role="alertdialog"
        aria-labelledby={confirmTitleId}
        aria-describedby={confirmDescId}
        returnFocusRef={confirmReturnFocusRef}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          confirmCancelBtnRef.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(ev) => {
          if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.LAUNCHER)) {
            ev.preventDefault();
          }
        }}
        asChild
      >
        <div
          className="hi0-workspace-confirm-overlay arc-ui"
          data-workspace-confirm-dialog="true"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) setConfirmCloseSessionId(null);
          }}
        >
          <OverlayDragStrip />
          <div
            className="hi0-workspace-confirm-popover"
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="hi0-workspace-confirm-popover__copy">
              <h2 id={confirmTitleId} className="hi0-workspace-confirm-popover__title">
                {t('workspaceStrip.confirmCloseRunningTitle' as never)}
              </h2>
              <p id={confirmDescId} className="hi0-workspace-confirm-popover__text">
                {confirmTargetTask
                  ? t('workspaceStrip.confirmCloseRunningBody' as never, {
                      title: getTaskDisplayTitle(confirmTargetTask),
                    })
                  : ''}
              </p>
            </div>
            <div className="hi0-workspace-confirm-popover__actions">
              <Button
                ref={confirmCancelBtnRef}
                size="sm"
                variant="ghost"
                onClick={() => setConfirmCloseSessionId(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  if (confirmTargetTask) {
                    handleConfirmStopAndClose(confirmTargetTask.id);
                  }
                }}
              >
                {t('workspaceStrip.stopAndClose' as never)}
              </Button>
            </div>
          </div>
        </div>
      </OverlayDialog>

      {/* macOS Mission Control Spaces Overview (`⊞` or `Ctrl+↑`) */}
      <OverlayDialog
        open={overviewOpen}
        onOpenChange={setOverviewOpen}
        modal={true}
        aria-label={t('workspaceStrip.overviewAria' as never)}
        returnFocusRef={missionControlTriggerRef}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          const container =
            missionBackdropRef.current ?? (ev.currentTarget as HTMLElement | null);
          const target =
            container?.querySelector<HTMLElement>('.hi0-mission-card[data-active="true"]') ??
            container?.querySelector<HTMLElement>('.hi0-mission-card');
          target?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(ev) => {
          if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.LAUNCHER)) {
            ev.preventDefault();
          }
        }}
        asChild
      >
        <div
          ref={missionBackdropRef}
          className="hi0-mission-backdrop"
          data-mission-control="true"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) setOverviewOpen(false);
          }}
        >
          <OverlayDragStrip />
          <div
            className="hi0-mission-band"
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
                          confirmReturnFocusRef.current = missionControlTriggerRef.current;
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
      </OverlayDialog>
    </>
  );
});
