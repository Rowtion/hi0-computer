import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useReducedMotion,
} from 'motion/react';
import type { ControlState } from '@hi0/protocol';
import {
  ChevronDown,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Hand,
  Lock,
  LockOpen,
  Maximize2,
  Play,
  ScrollText,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { openInFinder } from '../chat/space-types';
import { MacScrollArea } from '../components/MacScrollArea';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { formatTracePhaseTitle } from '../lib/trace-i18n';
import {
  BUILTIN_AGENT_META,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from '../onboarding/ai-agents';
import type {
  BlockedAgentNotice,
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../types/activity';
import { Tooltip } from '../ui';
import { ActivityHierarchyPanel } from './ActivityHierarchyPanel';
import {
  DynamicIslandConnectView,
  type IslandCustomAgentUser,
} from './DynamicIslandConnectView';
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
} from './MotionPrimitives';
import './dynamic-island-morph.css';

export interface AgentActivityDrawerProps {
  demoMode?: boolean;
  handoffActive?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requestedTab?: { tab: 'stream' | 'outputs'; seq: number } | null;
  controlState: ControlState;
  controlLocked?: boolean;
  agentStageActive?: boolean;
  entries: LiveActivityEntry[];
  liveHierarchies?: LiveActivityHierarchy[];
  recentOutputs: LiveWorkspaceOutput[];
  unseenOutputsCount?: number;
  recentClientCount: number;
  mcpClientsLoaded?: boolean;
  connectedAgentCount?: number;
  hostMcpClients?: HostMcpClientStatus[];
  customAgentUsers?: IslandCustomAgentUser[];
  onAgentChanged?: () => void;
  blockedNotice: BlockedAgentNotice | null;
  blockedEgressDomain?: string | null;
  onQuickAllowDomain?: (domain: string) => Promise<void> | void;
  onDismissBlocked: () => void;
  onHandback: () => void;
  onLockHuman: () => void;
  onUnlockHuman?: () => void;
  onPauseAgent?: () => void;
  onResumeAgent?: () => void;
  onOpenOutput: (path: string) => void;
  onRenamedSession?: (traceId: string, nextTitle: string) => void;
  onViewOutputs?: () => void;
  onExpandWindow?: (initialView?: 'stream' | 'gallery') => void;
  /** Quiet system notifications unified cleanly beneath the Dynamic Island */
  toasts?: ReadonlyArray<{
    id: string;
    title: string;
    body?: string;
    tone: 'info' | 'success' | 'warning';
  }>;
  onDismissToast?: (id: string) => void;
}

const DRAWER_FILE_PREVIEW_LIMIT = 12;

type ArtifactCategory = 'all' | 'images' | 'docs' | 'data' | 'code' | 'media' | 'logs' | 'other';

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export async function allowBlockedEgressDomainViaApi(
  domain: string,
  locale: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const prefRes = await fetchImpl('/api/system/preferences');
  if (!prefRes.ok) return false;
  const prefJson = (await prefRes.json().catch(() => null)) as {
    ok?: boolean;
    preferences?: { network?: { allowedDomains?: unknown } };
  } | null;
  if (!prefJson || prefJson.ok === false) return false;
  const existing = prefJson.preferences?.network?.allowedDomains;
  if (!Array.isArray(existing)) return false;
  const cleanExisting = existing.filter((d): d is string => typeof d === 'string');
  const nextDomains = Array.from(new Set([...cleanExisting, domain]));
  const putRes = await fetchImpl('/api/system/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      language: locale,
      network: { mode: 'allowlist', allowedDomains: nextDomains },
    }),
  });
  if (!putRes.ok) return false;
  const putJson = (await putRes.json().catch(() => null)) as { ok?: boolean } | null;
  if (putJson && putJson.ok === false) return false;
  await fetchImpl('/api/system/egress/violations', { method: 'DELETE' }).catch(() => null);
  return true;
}

function classifyArtifact(name: string): Exclude<ArtifactCategory, 'all'> {
  const lower = name.toLowerCase();
  if (/\.(png|jpg|jpeg|webp|gif|svg|bmp|ico|tif|tiff|avif)$/i.test(lower)) return 'images';
  if (/\.(md|markdown|html|htm|pdf|docx|doc|txt|rtf|pptx|odt)$/i.test(lower)) return 'docs';
  if (/\.(csv|tsv|json|jsonl|xlsx|xls|parquet|rds|h5ad|xml|sqlite|db|feather)$/i.test(lower)) return 'data';
  if (/\.(py|r|sh|bash|zsh|js|mjs|cjs|ts|tsx|jsx|css|scss|sql|yaml|yml|toml|ipynb|go|rs|java|c|cpp|h|hpp)$/i.test(lower)) {
    return 'code';
  }
  if (/\.(mp4|webm|mov|mkv|avi|mp3|wav|flac|m4a|ogg)$/i.test(lower)) return 'media';
  if (/\.(log|out|err)$/i.test(lower)) return 'logs';
  return 'other';
}

function outputIcon(name: string, kind?: 'file' | 'studio') {
  if (kind === 'studio' || name.endsWith('.studio')) {
    return <SlidersHorizontal size={13} aria-hidden="true" />;
  }
  const cat = classifyArtifact(name);
  if (cat === 'images') return <FileImage size={13} aria-hidden="true" />;
  if (cat === 'code') return <FileCode2 size={13} aria-hidden="true" />;
  if (cat === 'data') return <FileSpreadsheet size={13} aria-hidden="true" />;
  if (cat === 'media') return <Film size={13} aria-hidden="true" />;
  if (cat === 'logs') return <ScrollText size={13} aria-hidden="true" />;
  if (cat === 'other') return <FileArchive size={13} aria-hidden="true" />;
  return <FileText size={13} aria-hidden="true" />;
}

function resolveUserMeta(entry: Pick<LiveActivityEntry, 'userId' | 'userDisplayName' | 'userColor' | 'client'>): {
  id: string;
  label: string;
  color: string;
} {
  const id = entry.userId || entry.client || 'admin';
  const label = entry.userDisplayName || entry.client || 'Hi0 Admin';
  const color = entry.userColor || '#64748b';
  return { id, label, color };
}

function AgentPillIcon({
  userId,
  color,
  size = 13,
}: {
  userId?: string;
  color?: string;
  size?: number;
}) {
  const key = (userId || '').trim().toLowerCase();
  const meta = key in BUILTIN_AGENT_META ? BUILTIN_AGENT_META[key as BuiltinClientId] : null;
  if (meta) {
    return (
      <img
        src={meta.iconUrl}
        alt=""
        width={size}
        height={size}
        className="hi0-island__agent-icon"
        data-invert={meta.invertIcon ? 'true' : 'false'}
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className="hi0-user-pill__dot"
      style={{ backgroundColor: color || '#64748b' }}
      aria-hidden="true"
    />
  );
}

export function AgentActivityDrawer({
  demoMode = false,
  handoffActive = false,
  open,
  onOpenChange,
  requestedTab,
  controlState,
  controlLocked = false,
  agentStageActive = false,
  entries,
  recentOutputs,
  unseenOutputsCount = 0,
  recentClientCount,
  mcpClientsLoaded = false,
  connectedAgentCount = 0,
  hostMcpClients = [],
  customAgentUsers = [],
  onAgentChanged,
  blockedNotice,
  blockedEgressDomain,
  onQuickAllowDomain,
  onDismissBlocked,
  onHandback,
  onLockHuman,
  onUnlockHuman,
  onPauseAgent,
  onResumeAgent,
  onOpenOutput,
  onViewOutputs,
  onExpandWindow,
  liveHierarchies = [],
  onRenamedSession,
  toasts = [],
  onDismissToast,
}: AgentActivityDrawerProps) {
  const { t, tp, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<'stream' | 'outputs'>('stream');
  const [expandedView, setExpandedView] = useState<'activity' | 'connect'>('activity');
  const [outputsMounted, setOutputsMounted] = useState(false);
  const [userFilter, setUserFilter] = useState<string>('all');
  const prevOpenRef = useRef(open);

  useEffect(() => {
    if (requestedTab) {
      startTransition(() => {
        setActiveTab(requestedTab.tab);
      });
      if (requestedTab.tab === 'outputs') {
        setOutputsMounted(true);
      }
    }
  }, [requestedTab]);

  useEffect(() => {
    if (open && activeTab === 'outputs') {
      setOutputsMounted(true);
      onViewOutputs?.();
    }
  }, [open, activeTab, recentOutputs, onViewOutputs]);
  const islandRef = useRef<HTMLDivElement>(null);

  const runningEntry = useMemo(
    () => entries.find((e) => e.status === 'running') ?? null,
    [entries],
  );

  const isBlocked = Boolean(blockedNotice && controlState === 'HUMAN_TAKEOVER');
  const [polledBlockedDomain, setPolledBlockedDomain] = useState<string | null>(null);
  const [dismissedBlockedDomain, setDismissedBlockedDomain] = useState<string | null>(null);
  const [allowingDomain, setAllowingDomain] = useState(false);

  useEffect(() => {
    if (demoMode || blockedEgressDomain !== undefined) return;
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    let cancelled = false;
    const pollViolations = async () => {
      try {
        const res = await fetch('/api/system/egress/violations?limit=5');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          violations?: Array<{ host?: string; reason?: string }>;
        };
        if (cancelled || !data.ok || !Array.isArray(data.violations)) return;
        const candidate = data.violations.find(
          (v) => v.reason === 'domain_not_allowlisted' && typeof v.host === 'string' && v.host.trim(),
        );
        setPolledBlockedDomain(candidate?.host?.trim() ?? null);
      } catch {
        // Ignore transient offline/boot fetch errors
      }
    };
    void pollViolations();
    const timer = window.setInterval(() => {
      void pollViolations();
    }, 6_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [blockedEgressDomain, demoMode, entries.length]);

  const activeBlockedDomain =
    blockedEgressDomain ??
    (polledBlockedDomain && polledBlockedDomain !== dismissedBlockedDomain
      ? polledBlockedDomain
      : null);

  const handleAllowBlockedDomain = async (domain: string) => {
    if (allowingDomain) return;
    setAllowingDomain(true);
    try {
      let ok = false;
      if (onQuickAllowDomain) {
        await Promise.resolve(onQuickAllowDomain(domain));
        ok = true;
      } else if (!demoMode && typeof fetch === 'function') {
        ok = await allowBlockedEgressDomainViaApi(domain, locale);
      }
      if (ok) {
        setDismissedBlockedDomain(domain);
        setPolledBlockedDomain(null);
      }
    } catch {
      // Keep blocked domain pill visible if allow fails
    } finally {
      setAllowingDomain(false);
    }
  };
  const [recentlyRunning, setRecentlyRunning] = useState(false);
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const isRunning = Boolean(runningEntry);
    if (isRunning) {
      prevRunningRef.current = true;
      setRecentlyRunning(false);
      return;
    }
    if (!prevRunningRef.current) {
      return;
    }
    prevRunningRef.current = false;
    setRecentlyRunning(true);
    const timer = window.setTimeout(() => {
      setRecentlyRunning(false);
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [runningEntry]);

  const isVisuallyWorking = Boolean(runningEntry) || recentlyRunning;
  const isPaused = controlState === 'PAUSED';
  const isAwaitingHuman = controlState === 'AWAITING_HUMAN';
  const isHumanLocked = controlState === 'HUMAN_TAKEOVER' && controlLocked;
  const isLockedMode = isHumanLocked || isAwaitingHuman;
  const isAgentShieldActive = controlState === 'AGENT_CONTROL';

  const hasHistoryOrOutputs = entries.length > 0 || recentOutputs.length > 0;
  const isUnconnectedSystem = !demoMode && mcpClientsLoaded && connectedAgentCount === 0;
  const isEmptyUnconnected = isUnconnectedSystem && !hasHistoryOrOutputs;

  // Latch expanded view when opening the Dynamic Island so connecting the first agent
  // inside the Connect card does not abruptly yank the panel away mid-click.
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setExpandedView(isEmptyUnconnected ? 'connect' : 'activity');
    } else if (!open) {
      setExpandedView('activity');
    }
    prevOpenRef.current = open;
  }, [open, isEmptyUnconnected]);

  const islandState: 'blocked' | 'paused' | 'locked' | 'working' | 'unconnected' | 'ready' =
    activeBlockedDomain || isBlocked
      ? 'blocked'
      : isPaused
        ? 'paused'
        : isLockedMode
          ? 'locked'
          : isVisuallyWorking
            ? 'working'
            : isUnconnectedSystem
              ? 'unconnected'
              : 'ready';

  // Collapse expanded Dynamic Island on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target instanceof Node ? ev.target : null;
      if (islandRef.current && target && islandRef.current.contains(target)) return;
      onOpenChange(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onOpenChange(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const knownUsers = useMemo(() => {
    const map = new Map<string, { id: string; label: string; color: string }>();
    for (const h of liveHierarchies) {
      const u = resolveUserMeta(h);
      if (!map.has(u.id)) map.set(u.id, u);
    }
    for (const ent of entries) {
      const u = resolveUserMeta(ent);
      if (!map.has(u.id)) map.set(u.id, u);
    }
    for (const file of recentOutputs) {
      if (file.ownerUserId && !map.has(file.ownerUserId)) {
        map.set(file.ownerUserId, {
          id: file.ownerUserId,
          label: file.ownerDisplayName || file.ownerUserId,
          color: file.ownerColor || '#64748b',
        });
      }
    }
    return Array.from(map.values());
  }, [entries, liveHierarchies, recentOutputs]);

  useEffect(() => {
    if (userFilter !== 'all' && !knownUsers.some((u) => u.id === userFilter)) {
      setUserFilter('all');
    }
  }, [knownUsers, userFilter]);

  const visibleEntries = useMemo(() => {
    if (userFilter === 'all') return entries;
    return entries.filter((e) => (e.userId || e.client || 'admin') === userFilter);
  }, [entries, userFilter]);

  const filteredHierarchies = useMemo(() => {
    if (userFilter === 'all') return liveHierarchies;
    return liveHierarchies.filter((h) => (h.userId || h.client || 'admin') === userFilter);
  }, [liveHierarchies, userFilter]);

  const latestChangedPaths = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const ent of entries) {
      for (const p of ent.workspaceDiff ?? []) {
        if (!seen.has(p)) {
          seen.add(p);
          list.push(p);
        }
      }
    }
    return list;
  }, [entries]);

  const userScopedOutputs = useMemo(() => {
    if (userFilter === 'all') return recentOutputs;
    return recentOutputs.filter((f) => f.ownerUserId === userFilter);
  }, [recentOutputs, userFilter]);

  const okStepCount = useMemo(
    () => visibleEntries.filter((e) => e.status === 'ok').length,
    [visibleEntries],
  );

  const pillUser = runningEntry
    ? resolveUserMeta(runningEntry)
    : entries[0]
      ? resolveUserMeta(entries[0])
      : { id: 'admin', label: recentClientCount > 0 ? 'Agent' : 'Hi0', color: '#14b8a6' };

  const reducedMotion = useReducedMotion() ?? false;

  // Kites Motion Dynamic Island spring (zeta ~ 0.84: fluid Apple-grade diagonal bloom, interruptible)
  const diSpring = reducedMotion
    ? { duration: 0.12 }
    : { type: 'spring' as const, stiffness: 400, damping: 30, mass: 0.8 };

  const activePhaseKind =
    runningEntry?.phaseKind ??
    liveHierarchies[0]?.phases.find((p) => p.id === liveHierarchies[0]?.activePhaseId)?.kind ??
    liveHierarchies[0]?.phases[liveHierarchies[0].phases.length - 1]?.kind ??
    null;

  const morphMode:
    | 'idle'
    | 'unconnected'
    | 'paused'
    | 'locked'
    | 'compact'
    | 'expanded'
    | 'alert'
    | 'egress-blocked' = open
    ? 'expanded'
    : activeBlockedDomain
      ? 'egress-blocked'
      : isBlocked && blockedNotice
        ? 'alert'
        : isPaused
          ? 'paused'
          : isLockedMode
            ? 'locked'
            : isVisuallyWorking
              ? 'compact'
              : isUnconnectedSystem
                ? 'unconnected'
                : 'idle';

  const targetWidth: number | 'auto' =
    morphMode === 'expanded'
      ? expandedView === 'connect'
        ? 472
        : 520
      : morphMode === 'alert' || morphMode === 'egress-blocked'
        ? 356
        : morphMode === 'compact'
          ? 340
          : 'auto';

  const targetHeight: number | 'auto' =
    morphMode === 'expanded'
      ? 'auto'
      : morphMode === 'alert' || morphMode === 'egress-blocked'
        ? 40
        : 36;

  // 18px is already a full semicircle pill at 36px height -> morphing 18px <-> 22px stays optically pure under FLIP
  const targetRadius =
    morphMode === 'expanded'
      ? expandedView === 'connect'
        ? 24
        : 22
      : morphMode === 'alert' || morphMode === 'egress-blocked'
        ? 20
        : 18;

  const compactTitle = runningEntry
    ? (runningEntry.phaseTitle ? formatTracePhaseTitle(runningEntry.phaseTitle, locale) : '') ||
      runningEntry.turnTitle ||
      formatActivitySummary(runningEntry, locale)
    : isLockedMode
      ? controlState === 'AWAITING_HUMAN'
        ? t('desktop.control.awaitingHuman')
        : t('drawer.state.locked')
      : liveHierarchies[0]?.traceTitle ||
        (entries[0]?.phaseTitle ? formatTracePhaseTitle(entries[0].phaseTitle, locale) : '') ||
        (entries[0] ? formatActivitySummary(entries[0], locale) : t('drawer.state.hi0Ready'));

  const compactBadge =
    runningEntry?.planStepIndex && runningEntry?.planTotalSteps
      ? `${runningEntry.planStepIndex}/${runningEntry.planTotalSteps}`
      : liveHierarchies[0]?.plan
        ? `${liveHierarchies[0].plan.currentStepIndex}/${liveHierarchies[0].plan.totalSteps}`
        : entries.length > 0
          ? String(entries.length)
          : null;

  return (
    <div
      ref={islandRef}
      className="hi0-di-anchor arc-ui"
      data-handoff-active={handoffActive ? 'true' : undefined}
      role="region"
      aria-label={t('drawer.islandAria')}
      onWheel={(ev) => ev.stopPropagation()}
    >
      <div className="hi0-di-cluster">
        {/* Foreground Morphing Island + Detached Unlock Satellite Orb */}
        <div className="hi0-di-row">
        <motion.div
          layout={!reducedMotion}
          className="hi0-di-shell"
          data-state={morphMode === 'alert' ? 'blocked' : islandState}
          data-locked={isLockedMode ? 'true' : undefined}
          data-mode={morphMode}
          data-open={open}
          style={{
            width: targetWidth,
            height: targetHeight,
            borderRadius: targetRadius,
            maxWidth: 'calc(100vw - 28px)',
          }}
          transition={{ layout: diSpring }}
        >
          <span className="hi0-island__rim" aria-hidden="true" />

          <AnimatePresence mode="popLayout" initial={false}>
            {morphMode === 'egress-blocked' && activeBlockedDomain ? (
              <motion.div
                key="mode-egress-blocked"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-alert"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <span className="hi0-di-alert__ring" aria-hidden="true">
                  <ShieldAlert size={14} />
                </span>
                <span className="hi0-di-alert__text" onClick={() => onOpenChange(true)}>
                  {t('drawer.state.blockedDomain', { domain: activeBlockedDomain })}
                </span>
                <button
                  type="button"
                  className="hi0-di-alert__cta"
                  data-action="allow-domain"
                  disabled={allowingDomain}
                  onClick={() => void handleAllowBlockedDomain(activeBlockedDomain)}
                >
                  {t('drawer.action.allowDomain')}
                </button>
                <button
                  type="button"
                  className="hi0-di-micro-btn"
                  aria-label={t('drawer.action.dismissRequestAria')}
                  onClick={() => setDismissedBlockedDomain(activeBlockedDomain)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </motion.div>
            ) : morphMode === 'alert' && blockedNotice ? (
              <motion.div
                key="mode-alert"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-alert"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <span className="hi0-di-alert__ring" aria-hidden="true">
                  <Hand size={15} />
                </span>
                <span className="hi0-di-alert__text" onClick={() => onOpenChange(true)}>
                  {t('drawer.requestSummary', { summary: formatActivitySummary(blockedNotice, locale) })}
                </span>
                <button
                  type="button"
                  className="hi0-di-alert__cta"
                  data-action={controlLocked ? 'unlock-human' : 'hand-back'}
                  onClick={() => {
                    onDismissBlocked();
                    if (controlLocked) {
                      (onUnlockHuman ?? onHandback)();
                    } else {
                      onHandback();
                    }
                  }}
                >
                  {controlLocked ? t('drawer.action.unlock') : t('drawer.action.handBack')}
                </button>
                <button
                  type="button"
                  className="hi0-di-micro-btn"
                  aria-label={t('drawer.action.dismissRequestAria')}
                  onClick={onDismissBlocked}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </motion.div>
            ) : morphMode === 'paused' ? (
              <motion.div
                key="mode-paused"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-pill-row"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <button
                  type="button"
                  className="hi0-di-pill-main"
                  aria-expanded={false}
                  onClick={() => onOpenChange(true)}
                >
                  <span className="hi0-di-pill-left">
                    <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
                    <MorphingLabel text={t('drawer.state.paused')} className="hi0-di-lock-pill__label" />
                  </span>
                </button>
                {onResumeAgent ? (
                  <button
                    type="button"
                    className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                    data-action="resume-agent"
                    aria-label={t('drawer.action.resume')}
                    onClick={onResumeAgent}
                  >
                    <Play size={9.5} fill="currentColor" aria-hidden="true" />
                    <span>{t('drawer.action.resume')}</span>
                  </button>
                ) : null}
              </motion.div>
            ) : (morphMode === 'idle' || morphMode === 'unconnected') &&
              (isAgentShieldActive || agentStageActive) &&
              onLockHuman ? (
              <motion.div
                key="mode-agent-shield-idle"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-pill-row"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <button
                  type="button"
                  className="hi0-di-pill-main"
                  aria-expanded={false}
                  onClick={() => onOpenChange(true)}
                >
                  <span className="hi0-di-pill-left">
                    <span className="hi0-di-status-dot" data-tone="ready" aria-hidden="true" />
                    <MorphingLabel text={t('drawer.state.agentManaging')} className="hi0-di-pill-idle-text" />
                  </span>
                </button>
                <button
                  type="button"
                  className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                  data-action="take-over"
                  aria-label={t('drawer.action.takeOver')}
                  onClick={onLockHuman}
                >
                  <Hand size={10.5} aria-hidden="true" />
                  <span>{t('drawer.action.takeOver')}</span>
                </button>
              </motion.div>
            ) : morphMode === 'idle' || morphMode === 'locked' || morphMode === 'unconnected' ? (
              <motion.button
                key="mode-status-pill"
                layout={reducedMotion ? false : 'position'}
                type="button"
                className={
                  morphMode === 'locked'
                    ? 'hi0-di-pill-btn hi0-di-pill-btn--locked'
                    : 'hi0-di-pill-btn hi0-di-pill-btn--idle'
                }
                aria-expanded={false}
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
                onClick={() => onOpenChange(true)}
              >
                <span
                  className="hi0-di-status-dot"
                  data-tone={
                    morphMode === 'locked'
                      ? 'amber'
                      : morphMode === 'unconnected'
                        ? 'red'
                        : 'ready'
                  }
                  aria-hidden="true"
                />
                <MorphingLabel
                  text={
                    morphMode === 'locked'
                      ? controlState === 'AWAITING_HUMAN'
                        ? t('desktop.control.awaitingHuman')
                        : t('drawer.state.locked')
                      : morphMode === 'unconnected'
                        ? t('drawer.state.unconnected')
                        : agentStageActive
                          ? t('drawer.state.agentManaging')
                          : t('drawer.state.hi0Ready')
                  }
                  className={
                    morphMode === 'locked'
                      ? 'hi0-di-lock-pill__label'
                      : morphMode === 'unconnected'
                        ? 'hi0-di-pill-unconnected-text'
                        : 'hi0-di-pill-idle-text'
                  }
                />
                {morphMode === 'locked' && compactBadge ? (
                  <span className="hi0-di-lock-pill__badge">
                    <RollingNumber value={compactBadge} />
                  </span>
                ) : (
                  <ChevronDown size={12} style={{ opacity: 0.55, flexShrink: 0 }} aria-hidden="true" />
                )}
              </motion.button>
            ) : morphMode === 'compact' ? (
              <motion.div
                key="mode-compact"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-pill-row"
                initial={{ opacity: 0 }}
                animate={{
                  opacity: 1,
                  transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
              >
                <button
                  type="button"
                  className="hi0-di-pill-main"
                  aria-expanded={false}
                  onClick={() => onOpenChange(true)}
                >
                  <span className="hi0-di-pill-left">
                    {isLockedMode ? (
                      <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
                    ) : (
                      <span className="hi0-di-pill-avatar" data-working={isVisuallyWorking}>
                        <AgentPillIcon userId={pillUser.id} color={pillUser.color} size={13} />
                      </span>
                    )}
                    <MorphingLabel text={compactTitle} className="hi0-di-pill-title" title={compactTitle} />
                  </span>
                  <span className="hi0-di-pill-right">
                    {isVisuallyWorking ? (
                      <PixelStatusMatrix
                        variant={resolvePixelVariantForPhase(activePhaseKind)}
                        color="var(--hi0-accent, #58a0f8)"
                        size={14}
                      />
                    ) : compactBadge ? (
                      <span className="hi0-di-pill-badge">
                        <RollingNumber value={compactBadge} />
                      </span>
                    ) : null}
                  </span>
                </button>
                {isVisuallyWorking && onPauseAgent ? (
                  <button
                    type="button"
                    className="hi0-di-pill-cta hi0-di-pill-cta--stop"
                    data-action="stop-agent"
                    aria-label={t('drawer.action.stop')}
                    onClick={onPauseAgent}
                  >
                    <Square size={9} fill="currentColor" aria-hidden="true" />
                    <span>{t('drawer.action.stop')}</span>
                  </button>
                ) : null}
              </motion.div>
            ) : expandedView === 'connect' ? (
              <motion.div
                key="mode-expanded-connect"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-expanded"
                style={{ width: targetWidth, maxWidth: 'calc(100vw - 28px)' }}
                initial={{
                  opacity: 0,
                  scale: reducedMotion ? 1 : 0.96,
                }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  transition: {
                    delay: reducedMotion ? 0 : 0.055,
                    duration: 0.2,
                    ease: [0.16, 1, 0.3, 1],
                  },
                }}
                exit={{
                  opacity: 0,
                  scale: reducedMotion ? 1 : 0.97,
                  transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
                }}
              >
                <DynamicIslandConnectView
                  clients={hostMcpClients}
                  customUsers={customAgentUsers}
                  onClose={() => onOpenChange(false)}
                  onAgentChanged={onAgentChanged}
                />
              </motion.div>
            ) : (
              <motion.div
                key="mode-expanded"
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-expanded"
                style={{ width: targetWidth, maxWidth: 'calc(100vw - 28px)' }}
                initial={{
                  opacity: 0,
                  scale: reducedMotion ? 1 : 0.96,
                }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  transition: {
                    delay: reducedMotion ? 0 : 0.055,
                    duration: 0.2,
                    ease: [0.16, 1, 0.3, 1],
                  },
                }}
                exit={{
                  opacity: 0,
                  scale: reducedMotion ? 1 : 0.97,
                  transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
                }}
              >
                    <div className="hi0-di-expanded__bar">
                      <LayoutGroup id="hi0-di-tabs">
                        <div className="hi0-di-tabs" role="tablist" aria-label={t('drawer.viewSwitchAria')}>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'stream'}
                            className="hi0-di-tab"
                            data-active={activeTab === 'stream'}
                            onClick={() => startTransition(() => setActiveTab('stream'))}
                          >
                            {activeTab === 'stream' ? (
                              <motion.span
                                layoutId="hi0-di-tab-thumb"
                                className="hi0-di-tab__thumb"
                                transition={
                                  reducedMotion
                                    ? { duration: 0 }
                                    : { type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }
                                }
                                aria-hidden="true"
                              />
                            ) : null}
                            <span className="hi0-di-tab__label">
                              {visibleEntries.length > 0
                                ? t('drawer.tab.streamCount', { count: visibleEntries.length })
                                : t('drawer.tab.stream')}
                            </span>
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'outputs'}
                            className="hi0-di-tab"
                            data-active={activeTab === 'outputs'}
                            onClick={() => startTransition(() => setActiveTab('outputs'))}
                          >
                            {activeTab === 'outputs' ? (
                              <motion.span
                                layoutId="hi0-di-tab-thumb"
                                className="hi0-di-tab__thumb"
                                transition={
                                  reducedMotion
                                    ? { duration: 0 }
                                    : { type: 'spring', stiffness: 460, damping: 34, mass: 0.72 }
                                }
                                aria-hidden="true"
                              />
                            ) : null}
                            <span className="hi0-di-tab__label">
                              {unseenOutputsCount > 0
                                ? t('drawer.tab.outputsCount', { count: unseenOutputsCount })
                                : t('drawer.tab.outputs')}
                            </span>
                          </button>
                        </div>
                      </LayoutGroup>

                      <div className="hi0-di-expanded__tools">
                        {isPaused && onResumeAgent ? (
                          <Tooltip content={t('drawer.action.resume')}>
                            <button
                              type="button"
                              className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                              data-action="resume-agent"
                              aria-label={t('drawer.action.resume')}
                              onClick={onResumeAgent}
                            >
                              <Play size={9.5} fill="currentColor" aria-hidden="true" />
                              <span>{t('drawer.action.resume')}</span>
                            </button>
                          </Tooltip>
                        ) : null}
                        {isVisuallyWorking && !isPaused && onPauseAgent ? (
                          <Tooltip content={t('drawer.action.stop')}>
                            <button
                              type="button"
                              className="hi0-di-micro-btn"
                              data-action="stop-agent"
                              aria-label={t('drawer.action.stop')}
                              onClick={onPauseAgent}
                            >
                              <Square size={10} fill="currentColor" aria-hidden="true" />
                            </button>
                          </Tooltip>
                        ) : null}
                        {isAwaitingHuman ? (
                          <Tooltip content={t('drawer.action.handBack')}>
                            <button
                              type="button"
                              className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                              data-action="hand-back"
                              aria-label={t('drawer.action.handBack')}
                              onClick={onHandback}
                            >
                              <Hand size={10.5} aria-hidden="true" />
                              <span>{t('drawer.action.handBack')}</span>
                            </button>
                          </Tooltip>
                        ) : isHumanLocked ? (
                          <Tooltip content={t('drawer.action.unlock')}>
                            <motion.button
                              key="lock-active"
                              type="button"
                              className="hi0-di-lock-toggle"
                              data-locked="true"
                              data-action="unlock-human"
                              aria-pressed={true}
                              aria-label={t('drawer.action.unlock')}
                              onClick={onUnlockHuman ?? onHandback}
                              initial={reducedMotion ? false : { scale: 0.84 }}
                              animate={{ scale: 1 }}
                              transition={
                                reducedMotion
                                  ? { duration: 0 }
                                  : { type: 'spring', stiffness: 540, damping: 24 }
                              }
                            >
                              <Lock size={11.5} strokeWidth={2.35} aria-hidden="true" />
                            </motion.button>
                          </Tooltip>
                        ) : onLockHuman ? (
                          <Tooltip content={t('drawer.action.lockTitle')}>
                            <button
                              type="button"
                              className="hi0-di-lock-toggle"
                              data-locked="false"
                              aria-pressed={false}
                              aria-label={t('drawer.action.lock')}
                              onClick={onLockHuman}
                            >
                              <Lock size={11.5} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        ) : null}
                        {onExpandWindow ? (
                          <Tooltip content={t('drawer.action.expandTitle')}>
                            <button
                              type="button"
                              className="hi0-di-micro-btn"
                              aria-label={t('drawer.action.expandTitle')}
                              onClick={() => onExpandWindow(activeTab === 'outputs' ? 'gallery' : 'stream')}
                            >
                              <Maximize2 size={11.5} aria-hidden="true" />
                            </button>
                          </Tooltip>
                        ) : null}
                        <Tooltip content={t('common.close')}>
                          <button
                            type="button"
                            className="hi0-di-micro-btn"
                            aria-label={t('common.close')}
                            onClick={() => onOpenChange(false)}
                          >
                            <X size={12.5} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>

                    <AnimatePresence mode="popLayout" initial={false}>
                      {isLockedMode || isPaused ? (
                        <motion.div
                          key={isPaused ? 'paused-sync-banner' : 'locked-sync-banner'}
                          layout={reducedMotion ? false : 'position'}
                          className="hi0-di-lock-banner-wrap"
                          initial={
                            reducedMotion
                              ? { opacity: 0 }
                              : { opacity: 0, y: -6 }
                          }
                          animate={{ opacity: 1, y: 0 }}
                          exit={
                            reducedMotion
                              ? { opacity: 0 }
                              : { opacity: 0, y: -4 }
                          }
                          transition={
                            reducedMotion
                              ? { duration: 0.1 }
                              : { duration: 0.18, ease: [0.16, 1, 0.3, 1] }
                          }
                        >
                          <div className="hi0-di-lock-banner" role="status">
                            <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
                            <span className="hi0-di-lock-banner__title">
                              {isPaused
                                ? t('drawer.state.pausedBanner')
                                : isAwaitingHuman
                                  ? t('desktop.control.awaitingHuman')
                                  : t('drawer.state.lockedBanner')}
                            </span>
                          </div>
                        </motion.div>
                      ) : null}
                    </AnimatePresence>

                    {knownUsers.length > 1 ? (
                      <div className="hi0-island__user-filters" role="group" aria-label={t('drawer.filterByUserAria')}>
                        <button
                          type="button"
                          className="hi0-runcard__chip"
                          data-active={userFilter === 'all'}
                          onClick={() => setUserFilter('all')}
                        >
                          {t('common.all')}
                        </button>
                        {knownUsers.map((u) => (
                          <button
                            key={u.id}
                            type="button"
                            className="hi0-runcard__chip hi0-runcard__chip--user"
                            data-active={userFilter === u.id}
                            onClick={() => setUserFilter(u.id)}
                          >
                            <AgentPillIcon userId={u.id} color={u.color} size={12} />
                            <span>{u.label}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}

            <div className="hi0-island__stream-only" hidden={activeTab !== 'stream'}>
              {filteredHierarchies.length > 0 ? (
                <MacScrollArea
                  className="hi0-island__timeline-scroll"
                  onWheel={(ev) => ev.stopPropagation()}
                >
                  <ActivityHierarchyPanel
                    hierarchies={filteredHierarchies}
                    entries={entries}
                    onOpenRun={() => {
                      onOpenChange(false);
                      onExpandWindow?.('stream');
                    }}
                    onOpenOutput={(p) => {
                      onOpenChange(false);
                      onOpenOutput(p);
                    }}
                    onRenamedSession={onRenamedSession}
                  />
                </MacScrollArea>
              ) : (
                <div className="hi0-island__empty">{t('drawer.emptyStream')}</div>
              )}
            </div>

            {outputsMounted ? (
              <div className="hi0-island__outputs-wrap" hidden={activeTab !== 'outputs'}>
                {visibleEntries.length > 0 ? (
                  <div className="hi0-runcard__bar">
                    <div className="hi0-runcard__stats">
                      <span>{tp('drawer.meta.steps', visibleEntries.length)}</span>
                      <span className="hi0-runcard__sep">·</span>
                      <span>{t('drawer.meta.succeeded', { count: okStepCount })}</span>
                      <span className="hi0-runcard__sep">·</span>
                      <span>{tp('drawer.meta.outputs', userScopedOutputs.length)}</span>
                    </div>
                  </div>
                ) : null}

                {userScopedOutputs.length > 0 ? (
                  <MacScrollArea
                    className="hi0-outputs-scroll"
                    onWheel={(ev) => ev.stopPropagation()}
                  >
                    <div className="hi0-outputs-body">
                    <ul className="hi0-activity-outputs hi0-island__outputs-list">
                      {userScopedOutputs.slice(0, DRAWER_FILE_PREVIEW_LIMIT).map((file) => {
                        const isFresh = latestChangedPaths.includes(file.path);
                        const isStudio = file.kind === 'studio' || file.path.includes('__studio__/');
                        const relForFinder = isStudio
                          ? file.revealPath || ''
                          : file.path.replace(/^\/workspace\/?/, '');
                        return (
                          <li key={file.path} className="hi0-activity-output" data-fresh={isFresh}>
                            <button
                              type="button"
                              className="hi0-activity-output__open"
                              title={t('drawer.openInHi0Title', {
                                path: isStudio ? file.title || file.name : file.path,
                              })}
                              onClick={() => {
                                onOpenChange(false);
                                onOpenOutput(file.path);
                              }}
                            >
                              {outputIcon(file.name, file.kind)}
                              <span className="hi0-activity-output__name" title={file.title || file.name}>
                                {file.title || file.name}
                              </span>
                              {file.ownerDisplayName ? (
                                <span className="hi0-user-pill hi0-user-pill--micro">
                                  <span
                                    className="hi0-user-pill__dot"
                                    style={{ backgroundColor: file.ownerColor || '#64748b' }}
                                    aria-hidden="true"
                                  />
                                  <span>{file.ownerDisplayName}</span>
                                </span>
                              ) : null}
                              <span className="hi0-activity-output__size">
                                {isStudio ? t('outputs.kind.studioShort') : formatBytes(file.size)}
                              </span>
                              <ExternalLink size={12} className="hi0-activity-output__ext" aria-hidden="true" />
                            </button>
                            {!demoMode && relForFinder ? (
                              <button
                                type="button"
                                className="hi0-activity-output__finder"
                                title={t('drawer.revealInFinder')}
                                aria-label={t('drawer.revealInFinderAria', { name: file.title || file.name })}
                                onClick={() => void openInFinder(relForFinder)}
                              >
                                <FolderOpen size={13} aria-hidden="true" />
                              </button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>

                    {(() => {
                      const shownCount = Math.min(userScopedOutputs.length, DRAWER_FILE_PREVIEW_LIMIT);
                      const hiddenCount = Math.max(0, userScopedOutputs.length - shownCount);
                      if (!onExpandWindow || (hiddenCount === 0 && userScopedOutputs.length < 3)) {
                        return null;
                      }
                      return (
                        <button
                          type="button"
                          className="hi0-island__expand-more"
                          onClick={() => onExpandWindow('gallery')}
                        >
                          <span>
                            {hiddenCount > 0
                              ? tp('drawer.expandMoreOutputs', hiddenCount)
                              : t('drawer.expandOutputs')}
                          </span>
                          <Maximize2 size={12} aria-hidden="true" />
                        </button>
                      );
                    })()}
                    </div>
                  </MacScrollArea>
                ) : (
                  <div className="hi0-island__empty">{t('drawer.emptyOutputs')}</div>
                )}
              </div>
            ) : null}

            {isUnconnectedSystem && hasHistoryOrOutputs ? (
              <div className="hi0-di-history-connect-banner" role="status">
                <span>{t('drawer.connect.historyBanner')}</span>
                <button
                  type="button"
                  className="hi0-di-history-connect-banner__btn"
                  onClick={() => setExpandedView('connect')}
                >
                  {t('drawer.connect.historyAction')}
                </button>
              </div>
            ) : null}
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>

        <AnimatePresence initial={false}>
          {morphMode === 'locked' ? (
            <motion.button
              key="unlock-orb"
              type="button"
              className="hi0-di-lock-orb"
              data-action={isAwaitingHuman ? 'hand-back' : 'unlock-human'}
              aria-label={isAwaitingHuman ? t('drawer.action.handBack') : t('drawer.action.unlock')}
              title={isAwaitingHuman ? t('drawer.action.handBack') : t('drawer.action.unlock')}
              onClick={isAwaitingHuman ? onHandback : (onUnlockHuman ?? onHandback)}
              initial={
                reducedMotion
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.45, x: -20 }
              }
              animate={{
                opacity: 1,
                scale: 1,
                x: 0,
                transition: reducedMotion ? { duration: 0.1 } : diSpring,
              }}
              exit={{
                opacity: 0,
                scale: reducedMotion ? 1 : 0.45,
                x: reducedMotion ? 0 : -20,
                transition: { duration: 0.14, ease: [0.7, 0, 0.84, 0] },
              }}
            >
              {isAwaitingHuman ? (
                <Hand size={14} strokeWidth={2.1} aria-hidden="true" />
              ) : (
                <LockOpen size={14} strokeWidth={2.1} aria-hidden="true" />
              )}
            </motion.button>
          ) : null}
        </AnimatePresence>
        </div>

        {/* Unified Dynamic Island Toast Capsules (emerge smoothly from beneath the island) */}
        <div className="hi0-di-toast-tray" aria-live="polite" aria-label={t('desktop.notifications.aria')}>
          <AnimatePresence initial={false}>
            {toasts.map((toast) => (
              <motion.div
                key={toast.id}
                layout={reducedMotion ? false : 'position'}
                className="hi0-di-toast"
                data-tone={toast.tone}
                initial={
                  reducedMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: -12, scale: 0.94 }
                }
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={
                  reducedMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: -10, scale: 0.92 }
                }
                transition={
                  reducedMotion
                    ? { duration: 0.1 }
                    : { type: 'spring', stiffness: 380, damping: 30, mass: 0.78 }
                }
              >
                <span className="hi0-di-toast__dot" data-tone={toast.tone} aria-hidden="true" />
                <div className="hi0-di-toast__copy">
                  <strong className="hi0-di-toast__title">{toast.title}</strong>
                  {toast.body ? <span className="hi0-di-toast__body">{toast.body}</span> : null}
                </div>
                {onDismissToast ? (
                  <button
                    type="button"
                    className="hi0-di-micro-btn"
                    aria-label={t('notifications.closeAria')}
                    onClick={() => onDismissToast(toast.id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
