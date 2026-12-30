import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from 'motion/react';
import {
  Activity,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  FolderOutput,
  PanelLeftOpen,
  PlugZap,
  Plus,
  RotateCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { Button, ChromeButton, Tooltip } from '../ui';
import type { QuickLookOriginRect } from '../components/quick-look-helpers';
import {
  ManagedSessionDetailView,
  type ManagedSessionDetailViewProps,
} from '../managed-agent/ManagedSessionDetailView';
import type { ManagedHistorySearchItem } from '../managed-agent/types';
import {
  useManagedAgentActions,
  useManagedAgentShell,
  useManagedSessionStreaming,
  type ManagedHistorySearchErrorKind,
} from '../managed-agent/useManagedAgent';
import { ManagedQueueScheduleView } from './ManagedQueueScheduleView';
import { OutputsGalleryView } from './OutputsGalleryView';
import { projectUnifiedOutputs } from './outputs-gallery-actions';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
  LiveWorkspaceOutput,
} from '../types/activity';
import './hi0-activity.css';
import {
  ActivityTimeline,
  PhaseStatusCircle,
  RollingNumber,
  RunCompletionRing,
  SpamSafeCopyButton,
  computeRingSegments,
  formatDurationMs,
} from '../agent-island';
import { OutputFileIcon } from '../components/OutputFileIcon';
import { OutputThumbnail } from '../components/OutputThumbnail';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { StatusBadge, useLiveAnnouncer, VisuallyHidden } from '../ui';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { classifyWorkspaceFile, type DeliverableKind } from '../lib/file-types';
import { buildOutputThumbUrl, normalizeWorkspaceRel } from '../lib/outputs-model';
import {
  indexOutputsBySession,
  isSubstantiveTask,
  resolveDayBucket,
  resolveTaskDisplayTitle,
  type DayBucketId,
} from '../lib/task-history-model';
import { BUILTIN_AGENT_META, type BuiltinClientId } from '../onboarding/ai-agents';
import {
  getActivityOutputTail,
  useActivityEntries,
  useLiveHierarchies,
} from '../stores/activity-store';
import { useMcpClientsLease } from '../stores/mcp-clients-store';
import { useArtifactsList } from '../artifacts/artifacts-list-store';
import {
  formatByteSize,
  formatClockTime,
  selectRegisteredActivityAgents,
  splitSnippetHighlights,
} from './activity-helpers';

export interface Hi0ActivityAppProps {
  entries?: readonly LiveActivityEntry[];
  liveHierarchies?: readonly LiveActivityHierarchy[];
  recentOutputs: LiveWorkspaceOutput[];
  initialGalleryView?: boolean;
  galleryFocusSignal?: number;
  initialManagedSessionId?: string | null;
  initialTraceId?: string | null;
  searchFocusSignal?: number;
  onOpenOutput: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenOutputs?: () => void;
  onUploadFiles?: () => void;
  uploadingFiles?: boolean;
  onOpenMcpSettings?: () => void;
  onOpenAgentSettings?: () => void;
}

interface RunDeliverable {
  relPath: string;
  rawPath: string;
  name: string;
  title?: string;
  size: number;
  mtimeMs?: number;
  tone: DeliverableKind;
  isImage: boolean;
}

interface RunStory {
  traceId: string;
  userId: string;
  client: string;
  agentName: string;
  agentColor?: string;
  title: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  startedAt: number;
  elapsedMs: number;
  stepCount: number;
  phases: LiveTracePhase[];
  stepsByPhase: Map<string, LiveActivityEntry[]>;
  ungroupedSteps: LiveActivityEntry[];
  allSteps: LiveActivityEntry[];
  deliverables: RunDeliverable[];
}

const RUN_DELIVERABLES_PREVIEW_LIMIT = 8;
const RAIL_SPRING = { type: 'spring' as const, stiffness: 420, damping: 36, mass: 0.8 };
const PILL_SPRING = { type: 'spring' as const, stiffness: 480, damping: 35, mass: 0.72 };
const EXPAND_SPRING = { type: 'spring' as const, stiffness: 380, damping: 34, mass: 0.78 };

function resolveBuiltinMeta(id: string) {
  const key = id.trim().toLowerCase();
  if (key in BUILTIN_AGENT_META) {
    return BUILTIN_AGENT_META[key as BuiltinClientId];
  }
  return null;
}

function AgentBrandMark({
  id,
  color,
  size = 16,
  colored = true,
}: {
  id: string;
  color?: string;
  size?: number;
  colored?: boolean;
}) {
  const key = id.toLowerCase();
  const c = colored && color ? color : 'currentColor';
  const meta = resolveBuiltinMeta(key);

  if (meta) {
    return (
      <img
        src={meta.iconUrl}
        alt=""
        width={size}
        height={size}
        className="hi0-act-agent-icon"
        data-invert={meta.invertIcon ? 'true' : 'false'}
        data-muted={colored ? 'false' : 'true'}
        aria-hidden="true"
      />
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.4" stroke={c} strokeWidth="1.4" opacity="0.45" />
      <circle cx="8" cy="8" r="2.2" fill={c} />
    </svg>
  );
}

function collectStepRawFiles(entry: LiveActivityEntry): Array<{ rawPath: string; title?: string }> {
  const out: Array<{ rawPath: string; title?: string }> = [];
  for (const d of entry.deliveredOutputs ?? []) {
    if (d.path) out.push({ rawPath: d.path, title: d.title });
  }
  if (entry.savedPath) {
    out.push({ rawPath: entry.savedPath });
  }
  for (const p of entry.workspaceDiff ?? []) {
    const cleaned = p.replace(/^[+-~?]\s+/, '').trim();
    if (cleaned) out.push({ rawPath: cleaned });
  }
  return out;
}

function buildStepCopyText(entry: LiveActivityEntry, localizedSummary: string): string {
  const parts: string[] = [`[${entry.tool}] ${localizedSummary}`];
  if (entry.command) parts.push(`$ ${entry.command}`);
  if (entry.code) parts.push(entry.code);
  if (entry.inputPreview) parts.push(entry.inputPreview);
  const tail = getActivityOutputTail(entry.actionId, entry.outputTail);
  if (tail) parts.push(tail.trim());
  if (entry.resultPreview) parts.push(entry.resultPreview.trim());
  if (entry.errorMessage) parts.push(`ERROR: ${entry.errorMessage}`);
  return parts.filter(Boolean).join('\n\n').trim();
}

/**
 * Unified Historical Tasks Panel (历史任务):
 * - Left rail: searchable & filterable task list (built-in sessions + external MCP agent runs),
 *   grouped by Today / Yesterday / Earlier, with smart task titles & output counts.
 * - Right sheet: chronological execution stream showing every turn's Input, structured per-step
 *   Input/Output, and task-scoped deliverables wired directly to native Quick Look preview.
 */
function ManagedSessionDetailViewWithStreaming({
  sessionId,
  ...rest
}: Omit<ManagedSessionDetailViewProps, 'streaming'> & { sessionId: string | null }) {
  const streaming = useManagedSessionStreaming(
    sessionId && sessionId !== '__empty__' ? sessionId : null,
  );
  return <ManagedSessionDetailView {...rest} sessionId={sessionId} streaming={streaming} />;
}

export function Hi0ActivityApp({
  entries: entriesProp,
  liveHierarchies: liveHierarchiesProp,
  recentOutputs,
  initialGalleryView = false,
  galleryFocusSignal = 0,
  initialManagedSessionId = null,
  initialTraceId = null,
  searchFocusSignal = 0,
  onOpenOutput,
  onOpenOutputs,
  onUploadFiles,
  uploadingFiles = false,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: Hi0ActivityAppProps) {
  const storeEntries = useActivityEntries();
  const storeHierarchies = useLiveHierarchies();
  const entries = entriesProp ?? storeEntries;
  const liveHierarchies = liveHierarchiesProp ?? storeHierarchies;
  const { t, tp, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const reducedMotion = useReducedMotion() ?? false;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const autoSelectedOnceRef = useRef(Boolean(initialGalleryView));
  const prevInitialGalleryViewRef = useRef(Boolean(initialGalleryView));

  const mcpStore = useMcpClientsLease(true);
  const managed = useManagedAgentShell(true);
  const managedActions = useManagedAgentActions();
  const artifacts = useArtifactsList();
  const unifiedOutputsCount = useMemo(() => {
    const unified = projectUnifiedOutputs(recentOutputs, artifacts);
    return unified.filter((o) => !o.isDirectory).length;
  }, [artifacts, recentOutputs]);

  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [managedViewId, setManagedViewId] = useState<string | null>(() => initialManagedSessionId);
  const [galleryViewActive, setGalleryViewActive] = useState(() => Boolean(initialGalleryView));
  const [queueViewActive, setQueueViewActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [settledSearchQuery, setSettledSearchQuery] = useState('');
  const [messageMatches, setMessageMatches] = useState<ManagedHistorySearchItem[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const [searchError, setSearchError] = useState<ManagedHistorySearchErrorKind | null>(null);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchLimit, setSearchLimit] = useState(12);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);
  const settledSearchQueryRef = useRef('');
  const lastRetryNonceRef = useRef(0);
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const [highlightJumpSeq, setHighlightJumpSeq] = useState(0);
  const [selectedMatchMeta, setSelectedMatchMeta] = useState<ManagedHistorySearchItem | null>(null);
  const prevSearchAnnouncementRef = useRef('');
  const [taskFilter, setTaskFilter] = useState<'tasks' | 'all'>('tasks');
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const [autoNarrow, setAutoNarrow] = useState(false);

  const [expandedHistoryRuns, setExpandedHistoryRuns] = useState<Record<string, boolean>>({});
  const [expandedDeliverableRuns, setExpandedDeliverableRuns] = useState<Record<string, boolean>>({});
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(1500);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const railCollapsed = manualCollapsed ?? autoNarrow;

  useEffect(() => {
    if (!initialManagedSessionId) return;
    autoSelectedOnceRef.current = true;
    setGalleryViewActive(false);
    setQueueViewActive(false);
    setManagedViewId(initialManagedSessionId);
    if (initialManagedSessionId !== '__empty__') {
      void managedActions.selectSession(initialManagedSessionId);
    }
  }, [initialManagedSessionId, managedActions.selectSession]);

  useEffect(() => {
    if (!initialTraceId) return;
    autoSelectedOnceRef.current = true;
    setGalleryViewActive(false);
    setQueueViewActive(false);
    setManagedViewId(null);
    const match = liveHierarchies.find((h) => h.traceId === initialTraceId);
    if (match) {
      setSelectedUserId(match.userId || match.client || 'agent');
      const runKey = `${match.traceId}:${match.turnId || '0'}`;
      setExpandedHistoryRuns((prev) => (prev[runKey] ? prev : { ...prev, [runKey]: true }));
    }
  }, [initialTraceId, liveHierarchies]);

  useEffect(() => {
    const next = Boolean(initialGalleryView);
    if (next === prevInitialGalleryViewRef.current) return;
    prevInitialGalleryViewRef.current = next;
    if (next) {
      autoSelectedOnceRef.current = true;
      setGalleryViewActive(true);
      setQueueViewActive(false);
    } else {
      if (!managedViewId && !selectedUserId) {
        autoSelectedOnceRef.current = false;
      }
      setGalleryViewActive(false);
    }
  }, [initialGalleryView, managedViewId, selectedUserId]);

  useEffect(() => {
    if (!galleryFocusSignal) return;
    autoSelectedOnceRef.current = true;
    setGalleryViewActive(true);
    setQueueViewActive(false);
  }, [galleryFocusSignal]);

  const prevSearchFocusSignalRef = useRef(searchFocusSignal ?? 0);
  useEffect(() => {
    if (!searchFocusSignal || searchFocusSignal === prevSearchFocusSignalRef.current) return;
    prevSearchFocusSignalRef.current = searchFocusSignal;
    if (galleryViewActive) return;
    if (railCollapsed) setManualCollapsed(false);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [galleryViewActive, railCollapsed, searchFocusSignal]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((items) => {
      const w = items[0]?.contentRect.width ?? 900;
      const narrow = w < 640;
      setAutoNarrow((prev) => {
        if (prev !== narrow) setManualCollapsed(null);
        return narrow;
      });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'b') {
        if (!shellRef.current) return;
        ev.preventDefault();
        setManualCollapsed((cur) => !(cur ?? autoNarrow));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [autoNarrow]);

  const anyRunning = useMemo(
    () =>
      entries.some((e) => e.status === 'running') ||
      liveHierarchies.some((h) => h.turnStatus === 'running'),
    [entries, liveHierarchies],
  );

  useEffect(() => {
    if (!anyRunning) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [anyRunning]);

  const agents = useMemo(
    () => selectRegisteredActivityAgents(mcpStore.users, entries, mcpStore.clients),
    [entries, mcpStore.clients, mcpStore.users],
  );

  const agentById = useMemo(() => {
    const m = new Map<string, (typeof agents)[number]>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const outputByRel = useMemo(() => {
    const m = new Map<string, LiveWorkspaceOutput>();
    for (const o of recentOutputs) {
      if (!o.isDirectory) m.set(normalizeWorkspaceRel(o.path), o);
    }
    return m;
  }, [recentOutputs]);

  const outputsBySession = useMemo(() => indexOutputsBySession(recentOutputs), [recentOutputs]);

  const enrichedSessions = useMemo(() => {
    return managed.sessions.map((sess) => {
      const detail = managed.sessionDetails[sess.id];
      const linkedOutputs = outputsBySession.get(sess.id) ?? [];
      const displayTitle = resolveTaskDisplayTitle(
        detail ?? sess,
        linkedOutputs,
        t('activity.managed.untitled'),
      );
      const substantive = isSubstantiveTask(detail ?? sess, linkedOutputs);
      return {
        sess,
        displayTitle,
        linkedOutputs,
        substantive,
      };
    });
  }, [managed.sessions, managed.sessionDetails, outputsBySession, t]);

  const substantiveCount = useMemo(
    () => enrichedSessions.filter((s) => s.substantive).length,
    [enrichedSessions],
  );

  const trimmedSearchQuery = searchQuery.trim();
  const INITIAL_SEARCH_LIMIT = 12;
  const SEARCH_LIMIT_STEP = 12;
  const MAX_SEARCH_LIMIT = 50;

  useEffect(() => {
    if (!trimmedSearchQuery) {
      settledSearchQueryRef.current = '';
      setMessageMatches([]);
      setSettledSearchQuery('');
      setSearchError(null);
      setSearchHasMore(false);
      setSearchingMessages(false);
      return;
    }
    const controller = new AbortController();
    const isSameSettledQuery = settledSearchQueryRef.current === trimmedSearchQuery;
    const isRetryTrigger = searchRetryNonce !== lastRetryNonceRef.current;
    lastRetryNonceRef.current = searchRetryNonce;
    const delayMs = isSameSettledQuery || isRetryTrigger ? 0 : 200;
    setSearchingMessages(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void managedActions
        .searchHistory(trimmedSearchQuery, { limit: searchLimit, signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.ok) {
            const resolvedQuery = result.query || trimmedSearchQuery;
            settledSearchQueryRef.current = resolvedQuery;
            setMessageMatches(result.items);
            setSettledSearchQuery(resolvedQuery);
            setSearchHasMore(result.hasMore);
            setSearchError(null);
          } else {
            setSearchError(result.error);
            if (settledSearchQueryRef.current !== trimmedSearchQuery) {
              settledSearchQueryRef.current = '';
              setMessageMatches([]);
              setSettledSearchQuery('');
              setSearchHasMore(false);
            }
          }
          setSearchingMessages(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setSearchError('network');
          if (settledSearchQueryRef.current !== trimmedSearchQuery) {
            settledSearchQueryRef.current = '';
            setMessageMatches([]);
            setSettledSearchQuery('');
            setSearchHasMore(false);
          }
          setSearchingMessages(false);
        });
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedSearchQuery, searchLimit, searchRetryNonce, managedActions.searchHistory]);

  const handleSelectMessageMatch = (item: ManagedHistorySearchItem) => {
    setGalleryViewActive(false);
    setQueueViewActive(false);
    setManagedViewId(item.sessionId);
    setHighlightMessageId(item.messageId);
    setHighlightJumpSeq((seq) => seq + 1);
    setSelectedMatchMeta(item);
    void managedActions.selectSession(item.sessionId);
  };

  const filteredSessions = useMemo(() => {
    const q = trimmedSearchQuery.toLowerCase();
    const base =
      taskFilter === 'tasks' && substantiveCount > 0
        ? enrichedSessions.filter((item) => item.substantive)
        : enrichedSessions;
    if (!q) return base;
    return base.filter(({ sess, displayTitle, linkedOutputs }) => {
      if (displayTitle.toLowerCase().includes(q)) return true;
      if (sess.title.toLowerCase().includes(q)) return true;
      if (sess.lastMessagePreview?.toLowerCase().includes(q)) return true;
      return linkedOutputs.some(
        (o) =>
          o.name.toLowerCase().includes(q) ||
          (o.title?.toLowerCase().includes(q) ?? false),
      );
    });
  }, [enrichedSessions, searchQuery, taskFilter, substantiveCount]);

  useEffect(() => {
    if (!trimmedSearchQuery || railCollapsed) {
      prevSearchAnnouncementRef.current = '';
      return;
    }
    if (searchError !== null) {
      return;
    }
    if (searchingMessages || settledSearchQuery !== trimmedSearchQuery) {
      if (searchingMessages && prevSearchAnnouncementRef.current !== 'searching') {
        prevSearchAnnouncementRef.current = 'searching';
        announce(t('activity.historyPanel.searchingMessages'), {
          politeness: 'polite',
          dedupeKey: 'activity-search:status',
          throttleMs: 800,
        });
      }
      return;
    }
    const msgCount = messageMatches.length;
    const taskCount = filteredSessions.length;
    const settledKey = `settled:${trimmedSearchQuery}:${msgCount}:${taskCount}`;
    if (prevSearchAnnouncementRef.current === settledKey) return;
    prevSearchAnnouncementRef.current = settledKey;

    let announcement: string;
    if (msgCount === 0 && taskCount === 0) {
      announcement = t('activity.historyPanel.noMatch');
    } else if (msgCount > 0 && taskCount > 0) {
      announcement = t('activity.historyPanel.searchResultsCombined', {
        messages: tp('activity.historyPanel.searchResultsMessages', msgCount),
        tasks: tp('activity.historyPanel.searchResultsTasks', taskCount),
      });
    } else if (msgCount > 0) {
      announcement = tp('activity.historyPanel.searchResultsMessages', msgCount);
    } else {
      announcement = tp('activity.historyPanel.searchResultsTasks', taskCount);
    }

    announce(announcement, {
      politeness: 'polite',
      dedupeKey: 'activity-search:status',
    });
  }, [
    announce,
    filteredSessions.length,
    messageMatches.length,
    railCollapsed,
    searchError,
    searchingMessages,
    settledSearchQuery,
    t,
    tp,
    trimmedSearchQuery,
  ]);

  const groupedSessions = useMemo(() => {
    const buckets: Record<DayBucketId, typeof filteredSessions> = {
      today: [],
      yesterday: [],
      earlier: [],
    };
    const nowMs = Date.now();
    for (const item of filteredSessions) {
      const bucket = resolveDayBucket(item.sess.updatedAt || item.sess.createdAt, nowMs);
      buckets[bucket].push(item);
    }
    const order: Array<{ id: DayBucketId; label: string; items: typeof filteredSessions }> = [
      { id: 'today', label: t('outputs.time.today'), items: buckets.today },
      { id: 'yesterday', label: t('outputs.time.yesterday'), items: buckets.yesterday },
      { id: 'earlier', label: t('outputs.time.earlier'), items: buckets.earlier },
    ];
    return order.filter((g) => g.items.length > 0);
  }, [filteredSessions, t]);

  // Auto-select the newest substantive task on open (unless user opened a specific session, gallery view, or MCP run is live)
  useEffect(() => {
    if (autoSelectedOnceRef.current) return;
    if (galleryViewActive || initialGalleryView || managedViewId !== null || anyRunning) {
      autoSelectedOnceRef.current = true;
      return;
    }
    const preferred =
      enrichedSessions.find((s) => s.linkedOutputs.length > 0) ??
      enrichedSessions.find((s) => s.substantive) ??
      enrichedSessions[0];
    if (preferred) {
      autoSelectedOnceRef.current = true;
      setManagedViewId(preferred.sess.id);
      void managedActions.selectSession(preferred.sess.id);
    }
  }, [
    enrichedSessions,
    galleryViewActive,
    initialGalleryView,
    managedViewId,
    anyRunning,
    managedActions.selectSession,
  ]);

  const runStories = useMemo<RunStory[]>(() => {
    const stories: RunStory[] = [];
    const claimedActionIds = new Set<string>();

    const collectDeliverables = (
      phases: readonly LiveTracePhase[],
      steps: readonly LiveActivityEntry[],
    ): RunDeliverable[] => {
      const seen = new Set<string>();
      const list: RunDeliverable[] = [];
      const pushPath = (rawPath: string, title?: string) => {
        const clean = rawPath.replace(/^[+-~?]\s+/, '').trim();
        if (!clean) return;
        const rel = normalizeWorkspaceRel(clean);
        if (!rel || seen.has(rel)) return;
        seen.add(rel);
        const hit = outputByRel.get(rel);
        const name = hit?.name || rel.split('/').pop() || rel;
        const cls = classifyWorkspaceFile(name);
        list.push({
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

      for (const s of steps) {
        for (const f of collectStepRawFiles(s)) {
          pushPath(f.rawPath, f.title);
        }
      }
      for (const p of phases) {
        for (const outPath of p.outputs ?? []) {
          pushPath(outPath);
        }
      }
      return list;
    };

    for (const h of liveHierarchies) {
      const uid = h.userId || h.client || 'agent';
      if (selectedUserId && uid !== selectedUserId) continue;

      const matchedSteps = entries
        .filter((e) => {
          if (e.traceId && e.traceId === h.traceId) {
            if (e.turnId && h.turnId && e.turnId !== h.turnId) return false;
            return true;
          }
          return false;
        })
        .sort((a, b) => a.startedAt - b.startedAt);

      for (const s of matchedSteps) claimedActionIds.add(s.actionId);

      const isRunning =
        h.turnStatus === 'running' ||
        h.phases.some((p) => p.status === 'running') ||
        matchedSteps.some((s) => s.status === 'running');

      const stepsByPhase = new Map<string, LiveActivityEntry[]>();
      const phaseIds = new Set(h.phases.map((p) => p.id));
      const ungroupedSteps: LiveActivityEntry[] = [];

      for (const s of matchedSteps) {
        if (s.phaseId && phaseIds.has(s.phaseId)) {
          const arr = stepsByPhase.get(s.phaseId) ?? [];
          arr.push(s);
          stepsByPhase.set(s.phaseId, arr);
        } else {
          ungroupedSteps.push(s);
        }
      }

      const activePhase =
        (h.activePhaseId ? h.phases.find((p) => p.id === h.activePhaseId) : null) ??
        h.phases[h.phases.length - 1] ??
        null;
      const title =
        h.traceTitle?.trim() ||
        h.turnTitle?.trim() ||
        activePhase?.title ||
        (matchedSteps[0] ? formatActivitySummary(matchedSteps[0], locale) : t('activity.defaultRunTitle'));

      const agentMeta = agentById.get(uid);
      const agentName = h.userDisplayName || agentMeta?.name || h.client || t('activity.defaultAgentName');
      const status: RunStory['status'] = isRunning ? 'running' : 'ok';

      stories.push({
        traceId: `${h.traceId}:${h.turnId || '0'}`,
        userId: uid,
        client: h.client,
        agentName,
        agentColor: h.userColor || agentMeta?.color,
        title,
        status,
        startedAt: h.turnStartedAt || matchedSteps[0]?.startedAt || Date.now(),
        elapsedMs: h.turnElapsedMs,
        stepCount: Math.max(h.stepCount, matchedSteps.length),
        phases: h.phases,
        stepsByPhase,
        ungroupedSteps,
        allSteps: matchedSteps,
        deliverables: collectDeliverables(h.phases, matchedSteps),
      });
    }

    const orphanGroups = new Map<string, LiveActivityEntry[]>();
    for (const e of entries) {
      if (claimedActionIds.has(e.actionId)) continue;
      const uid = e.userId || e.client || 'agent';
      if (selectedUserId && uid !== selectedUserId) continue;
      const groupKey = e.traceId || e.sessionId || uid;
      const list = orphanGroups.get(groupKey) ?? [];
      list.push(e);
      orphanGroups.set(groupKey, list);
    }

    for (const [groupKey, list] of orphanGroups.entries()) {
      const sorted = [...list].sort((a, b) => a.startedAt - b.startedAt);
      const isRunning = sorted.some((s) => s.status === 'running');
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const uid = first.userId || first.client || 'agent';
      const agentMeta = agentById.get(uid);
      const agentName = first.userDisplayName || agentMeta?.name || first.client || t('activity.defaultAgentName');
      const status: RunStory['status'] = isRunning ? 'running' : 'ok';
      const totalElapsed =
        last.finishedAt && first.startedAt
          ? Math.max(0, last.finishedAt - first.startedAt)
          : sorted.reduce((acc, s) => acc + (s.elapsedMs ?? 0), 0);

      stories.push({
        traceId: `orphan:${groupKey}`,
        userId: uid,
        client: first.client,
        agentName,
        agentColor: first.userColor || agentMeta?.color,
        title: first.traceTitle || formatActivitySummary(last, locale),
        status,
        startedAt: first.startedAt,
        elapsedMs: totalElapsed,
        stepCount: sorted.length,
        phases: [],
        stepsByPhase: new Map(),
        ungroupedSteps: sorted,
        allSteps: sorted,
        deliverables: collectDeliverables([], sorted),
      });
    }

    return stories.sort((a, b) => {
      if ((a.status === 'running') !== (b.status === 'running')) {
        return a.status === 'running' ? -1 : 1;
      }
      return b.startedAt - a.startedAt;
    });
  }, [agentById, entries, liveHierarchies, locale, outputByRel, selectedUserId, t]);

  function triggerCopy(key: string, text: string) {
    if (!text) return;
    void copyKey(key, text);
  }

  function buildRunCopyPayload(story: RunStory): string {
    const lines = [`# ${story.title} (${story.agentName})`];
    for (const s of story.allSteps) {
      lines.push(buildStepCopyText(s, formatActivitySummary(s, locale)));
    }
    return lines.join('\n\n').trim();
  }

  function renderRunDeliverables(story: RunStory): ReactNode {
    if (story.deliverables.length === 0) return null;
    const storySiblings: LiveWorkspaceOutput[] = story.deliverables.map((d) => {
      const hit = outputByRel.get(d.relPath);
      if (hit) return hit;
      return {
        path: d.rawPath,
        name: d.name,
        title: d.title,
        area: 'out',
        size: d.size,
        mtimeMs: d.mtimeMs ?? story.startedAt,
        isDirectory: false,
      };
    });

    const isDeliverablesExpanded = Boolean(expandedDeliverableRuns[story.traceId]);
    const visibleDeliverables = isDeliverablesExpanded
      ? story.deliverables
      : story.deliverables.slice(0, RUN_DELIVERABLES_PREVIEW_LIMIT);
    const hiddenDeliverablesCount = Math.max(
      0,
      story.deliverables.length - visibleDeliverables.length,
    );

    return (
      <div className="hi0-act-deliverables">
        {visibleDeliverables.map((item) => (
          <button
            key={item.relPath}
            type="button"
            className="hi0-act-deliverable"
            title={item.rawPath}
            onClick={(ev) => {
              const rect = ev.currentTarget.getBoundingClientRect();
              onOpenOutput(item.rawPath, storySiblings, {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              });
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
              <span className="hi0-act-deliverable__name">{item.title || item.name}</span>
              {item.size > 0 ? (
                <span className="hi0-act-deliverable__size">{formatByteSize(item.size)}</span>
              ) : null}
            </span>
            <ArrowUpRight size={13} className="hi0-act-deliverable__arrow" aria-hidden="true" />
          </button>
        ))}
        {hiddenDeliverablesCount > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="hi0-act-deliverable hi0-act-deliverable--overflow"
            data-action="deliverables-overflow"
            onClick={() => {
              if (onOpenOutputs) {
                onOpenOutputs();
              } else {
                setExpandedDeliverableRuns((prev) => ({ ...prev, [story.traceId]: true }));
              }
            }}
          >
            <span className="hi0-act-deliverable__overflow-label">
              {tp('activity.run.moreDeliverables', hiddenDeliverablesCount)}
            </span>
            <ArrowUpRight size={13} className="hi0-act-deliverable__arrow" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    );
  }

  function renderPrimaryRun(story: RunStory): ReactNode {
    const isRunning = story.status === 'running';
    const liveElapsedMs = isRunning
      ? Math.max(story.elapsedMs, nowTick - story.startedAt)
      : story.elapsedMs;
    const elapsedText = formatDurationMs(liveElapsedMs, isRunning);
    const startClock = formatClockTime(story.startedAt, false);

    const ringSegments = computeRingSegments(
      story.phases.length > 0 ? story.phases : story.allSteps,
    );
    const progressSummary =
      story.stepCount > 0
        ? tp('activity.run.steps', story.stepCount)
        : isRunning
          ? t('drawer.state.agentManaging')
          : tp('activity.run.steps', story.stepCount);

    return (
      <section key={story.traceId} className="hi0-act-primary" data-status={story.status}>
        <header className="hi0-act-primary__head">
          <div className="hi0-act-primary__heading">
            <h1 className="hi0-act-primary__title">{story.title}</h1>
            <div className="hi0-act-primary__sub">
              <span className="hi0-act-primary__agent">
                <AgentBrandMark id={story.userId} color={story.agentColor} size={14} colored />
                <span>{story.agentName}</span>
              </span>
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
              <span className="hi0-act-primary__elapsed" data-running={isRunning}>
                <RollingNumber value={elapsedText} />
              </span>
            ) : null}

            {isRunning ? (
              <RunCompletionRing
                segments={ringSegments}
                status="running"
                size={26}
                reducedMotion={reducedMotion}
              />
            ) : null}

            {story.allSteps.length > 0 ? (
              <SpamSafeCopyButton
                copied={Boolean(copiedKeys[`run:${story.traceId}`])}
                title={t('activity.run.copyLog')}
                reducedMotion={reducedMotion}
                onCopy={() => triggerCopy(`run:${story.traceId}`, buildRunCopyPayload(story))}
              />
            ) : null}
          </div>
        </header>

        {renderRunDeliverables(story)}

        <ActivityTimeline
          variant="full"
          runId={story.traceId}
          phases={story.phases}
          stepsByPhase={story.stepsByPhase}
          ungroupedSteps={story.ungroupedSteps}
          showSegments={true}
          copiedKeys={copiedKeys}
          onCopy={triggerCopy}
        />
      </section>
    );
  }

  function renderHistoryRun(story: RunStory): ReactNode {
    const isRunning = story.status === 'running';
    const open = isRunning || Boolean(expandedHistoryRuns[story.traceId]);
    const liveElapsedMs = isRunning
      ? Math.max(story.elapsedMs, nowTick - story.startedAt)
      : story.elapsedMs;
    const elapsedText = formatDurationMs(liveElapsedMs, isRunning);
    const startClock = formatClockTime(story.startedAt, false);

    return (
      <div key={story.traceId} className="hi0-act-history-item" data-open={open}>
        <button
          type="button"
          className="hi0-act-history-item__bar"
          aria-expanded={open}
          onClick={() =>
            setExpandedHistoryRuns((prev) => ({ ...prev, [story.traceId]: !open }))
          }
        >
          {isRunning ? (
            <PhaseStatusCircle status="running" size={18} reducedMotion={reducedMotion} />
          ) : null}
          <AgentBrandMark id={story.userId} color={story.agentColor} size={15} colored />
          <span className="hi0-act-history-item__title">{story.title}</span>

          <span className="hi0-act-history-item__meta">
            {story.deliverables.length > 0 ? (
              <span className="hi0-act-history-item__files">
                {tp('activity.run.deliverables', story.deliverables.length)}
              </span>
            ) : null}
            {startClock ? <span>{startClock}</span> : null}
            {elapsedText ? <span className="hi0-act-history-item__time">{elapsedText}</span> : null}
            <ChevronRight
              size={13.5}
              className="hi0-act-phase__chev"
              data-open={open}
              aria-hidden="true"
            />
          </span>
        </button>

        <AnimatePresence initial={false}>
          {open ? (
            <m.div
              key={`hist-body-${story.traceId}`}
              className="hi0-act-history-item__body"
              initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
              animate={reducedMotion ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
              transition={
                reducedMotion
                  ? { duration: 0.1 }
                  : {
                      height: EXPAND_SPRING,
                      opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                    }
              }
            >
              <div className="hi0-act-history-item__inner">
                {renderRunDeliverables(story)}
                <ActivityTimeline
                  variant="full"
                  runId={story.traceId}
                  phases={story.phases}
                  stepsByPhase={story.stepsByPhase}
                  ungroupedSteps={story.ungroupedSteps}
                  copiedKeys={copiedKeys}
                  onCopy={triggerCopy}
                />
              </div>
            </m.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  }

  const primaryStory = runStories[0] ?? null;
  const earlierStories = runStories.slice(1);
  const hasExternalSection = runStories.length > 0 || agents.length > 0;

  // Safety net: never show an empty "no tasks" pane while tasks exist in the sidebar.
  useEffect(() => {
    if (managedViewId !== null || selectedUserId !== null) return;
    if (galleryViewActive || queueViewActive || hasExternalSection) return;
    const preferred =
      enrichedSessions.find((s) => s.linkedOutputs.length > 0) ??
      enrichedSessions.find((s) => s.substantive) ??
      enrichedSessions[0];
    if (!preferred) return;
    autoSelectedOnceRef.current = true;
    setManagedViewId(preferred.sess.id);
    void managedActions.selectSession(preferred.sess.id);
  }, [
    enrichedSessions,
    galleryViewActive,
    hasExternalSection,
    managedActions.selectSession,
    managedViewId,
    queueViewActive,
    selectedUserId,
  ]);

  const activeManagedSessionId =
    managedViewId && managedViewId !== '__empty__' ? managedViewId : null;

  const activeManagedSession = useMemo(() => {
    if (!activeManagedSessionId) return null;
    return (
      managed.sessionDetails[activeManagedSessionId] ??
      managed.sessions.find((s) => s.id === activeManagedSessionId) ??
      null
    );
  }, [activeManagedSessionId, managed.sessionDetails, managed.sessions]);

  const activeHydrationEntry = activeManagedSessionId
    ? (managed.sessionHydrationById?.[activeManagedSessionId] ?? null)
    : null;

  const activeHydrationStatus =
    activeHydrationEntry?.status ??
    (activeManagedSession &&
    'messages' in activeManagedSession &&
    Array.isArray(activeManagedSession.messages)
      ? 'ready'
      : 'idle');

  const activeHydrationError = activeHydrationEntry?.error ?? null;

  const activeSearchMatchMeta =
    selectedMatchMeta && activeManagedSessionId && selectedMatchMeta.sessionId === activeManagedSessionId
      ? selectedMatchMeta
      : null;

  const activeManagedOutputs = useMemo(() => {
    if (!activeManagedSessionId) return [];
    return outputsBySession.get(activeManagedSessionId) ?? [];
  }, [activeManagedSessionId, outputsBySession]);

  const handleCreateManagedSession = async () => {
    setGalleryViewActive(false);
    setQueueViewActive(false);
    setHighlightMessageId(null);
    setSelectedMatchMeta(null);
    const created = await managedActions.createNewSession();
    if (created) {
      setManagedViewId(created.id);
    } else {
      setManagedViewId('__empty__');
    }
  };

  const activeQueueAndScheduleCount = useMemo(() => {
    const qCount = managed.queuedTasks.filter(
      (item) => item.status === 'queued' || item.status === 'paused' || item.status === 'running',
    ).length;
    const sCount = managed.schedules.filter(
      (item) => item.status === 'active' || item.status === 'paused',
    ).length;
    return qCount + sCount;
  }, [managed.queuedTasks, managed.schedules]);

  const renderRailButton = (opts: {
    key: string;
    active: boolean;
    icon: ReactNode;
    label: string;
    live?: boolean;
    onClick: () => void;
  }) => (
    <button
      key={opts.key}
      type="button"
      className="hi0-act-rail__item"
      data-active={opts.active}
      title={railCollapsed ? opts.label : undefined}
      aria-current={opts.active ? 'page' : undefined}
      onClick={opts.onClick}
    >
      {opts.active ? (
        <m.span
          layoutId="hi0-act-rail-active-pill"
          className="hi0-act-rail__pill"
          transition={reducedMotion ? { duration: 0 } : PILL_SPRING}
          aria-hidden="true"
        />
      ) : null}

      <span className="hi0-act-rail__icon-wrap">
        {opts.icon}
        {railCollapsed ? <VisuallyHidden>{opts.label}</VisuallyHidden> : null}
        {railCollapsed && opts.live ? (
          <StatusBadge
            className="hi0-act-rail__pip hi0-act-rail__pip--overlay"
            label={t('activity.rail.liveStatus')}
          />
        ) : null}
      </span>

      <AnimatePresence initial={false}>
        {!railCollapsed ? (
          <m.span
            key="label"
            className="hi0-act-rail__label-row"
            initial={reducedMotion ? false : { opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, x: -6 }}
            transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
          >
            <span className="hi0-act-rail__label">{opts.label}</span>
            {opts.live ? (
              <StatusBadge
                className="hi0-act-rail__pip"
                label={t('activity.rail.liveStatus')}
              />
            ) : null}
          </m.span>
        ) : null}
      </AnimatePresence>
    </button>
  );

  return (
    <div ref={shellRef} className="hi0-act-shell" data-collapsed={railCollapsed}>
      <m.aside
        className="hi0-act-rail"
        aria-label={t('activity.historyPanel.title')}
        initial={false}
        animate={{ width: railCollapsed ? 56 : 268 }}
        transition={reducedMotion ? { duration: 0 } : RAIL_SPRING}
      >
        {!railCollapsed ? (
          <div className="hi0-act-rail__controls">
            <div className="hi0-act-rail__search">
              <Search size={13} className="hi0-act-rail__search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                className="hi0-act-rail__search-input"
                value={searchQuery}
                placeholder={t('activity.historyPanel.searchPlaceholder')}
                aria-label={t('activity.historyPanel.searchPlaceholder')}
                onChange={(ev) => {
                  setSearchQuery(ev.target.value);
                  setSearchLimit(INITIAL_SEARCH_LIMIT);
                }}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="hi0-act-rail__search-clear hi0-icon-hit-24"
                  aria-label={t('desktop.launcher.clearSearchAria')}
                  onClick={() => {
                    setSearchQuery('');
                    setSearchLimit(INITIAL_SEARCH_LIMIT);
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="hi0-act-rail__filter-bar">
              <div className="hi0-act-rail__seg" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'tasks'}
                  className="hi0-act-rail__seg-btn"
                  data-active={taskFilter === 'tasks' ? 'true' : 'false'}
                  onClick={() => setTaskFilter('tasks')}
                >
                  <span>{t('activity.historyPanel.filterTasks')}</span>
                  {substantiveCount > 0 ? (
                    <span className="hi0-act-rail__seg-count tabular-nums">
                      {substantiveCount}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'all'}
                  className="hi0-act-rail__seg-btn"
                  data-active={taskFilter === 'all' ? 'true' : 'false'}
                  onClick={() => setTaskFilter('all')}
                >
                  <span>{t('activity.historyPanel.filterAll')}</span>
                  {enrichedSessions.length > 0 ? (
                    <span className="hi0-act-rail__seg-count tabular-nums">
                      {enrichedSessions.length}
                    </span>
                  ) : null}
                </button>
              </div>

              <Tooltip content={t('activity.managed.newSession')}>
                <button
                  type="button"
                  className="hi0-act-rail__new-btn"
                  aria-label={t('activity.managed.newSession')}
                  onClick={() => void handleCreateManagedSession()}
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          </div>
        ) : null}

        <LayoutGroup id="hi0-act-rail-nav">
          <nav className="hi0-act-rail__group">
            {railCollapsed
              ? renderRailButton({
                  key: 'expand-rail',
                  active: false,
                  icon: <PanelLeftOpen size={15} strokeWidth={1.9} aria-hidden="true" />,
                  label: t('activity.historyPanel.expandSidebar'),
                  onClick: () => setManualCollapsed(false),
                })
              : null}

            {renderRailButton({
              key: 'outputs-gallery',
              active: galleryViewActive,
              icon: <FolderOutput size={15} strokeWidth={1.9} aria-hidden="true" />,
              label: `${t('apps.files')}${unifiedOutputsCount > 0 ? ` (${unifiedOutputsCount})` : ''}`,
              onClick: () => {
                setQueueViewActive(false);
                setGalleryViewActive(true);
              },
            })}

            {renderRailButton({
              key: 'queue-schedules',
              active: queueViewActive,
              icon: <CalendarClock size={15} strokeWidth={1.9} aria-hidden="true" />,
              label: `${t('activity.queue.railLabel')}${activeQueueAndScheduleCount > 0 ? ` (${activeQueueAndScheduleCount})` : ''}`,
              live: managed.queuedTasks.some((item) => item.status === 'running'),
              onClick: () => {
                setGalleryViewActive(false);
                setQueueViewActive(true);
                void managedActions.refreshQueue();
              },
            })}

            <div className="hi0-act-rail__divider" aria-hidden="true" />

            {/* Full-text FTS5 Message Matches (when searching) */}
            {!railCollapsed &&
            trimmedSearchQuery &&
            (searchingMessages || messageMatches.length > 0 || searchError !== null) ? (
              <div className="hi0-act-rail__bucket hi0-act-rail__matches">
                <div className="hi0-act-rail__bucket-head">
                  <span className="hi0-act-rail__bucket-title-group">
                    <span className="hi0-act-rail__bucket-label">
                      {t('activity.historyPanel.messageMatches')}
                    </span>
                    {searchingMessages && messageMatches.length > 0 ? (
                      <span className="hi0-act-rail__updating" role="status" aria-live="polite">
                        {t('activity.historyPanel.updatingMatches')}
                      </span>
                    ) : null}
                  </span>
                  {messageMatches.length > 0 ? (
                    <span className="hi0-act-rail__bucket-count tabular-nums">
                      {searchHasMore ? `${messageMatches.length}+` : messageMatches.length}
                    </span>
                  ) : null}
                </div>
                {searchingMessages && messageMatches.length === 0 ? (
                  <div className="hi0-act-rail__searching">
                    {t('activity.historyPanel.searchingMessages')}
                  </div>
                ) : null}
                {messageMatches.length > 0 ? (
                  <div
                    className="hi0-act-rail__match-list"
                    aria-busy={searchingMessages ? 'true' : undefined}
                    data-stale={searchingMessages ? 'true' : 'false'}
                  >
                    {messageMatches.map((item) => {
                      const isMatchActive =
                        !galleryViewActive &&
                        !queueViewActive &&
                        managedViewId === item.sessionId &&
                        highlightMessageId === item.messageId;
                      const roleLabel =
                        item.role === 'user'
                          ? t('activity.managed.roleUser')
                          : item.role === 'system'
                            ? t('activity.managed.roleSystem')
                            : t('activity.managed.roleAssistant');
                      const matchTime = formatClockTime(item.createdAt, false);
                      const segments = splitSnippetHighlights(item.snippet, settledSearchQuery);
                      return (
                        <ChromeButton
                          key={`match-${item.sessionId}-${item.messageId}-${item.seq}`}
                          type="button"
                          className="hi0-act-match-row"
                          data-active={isMatchActive ? 'true' : 'false'}
                          data-session-id={item.sessionId}
                          data-message-id={item.messageId}
                          aria-current={isMatchActive ? 'true' : undefined}
                          disabled={searchingMessages}
                          onClick={() => handleSelectMessageMatch(item)}
                        >
                          <span className="hi0-act-match-row__title">{item.sessionTitle}</span>
                          <span className="hi0-act-match-row__meta">
                            {matchTime ? `${roleLabel} · ${matchTime}` : roleLabel}
                          </span>
                          <span className="hi0-act-match-row__snippet">
                            {segments.map((seg, idx) =>
                              seg.match ? (
                                <mark key={idx} className="hi0-act-match-row__mark">
                                  {seg.text}
                                </mark>
                              ) : (
                                <span key={idx}>{seg.text}</span>
                              ),
                            )}
                          </span>
                        </ChromeButton>
                      );
                    })}
                  </div>
                ) : null}
                {searchError !== null ? (
                  <div className="hi0-act-rail__search-error" role="alert">
                    <p className="hi0-act-rail__search-error-text">
                      {searchError === 'unauthorized'
                        ? t('activity.historyPanel.searchErrorAuth')
                        : t('activity.historyPanel.searchErrorFailed')}
                    </p>
                    <ChromeButton
                      type="button"
                      className="hi0-act-rail__retry-btn"
                      onClick={() => setSearchRetryNonce((n) => n + 1)}
                    >
                      <RotateCw size={12} aria-hidden="true" />
                      <span>{t('activity.historyPanel.searchRetry')}</span>
                    </ChromeButton>
                  </div>
                ) : null}
                {searchHasMore &&
                searchLimit < MAX_SEARCH_LIMIT &&
                searchError === null &&
                messageMatches.length > 0 ? (
                  <ChromeButton
                    type="button"
                    className="hi0-act-rail__show-more"
                    disabled={searchingMessages}
                    onClick={() =>
                      setSearchLimit((prev) => Math.min(MAX_SEARCH_LIMIT, prev + SEARCH_LIMIT_STEP))
                    }
                  >
                    {t('activity.historyPanel.showMoreMatches')}
                  </ChromeButton>
                ) : null}
                {groupedSessions.length > 0 && !railCollapsed ? (
                  <div className="hi0-act-rail__divider" aria-hidden="true" />
                ) : null}
              </div>
            ) : null}

            {/* Grouped Historical Tasks (Built-in Agent Sessions) */}
            {groupedSessions.length > 0 && !railCollapsed ? (
              <>
                {!railCollapsed && trimmedSearchQuery ? (
                  <div className="hi0-act-rail__bucket-head">
                    <span className="hi0-act-rail__bucket-label">
                      {t('activity.historyPanel.matchingTasks')}
                    </span>
                    <span className="hi0-act-rail__bucket-count tabular-nums">
                      {filteredSessions.length}
                    </span>
                  </div>
                ) : null}
                {groupedSessions.map((group) => (
                  <div key={group.id} className="hi0-act-rail__bucket">
                    {!railCollapsed && !trimmedSearchQuery ? (
                      <div className="hi0-act-rail__bucket-label">{group.label}</div>
                    ) : null}
                    {group.items.map(({ sess, displayTitle, linkedOutputs }) => {
                      const isLive =
                        sess.status === 'running' ||
                        sess.status === 'waiting_question' ||
                        sess.status === 'waiting_human';
                      const isActive = !galleryViewActive && !queueViewActive && managedViewId === sess.id;
                      const clock = formatClockTime(sess.updatedAt || sess.createdAt, false);
                      const statusKey = isLive
                        ? 'running'
                        : sess.status === 'error'
                          ? 'error'
                          : linkedOutputs.length > 0
                            ? 'delivered'
                            : 'idle';

                      return (
                        <button
                          key={`task-${sess.id}`}
                          type="button"
                          className="hi0-act-task-row"
                          data-active={isActive ? 'true' : 'false'}
                          title={railCollapsed ? displayTitle : undefined}
                          aria-current={isActive ? 'page' : undefined}
                          onClick={() => {
                            setGalleryViewActive(false);
                            setQueueViewActive(false);
                            setHighlightMessageId(null);
                            setSelectedMatchMeta(null);
                            setManagedViewId(sess.id);
                            void managedActions.selectSession(sess.id);
                          }}
                        >
                          {isActive ? (
                            <m.span
                              layoutId="hi0-act-rail-active-pill"
                              className="hi0-act-rail__pill"
                              transition={reducedMotion ? { duration: 0 } : PILL_SPRING}
                              aria-hidden="true"
                            />
                          ) : null}

                          <span className="hi0-act-task-row__dot-wrap" aria-hidden="true">
                            <span className="hi0-act-task-row__dot" data-status={statusKey} />
                          </span>

                          {!railCollapsed ? (
                            <span className="hi0-act-task-row__content">
                              <span className="hi0-act-task-row__title">{displayTitle}</span>
                              <span className="hi0-act-task-row__sub">
                                {clock ? <span>{clock}</span> : null}
                                {linkedOutputs.length > 0 ? (
                                  <span className="hi0-act-task-row__outs tabular-nums">
                                    {tp('activity.run.deliverables', linkedOutputs.length)}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </>
            ) : !railCollapsed && !searchingMessages && !searchError && messageMatches.length === 0 ? (
              <div className="hi0-act-rail__empty">
                {trimmedSearchQuery
                  ? t('activity.historyPanel.noMatch')
                  : t('activity.historyPanel.emptyTasks')}
              </div>
            ) : null}

            {/* External MCP Agent Execution Runs */}
            {hasExternalSection ? (
              <>
                <div className="hi0-act-rail__divider" aria-hidden="true" />
                {!railCollapsed ? (
                  <div className="hi0-act-rail__bucket-label">
                    {t('activity.historyPanel.externalSection')}
                  </div>
                ) : null}

                {renderRailButton({
                  key: 'all-activity',
                  active: !galleryViewActive && !queueViewActive && managedViewId === null && selectedUserId === null,
                  icon: <Activity size={15} strokeWidth={1.9} aria-hidden="true" />,
                  label: t('activity.stream.allActivity'),
                  live: anyRunning && (galleryViewActive || queueViewActive || managedViewId !== null || selectedUserId !== null),
                  onClick: () => {
                    setGalleryViewActive(false);
                    setQueueViewActive(false);
                    setManagedViewId(null);
                    setSelectedUserId(null);
                  },
                })}

                {agents.map((agent) =>
                  renderRailButton({
                    key: `agent-${agent.id}`,
                    active: !galleryViewActive && !queueViewActive && managedViewId === null && selectedUserId === agent.id,
                    icon: <AgentBrandMark id={agent.id} color={agent.color} size={15} colored />,
                    label: agent.name,
                    live: agent.working,
                    onClick: () => {
                      setGalleryViewActive(false);
                      setQueueViewActive(false);
                      setManagedViewId(null);
                      setSelectedUserId((cur) =>
                        managedViewId === null && cur === agent.id ? null : agent.id,
                      );
                    },
                  }),
                )}
              </>
            ) : null}
          </nav>
        </LayoutGroup>
      </m.aside>

      <section
        className="hi0-act-sheet"
        aria-label={
          galleryViewActive
            ? t('apps.files')
            : queueViewActive
              ? t('activity.queue.title')
              : t('apps.activity')
        }
        style={{ '--hi0-sheet-pad': railCollapsed ? '28px' : '34px' } as CSSProperties}
      >
        {galleryViewActive ? (
          <SurfaceErrorBoundary
            surfaceName={t('apps.files')}
            presentation="inline"
            resetKey={`gallery:${galleryFocusSignal ?? 0}`}
          >
            <OutputsGalleryView
              outputs={recentOutputs}
              searchFocusSignal={searchFocusSignal}
              onOpenOutput={onOpenOutput}
              onCreateSession={() => void handleCreateManagedSession()}
            />
          </SurfaceErrorBoundary>
        ) : queueViewActive ? (
          <div className="hi0-act-sheet__scroll">
            <SurfaceErrorBoundary
              surfaceName={t('activity.queue.title')}
              presentation="inline"
              resetKey={queueViewActive ? 'queue' : ''}
            >
              <ManagedQueueScheduleView
                queuedTasks={managed.queuedTasks}
                schedules={managed.schedules}
                blockedByHumanLock={managed.queueBlockedByHumanLock}
                lastError={managed.lastError}
                onRefresh={managedActions.refreshQueue}
                onEnqueueTask={managedActions.enqueueTask}
                onUpdateQueuedTask={managedActions.updateQueuedTask}
                onDeleteQueuedTask={managedActions.deleteQueuedTask}
                onCreateSchedule={managedActions.createSchedule}
                onUpdateSchedule={managedActions.updateSchedule}
                onDeleteSchedule={managedActions.deleteSchedule}
                onOpenSession={(sessionId) => {
                  setQueueViewActive(false);
                  setGalleryViewActive(false);
                  setHighlightMessageId(null);
                  setSelectedMatchMeta(null);
                  setManagedViewId(sessionId);
                  void managedActions.selectSession(sessionId);
                }}
              />
            </SurfaceErrorBoundary>
          </div>
        ) : (
        <div className="hi0-act-sheet__scroll">
          <AnimatePresence mode="wait" initial={false}>
            <m.div
              key={
                managedViewId !== null
                  ? `pane-managed-${managedViewId}`
                  : `pane-activity-${selectedUserId ?? 'all'}`
              }
              className="hi0-act-flow"
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
              transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
            >
              {managedViewId !== null ? (
                <SurfaceErrorBoundary
                  surfaceName={t('apps.activity')}
                  presentation="inline"
                  resetKey={managedViewId ?? ''}
                >
                  <ManagedSessionDetailViewWithStreaming
                    configured={managed.configured}
                    sessionId={activeManagedSessionId}
                    session={activeManagedSession}
                    hydrationStatus={activeHydrationStatus}
                    hydrationError={activeHydrationError}
                    searchMatchMeta={activeSearchMatchMeta}
                    taskOutputs={activeManagedOutputs}
                    outputsByRel={outputByRel}
                    sending={managed.sending}
                    lastError={managed.lastError}
                    highlightMessageId={highlightMessageId}
                    highlightJumpSeq={highlightJumpSeq}
                    onRetryHydration={
                      activeManagedSessionId
                        ? () => {
                            void managedActions.ensureSessionHydrated(activeManagedSessionId, {
                              force: true,
                            });
                          }
                        : undefined
                    }
                    onOpenOutput={onOpenOutput}
                    onCreateSession={handleCreateManagedSession}
                    onRerunSession={async (promptText) => {
                      const created = await managedActions.createNewSession();
                      if (!created) return;
                      setManagedViewId(created.id);
                      void managedActions.sendPrompt(promptText, 'prompt', { sessionId: created.id });
                    }}
                    onDeleteSession={async (id) => {
                      const ok = await managedActions.deleteSession(id);
                      if (ok) {
                        setMessageMatches((prev) => prev.filter((item) => item.sessionId !== id));
                        if (managedViewId === id) {
                          setHighlightMessageId(null);
                        }
                        const nextFirst = managed.sessions.find((s) => s.id !== id);
                        setManagedViewId(nextFirst ? nextFirst.id : '__empty__');
                        if (nextFirst) {
                          void managedActions.selectSession(nextFirst.id);
                        }
                      }
                    }}
                    onSendPrompt={(text, mode, sid, images) =>
                      managedActions.sendPrompt(text, mode, {
                        sessionId: sid,
                        ...(images && images.length > 0 ? { images } : {}),
                      })
                    }
                    onSteer={(text, sid) => managedActions.steer(text, sid)}
                    onCancel={(sid) => managedActions.cancel(sid)}
                    onAnswerQuestion={(reqId, answers, action, sid) =>
                      managedActions.answerQuestion(reqId, answers, action, sid)
                    }
                    onUpdateBudget={(sid, budget) => managedActions.updateSessionBudget(sid, budget)}
                    onOpenAgentSettings={onOpenAgentSettings}
                  />
                </SurfaceErrorBoundary>
              ) : primaryStory ? (
                <>
                  {renderPrimaryRun(primaryStory)}

                  {earlierStories.length > 0 ? (
                    <section className="hi0-act-history" aria-label={t('activity.history.earlier')}>
                      <div className="hi0-act-history__head">
                        <span>{t('activity.history.earlier')}</span>
                      </div>
                      <div className="hi0-act-history__list">
                        {earlierStories.map((story) => renderHistoryRun(story))}
                      </div>
                    </section>
                  ) : null}
                </>
              ) : (
                <div className="hi0-act-empty">
                  <p className="hi0-act-empty__title">{t('activity.historyPanel.emptyTasks')}</p>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                    {onUploadFiles ? (
                      <button
                        type="button"
                        className="hi0-act-empty__action"
                        disabled={uploadingFiles}
                        onClick={onUploadFiles}
                      >
                        <Upload size={14} aria-hidden="true" />
                        <span>{t('outputs.upload.button')}</span>
                      </button>
                    ) : null}
                    {mcpStore.connectedCount === 0 && onOpenMcpSettings ? (
                      <button
                        type="button"
                        className="hi0-act-empty__action"
                        onClick={onOpenMcpSettings}
                      >
                        <PlugZap size={14} aria-hidden="true" />
                        <span>{t('activity.historyPanel.connectApps')}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              )}
            </m.div>
          </AnimatePresence>
        </div>
        )}
      </section>
    </div>
  );
}
