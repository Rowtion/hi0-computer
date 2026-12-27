import { memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  AnimatePresence,
  LayoutGroup,
  m,
  useReducedMotion,
} from 'motion/react';
import type { ControlState } from '@hi0/protocol';
import {
  ChevronDown,
  Hand,
  Lock,
  LockOpen,
  Maximize2,
  Square,
  X,
} from 'lucide-react';
import { MacScrollArea } from '../components/MacScrollArea';
import { t as i18nT, useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { formatActivitySummary } from '../lib/activity-summary';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import {
  normalizeMutationOutcome,
  type HubMutationResult,
} from '../lib/hub-mutation';
import { useActivityEntries, useLiveHierarchies } from '../stores/activity-store';
import {
  allowBlockedDomain,
  allowBlockedEgressDomainViaApi,
  decideApprovalWithResult,
  dismissBlockedDomain,
  useApprovalsPollingLifecycle,
  useApprovalsStore,
} from '../stores/approvals-store';
import { useHubStatusSelector } from '../stores/hub-status-store';
import type { ManagedTurnHeartbeat } from '../managed-agent/types';
import {
  useManagedSessionThought,
  useManagedSessionTools,
} from '../managed-agent/useManagedAgent';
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
import { Button, OverlayDialog, Tabs, ToggleButton, Tooltip, useLiveAnnouncer } from '../ui';
import { lazyWithReload } from '../lib/lazy-with-reload';
import { loadI18nNamespace } from '../i18n';
import { ActivityTimeline } from './ActivityTimeline';
import { getRegisteredDynamicIslandConnectView } from './connect-view-registry';
import type { IslandCustomAgentUser } from './DynamicIslandConnectView';

const LazyDynamicIslandConnectView = lazyWithReload(() =>
  Promise.all([
    import('./DynamicIslandConnectView'),
    loadI18nNamespace('settings'),
  ]).then(([m]) => ({ default: m.DynamicIslandConnectView })),
);
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
} from './MotionPrimitives';
import {
  NeedsYouTray,
  countNeedsYouDecisions,
  isTrustedPhysicalEvent,
  type NeedsYouApprovalItem,
} from './NeedsYouTray';
import type { ManagedQuestionRequest } from '../managed-agent/types';
import './dynamic-island-morph.css';

export interface AgentActivityDrawerProps {
  embedMode?: boolean;
  /** When true, keeps the top area clean during normal idle & built-in Agent runs; surfaces only on Needs You / Blocked / Paused / Locked / Toast / Open. */
  ambientHidden?: boolean;
  /** Hard-suppresses the top Dynamic Island (e.g. during Act 1 first-boot abyss awakening). */
  suppressed?: boolean;
  handoffActive?: boolean;
  /** When true, a fullscreen workspace panel (Activity / Outputs / Quick Look) is open beneath the island. */
  fullscreenOverlayActive?: boolean;
  /** When true, Quick Look is open; suppresses non-urgent ambient capsules and coordinates top clearance for urgent pills. */
  quickLookActive?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requestedTab?: { tab: 'stream' | 'connect'; seq: number } | null;
  onOpenMcpSettings?: () => void;
  controlState: ControlState;
  controlLocked?: boolean;
  agentStageActive?: boolean;
  entries?: readonly LiveActivityEntry[];
  liveHierarchies?: readonly LiveActivityHierarchy[];
  recentOutputs: LiveWorkspaceOutput[];
  recentClientCount: number;
  mcpClientsLoaded?: boolean;
  connectedAgentCount?: number;
  hostMcpClients?: HostMcpClientStatus[];
  customAgentUsers?: IslandCustomAgentUser[];
  onAgentChanged?: () => void;
  /** Single-source Built-in Managed Agent live execution state */
  managedRunning?: boolean;
  managedSessionId?: string | null;
  managedHeartbeat?: ManagedTurnHeartbeat | null;
  managedLiveTail?: readonly string[];
  managedStatusSummary?: string | null;
  managedPhaseKind?: LiveActivityEntry['phaseKind'] | null;
  managedStepBadge?: string | null;
  onStopManaged?: () => void;
  /** Unified "Needs You" decision inputs */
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
  onNeedsYouCountChange?: (count: number) => void;
  blockedNotice: BlockedAgentNotice | null;
  blockedEgressDomain?: string | null;
  allowingDomain?: boolean;
  onQuickAllowDomain?: (domain: string) => Promise<void> | void;
  onDismissDomain?: (domain: string) => void;
  onOpenNetworkSettings?: () => void;
  onDismissBlocked: () => void;
  onHandback: () => void;
  onLockHuman: () => void;
  onUnlockHuman?: () => void;
  onPauseAgent?: () => void;
  onResumeAgent?: () => void;
  onOpenOutput: (path: string) => void;
  onExpandWindow?: (initialView?: 'stream') => void;
}

export interface AmbientDynamicIslandVisibilityInput {
  ambientHidden?: boolean;
  quickLookActive?: boolean;
  open: boolean;
  needsYouCount: number;
  hasBlockedDomain: boolean;
  isBlocked: boolean;
  isPaused: boolean;
  isLockedMode: boolean;
  toastCount: number;
}

export function shouldShowAmbientDynamicIsland(
  opts: AmbientDynamicIslandVisibilityInput,
): boolean {
  const isUrgent =
    opts.needsYouCount > 0 ||
    opts.hasBlockedDomain ||
    opts.isBlocked ||
    opts.isPaused ||
    opts.isLockedMode;
  if (opts.quickLookActive) {
    return opts.open || isUrgent;
  }
  if (!opts.ambientHidden) return true;
  return opts.open || isUrgent || opts.toastCount > 0;
}

export { allowBlockedEgressDomainViaApi };

function resolveUserMeta(
  entry: Pick<LiveActivityEntry, 'userId' | 'userDisplayName' | 'userColor' | 'client'>,
  defaultAdminLabel = i18nT('activity.adminName'),
): { id: string; label: string; color: string } {
  const id = entry.userId || entry.client || 'admin';
  const label = entry.userDisplayName || entry.client || defaultAdminLabel;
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

export const AgentActivityDrawer = memo(function AgentActivityDrawer({
  embedMode = false,
  ambientHidden = false,
  suppressed = false,
  handoffActive = false,
  fullscreenOverlayActive = false,
  quickLookActive = false,
  open,
  onOpenChange,
  requestedTab = null,
  onOpenMcpSettings,
  controlState,
  controlLocked = false,
  agentStageActive = false,
  entries: entriesProp,
  recentOutputs,
  recentClientCount,
  mcpClientsLoaded = false,
  connectedAgentCount = 0,
  hostMcpClients = [],
  customAgentUsers = [],
  onAgentChanged,
  managedRunning = false,
  managedSessionId = null,
  managedHeartbeat = null,
  managedLiveTail,
  managedStatusSummary: managedStatusSummaryProp,
  managedPhaseKind = null,
  managedStepBadge = null,
  onStopManaged,
  pendingQuestion = null,
  onAnswerQuestion,
  takeoverReason = null,
  pendingApprovals,
  decidingApprovalId: decidingApprovalIdProp,
  onDecideApproval,
  onNeedsYouCountChange,
  blockedNotice,
  blockedEgressDomain,
  allowingDomain: allowingDomainProp,
  onQuickAllowDomain,
  onDismissDomain,
  onOpenNetworkSettings,
  onDismissBlocked,
  onHandback,
  onLockHuman,
  onUnlockHuman,
  onPauseAgent,
  onResumeAgent,
  onOpenOutput,
  onExpandWindow,
  liveHierarchies: liveHierarchiesProp,
}: AgentActivityDrawerProps) {
  const { t, locale } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const storeEntries = useActivityEntries();
  const storeHierarchies = useLiveHierarchies();
  const entries = entriesProp ?? storeEntries;
  const liveHierarchies = liveHierarchiesProp ?? storeHierarchies;
  const egressMode = useHubStatusSelector((s) => s.egressMode);
  const [expandedView, setExpandedView] = useState<'activity' | 'connect'>(() => {
    if (requestedTab?.tab === 'connect') return 'connect';
    if (
      open &&
      mcpClientsLoaded &&
      connectedAgentCount === 0 &&
      entries.length === 0 &&
      recentOutputs.length === 0
    ) {
      return 'connect';
    }
    return 'activity';
  });
  const [userFilter, setUserFilter] = useState<string>('all');
  const prevOpenRef = useRef(open);
  const lastRequestedTabSeqRef = useRef<number | null>(requestedTab?.seq ?? null);
  const pillTriggerRef = useRef<HTMLButtonElement | null>(null);

  const runningEntry = useMemo(
    () => entries.find((e) => e.status === 'running') ?? null,
    [entries],
  );
  const runningCodeModeEntry = useMemo(
    () => entries.find((e) => e.status === 'running' && e.tool === 'hi0_execute') ?? null,
    [entries],
  );

  const isBlocked = Boolean(blockedNotice && controlState === 'HUMAN_TAKEOVER');
  const egressControlled = blockedEgressDomain !== undefined;
  const approvalsControlled = pendingApprovals !== undefined;
  const approvalsStore = useApprovalsStore();

  // Only register shared store polling when props are uncontrolled (standalone usage).
  // When App.tsx supplies controlled props, zero polling leases are added here.
  useApprovalsPollingLifecycle({
    enabled: !embedMode && (!egressControlled || !approvalsControlled),
    pollEgress: !embedMode && !egressControlled && egressMode !== 'all',
    pollApprovals: !embedMode && !approvalsControlled,
  });

  const [localDismissedDomain, setLocalDismissedDomain] = useState<string | null>(null);
  const [localAllowingDomain, setLocalAllowingDomain] = useState(false);

  const activeBlockedDomain = egressControlled
    ? blockedEgressDomain && blockedEgressDomain !== localDismissedDomain
      ? blockedEgressDomain
      : null
    : approvalsStore.activeBlockedDomain;

  const allowingDomain =
    allowingDomainProp !== undefined
      ? allowingDomainProp
      : egressControlled
        ? localAllowingDomain
        : approvalsStore.allowingDomain;

  const handleAllowBlockedDomain = async (domain: string) => {
    if (allowingDomain) return;
    if (onQuickAllowDomain) {
      if (allowingDomainProp === undefined) {
        setLocalAllowingDomain(true);
      }
      try {
        await Promise.resolve(onQuickAllowDomain(domain));
      } catch {
        notifyWarning(t('feedback.allowDomainFailed'), domain);
      } finally {
        if (allowingDomainProp === undefined) {
          setLocalAllowingDomain(false);
        }
      }
      return;
    }
    const ok = await allowBlockedDomain(domain, locale);
    if (ok) {
      if (egressControlled) {
        setLocalDismissedDomain(domain);
      }
    } else {
      notifyWarning(t('feedback.allowDomainFailed'), domain);
    }
  };

  const handleDismissBlockedDomain = (domain: string) => {
    if (onDismissDomain) {
      onDismissDomain(domain);
    } else if (egressControlled) {
      setLocalDismissedDomain(domain);
    } else {
      dismissBlockedDomain(domain);
    }
  };

  const [recentlyRunning, setRecentlyRunning] = useState(false);
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const isRunning = Boolean(runningEntry) || Boolean(managedRunning);
    if (isRunning) {
      prevRunningRef.current = true;
      setRecentlyRunning(false);
      return;
    }
    if (!prevRunningRef.current) return;
    prevRunningRef.current = false;
    setRecentlyRunning(true);
    const timer = window.setTimeout(() => {
      setRecentlyRunning(false);
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [managedRunning, runningEntry]);

  const [localDecidingApprovalId, setLocalDecidingApprovalId] = useState<string | null>(null);
  const activeApprovals = approvalsControlled ? pendingApprovals : approvalsStore.pendingApprovals;
  const decidingApprovalId =
    decidingApprovalIdProp !== undefined
      ? decidingApprovalIdProp
      : approvalsControlled
        ? localDecidingApprovalId
        : approvalsStore.decidingApprovalId;

  const handleDecideApproval = async (
    id: string,
    decision: 'approve' | 'deny',
  ): Promise<HubMutationResult<Record<string, unknown>>> => {
    const fallbackError = t('drawer.needsYou.approvalError');
    if (decidingApprovalId) {
      return { ok: false, error: fallbackError, status: 0 };
    }
    if (onDecideApproval) {
      if (decidingApprovalIdProp === undefined) {
        setLocalDecidingApprovalId(id);
      }
      try {
        const res = await Promise.resolve(onDecideApproval(id, decision));
        const outcome = normalizeMutationOutcome(res, fallbackError);
        if (!outcome.ok) {
          return { ok: false, error: outcome.error, status: 0 };
        }
        return { ok: true, data: {}, status: 200 };
      } catch (err) {
        const msg = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
        return { ok: false, error: msg || fallbackError, status: 0 };
      } finally {
        if (decidingApprovalIdProp === undefined) {
          setLocalDecidingApprovalId(null);
        }
      }
    }
    const result = await decideApprovalWithResult(id, decision, fallbackError);
    return result;
  };

  const isPaused = controlState === 'PAUSED';
  const isAwaitingHuman = controlState === 'AWAITING_HUMAN';
  const isHumanLocked = controlState === 'HUMAN_TAKEOVER' && controlLocked;
  const isLockedMode = isHumanLocked || isAwaitingHuman;
  const isAgentShieldActive = controlState === 'AGENT_CONTROL' || agentStageActive;
  const isVisuallyWorking =
    Boolean(runningEntry) || recentlyRunning || isAgentShieldActive || Boolean(managedRunning);

  const activeBlockedNotice = isBlocked ? blockedNotice : null;
  const needsYouCount = countNeedsYouDecisions({
    pendingQuestion,
    awaitingHuman: isAwaitingHuman,
    blockedNotice: activeBlockedNotice,
    blockedEgressDomain: activeBlockedDomain,
    pendingApprovals: activeApprovals,
  });

  useEffect(() => {
    onNeedsYouCountChange?.(needsYouCount);
  }, [needsYouCount, onNeedsYouCountChange]);

  const decisionSig = `${pendingQuestion?.requestId ?? ''}|${isAwaitingHuman ? '1' : '0'}|${activeBlockedNotice ? '1' : '0'}|${activeBlockedDomain ?? ''}|${activeApprovals.map((a) => a.id).join(',')}`;
  const [collapsedDecisionSig, setCollapsedDecisionSig] = useState<string | null>(null);
  const needsYouCollapsed = needsYouCount > 0 && collapsedDecisionSig === decisionSig;

  const hasHistoryOrOutputs = entries.length > 0 || recentOutputs.length > 0;
  const isUnconnectedSystem = mcpClientsLoaded && connectedAgentCount === 0;
  const isEmptyUnconnected = isUnconnectedSystem && !hasHistoryOrOutputs;
  const isSereneIdle =
    !open &&
    needsYouCount === 0 &&
    !isPaused &&
    !isLockedMode &&
    !isVisuallyWorking &&
    !isUnconnectedSystem;

  useEffect(() => {
    const hasNewRequest =
      Boolean(requestedTab) && requestedTab!.seq !== lastRequestedTabSeqRef.current;
    if (hasNewRequest && requestedTab) {
      lastRequestedTabSeqRef.current = requestedTab.seq;
      setExpandedView(requestedTab.tab === 'connect' ? 'connect' : 'activity');
      prevOpenRef.current = open;
      return;
    }

    if (open && !prevOpenRef.current) {
      setExpandedView(isEmptyUnconnected ? 'connect' : 'activity');
    } else if (!open) {
      setExpandedView('activity');
    }
    prevOpenRef.current = open;
  }, [open, isEmptyUnconnected, requestedTab]);

  const islandState:
    | 'blocked'
    | 'needs-you'
    | 'paused'
    | 'locked'
    | 'working'
    | 'unconnected'
    | 'ready' =
    activeBlockedDomain || isBlocked
      ? 'blocked'
      : needsYouCount > 0
        ? 'needs-you'
        : isPaused
          ? 'paused'
          : isLockedMode
            ? 'locked'
            : isVisuallyWorking
              ? 'working'
              : isUnconnectedSystem
                ? 'unconnected'
                : 'ready';

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => onOpenChange(false));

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

  const pillUser = runningEntry
    ? resolveUserMeta(runningEntry, t('activity.adminName'))
    : entries[0]
      ? resolveUserMeta(entries[0], t('activity.adminName'))
      : { id: 'admin', label: recentClientCount > 0 ? t('activity.defaultAgentName') : 'Hi0', color: '#14b8a6' };

  const reducedMotion = useReducedMotion() ?? false;
  const diSpring = reducedMotion
    ? { duration: 0.12 }
    : { type: 'spring' as const, stiffness: 400, damping: 30, mass: 0.8 };

  const activePhaseKind =
    managedPhaseKind ??
    runningEntry?.phaseKind ??
    liveHierarchies[0]?.phases.find((p) => p.id === liveHierarchies[0]?.activePhaseId)?.kind ??
    liveHierarchies[0]?.phases[liveHierarchies[0].phases.length - 1]?.kind ??
    null;

  const collapsedMode:
    | 'idle'
    | 'unconnected'
    | 'paused'
    | 'locked'
    | 'compact'
    | 'needs-you'
    | 'needs-you-pill' = needsYouCount > 0
    ? needsYouCollapsed
      ? 'needs-you-pill'
      : 'needs-you'
    : isPaused
      ? 'paused'
      : isLockedMode
        ? 'locked'
        : isVisuallyWorking
          ? 'compact'
          : isUnconnectedSystem
            ? 'unconnected'
            : 'idle';

  const morphMode:
    | 'idle'
    | 'unconnected'
    | 'paused'
    | 'locked'
    | 'compact'
    | 'expanded'
    | 'needs-you'
    | 'needs-you-pill' = open ? 'expanded' : collapsedMode;

  const { announce } = useLiveAnnouncer();
  const lastAlertAnnouncementRef = useRef<string | null>(null);
  useEffect(() => {
    const isNeedsYouMode = morphMode === 'needs-you' || morphMode === 'needs-you-pill';
    if (isNeedsYouMode && activeBlockedDomain) {
      const key = `egress-blocked:${activeBlockedDomain}`;
      if (lastAlertAnnouncementRef.current !== key) {
        lastAlertAnnouncementRef.current = key;
        announce(t('drawer.state.blockedDomain', { domain: activeBlockedDomain }), {
          politeness: 'assertive',
          dedupeKey: key,
        });
      }
      return;
    }
    if (isNeedsYouMode && isBlocked && blockedNotice) {
      const summary = formatActivitySummary(blockedNotice, locale);
      const key = `alert:${summary}`;
      if (lastAlertAnnouncementRef.current !== key) {
        lastAlertAnnouncementRef.current = key;
        announce(t('drawer.requestSummary', { summary }), {
          politeness: 'assertive',
          dedupeKey: key,
        });
      }
      return;
    }
    lastAlertAnnouncementRef.current = null;
  }, [activeBlockedDomain, announce, blockedNotice, isBlocked, locale, morphMode, t]);

  const targetWidth: number | 'auto' =
    morphMode === 'expanded'
      ? expandedView === 'connect'
        ? 472
        : 520
      : morphMode === 'needs-you'
        ? 444
        : morphMode === 'compact'
          ? 430
          : 'auto';

  const collapsedWidth: number | 'auto' =
    collapsedMode === 'needs-you'
      ? 444
      : collapsedMode === 'compact'
        ? 430
        : 'auto';

  const collapsedHeight: number | 'auto' =
    collapsedMode === 'needs-you'
      ? 'auto'
      : isSereneIdle
        ? 28
        : 36;

  const collapsedRadius =
    collapsedMode === 'needs-you'
      ? 22
      : isSereneIdle
        ? 14
        : 18;

  const expandedWidth = expandedView === 'connect' ? 472 : 520;
  const expandedRadius = expandedView === 'connect' ? 24 : 22;

  const latestPhaseTitle =
    liveHierarchies[0]?.phases[liveHierarchies[0].phases.length - 1]?.title;

  const subscribeManagedStreaming =
    managedRunning && managedStatusSummaryProp === undefined ? managedSessionId : null;
  const managedStreamingTools = useManagedSessionTools(subscribeManagedStreaming);
  const managedStreamingThought = useManagedSessionThought(subscribeManagedStreaming);

  const derivedManagedStatusSummary = useMemo(() => {
    if (managedStatusSummaryProp !== undefined) return managedStatusSummaryProp;
    if (!managedRunning) return null;
    let runningTool = null;
    for (let i = managedStreamingTools.length - 1; i >= 0; i -= 1) {
      if (managedStreamingTools[i]?.status === 'running') {
        runningTool = managedStreamingTools[i]!;
        break;
      }
    }
    if (runningTool) {
      const hbDetail =
        managedHeartbeat?.phase === 'executing_tool' && managedHeartbeat.detail
          ? managedHeartbeat.detail
          : null;
      const tail = managedLiveTail?.[0] || hbDetail;
      return `${runningTool.toolName}${tail ? ` · ${tail}` : ''}`;
    }
    if (managedHeartbeat) {
      if (managedHeartbeat.activeToolName) {
        return `${managedHeartbeat.activeToolName}${managedHeartbeat.detail ? ` · ${managedHeartbeat.detail}` : ''}`;
      }
      if (managedHeartbeat.detail) {
        return managedHeartbeat.detail;
      }
    }
    const thought = managedStreamingThought?.replace(/\s+/g, ' ').trim();
    if (thought) return thought.slice(-64);
    return t('managed.stage.thinking');
  }, [
    managedHeartbeat,
    managedLiveTail,
    managedRunning,
    managedStatusSummaryProp,
    managedStreamingThought,
    managedStreamingTools,
    t,
  ]);

  const rawCompactTitle =
    managedRunning && derivedManagedStatusSummary
      ? derivedManagedStatusSummary
      : runningCodeModeEntry
        ? runningCodeModeEntry.phaseTitle ||
          latestPhaseTitle ||
          runningCodeModeEntry.turnTitle ||
          formatActivitySummary(runningCodeModeEntry, locale)
        : runningEntry
          ? runningEntry.phaseTitle ||
            runningEntry.turnTitle ||
            formatActivitySummary(runningEntry, locale)
          : managedRunning
            ? t('managed.stage.thinking')
            : isLockedMode
              ? controlState === 'AWAITING_HUMAN'
                ? t('desktop.control.awaitingHuman')
                : t('drawer.state.locked')
              : isAgentShieldActive
                ? latestPhaseTitle ||
                  liveHierarchies[0]?.traceTitle ||
                  entries[0]?.phaseTitle ||
                  (entries[0] ? formatActivitySummary(entries[0], locale) : t('drawer.state.agentManaging'))
                : liveHierarchies[0]?.traceTitle ||
                  entries[0]?.phaseTitle ||
                  (entries[0] ? formatActivitySummary(entries[0], locale) : t('drawer.state.hi0Ready'));

  // Throttle high-frequency nested tool label churn (e.g. 20Hz loops) so MorphingLabel never strobes,
  // while updating immediately on explicit phase milestones or mode transitions.
  const [compactTitle, setCompactTitle] = useState(rawCompactTitle);
  const lastTitleSwapAtRef = useRef(0);
  const lastPhaseTitleRef = useRef<string | undefined>(runningCodeModeEntry?.phaseTitle ?? latestPhaseTitle);
  useEffect(() => {
    const activePhase = runningCodeModeEntry?.phaseTitle ?? latestPhaseTitle;
    const phaseChanged = Boolean(activePhase && activePhase !== lastPhaseTitleRef.current);
    lastPhaseTitleRef.current = activePhase;
    if (rawCompactTitle === compactTitle) return;
    const now = Date.now();
    const minDwellMs = 320;
    const elapsed = now - lastTitleSwapAtRef.current;
    if (!isVisuallyWorking || phaseChanged || elapsed >= minDwellMs) {
      lastTitleSwapAtRef.current = now;
      setCompactTitle(rawCompactTitle);
      return;
    }
    const timer = window.setTimeout(() => {
      lastTitleSwapAtRef.current = Date.now();
      setCompactTitle(rawCompactTitle);
    }, minDwellMs - elapsed);
    return () => window.clearTimeout(timer);
  }, [rawCompactTitle, compactTitle, isVisuallyWorking, runningCodeModeEntry?.phaseTitle, latestPhaseTitle]);

  const compactBadge =
    managedStepBadge ?? (entries.length > 0 ? String(entries.length) : null);

  const stopActionHandler =
    managedRunning && onStopManaged ? onStopManaged : onPauseAgent;

  const shouldRenderIsland = shouldShowAmbientDynamicIsland({
    ambientHidden,
    quickLookActive,
    open,
    needsYouCount,
    hasBlockedDomain: Boolean(activeBlockedDomain),
    isBlocked,
    isPaused,
    isLockedMode,
    toastCount: 0,
  });

  const collapsedShellRef = useRef<HTMLDivElement | null>(null);
  const urgentCollapsedIslandDuringQuickLook = Boolean(
    quickLookActive && !suppressed && shouldRenderIsland && !open,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!urgentCollapsedIslandDuringQuickLook) {
      delete root.dataset.hi0QlIsland;
      root.style.removeProperty('--hi0-ql-island-measured-inset');
      return;
    }

    root.dataset.hi0QlIsland = 'visible';

    if (collapsedMode !== 'needs-you' || typeof ResizeObserver === 'undefined') {
      root.style.removeProperty('--hi0-ql-island-measured-inset');
      return () => {
        delete root.dataset.hi0QlIsland;
        root.style.removeProperty('--hi0-ql-island-measured-inset');
      };
    }

    const shellEl = collapsedShellRef.current;
    if (!shellEl) {
      return () => {
        delete root.dataset.hi0QlIsland;
        root.style.removeProperty('--hi0-ql-island-measured-inset');
      };
    }

    let lastPx = 0;
    const syncMeasuredInset = () => {
      const rect = shellEl.getBoundingClientRect();
      if (rect.height <= 0) return;
      const nextPx = Math.ceil(rect.bottom + 12);
      if (nextPx !== lastPx) {
        lastPx = nextPx;
        root.style.setProperty('--hi0-ql-island-measured-inset', `${nextPx}px`);
      }
    };

    const observer = new ResizeObserver(syncMeasuredInset);
    observer.observe(shellEl);
    return () => {
      observer.disconnect();
      delete root.dataset.hi0QlIsland;
      root.style.removeProperty('--hi0-ql-island-measured-inset');
    };
  }, [urgentCollapsedIslandDuringQuickLook, collapsedMode]);

  if (suppressed || !shouldRenderIsland) {
    return null;
  }

  return (
    <>
    <div
      className="hi0-di-anchor arc-ui"
      data-open={open ? 'true' : undefined}
      data-handoff-active={handoffActive ? 'true' : undefined}
      data-fullscreen-overlay={fullscreenOverlayActive ? 'true' : undefined}
      role="region"
      aria-label={t('drawer.islandAria')}
      onWheel={(ev) => ev.stopPropagation()}
    >
      <div className="hi0-di-cluster">
        <div
          className="hi0-di-row"
          style={open ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
        >
          <m.div
            ref={collapsedShellRef}
            layout={!reducedMotion}
            className="hi0-di-shell"
            data-hi0-scope="dark-obsidian"
            data-state={islandState}
            data-locked={isLockedMode || needsYouCount > 0 ? 'true' : undefined}
            data-serene={isSereneIdle ? 'true' : undefined}
            data-mode={collapsedMode}
            data-open={false}
            style={{
              width: collapsedWidth,
              height: collapsedHeight,
              borderRadius: collapsedRadius,
              maxWidth:
                fullscreenOverlayActive && !open
                  ? 'min(340px, calc(100vw - 28px))'
                  : 'calc(100vw - 28px)',
            }}
            transition={{ layout: diSpring }}
          >
            <span className="hi0-island__rim" aria-hidden="true" />

            <AnimatePresence mode="popLayout" initial={false}>
              {collapsedMode === 'needs-you' ? (
                <m.div
                  key="mode-needs-you"
                  layout={reducedMotion ? false : 'position'}
                  className="hi0-di-needs-you-wrap"
                  initial={{ opacity: 0 }}
                  animate={{
                    opacity: 1,
                    transition: {
                      delay: reducedMotion ? 0 : 0.04,
                      duration: 0.16,
                      ease: [0.16, 1, 0.3, 1],
                    },
                  }}
                  exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
                >
                  <NeedsYouTray
                    pendingQuestion={pendingQuestion}
                    onAnswerQuestion={onAnswerQuestion}
                    awaitingHuman={isAwaitingHuman}
                    takeoverReason={takeoverReason}
                    onHandback={onHandback}
                    blockedNotice={activeBlockedNotice}
                    controlLocked={controlLocked}
                    onResolveBlockedNotice={() => {
                      onDismissBlocked();
                      if (controlLocked) {
                        (onUnlockHuman ?? onHandback)();
                      } else {
                        onHandback();
                      }
                    }}
                    onDismissBlocked={onDismissBlocked}
                    blockedEgressDomain={activeBlockedDomain}
                    allowingDomain={allowingDomain}
                    onAllowDomain={(domain) => void handleAllowBlockedDomain(domain)}
                    onDismissDomain={handleDismissBlockedDomain}
                    onOpenNetworkSettings={onOpenNetworkSettings}
                    pendingApprovals={activeApprovals}
                    decidingApprovalId={decidingApprovalId}
                    onDecideApproval={handleDecideApproval}
                    onCollapse={() => setCollapsedDecisionSig(decisionSig)}
                  />
                </m.div>
              ) : collapsedMode === 'needs-you-pill' ? (
                <m.button
                  key="mode-needs-you-pill"
                  layout={reducedMotion ? false : 'position'}
                  type="button"
                  className="hi0-di-pill-btn hi0-di-pill-btn--locked"
                  aria-expanded={false}
                  initial={{ opacity: 0 }}
                  animate={{
                    opacity: 1,
                    transition: {
                      delay: reducedMotion ? 0 : 0.04,
                      duration: 0.16,
                      ease: [0.16, 1, 0.3, 1],
                    },
                  }}
                  exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
                  onClick={(ev) => {
                    if (!isTrustedPhysicalEvent(ev)) return;
                    setCollapsedDecisionSig(null);
                  }}
                >
                  <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
                  <MorphingLabel
                    text={t('drawer.needsYou.title')}
                    className="hi0-di-lock-pill__label"
                  />
                  <span className="hi0-di-lock-pill__badge">
                    <RollingNumber value={String(needsYouCount)} />
                  </span>
                </m.button>
              ) : collapsedMode === 'paused' ? (
                <m.div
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
                    ref={pillTriggerRef}
                    type="button"
                    className="hi0-di-pill-main"
                    aria-expanded={open}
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
                      <LockOpen size={10.5} strokeWidth={2.2} aria-hidden="true" />
                      <span>{t('drawer.action.resume')}</span>
                    </button>
                  ) : null}
                </m.div>
              ) : collapsedMode === 'locked' ? (
                <m.div
                  key="mode-locked"
                  layout={reducedMotion ? false : 'position'}
                  className="hi0-di-pill-row"
                  initial={{ opacity: 0 }}
                  animate={{
                    opacity: 1,
                    transition: { delay: reducedMotion ? 0 : 0.04, duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                  }}
                  exit={{ opacity: 0, transition: { duration: 0.08, ease: [0.7, 0, 0.84, 0] } }}
                >
                  <Button
                    ref={pillTriggerRef}
                    variant="ghost"
                    size="sm"
                    className="hi0-di-pill-main"
                    aria-expanded={open}
                    onClick={() => onOpenChange(true)}
                  >
                    <span className="hi0-di-pill-left">
                      <span className="hi0-di-status-dot" data-tone="amber" aria-hidden="true" />
                      <MorphingLabel
                        text={
                          controlState === 'AWAITING_HUMAN'
                            ? t('desktop.control.awaitingHuman')
                            : t('drawer.state.locked')
                        }
                        className="hi0-di-lock-pill__label"
                      />
                      {compactBadge ? (
                        <span className="hi0-di-lock-pill__badge">
                          <RollingNumber value={compactBadge} />
                        </span>
                      ) : null}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                    data-action={isAwaitingHuman ? 'hand-back' : 'unlock-human'}
                    aria-label={isAwaitingHuman ? t('drawer.action.handBack') : t('drawer.action.unlock')}
                    onClick={isAwaitingHuman ? onHandback : (onUnlockHuman ?? onHandback)}
                  >
                    {isAwaitingHuman ? (
                      <Hand size={10.5} strokeWidth={2.2} aria-hidden="true" />
                    ) : (
                      <LockOpen size={10.5} strokeWidth={2.2} aria-hidden="true" />
                    )}
                    <span>{isAwaitingHuman ? t('drawer.action.handBack') : t('drawer.action.unlock')}</span>
                  </Button>
                </m.div>
              ) : collapsedMode === 'idle' || collapsedMode === 'unconnected' ? (
                <m.button
                  ref={pillTriggerRef}
                  key="mode-status-pill"
                  layout={reducedMotion ? false : 'position'}
                  type="button"
                  className="hi0-di-pill-btn hi0-di-pill-btn--idle"
                  aria-expanded={open}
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
                    data-tone={collapsedMode === 'unconnected' ? 'red' : 'ready'}
                    aria-hidden="true"
                  />
                  <MorphingLabel
                    text={
                      collapsedMode === 'unconnected'
                        ? t('drawer.state.unconnected')
                        : t('drawer.state.hi0Ready')
                    }
                    className={
                      collapsedMode === 'unconnected'
                        ? 'hi0-di-pill-unconnected-text'
                        : 'hi0-di-pill-idle-text'
                    }
                  />
                  <ChevronDown size={12} style={{ opacity: 0.55, flexShrink: 0 }} aria-hidden="true" />
                </m.button>
              ) : (
                <m.div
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
                    ref={pillTriggerRef}
                    type="button"
                    className="hi0-di-pill-main"
                    aria-expanded={open}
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
                  {isVisuallyWorking && stopActionHandler ? (
                    <button
                      type="button"
                      className="hi0-di-pill-cta hi0-di-pill-cta--stop"
                      data-action="stop-agent"
                      aria-label={t('drawer.action.stop')}
                      onClick={stopActionHandler}
                    >
                      <Square size={9} fill="currentColor" aria-hidden="true" />
                      <span>{t('drawer.action.stop')}</span>
                    </button>
                  ) : null}
                </m.div>
              )}
            </AnimatePresence>
          </m.div>
        </div>
      </div>
    </div>

    <OverlayDialog
      open={open}
      onOpenChange={onOpenChange}
      aria-label={t('drawer.islandAria')}
      returnFocusRef={pillTriggerRef}
      onEscapeKeyDown={(ev) => {
        if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER)) {
          ev.preventDefault();
        }
      }}
      asChild
    >
      <m.div
        key="mode-expanded-shell"
        className="hi0-di-shell hi0-di-shell--portal arc-ui"
        data-hi0-scope="dark-obsidian"
        data-state={islandState}
        data-locked={isLockedMode || needsYouCount > 0 ? 'true' : undefined}
        data-handoff-active={handoffActive ? 'true' : undefined}
        data-fullscreen-overlay={fullscreenOverlayActive ? 'true' : undefined}
        data-mode="expanded"
        data-open="true"
        style={{
          width: expandedWidth,
          height: 'auto',
          borderRadius: expandedRadius,
          maxWidth: 'calc(100vw - 28px)',
        }}
        initial={{
          opacity: 0,
          x: '-50%',
          scale: reducedMotion ? 1 : 0.96,
          y: reducedMotion ? 0 : -4,
        }}
        animate={{
          opacity: 1,
          x: '-50%',
          scale: 1,
          y: 0,
          transition: reducedMotion
            ? { duration: 0.1 }
            : { duration: 0.2, ease: [0.16, 1, 0.3, 1] },
        }}
        exit={{
          opacity: 0,
          x: '-50%',
          scale: reducedMotion ? 1 : 0.97,
          y: reducedMotion ? 0 : -4,
          transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
        }}
        onWheel={(ev) => ev.stopPropagation()}
      >
        <span className="hi0-island__rim" aria-hidden="true" />
        <Tabs.Root
          value={expandedView}
          onValueChange={(next) => setExpandedView(next as 'activity' | 'connect')}
          asChild
        >
          <m.div
            key="mode-expanded"
            layout={reducedMotion ? false : 'position'}
            className="hi0-di-expanded"
            style={{ width: targetWidth, maxWidth: 'calc(100vw - 28px)' }}
            initial={{ opacity: 0, scale: reducedMotion ? 1 : 0.96 }}
            animate={{
              opacity: 1,
              scale: 1,
              transition: { delay: reducedMotion ? 0 : 0.055, duration: 0.2, ease: [0.16, 1, 0.3, 1] },
            }}
            exit={{
              opacity: 0,
              scale: reducedMotion ? 1 : 0.97,
              transition: { duration: 0.095, ease: [0.7, 0, 0.84, 0] },
            }}
          >
                  <div className="hi0-di-expanded__bar">
                    <LayoutGroup id="hi0-di-tabs">
                      <Tabs.List className="hi0-di-tabs" aria-label={t('drawer.viewSwitchAria')}>
                        <Tabs.Trigger
                          value="activity"
                          className="hi0-di-tab"
                          data-active={expandedView === 'activity'}
                        >
                          {expandedView === 'activity' ? (
                            <m.span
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
                        </Tabs.Trigger>
                        <Tabs.Trigger
                          value="connect"
                          className="hi0-di-tab"
                          data-active={expandedView === 'connect'}
                          data-action="open-connect"
                        >
                          {expandedView === 'connect' ? (
                            <m.span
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
                            <span>{t('drawer.tab.agents')}</span>
                            {connectedAgentCount > 0 ? (
                              <>
                                <span className="hi0-di-tab__agent-dot" aria-hidden="true" />
                                <span className="hi0-di-tab__agent-count tabular-nums">
                                  {connectedAgentCount}
                                </span>
                              </>
                            ) : null}
                          </span>
                        </Tabs.Trigger>
                      </Tabs.List>
                    </LayoutGroup>

                    <div className="hi0-di-expanded__tools">
                      {expandedView === 'activity' && isPaused && onResumeAgent ? (
                        <button
                          type="button"
                          className="hi0-di-pill-cta hi0-di-pill-cta--handback"
                          data-action="resume-agent"
                          aria-label={t('drawer.action.resume')}
                          onClick={onResumeAgent}
                        >
                          <LockOpen size={10.5} strokeWidth={2.2} aria-hidden="true" />
                          <span>{t('drawer.action.resume')}</span>
                        </button>
                      ) : null}
                      {expandedView === 'activity' && isVisuallyWorking && !isPaused && stopActionHandler ? (
                        <button
                          type="button"
                          className="hi0-di-pill-cta hi0-di-pill-cta--stop"
                          data-action="stop-agent"
                          aria-label={t('drawer.action.stop')}
                          onClick={stopActionHandler}
                        >
                          <Square size={9} fill="currentColor" aria-hidden="true" />
                          <span>{t('drawer.action.stop')}</span>
                        </button>
                      ) : null}
                      {expandedView === 'activity' && isAwaitingHuman ? (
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
                      ) : expandedView === 'activity' && isHumanLocked ? (
                        <m.button
                          key="lock-active"
                          type="button"
                          className="hi0-di-lock-toggle"
                          data-locked="true"
                          data-action="unlock-human"
                          aria-pressed={true}
                          aria-label={t('drawer.action.unlock')}
                          onClick={onUnlockHuman ?? onHandback}
                          initial={reducedMotion ? false : { scale: 0.92 }}
                          animate={{ scale: 1 }}
                          transition={
                            reducedMotion
                              ? { duration: 0 }
                              : { type: 'spring', stiffness: 540, damping: 24 }
                          }
                        >
                          <LockOpen size={10.5} strokeWidth={2.2} aria-hidden="true" />
                          <span>{t('drawer.action.unlock')}</span>
                        </m.button>
                      ) : expandedView === 'activity' && !isVisuallyWorking && !isPaused && onLockHuman ? (
                        <Tooltip content={t('drawer.action.lockTitle')}>
                          <button
                            type="button"
                            className="hi0-di-lock-toggle"
                            data-locked="false"
                            data-action="lock-human"
                            aria-pressed={false}
                            aria-label={t('drawer.action.lockTitle')}
                            onClick={onLockHuman}
                          >
                            <Lock size={10.5} aria-hidden="true" />
                            <span>{t('drawer.action.lock')}</span>
                          </button>
                        </Tooltip>
                      ) : null}
                      {onExpandWindow ? (
                        <Tooltip content={t('drawer.action.expandTitle')}>
                          <button
                            type="button"
                            className="hi0-di-micro-btn"
                            data-action="expand-activity"
                            aria-label={t('drawer.action.expandTitle')}
                            onClick={() => onExpandWindow('stream')}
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

                  <Tabs.Content value="connect">
                    {(() => {
                      const RegisteredConnectView = getRegisteredDynamicIslandConnectView();
                      const ConnectView = RegisteredConnectView ?? LazyDynamicIslandConnectView;
                      const connectEl = (
                        <ConnectView
                          clients={hostMcpClients}
                          customUsers={customAgentUsers}
                          onClose={() => onOpenChange(false)}
                          onManageInSettings={onOpenMcpSettings}
                          onAgentChanged={onAgentChanged}
                          hideHeaderBar
                        />
                      );
                      return RegisteredConnectView ? (
                        connectEl
                      ) : (
                        <Suspense fallback={null}>{connectEl}</Suspense>
                      );
                    })()}
                  </Tabs.Content>

                  <Tabs.Content value="activity">

                  <AnimatePresence mode="popLayout" initial={false}>
                    {isLockedMode || isPaused ? (
                      <m.div
                        key={isPaused ? 'paused-sync-banner' : 'locked-sync-banner'}
                        layout={reducedMotion ? false : 'position'}
                        className="hi0-di-lock-banner-wrap"
                        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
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
                      </m.div>
                    ) : null}
                  </AnimatePresence>

                  {knownUsers.length > 1 ? (
                    <div className="hi0-island__user-filters" role="group" aria-label={t('drawer.filterByUserAria')}>
                      <ToggleButton
                        pressed={userFilter === 'all'}
                        className="hi0-runcard__chip"
                        data-active={userFilter === 'all'}
                        onClick={() => setUserFilter('all')}
                      >
                        {t('common.all')}
                      </ToggleButton>
                      {knownUsers.map((u) => (
                        <ToggleButton
                          key={u.id}
                          pressed={userFilter === u.id}
                          className="hi0-runcard__chip hi0-runcard__chip--user"
                          data-active={userFilter === u.id}
                          onClick={() => setUserFilter(u.id)}
                        >
                          <AgentPillIcon userId={u.id} color={u.color} size={12} />
                          <span>{u.label}</span>
                        </ToggleButton>
                      ))}
                    </div>
                  ) : null}

                  <div className="hi0-island__stream-only">
                    {filteredHierarchies.length > 0 ? (
                      <MacScrollArea
                        className="hi0-island__timeline-scroll"
                        onWheel={(ev) => ev.stopPropagation()}
                      >
                        <ActivityTimeline
                          variant="compact"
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
                        />
                      </MacScrollArea>
                    ) : (
                      <div className="hi0-island__empty">{t('drawer.emptyStream')}</div>
                    )}
                  </div>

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
                  </Tabs.Content>
                </m.div>
        </Tabs.Root>
      </m.div>
    </OverlayDialog>
    </>
  );
});
