import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';
import { Activity, ArrowUpRight, Bot, ChevronRight, MessageSquare, PlugZap, Plus } from 'lucide-react';
import { Button, Tooltip } from '../ui';
import { ManagedSessionDetailView } from '../managed-agent/ManagedSessionDetailView';
import { useManagedAgent } from '../managed-agent/useManagedAgent';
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
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { classifyWorkspaceFile, type DeliverableKind } from '../lib/file-types';
import { buildOutputThumbUrl, normalizeWorkspaceRel } from '../lib/outputs-model';
import { BUILTIN_AGENT_META, type BuiltinClientId } from '../onboarding/ai-agents';
import { useMcpClientsLease } from '../stores/mcp-clients-store';
import {
  formatByteSize,
  formatClockTime,
  selectRegisteredActivityAgents,
} from './activity-helpers';

export interface Hi0ActivityAppProps {
  entries: LiveActivityEntry[];
  liveHierarchies?: LiveActivityHierarchy[];
  recentOutputs: LiveWorkspaceOutput[];
  initialManagedSessionId?: string | null;
  onOpenOutput: (path: string) => void;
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
  if (entry.outputTail) parts.push(entry.outputTail.trim());
  if (entry.resultPreview) parts.push(entry.resultPreview.trim());
  if (entry.errorMessage) parts.push(`ERROR: ${entry.errorMessage}`);
  return parts.filter(Boolean).join('\n\n').trim();
}

/**
 * Pure Activity & Deliverables Window.
 * AI Apps (MCP) and Resources & Network settings live in SettingsModal.
 */
export function Hi0ActivityApp({
  entries,
  liveHierarchies = [],
  recentOutputs,
  initialManagedSessionId = null,
  onOpenOutput,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: Hi0ActivityAppProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const copyTimersRef = useRef<Record<string, number>>({});

  const mcpStore = useMcpClientsLease(true);
  const managed = useManagedAgent(true);

  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [managedViewId, setManagedViewId] = useState<string | null>(() => initialManagedSessionId);
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const [autoNarrow, setAutoNarrow] = useState(false);

  useEffect(() => {
    if (!initialManagedSessionId) return;
    setManagedViewId(initialManagedSessionId);
    if (initialManagedSessionId !== '__empty__') {
      void managed.selectSession(initialManagedSessionId);
    }
  }, [initialManagedSessionId, managed.selectSession]);

  const [expandedHistoryRuns, setExpandedHistoryRuns] = useState<Record<string, boolean>>({});
  const [copiedKeys, setCopiedKeys] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());

  const railCollapsed = manualCollapsed ?? autoNarrow;

  useEffect(() => {
    return () => {
      for (const timerId of Object.values(copyTimersRef.current)) {
        window.clearTimeout(timerId);
      }
    };
  }, []);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((items) => {
      const w = items[0]?.contentRect.width ?? 900;
      const narrow = w < 680;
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
    void navigator.clipboard?.writeText(text).catch(() => null);
    if (copyTimersRef.current[key]) window.clearTimeout(copyTimersRef.current[key]);
    setCopiedKeys((prev) => ({ ...prev, [key]: true }));
    copyTimersRef.current[key] = window.setTimeout(() => {
      setCopiedKeys((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      delete copyTimersRef.current[key];
    }, 1500);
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
    return (
      <div className="hi0-act-deliverables">
        {story.deliverables.slice(0, 8).map((item) => (
          <button
            key={item.relPath}
            type="button"
            className="hi0-act-deliverable"
            title={item.rawPath}
            onClick={() => onOpenOutput(item.rawPath)}
          >
            {item.isImage ? (
              <span className="hi0-act-deliverable__thumb">
                <img
                  src={buildOutputThumbUrl(item.relPath, item.mtimeMs, 160)}
                  alt=""
                  loading="lazy"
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
            <motion.div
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
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  }

  const primaryStory = runStories[0] ?? null;
  const earlierStories = runStories.slice(1);

  const activeManagedSession = useMemo(() => {
    if (!managedViewId || managedViewId === '__empty__') return null;
    return (
      managed.sessionDetails[managedViewId] ??
      managed.sessions.find((s) => s.id === managedViewId) ??
      null
    );
  }, [managedViewId, managed.sessionDetails, managed.sessions]);

  const activeManagedStreaming =
    managedViewId && managedViewId !== '__empty__'
      ? (managed.streamingBySession[managedViewId] ?? null)
      : null;

  const handleCreateManagedSession = async () => {
    const created = await managed.createNewSession();
    if (created) {
      setManagedViewId(created.id);
    } else {
      setManagedViewId('__empty__');
    }
  };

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
        <motion.span
          layoutId="hi0-act-rail-active-pill"
          className="hi0-act-rail__pill"
          transition={reducedMotion ? { duration: 0 } : PILL_SPRING}
          aria-hidden="true"
        />
      ) : null}

      <span className="hi0-act-rail__icon-wrap">
        {opts.icon}
        {railCollapsed && opts.live ? (
          <span className="hi0-act-rail__pip hi0-act-rail__pip--overlay" aria-hidden="true" />
        ) : null}
      </span>

      <AnimatePresence initial={false}>
        {!railCollapsed ? (
          <motion.span
            key="label"
            className="hi0-act-rail__label-row"
            initial={reducedMotion ? false : { opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, x: -6 }}
            transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
          >
            <span className="hi0-act-rail__label">{opts.label}</span>
            {opts.live ? <span className="hi0-act-rail__pip" aria-hidden="true" /> : null}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </button>
  );

  return (
    <div ref={shellRef} className="hi0-act-shell" data-collapsed={railCollapsed}>
      <motion.aside
        className="hi0-act-rail"
        aria-label={t('activity.rail.aria')}
        initial={false}
        animate={{ width: railCollapsed ? 56 : 212 }}
        transition={reducedMotion ? { duration: 0 } : RAIL_SPRING}
      >
        <LayoutGroup id="hi0-act-rail-nav">
          <nav className="hi0-act-rail__group">
            {renderRailButton({
              key: 'all-activity',
              active: managedViewId === null && selectedUserId === null,
              icon: <Activity size={15.5} strokeWidth={1.9} aria-hidden="true" />,
              label: t('activity.stream.allActivity'),
              live: anyRunning && (managedViewId !== null || selectedUserId !== null),
              onClick: () => {
                setManagedViewId(null);
                setSelectedUserId(null);
              },
            })}

            {agents.map((agent) =>
              renderRailButton({
                key: `agent-${agent.id}`,
                active: managedViewId === null && selectedUserId === agent.id,
                icon: <AgentBrandMark id={agent.id} color={agent.color} size={15.5} colored />,
                label: agent.name,
                live: agent.working,
                onClick: () => {
                  setManagedViewId(null);
                  setSelectedUserId((cur) =>
                    managedViewId === null && cur === agent.id ? null : agent.id,
                  );
                },
              }),
            )}

            <div className="hi0-act-rail__divider" aria-hidden="true" />

            {!railCollapsed ? (
              <div className="hi0-act-rail__section-head">
                <span className="hi0-act-rail__section-title">
                  {t('activity.managed.section')}
                </span>
                <Tooltip content={t('activity.managed.newSession')}>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('activity.managed.newSession')}
                    onClick={() => void handleCreateManagedSession()}
                  >
                    <Plus size={13} aria-hidden="true" />
                  </Button>
                </Tooltip>
              </div>
            ) : null}

            {managed.sessions.length > 0
              ? managed.sessions.slice(0, 24).map((sess) => {
                  const isLive =
                    sess.status === 'running' ||
                    sess.status === 'waiting_question' ||
                    sess.status === 'waiting_human';
                  return renderRailButton({
                    key: `managed-${sess.id}`,
                    active: managedViewId === sess.id,
                    icon: <MessageSquare size={15} strokeWidth={1.85} aria-hidden="true" />,
                    label: sess.title.trim() || t('activity.managed.untitled'),
                    live: isLive,
                    onClick: () => {
                      setManagedViewId(sess.id);
                      void managed.selectSession(sess.id);
                    },
                  });
                })
              : renderRailButton({
                  key: 'managed-empty',
                  active: managedViewId !== null,
                  icon: <Bot size={15.5} strokeWidth={1.85} aria-hidden="true" />,
                  label: t('activity.managed.section'),
                  onClick: () => setManagedViewId('__empty__'),
                })}
          </nav>
        </LayoutGroup>
      </motion.aside>

      <main
        className="hi0-act-sheet"
        style={{ '--hi0-sheet-pad': railCollapsed ? '28px' : '34px' } as CSSProperties}
      >
        <div className="hi0-act-sheet__scroll">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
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
                <ManagedSessionDetailView
                  configured={managed.configured}
                  session={activeManagedSession}
                  streaming={activeManagedStreaming}
                  sending={managed.sending}
                  lastError={managed.lastError}
                  onCreateSession={handleCreateManagedSession}
                  onDeleteSession={async (id) => {
                    const ok = await managed.deleteSession(id);
                    if (ok) {
                      const nextFirst = managed.sessions.find((s) => s.id !== id);
                      setManagedViewId(nextFirst ? nextFirst.id : '__empty__');
                      if (nextFirst) {
                        void managed.selectSession(nextFirst.id);
                      }
                    }
                  }}
                  onSendPrompt={(text, mode, sid) =>
                    managed.sendPrompt(text, mode, { sessionId: sid })
                  }
                  onSteer={(text, sid) => managed.steer(text, sid)}
                  onCancel={(sid) => managed.cancel(sid)}
                  onAnswerQuestion={(reqId, answers, action, sid) =>
                    managed.answerQuestion(reqId, answers, action, sid)
                  }
                  onOpenAgentSettings={onOpenAgentSettings}
                />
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
                  <p className="hi0-act-empty__title">{t('activity.stream.emptyAll')}</p>
                  {mcpStore.connectedCount === 0 && onOpenMcpSettings ? (
                    <button
                      type="button"
                      className="hi0-act-empty__action"
                      onClick={onOpenMcpSettings}
                    >
                      <PlugZap size={14} aria-hidden="true" />
                      <span>{t('settings.cat.mcp')}</span>
                    </button>
                  ) : null}
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </main>
    </div>
  );
}
