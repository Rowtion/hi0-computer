import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from 'motion/react';
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Home,
  LayoutGrid,
  Maximize2,
  Plus,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type { ManagedDesktopDigestItem, ManagedSessionSummary } from '@hi0/protocol';
import { ActivityTimeline } from '../agent-island/ActivityTimeline';
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
  type PixelStatusVariant,
} from '../agent-island/MotionPrimitives';
import { MacScrollArea } from '../components/MacScrollArea';
import { OverlayDragStrip } from '../components/OverlayDragStrip';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { shouldYieldGlobalShortcut } from '../lib/keyboard-shortcut-guard';
import { useDocumentTheme } from '../lib/use-document-theme';
import type { LiveActivityEntry, LiveActivityHierarchy } from '../types/activity';
import { Button, ChromeButton, InertLayer } from '../ui';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  collapseExecutionFlowSteps,
  resolveLiveTaskPhaseLabel,
} from './task-stage-phase';
import {
  getExternalDesktopId,
  isRunningOrWaitingStatus,
  resolveDesktopStatus,
} from './desktop-status';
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
 * (`"2048"`, `"暗夜幸存者"`, `"HN 调研看板"`) while preserving the full title on hover tooltips
 * and popovers.
 */
function summarizeCompactDesktopLabel(rawTitle: string): string {
  const clean = rawTitle.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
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
  const hasCjk = /[\u4e00-\u9fff]/.test(base);
  const maxLen = hasCjk ? 8 : 14;
  return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base;
}

function resolveIslandPixelVariant(
  streaming: ManagedStreamingTurnState | null,
  status: string | null | undefined,
): PixelStatusVariant {
  if (status === 'waiting_human' || status === 'waiting_question') {
    return resolvePixelVariantForPhase('wait');
  }
  const tools = streaming?.tools ?? [];
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (tool?.status !== 'running') continue;
    const name = tool.toolName.toLowerCase();
    if (
      name.includes('script') ||
      name.includes('execute') ||
      name.includes('shell') ||
      name.includes('bash') ||
      name.includes('test')
    ) {
      return resolvePixelVariantForPhase('run');
    }
    if (
      name.includes('desktop_input') ||
      name.includes('browser_action') ||
      name.includes('ui_act') ||
      name.includes('click') ||
      name.includes('type') ||
      name.includes('edit') ||
      name.includes('write')
    ) {
      return resolvePixelVariantForPhase('gui');
    }
    if (
      name.includes('observe') ||
      name.includes('open_url') ||
      name.includes('search') ||
      name.includes('browse') ||
      name.includes('read') ||
      name.includes('fetch')
    ) {
      return resolvePixelVariantForPhase('browse');
    }
  }
  return resolvePixelVariantForPhase(null);
}

export interface Hi0WorkspaceStripProps {
  visible: boolean;
  receded?: boolean;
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
  /** Real 4-tier live execution entries & hierarchies rendered via original ActivityTimeline. */
  activityEntries?: readonly LiveActivityEntry[];
  liveHierarchies?: readonly LiveActivityHierarchy[];
  wallpaperUrl?: string | null;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
  onCancelTask?: (sessionId: string) => void;
  onAnswerQuestion?: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string,
  ) => void | Promise<unknown>;
  onOpenOutput?: (path: string) => void;
  onExpandActivity?: (traceId?: string) => void;
  onNewTask?: () => void;
  onPopoverOpenChange?: (open: boolean) => void;
  initialFlowPopoverOpen?: boolean;
  initialOverviewOpen?: boolean;
}

/**
 * Original Hi0 Morphing Dynamic Island + Left Detached Round Desktop-Switcher Button (`[⊞ N]`):
 * - Matches the original Cloud (Porcelain White in Light mode) × Abyss (Obsidian in Dark mode)
 *   Dynamic Island proportions (`top: 18px`, `36px` active / `28px` serene idle), spinning-arc
 *   avatar, 5×5 `PixelStatusMatrix`, `MorphingLabel`, `RollingNumber`, and **true in-place spring
 *   morph expansion** into the execution-flow card (no detached dropdown box below the pill).
 * - Pairs a detached round `[⊞]` / `[⊞ N]` button `8px` to the left to launch macOS Mission
 *   Control Spaces Overview (`Ctrl+↑`).
 */
export const Hi0WorkspaceStrip = memo(function Hi0WorkspaceStrip({
  visible,
  receded = false,
  activeDesktopId,
  taskDesktops,
  externalDesktops,
  mainRunningTask = null,
  artifactSessionIds,
  artifactTitlesBySessionId,
  artifactThumbUrlsBySessionId,
  streamingBySession,
  heartbeatsBySession,
  activityEntries,
  liveHierarchies,
  wallpaperUrl,
  onSelectDesktop,
  onCloseTaskDesktop,
  onCancelTask,
  onAnswerQuestion,
  onOpenOutput,
  onExpandActivity,
  onNewTask,
  onPopoverOpenChange,
  initialFlowPopoverOpen = false,
  initialOverviewOpen = false,
}: Hi0WorkspaceStripProps) {
  const { t } = useI18n();
  const translate = t as unknown as (key: string, params?: Record<string, string | number>) => string;
  const hostRef = useRef<HTMLElement | null>(null);
  const reducedMotion = useReducedMotion() ?? false;
  const docTheme = useDocumentTheme();
  const obsidianScope = docTheme === 'dark' ? 'dark-obsidian' : undefined;

  const [flowPopoverOpen, setFlowPopoverOpen] = useState(initialFlowPopoverOpen);
  const [selectedFlowSessionId, setSelectedFlowSessionId] = useState<string | null>(null);
  const [overviewOpen, setOverviewOpen] = useState(initialOverviewOpen);
  const [confirmCloseSessionId, setConfirmCloseSessionId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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

  // Keep a valid focused task for the Execution Flow view even when all tasks have finished
  // so the user can always inspect recent execution flow logs from the Dynamic Island.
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

  const activeExternalDesktop = useMemo(
    () => externalDesktops.find((ext) => getExternalDesktopId(ext) === activeDesktopId) ?? null,
    [activeDesktopId, externalDesktops],
  );

  // Reset manual tab override when switching spaces so the expanded island follows the active space.
  useEffect(() => {
    setSelectedFlowSessionId(null);
  }, [activeDesktopId]);

  const viewingExternalDesktop = Boolean(activeExternalDesktop && !selectedFlowSessionId);

  const scopedHierarchy = useMemo<LiveActivityHierarchy | null>(() => {
    if (!liveHierarchies || liveHierarchies.length === 0) return null;

    if (viewingExternalDesktop && activeExternalDesktop) {
      const targetClient = activeExternalDesktop.client?.trim().toLowerCase();
      if (!targetClient) return null;
      const matches = liveHierarchies.filter(
        (h) => h.client.trim().toLowerCase() === targetClient,
      );
      return matches.find((h) => h.turnStatus === 'running') ?? matches[0] ?? null;
    }

    if (resolvedFlowTask) {
      const matches = liveHierarchies.filter((h) => h.sessionId === resolvedFlowTask.id);
      return matches.find((h) => h.turnStatus === 'running') ?? matches[0] ?? null;
    }

    return liveHierarchies.find((h) => h.turnStatus === 'running') ?? liveHierarchies[0] ?? null;
  }, [activeExternalDesktop, liveHierarchies, resolvedFlowTask, viewingExternalDesktop]);

  const scopedActivityEntries = useMemo<readonly LiveActivityEntry[]>(() => {
    if (!activityEntries || activityEntries.length === 0) return [];
    const targetTraceId = scopedHierarchy?.traceId ?? null;
    const targetSessionId = viewingExternalDesktop
      ? null
      : (resolvedFlowTask?.id ?? scopedHierarchy?.sessionId ?? null);
    if (!targetTraceId && !targetSessionId) return [];
    return activityEntries.filter((entry) => {
      if (targetTraceId && entry.traceId === targetTraceId) return true;
      if (targetSessionId && entry.sessionId === targetSessionId) return true;
      return false;
    });
  }, [
    activityEntries,
    resolvedFlowTask?.id,
    scopedHierarchy?.sessionId,
    scopedHierarchy?.traceId,
    viewingExternalDesktop,
  ]);

  const isScopedHierarchyRunning = scopedHierarchy?.turnStatus === 'running';

  // Auto-close expanded island when hidden
  useEffect(() => {
    if (!visible && flowPopoverOpen) {
      setFlowPopoverOpen(false);
    }
  }, [flowPopoverOpen, visible]);

  // Live 1s elapsed clock ONLY while expanded or overview is open and tasks or scoped hierarchy are running
  useEffect(() => {
    if ((!flowPopoverOpen && !overviewOpen) || (activeTasks.length === 0 && !isScopedHierarchyRunning)) {
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeTasks.length, flowPopoverOpen, isScopedHierarchyRunning, overviewOpen]);

  // Collapse expanded island / confirm prompt on outside click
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

  // Dismiss open disclosures and Mission Control overview when receding behind a modal
  useEffect(() => {
    if (!receded) return;
    setFlowPopoverOpen(false);
    setConfirmCloseSessionId(null);
    setOverviewOpen(false);
  }, [receded]);

  // Ctrl+ArrowUp toggles macOS Mission Control Spaces Overview
  useEffect(() => {
    if (!visible || receded) return;
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key === 'ArrowUp') {
        if (shouldYieldGlobalShortcut(ev)) return;
        ev.preventDefault();
        setFlowPopoverOpen(false);
        setConfirmCloseSessionId(null);
        setOverviewOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [receded, visible]);

  useEscapeLayer(
    !receded && (overviewOpen || flowPopoverOpen || Boolean(confirmCloseSessionId)),
    ESCAPE_LAYER_PRIORITY.LAUNCHER,
    () => {
      if (confirmCloseSessionId) {
        setConfirmCloseSessionId(null);
        return true;
      }
      if (flowPopoverOpen) {
        setFlowPopoverOpen(false);
        return true;
      }
      if (overviewOpen) {
        setOverviewOpen(false);
        return true;
      }
      return false;
    },
  );

  const getTaskDisplayTitle = useCallback(
    (sess: ManagedSessionSummary): string =>
      artifactTitlesBySessionId?.get(sess.id)?.trim() ||
      sess.title?.trim() ||
      t('managed.reopenSessionFallback'),
    [artifactTitlesBySessionId, t],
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
  const effectiveFlowPopoverOpen = !receded && flowPopoverOpen && !effectiveConfirmTargetTask;
  const effectiveOverviewOpen = !receded && overviewOpen;

  const anyTopPopoverOpen = Boolean(
    visible &&
      !receded &&
      (effectiveFlowPopoverOpen || effectiveConfirmTargetTask || effectiveOverviewOpen),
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

  if (!visible) return null;

  const homeActive = activeDesktopId === 'home';
  const flowStatus = resolvedFlowTask
    ? resolveDesktopStatus(
        resolvedFlowTask.status,
        artifactSessionIds.has(resolvedFlowTask.id),
        translate,
      )
    : null;
  const isFlowActive = Boolean(resolvedFlowTask && flowStatus?.isActive);
  const isWaitingHuman =
    resolvedFlowTask?.status === 'waiting_human' ||
    resolvedFlowTask?.status === 'waiting_question';
  const resolvedFlowDotStatus = flowStatus
    ? flowStatus.dotStatus
    : activeExternalDesktop?.status === 'running' ||
        externalDesktops.some((e) => e.status === 'running')
      ? 'running'
      : 'idle';
  const flowStreaming = resolvedFlowTask ? (streamingBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowHeartbeat = resolvedFlowTask ? (heartbeatsBySession?.[resolvedFlowTask.id] ?? null) : null;
  const flowPhaseLabel =
    resolvedFlowTask && isFlowActive
      ? resolveLiveTaskPhaseLabel(flowStreaming, flowHeartbeat, translate)
      : '';
  const runningHierarchy = liveHierarchies?.find((h) => h.turnStatus === 'running') ?? null;
  const runningHierarchyPhase = runningHierarchy
    ? (runningHierarchy.phases.find((p) => p.id === runningHierarchy.activePhaseId) ??
        runningHierarchy.phases[runningHierarchy.phases.length - 1] ??
        null)
    : null;
  const runningHierarchyLabel =
    runningHierarchyPhase?.title ||
    runningHierarchy?.turnTitle ||
    runningHierarchy?.traceTitle ||
    null;
  const isAnyWorking = Boolean(
    isFlowActive || activeExternalDesktop?.status === 'running' || runningHierarchy,
  );
  const isEmptyIdleHome =
    !isAnyWorking && taskDesktops.length === 0 && externalDesktops.length === 0;
  const flowPillLabel = activeExternalDesktop
    ? activeExternalDesktop.status === 'running'
      ? runningHierarchyLabel || translate('workspaceStrip.runningLabel')
      : translate('workspaceStrip.flowIdleLabel')
    : isFlowActive
      ? flowPhaseLabel
      : runningHierarchyLabel
        ? runningHierarchyLabel
        : isEmptyIdleHome
          ? t('drawer.state.hi0Ready')
          : flowStatus
            ? flowStatus.shortLabel
            : t('drawer.state.hi0Ready');
  const flowStartedAt = flowStreaming?.startedAt || resolvedFlowTask?.updatedAt || nowMs;
  const flowElapsedMs =
    scopedHierarchy && isScopedHierarchyRunning
      ? Math.max(scopedHierarchy.turnElapsedMs, nowMs - scopedHierarchy.turnStartedAt)
      : Math.max(flowHeartbeat?.elapsedMs ?? 0, nowMs - flowStartedAt);
  const flowSteps = isFlowActive
    ? collapseExecutionFlowSteps(flowStreaming?.tools ?? [], translate, 6)
    : [];
  const flowTerminalPreview =
    resolvedFlowTask && (flowStatus?.key === 'error' || flowStatus?.key === 'cancelled')
      ? (resolvedFlowTask.lastMessagePreview?.trim() ?? '')
      : '';
  const hasRealTimeline = Boolean(scopedHierarchy);
  const isErrorOrCancelled = flowStatus?.key === 'error' || flowStatus?.key === 'cancelled';
  const showExpandedClock = !isErrorOrCancelled && (isFlowActive || isScopedHierarchyRunning);
  const totalSpacesCount = 1 + taskDesktops.length + externalDesktops.length;

  // Compact desktop tag inside the Dynamic Island (e.g. "2048" or "Claude Code")
  const islandSpaceTag = activeExternalDesktop
    ? activeExternalDesktop.displayName ||
      activeExternalDesktop.title ||
      activeExternalDesktop.client ||
      'Agent'
    : resolvedFlowTask && resolvedFlowTask.sessionKind !== 'main'
      ? summarizeCompactDesktopLabel(getTaskDisplayTitle(resolvedFlowTask))
      : null;

  const activeExternalBrandId = activeExternalDesktop
    ? mapExternalClientToProviderIcon(activeExternalDesktop.client ?? activeExternalDesktop.title)
    : null;

  // Original Dynamic Island visual state (working / alert / error / serene ready)
  const islandVisualState: 'working' | 'alert' | 'error' | 'ready' = isWaitingHuman
    ? 'alert'
    : resolvedFlowDotStatus === 'error'
      ? 'error'
      : isAnyWorking
        ? 'working'
        : 'ready';

  const isSereneIdle =
    !effectiveFlowPopoverOpen &&
    islandVisualState === 'ready';

  const islandPixelVariant = runningHierarchyPhase
    ? resolvePixelVariantForPhase(runningHierarchyPhase.kind)
    : resolveIslandPixelVariant(
        flowStreaming,
        resolvedFlowTask?.status ?? (isAnyWorking ? 'running' : null),
      );
  const showPixelMatrix = isAnyWorking;
  const showInlineStop = Boolean(
    isFlowActive && !isWaitingHuman && !activeExternalDesktop && resolvedFlowTask && onCancelTask,
  );

  // Subtle background-space indicator on the left [⊞ N] round button when another desktop is waiting/running
  const otherSpaceAttention: 'waiting' | 'running' | null = useMemo(() => {
    const hasWaitingElsewhere = taskDesktops.some(
      (s) =>
        s.id !== activeDesktopId &&
        (s.status === 'waiting_human' || s.status === 'waiting_question'),
    );
    if (hasWaitingElsewhere) return 'waiting';
    const hasRunningElsewhere =
      taskDesktops.some((s) => s.id !== activeDesktopId && s.status === 'running') ||
      externalDesktops.some(
        (e) => getExternalDesktopId(e) !== activeDesktopId && e.status === 'running',
      );
    return hasRunningElsewhere ? 'running' : null;
  }, [activeDesktopId, externalDesktops, taskDesktops]);

  const diSpring = reducedMotion
    ? { duration: 0.12 }
    : { type: 'spring' as const, stiffness: 400, damping: 30, mass: 0.8 };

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
            className="hi0-workspace-strip-row"
            role="toolbar"
            aria-label={t('workspaceStrip.aria' as never)}
          >
            {/* Left Detached Round Desktop Switcher Button (`[⊞]` / `[⊞ N]`) */}
            <ChromeButton
              className="hi0-workspace-strip__spaces-orb"
              data-hi0-scope={obsidianScope}
              data-mission-control-trigger="true"
              data-open={overviewOpen ? 'true' : undefined}
              data-serene={isSereneIdle ? 'true' : undefined}
              data-multi={totalSpacesCount > 1 ? 'true' : undefined}
              data-attention={otherSpaceAttention ?? undefined}
              aria-label={t('workspaceStrip.switchSpacesAria' as never)}
              aria-expanded={overviewOpen}
              title={t('workspaceStrip.switchSpacesAria' as never)}
              onClick={() => {
                setFlowPopoverOpen(false);
                setConfirmCloseSessionId(null);
                setOverviewOpen((prev) => !prev);
              }}
            >
              <LayoutGrid size={isSereneIdle ? 13 : 14} strokeWidth={2} aria-hidden="true" />
              {totalSpacesCount > 1 ? (
                <span className="hi0-workspace-strip__switcher-count tabular-nums">
                  <RollingNumber value={String(totalSpacesCount)} />
                </span>
              ) : null}
              {otherSpaceAttention ? (
                <span
                  className="hi0-workspace-strip__orb-attention"
                  data-attention={otherSpaceAttention}
                  aria-hidden="true"
                />
              ) : null}
            </ChromeButton>

            {/* Main Original Morphing Dynamic Island Shell (Cloud in Light mode, Obsidian in Dark mode) */}
            <m.div
              layout={!reducedMotion}
              transition={{ layout: diSpring }}
              className="hi0-workspace-strip"
              data-hi0-scope={obsidianScope}
              data-state={islandVisualState}
              data-serene={isSereneIdle ? 'true' : undefined}
              data-open={effectiveFlowPopoverOpen ? 'true' : undefined}
            >
              <AnimatePresence mode="popLayout" initial={false}>
                {!effectiveFlowPopoverOpen ? (
                  <m.div
                    key="island-collapsed"
                    layout={reducedMotion ? false : 'position'}
                    className="hi0-di-island__pill-row"
                    data-serene={isSereneIdle ? 'true' : undefined}
                    initial={{ opacity: 0 }}
                    animate={{
                      opacity: 1,
                      transition: {
                        delay: reducedMotion ? 0 : 0.03,
                        duration: 0.16,
                        ease: [0.16, 1, 0.3, 1],
                      },
                    }}
                    exit={{
                      opacity: 0,
                      transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] },
                    }}
                  >
                    <ChromeButton
                      className="hi0-workspace-strip__flow-pill"
                      data-execution-flow-trigger="true"
                      data-running={isFlowActive ? 'true' : undefined}
                      data-status={resolvedFlowDotStatus}
                      aria-label={t('workspaceStrip.executionFlowAria' as never)}
                      aria-expanded={false}
                      title={
                        activeExternalDesktop
                          ? `${islandSpaceTag ?? 'Agent'} · ${flowPillLabel}`
                          : resolvedFlowTask && flowStatus
                            ? isFlowActive
                              ? `${getTaskDisplayTitle(resolvedFlowTask)} · ${flowPhaseLabel}`
                              : `${getTaskDisplayTitle(resolvedFlowTask)} · ${flowStatus.shortLabel}`
                            : flowPillLabel
                      }
                      onClick={() => {
                        setConfirmCloseSessionId(null);
                        setOverviewOpen(false);
                        setFlowPopoverOpen(true);
                      }}
                    >
                      <span className="hi0-di-island__left">
                        {activeExternalDesktop ? (
                          <span
                            className="hi0-di-island__avatar"
                            data-working={activeExternalDesktop.status === 'running' ? 'true' : undefined}
                            aria-hidden="true"
                          >
                            {activeExternalBrandId ? (
                              <Suspense fallback={<Bot size={13} strokeWidth={1.9} aria-hidden="true" />}>
                                <ProviderBrandIcon providerId={activeExternalBrandId} size={13} />
                              </Suspense>
                            ) : (activeExternalDesktop.client ?? '').toLowerCase().includes('terminal') ? (
                              <Terminal size={13} strokeWidth={1.9} aria-hidden="true" />
                            ) : (
                              <Bot size={13} strokeWidth={1.9} aria-hidden="true" />
                            )}
                          </span>
                        ) : isAnyWorking && !isWaitingHuman ? (
                          <span
                            className="hi0-di-island__avatar"
                            data-working="true"
                            aria-hidden="true"
                          >
                            <span className="hi0-di-island__core-dot" />
                          </span>
                        ) : (
                          <span
                            className="hi0-workspace-strip__dot"
                            data-status={resolvedFlowDotStatus}
                            aria-hidden="true"
                          />
                        )}

                        {islandSpaceTag ? (
                          <>
                            <span className="hi0-di-island__space-tag">{islandSpaceTag}</span>
                            <span className="hi0-di-island__sep" aria-hidden="true">
                              ·
                            </span>
                          </>
                        ) : null}

                        <MorphingLabel
                          text={flowPillLabel}
                          className="hi0-workspace-strip__flow-text"
                          title={flowPillLabel}
                        />
                      </span>

                      <span className="hi0-di-island__right">
                        {showPixelMatrix ? (
                          <PixelStatusMatrix
                            variant={islandPixelVariant}
                            color={isWaitingHuman ? 'var(--hi0-warning)' : 'var(--hi0-accent-text)'}
                            size={14}
                            active={!reducedMotion}
                          />
                        ) : null}

                        {activeTasks.length > 1 ? (
                          <span className="hi0-workspace-strip__count tabular-nums">
                            <RollingNumber value={String(activeTasks.length)} />
                          </span>
                        ) : null}

                        {!showInlineStop ? (
                          <ChevronDown
                            size={12}
                            strokeWidth={2.1}
                            className="hi0-di-island__chevron"
                            aria-hidden="true"
                          />
                        ) : null}
                      </span>
                    </ChromeButton>

                    {showInlineStop && resolvedFlowTask && onCancelTask ? (
                      <ChromeButton
                        className="hi0-di-island__stop-cta"
                        data-action="stop-agent"
                        aria-label={t('managed.stopAction')}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onCancelTask(resolvedFlowTask.id);
                          setFlowPopoverOpen(false);
                        }}
                      >
                        <Square size={9} fill="currentColor" aria-hidden="true" />
                        <span>{t('managed.stopAction')}</span>
                      </ChromeButton>
                    ) : null}
                  </m.div>
                ) : (
                  <m.section
                    key="island-expanded"
                    layout={reducedMotion ? false : 'position'}
                    className="hi0-execution-popover"
                    data-execution-flow-popover="true"
                    data-status={resolvedFlowDotStatus}
                    aria-label={t('workspaceStrip.executionFlowAria' as never)}
                    initial={{ opacity: 0, scale: reducedMotion ? 1 : 0.97 }}
                    animate={{
                      opacity: 1,
                      scale: 1,
                      transition: {
                        delay: reducedMotion ? 0 : 0.04,
                        duration: 0.2,
                        ease: [0.16, 1, 0.3, 1],
                      },
                    }}
                    exit={{
                      opacity: 0,
                      scale: reducedMotion ? 1 : 0.98,
                      transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
                    }}
                  >
                    {/* Original Dynamic Island Expanded Top Bar */}
                    <div className="hi0-di-island__expanded-bar">
                      {flowPool.length > 1 && resolvedFlowTask ? (
                        <LayoutGroup id="hi0-di-space-tabs">
                          <div className="hi0-execution-popover__switcher">
                            {flowPool.map((task) => {
                              const selected = task.id === resolvedFlowTask.id;
                              const taskStatus = resolveDesktopStatus(
                                task.status,
                                artifactSessionIds.has(task.id),
                                translate,
                              );
                              return (
                                <ChromeButton
                                  key={task.id}
                                  className="hi0-execution-popover__chip"
                                  data-active={selected ? 'true' : undefined}
                                  onClick={() => setSelectedFlowSessionId(task.id)}
                                >
                                  {selected ? (
                                    <m.span
                                      layoutId="hi0-di-tab-thumb"
                                      className="hi0-execution-popover__chip-thumb"
                                      transition={
                                        reducedMotion
                                          ? { duration: 0 }
                                          : { type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }
                                      }
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  <span className="hi0-execution-popover__chip-inner">
                                    <span
                                      className="hi0-workspace-strip__dot"
                                      data-status={taskStatus.dotStatus}
                                      aria-hidden="true"
                                    />
                                    <span>{summarizeCompactDesktopLabel(getTaskDisplayTitle(task))}</span>
                                  </span>
                                </ChromeButton>
                              );
                            })}
                          </div>
                        </LayoutGroup>
                      ) : (
                        <div className="hi0-execution-popover__title-wrap">
                          <span
                            className="hi0-workspace-strip__dot"
                            data-status={resolvedFlowDotStatus}
                            aria-hidden="true"
                          />
                          <h3 className="hi0-execution-popover__title">
                            {viewingExternalDesktop && activeExternalDesktop
                              ? activeExternalDesktop.displayName ||
                                activeExternalDesktop.title ||
                                activeExternalDesktop.client ||
                                'Agent'
                              : resolvedFlowTask
                                ? getTaskDisplayTitle(resolvedFlowTask)
                                : translate('workspaceStrip.flowIdleLabel')}
                          </h3>
                        </div>
                      )}

                      <div className="hi0-di-island__expanded-tools">
                        {showExpandedClock ? (
                          <span className="hi0-execution-popover__clock tabular-nums">
                            <RollingNumber value={formatElapsedClock(flowElapsedMs)} />
                          </span>
                        ) : flowStatus ? (
                          <span
                            className="hi0-execution-popover__status"
                            data-status={flowStatus.dotStatus}
                          >
                            {flowStatus.shortLabel}
                          </span>
                        ) : null}

                        {onExpandActivity ? (
                          <ChromeButton
                            className="hi0-di-island__close-btn"
                            aria-label={t('catalog.app.activity' as never)}
                            title={t('catalog.app.activity' as never)}
                            onClick={() => {
                              setFlowPopoverOpen(false);
                              onExpandActivity(scopedHierarchy?.traceId);
                            }}
                          >
                            <Maximize2 size={12} strokeWidth={2.1} aria-hidden="true" />
                          </ChromeButton>
                        ) : null}

                        <ChromeButton
                          className="hi0-di-island__close-btn"
                          aria-label={t('common.close')}
                          onClick={() => setFlowPopoverOpen(false)}
                        >
                          <X size={13} strokeWidth={2.2} aria-hidden="true" />
                        </ChromeButton>
                      </div>
                    </div>

                    {flowPool.length > 1 && resolvedFlowTask ? (
                      <div className="hi0-execution-popover__head">
                        <h3 className="hi0-execution-popover__title">
                          {getTaskDisplayTitle(resolvedFlowTask)}
                        </h3>
                      </div>
                    ) : null}

                    {isErrorOrCancelled && flowStatus ? (
                      <div className="hi0-execution-popover__summary" data-terminal-summary="true">
                        <p className="hi0-execution-popover__summary-text">
                          {flowStatus.terminalSummary}
                        </p>
                        {flowTerminalPreview ? (
                          <p className="hi0-execution-popover__summary-preview">
                            {flowTerminalPreview}
                          </p>
                        ) : null}
                      </div>
                    ) : hasRealTimeline && scopedHierarchy ? (
                      <MacScrollArea
                        className="hi0-di-island__timeline-scroll"
                        onWheel={(ev) => ev.stopPropagation()}
                      >
                        <ActivityTimeline
                          key={scopedHierarchy.traceId}
                          variant="compact"
                          embedded={true}
                          hierarchy={scopedHierarchy}
                          hierarchies={[scopedHierarchy]}
                          entries={scopedActivityEntries}
                          onOpenOutput={(path) => {
                            setFlowPopoverOpen(false);
                            onOpenOutput?.(path);
                          }}
                        />
                      </MacScrollArea>
                    ) : isFlowActive ? (
                      <>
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
                      </>
                    ) : (
                      <p className="hi0-execution-popover__empty">
                        {translate('workspaceStrip.flowEmptySteps')}
                      </p>
                    )}

                    {resolvedFlowTask?.pendingQuestion ? (
                      <div className="hi0-execution-popover__question">
                        <ManagedQuestionCard
                          key={resolvedFlowTask.pendingQuestion.requestId}
                          inline
                          request={resolvedFlowTask.pendingQuestion}
                          onAnswer={(requestId, answers) =>
                            onAnswerQuestion?.(requestId, answers, 'answered', resolvedFlowTask.id)
                          }
                          onDecline={(requestId) =>
                            onAnswerQuestion?.(requestId, {}, 'declined', resolvedFlowTask.id)
                          }
                        />
                      </div>
                    ) : null}

                    {resolvedFlowTask ? (
                      isFlowActive ? (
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
                      ) : (
                        <div className="hi0-execution-popover__footer hi0-execution-popover__footer--terminal">
                          {resolvedFlowTask.sessionKind !== 'main' ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setFlowPopoverOpen(false);
                                onCloseTaskDesktop(resolvedFlowTask.id);
                              }}
                            >
                              <span>{t('workspaceStrip.closeSpace' as never)}</span>
                            </Button>
                          ) : (
                            <span />
                          )}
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
                          ) : null}
                        </div>
                      )
                    ) : null}
                  </m.section>
                )}
              </AnimatePresence>
            </m.div>
          </div>

          {/* Running-task close guard confirmation bar */}
          {effectiveConfirmTargetTask ? (
            <div
              className="hi0-workspace-confirm-popover"
              data-hi0-scope={obsidianScope}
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
          <OverlayDragStrip zIndex={4576} />

          <div
            className="hi0-mission-band"
            role="region"
            aria-label={t('workspaceStrip.overviewAria' as never)}
            onClick={(ev) => ev.stopPropagation()}
          >
            <ChromeButton
              className="hi0-mission-band__close"
              aria-label={t('common.close' as never)}
              title={t('common.close' as never)}
              onClick={() => setOverviewOpen(false)}
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </ChromeButton>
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
                const cardStatus = resolveDesktopStatus(
                  sess.status,
                  artifactSessionIds.has(sess.id),
                  translate,
                );
                const isRunning = cardStatus.isActive;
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
                      data-status={cardStatus.dotStatus}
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
                              data-status={cardStatus.dotStatus}
                              aria-hidden="true"
                            />
                            <span className="hi0-mission-card__phase">{phase}</span>
                          </div>
                        ) : null}
                      </div>
                      <span className="hi0-mission-card__label">
                        <span
                          className="hi0-workspace-strip__dot"
                          data-status={cardStatus.dotStatus}
                          aria-hidden="true"
                        />
                        <span>{title}</span>
                      </span>
                      <span
                        className="hi0-mission-card__status"
                        data-status={cardStatus.dotStatus}
                      >
                        {cardStatus.shortLabel}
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
              {externalDesktops.map((ext) => {
                const extId = getExternalDesktopId(ext);
                const isActive = activeDesktopId === extId;
                const brandId = mapExternalClientToProviderIcon(ext.client ?? ext.title);
                const name = ext.displayName || ext.title || ext.client || 'Agent';

                return (
                  <div key={extId} className="hi0-mission-card-wrap">
                    <ChromeButton
                      className="hi0-mission-card"
                      data-active={isActive ? 'true' : undefined}
                      data-desktop-id={extId}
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
