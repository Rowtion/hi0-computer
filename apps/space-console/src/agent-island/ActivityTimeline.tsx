import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, LayoutGroup, m, useReducedMotion } from 'motion/react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Terminal,
} from 'lucide-react';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
} from '../types/activity';
import { formatDuration, useI18n, type LocaleId } from '../i18n';
import {
  formatActivitySummary,
  formatMcpToolName,
  localizePhaseTitle,
} from '../lib/activity-summary';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { BUILTIN_AGENT_META, type BuiltinClientId } from '../onboarding/ai-agents';
import {
  useActivityEntries,
  useActivityOutputTail,
  useLiveHierarchies,
} from '../stores/activity-store';
import { Tabs, ToggleButton } from '../ui';
import { MorphingLabel, RollingNumber } from './MotionPrimitives';
import { PhaseKindIcon, PhaseStatusCircle, RunCompletionRing } from './PhaseGlyphs';
import './activity-hierarchy.css';

const PILL_SPRING = { type: 'spring' as const, stiffness: 480, damping: 35, mass: 0.72 };
const EXPAND_SPRING = { type: 'spring' as const, stiffness: 380, damping: 34, mass: 0.78 };

type ConsolePaneTab = 'output' | 'script';

interface AnsiSpan {
  text: string;
  color?: string;
  bold?: boolean;
}

function StreamingConsolePre({
  running,
  tailLen,
  children,
}: {
  running: boolean;
  tailLen: number;
  children: ReactNode;
}) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    const el = preRef.current;
    if (!el || !running || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [running, tailLen]);

  return (
    <pre
      ref={preRef}
      className="hi0-act-console__pre"
      onScroll={() => {
        const el = preRef.current;
        if (!el) return;
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        pinnedRef.current = distFromBottom <= 28;
      }}
    >
      {children}
    </pre>
  );
}

const ANSI_SGR_RE = /\x1b\[([0-9;]*)m/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_OTHER_RE = /\x1b\[[0-9;?]*[A-LN-Za-z]/g;

const ANSI_VAR_MAP: Record<number, string> = {
  30: 'var(--hi0-ink-tertiary, #616775)',
  31: 'var(--hi0-danger, #c93838)',
  32: 'var(--hi0-success, #16803f)',
  33: 'var(--hi0-warning, #b5660a)',
  34: 'var(--hi0-accent, #1868c4)',
  35: '#8b5cf6',
  36: '#0891b2',
  37: 'var(--hi0-ink, #1c1f26)',
  90: 'var(--hi0-ink-tertiary, #616775)',
  91: 'var(--hi0-danger, #e5484d)',
  92: 'var(--hi0-success, #2bc268)',
  93: 'var(--hi0-warning, #d97706)',
  94: 'var(--hi0-accent, #3888f0)',
  95: '#a78bfa',
  96: '#06b6d4',
  97: 'var(--hi0-ink-strong, #111318)',
};

function parseAnsiSpans(input: string): AnsiSpan[] {
  if (!input) return [];
  const cleaned = input.replace(ANSI_OSC_RE, '').replace(ANSI_OTHER_RE, '');
  const spans: AnsiSpan[] = [];
  let lastIdx = 0;
  let color: string | undefined;
  let bold = false;
  let match: RegExpExecArray | null;
  ANSI_SGR_RE.lastIndex = 0;

  while ((match = ANSI_SGR_RE.exec(cleaned)) !== null) {
    if (match.index > lastIdx) {
      spans.push({ text: cleaned.slice(lastIdx, match.index), color, bold });
    }
    const codes = (match[1] || '0')
      .split(';')
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
    for (const code of codes) {
      if (code === 0) {
        color = undefined;
        bold = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 22) {
        bold = false;
      } else if (code === 39) {
        color = undefined;
      } else if (ANSI_VAR_MAP[code]) {
        color = ANSI_VAR_MAP[code];
      }
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < cleaned.length) {
    spans.push({ text: cleaned.slice(lastIdx), color, bold });
  }
  return spans;
}

function formatClockElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

export function formatDurationMs(
  ms?: number,
  running = false,
  localeOverride?: LocaleId,
): string {
  return formatDuration(ms, { running }, localeOverride);
}

export function computeRingSegments(
  items: ReadonlyArray<{ status: 'running' | 'ok' | 'error' | 'blocked' }>,
): Array<'done' | 'active' | 'error' | 'pending'> {
  return items.slice(-8).map((p) => (p.status === 'running' ? 'active' : 'done'));
}

function phaseSegmentStatus(
  status: LiveTracePhase['status'],
): 'active' | 'error' | 'blocked' | 'done' {
  return status === 'running' ? 'active' : 'done';
}

export function SpamSafeCopyButton({
  copied,
  label,
  title,
  compact = false,
  reducedMotion,
  onCopy,
}: {
  copied: boolean;
  label?: string;
  title: string;
  compact?: boolean;
  reducedMotion: boolean;
  onCopy: () => void;
}) {
  return (
    <button
      type="button"
      className={compact ? 'hi0-act-copy-btn hi0-act-copy-btn--compact' : 'hi0-act-copy-btn'}
      data-copied={copied}
      title={title}
      aria-label={title}
      onClick={(ev) => {
        ev.stopPropagation();
        onCopy();
      }}
    >
      <AnimatePresence mode="wait" initial={false}>
        {copied ? (
          <m.span
            key="copied"
            className="hi0-act-copy-btn__glyph"
            initial={reducedMotion ? false : { scale: 0.72, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={reducedMotion ? undefined : { scale: 0.72, opacity: 0 }}
            transition={{ duration: 0.14 }}
            aria-hidden="true"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <m.path
                d="M2.9 7.3L5.6 10L11.1 4.2"
                stroke="currentColor"
                strokeWidth="1.85"
                strokeLinecap="round"
                strokeLinejoin="round"
                initial={reducedMotion ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              />
            </svg>
          </m.span>
        ) : (
          <m.span
            key="idle"
            className="hi0-act-copy-btn__glyph"
            initial={reducedMotion ? false : { scale: 0.85, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={reducedMotion ? undefined : { scale: 0.85, opacity: 0 }}
            transition={{ duration: 0.12 }}
            aria-hidden="true"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
              <path
                d="M2.8 9.2V3.6C2.8 3.16 3.16 2.8 3.6 2.8H9.2"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
              />
            </svg>
          </m.span>
        )}
      </AnimatePresence>
      {label ? <span>{label}</span> : null}
    </button>
  );
}

function AgentAvatarSmall({
  userId,
  client,
  color,
}: {
  userId?: string;
  client: string;
  color?: string;
}) {
  const key = (userId || client || '').trim().toLowerCase();
  const meta = key in BUILTIN_AGENT_META ? BUILTIN_AGENT_META[key as BuiltinClientId] : null;
  if (meta) {
    return (
      <img
        src={meta.iconUrl}
        alt=""
        width={15}
        height={15}
        className="hi0-island__agent-icon"
        data-invert={meta.invertIcon ? 'true' : 'false'}
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      style={{
        width: 10,
        height: 10,
        borderRadius: 999,
        backgroundColor: color || 'var(--hi0-accent, #1868c4)',
        display: 'block',
      }}
      aria-hidden="true"
    />
  );
}

interface PhaseSegmentStripProps {
  variant: 'compact' | 'full';
  phases: readonly LiveTracePhase[];
  locale: LocaleId;
  groupLabel: string;
  isExpanded: (phase: LiveTracePhase) => boolean;
  onToggle: (phase: LiveTracePhase, expanded: boolean) => void;
}

function PhaseSegmentStrip({
  variant,
  phases,
  locale,
  groupLabel,
  isExpanded,
  onToggle,
}: PhaseSegmentStripProps) {
  const isCompact = variant === 'compact';
  return (
    <div
      role="group"
      className={isCompact ? 'hi0-hier__segments' : 'hi0-act-segments'}
      style={{
        gridTemplateColumns: `repeat(${phases.length}, minmax(var(--hi0-target-min, 24px), 1fr))`,
      }}
      aria-label={groupLabel}
    >
      {phases.map((phase) => {
        const expanded = isExpanded(phase);
        const localizedTitle = localizePhaseTitle(phase.title, locale);
        return (
          <ToggleButton
            key={phase.id}
            pressed={expanded}
            className={isCompact ? 'hi0-hier__segment' : 'hi0-act-segment'}
            data-status={phaseSegmentStatus(phase.status)}
            data-active={isCompact ? expanded : undefined}
            title={`${localizedTitle} (${formatDurationMs(phase.elapsedMs, phase.status === 'running')})`}
            aria-label={localizedTitle}
            onClick={() => onToggle(phase, expanded)}
          >
            {isCompact ? (
              <span className="hi0-hier__segment-track" aria-hidden="true" />
            ) : (
              <span className="hi0-act-segment__track" aria-hidden="true" />
            )}
          </ToggleButton>
        );
      })}
    </div>
  );
}

interface CompactActivityTimelineProps {
  variant: 'compact';
  /** Chromeless inline presentation for in-place expanded task cards (omits duplicate hero title, avatar dot, username, and footer box). */
  embedded?: boolean;
  hierarchy?: LiveActivityHierarchy | null;
  hierarchies?: readonly LiveActivityHierarchy[];
  entries?: readonly LiveActivityEntry[];
  layoutGroupId?: string;
  maxPhases?: number;
  onOpenRun?: (traceId: string) => void;
  onOpenOutput: (path: string) => void;
}

interface FullActivityTimelineProps {
  variant: 'full';
  runId: string;
  phases: readonly LiveTracePhase[];
  stepsByPhase: ReadonlyMap<string, LiveActivityEntry[]>;
  ungroupedSteps: readonly LiveActivityEntry[];
  showSegments?: boolean;
  copiedKeys: Readonly<Record<string, boolean>>;
  onCopy: (key: string, text: string) => void;
}

export type ActivityTimelineProps = CompactActivityTimelineProps | FullActivityTimelineProps;

/**
 * Unified Activity Timeline shared across Dynamic Island (`variant="compact"`) and
 * the standalone Activity window (`variant="full"`).
 */
export function ActivityTimeline(props: ActivityTimelineProps) {
  if (props.variant === 'compact') {
    return <CompactActivityTimeline {...props} />;
  }
  return <FullActivityTimeline {...props} />;
}

function CompactActivityTimeline({
  embedded = false,
  hierarchy: hierarchyProp,
  hierarchies: hierarchiesProp,
  entries: entriesProp,
  layoutGroupId,
  maxPhases = 8,
  onOpenRun,
  onOpenOutput,
}: CompactActivityTimelineProps) {
  const storeEntries = useActivityEntries();
  const storeHierarchies = useLiveHierarchies();
  const entries = entriesProp ?? storeEntries;
  const hierarchies = hierarchiesProp ?? storeHierarchies;
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const [expandedPhaseId, setExpandedPhaseId] = useState<string | null>(null);
  const { copiedKeys: copiedCmds, copyKey: copyCmd } = useKeyedCopyFeedback(1400);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const active = hierarchyProp ?? hierarchies[0] ?? null;
  const isRunning = active?.turnStatus === 'running';

  useEffect(() => {
    if (!isRunning || embedded) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [embedded, isRunning]);

  const activePhase = useMemo(() => {
    if (!active || active.phases.length === 0) return null;
    if (active.activePhaseId) {
      const match = active.phases.find((p) => p.id === active.activePhaseId);
      if (match) return match;
    }
    return active.phases[active.phases.length - 1];
  }, [active]);

  const stepsByPhase = useMemo(() => {
    const map = new Map<string, LiveActivityEntry[]>();
    if (!active) return map;
    for (const e of entries) {
      if (e.traceId && e.traceId !== active.traceId) continue;
      if (!embedded && e.turnId && e.turnId !== active.turnId) continue;
      if (!e.phaseId) continue;
      const list = map.get(e.phaseId) ?? [];
      list.push(e);
      map.set(e.phaseId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.startedAt - b.startedAt);
    }
    return map;
  }, [active, embedded, entries]);

  if (!active) return null;

  const displayAgent = active.userDisplayName || active.client || 'Agent';
  const elapsedMs = isRunning
    ? Math.max(active.turnElapsedMs, nowTick - active.turnStartedAt)
    : active.turnElapsedMs;
  const activePhaseTitle = activePhase?.title ?? '';
  const heroTitle = isRunning
    ? activePhaseTitle || active.turnTitle || active.traceTitle
    : active.traceTitle || active.turnTitle || activePhaseTitle;
  const showTurnSubtitle =
    active.turnTitle &&
    active.turnTitle !== active.traceTitle &&
    active.turnTitle !== heroTitle;
  const visiblePhases = active.phases.slice(-Math.max(1, maxPhases));
  const segmentPhases = active.phases.slice(-12);
  const ringSegments = computeRingSegments(active.phases);
  const showBreadcrumbSessionTitle = Boolean(
    active.traceTitle && active.traceTitle.trim() && active.traceTitle.trim() !== heroTitle.trim(),
  );

  const handleCopy = (cmd: string) => {
    void copyCmd(cmd, cmd);
  };

  return (
    <div className="hi0-hier" data-embedded={embedded ? 'true' : undefined}>
      {!embedded ? (
        <>
          <div className="hi0-hier__hero">
            <div className="hi0-hier__hero-left">
              <div className="hi0-hier__avatar-ring" data-running={isRunning}>
                <AgentAvatarSmall userId={active.userId} client={active.client} color={active.userColor} />
              </div>
              <MorphingLabel text={heroTitle} className="hi0-hier__hero-title" title={heroTitle} multiline />
            </div>
            <div className="hi0-hier__hero-right">
              <RollingNumber value={formatClockElapsed(elapsedMs)} className="hi0-hier__clock" />
              {isRunning ? (
                <RunCompletionRing
                  segments={ringSegments}
                  status="running"
                  size={22}
                  reducedMotion={reducedMotion}
                />
              ) : null}
            </div>
          </div>

          <div className="hi0-hier__subbar">
            <div className="hi0-hier__breadcrumb">
              <span className="hi0-hier__agent-name">{displayAgent}</span>
              {showBreadcrumbSessionTitle ? (
                <>
                  <span className="hi0-hier__sep">›</span>
                  <span className="hi0-hier__session-title-text" title={active.traceTitle}>
                    {active.traceTitle}
                  </span>
                </>
              ) : null}
            </div>
            <span className="hi0-hier__step-counter">
              {isRunning
                ? tp('activity.run.phasesRecorded', active.phases.length)
                : tp('activity.run.phases', active.phases.length)}
            </span>
          </div>

          {segmentPhases.length > 0 ? (
            <PhaseSegmentStrip
              variant="compact"
              phases={segmentPhases}
              locale={locale}
              groupLabel={t('activity.run.phaseProgressAria')}
              isExpanded={(phase) => expandedPhaseId === phase.id}
              onToggle={(phase) => setExpandedPhaseId((cur) => (cur === phase.id ? null : phase.id))}
            />
          ) : (
            <div className="hi0-hier__flow-bar" aria-hidden="true">
              <div className="hi0-hier__flow-fill" data-running={isRunning} />
            </div>
          )}
        </>
      ) : null}

      {!embedded && showTurnSubtitle ? (
        <div className="hi0-hier__turn-note" title={active.turnTitle}>
          {active.turnTitle}
        </div>
      ) : null}

      <LayoutGroup id={layoutGroupId || `hi0-hier-di-${active.traceId}`}>
        <ul className="hi0-hier__phases">
          {visiblePhases.map((phase) => {
            const isExp = expandedPhaseId === phase.id;
            const phaseSteps = stepsByPhase.get(phase.id) ?? [];
            const phaseRunning = phase.status === 'running';
            const localizedPhaseTitle = localizePhaseTitle(phase.title, locale);
            return (
              <m.li
                key={phase.id}
                layout={reducedMotion ? false : 'position'}
                transition={{ type: 'spring', stiffness: 380, damping: 34, mass: 0.8 }}
                className="hi0-hier__phase-item"
                data-expanded={isExp}
                data-status={phase.status}
              >
                <button
                  type="button"
                  className="hi0-hier__phase-btn"
                  data-status={phase.status}
                  aria-expanded={isExp}
                  onClick={() => setExpandedPhaseId((cur) => (cur === phase.id ? null : phase.id))}
                >
                  <span className="hi0-hier__phase-icon">
                    {phaseRunning ? (
                      <PhaseStatusCircle
                        status="running"
                        kind={phase.kind}
                        size={15}
                        reducedMotion={reducedMotion}
                      />
                    ) : (
                      <PhaseKindIcon kind={phase.kind} size={13.5} />
                    )}
                  </span>
                  <span className="hi0-hier__phase-title" title={localizedPhaseTitle}>
                    {localizedPhaseTitle}
                  </span>
                  {!embedded && phase.stepCount > 1 ? (
                    <span className="hi0-hier__phase-count">
                      <RollingNumber value={phase.stepCount} />
                    </span>
                  ) : null}
                  {!embedded ? (
                    <span className="hi0-hier__phase-elapsed">
                      {formatDurationMs(phase.elapsedMs, phaseRunning)}
                    </span>
                  ) : null}
                  <ChevronRight
                    size={12}
                    className="hi0-hier__phase-chev"
                    data-open={isExp}
                    aria-hidden="true"
                  />
                </button>

                <AnimatePresence initial={false}>
                  {isExp ? (
                    <m.div
                      key={`l4-${phase.id}`}
                      className="hi0-hier__l4-wrap"
                      initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
                      animate={reducedMotion ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
                      exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
                      transition={
                        reducedMotion
                          ? { duration: 0.1 }
                          : {
                              height: { type: 'spring', stiffness: 360, damping: 34, mass: 0.8 },
                              opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                            }
                      }
                    >
                      <div className="hi0-hier__l4">
                        {phaseSteps.length > 0 ? (
                          phaseSteps.map((step, idx) => (
                            <m.div
                              key={step.actionId}
                              className="hi0-hier__l4-row"
                              initial={reducedMotion ? false : { opacity: 0, y: -4 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={
                                reducedMotion
                                  ? { duration: 0.08 }
                                  : {
                                      duration: 0.18,
                                      delay: Math.min(idx, 6) * 0.028,
                                      ease: [0.16, 1, 0.3, 1],
                                    }
                              }
                            >
                              <div className="hi0-hier__l4-head">
                                <span className="hi0-hier__l4-tool" title={step.tool}>
                                  {formatMcpToolName(step.tool, locale)}
                                </span>
                                <span className="hi0-hier__l4-summary" title={step.summary}>
                                  {formatActivitySummary(step, locale)}
                                </span>
                                {!embedded && typeof step.elapsedMs === 'number' ? (
                                  <span className="hi0-hier__l4-ms">
                                    {formatDurationMs(step.elapsedMs, false)}
                                  </span>
                                ) : null}
                              </div>
                              {step.command ? (
                                <div className="hi0-hier__l4-cmd">
                                  <code>{step.command}</code>
                                  <button
                                    type="button"
                                    className="hi0-hier__copy-btn"
                                    aria-label={t('activity.copyCommand')}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      handleCopy(step.command!);
                                    }}
                                  >
                                    {copiedCmds[step.command] ? (
                                      <Check size={11} aria-hidden="true" />
                                    ) : (
                                      <Copy size={11} aria-hidden="true" />
                                    )}
                                  </button>
                                </div>
                              ) : null}
                              {(() => {
                                const fileList: string[] = [];
                                const seenFiles = new Set<string>();
                                const pushFile = (raw: string | undefined) => {
                                  if (!raw) return;
                                  const cleaned = raw.replace(/^[+-~?]\s+/, '').trim();
                                  if (!cleaned || seenFiles.has(cleaned)) return;
                                  seenFiles.add(cleaned);
                                  fileList.push(cleaned);
                                };
                                for (const rawPath of step.workspaceDiff ?? []) pushFile(rawPath);
                                pushFile(step.savedPath);
                                for (const delivered of step.deliveredOutputs ?? []) {
                                  pushFile(delivered.path);
                                }
                                if (fileList.length === 0) return null;
                                return (
                                  <div className="hi0-hier__l4-files">
                                    {fileList.slice(0, 4).map((cleanPath) => (
                                      <button
                                        key={cleanPath}
                                        type="button"
                                        className="hi0-hier__l4-file"
                                        onClick={(ev) => {
                                          ev.stopPropagation();
                                          onOpenOutput(cleanPath);
                                        }}
                                      >
                                        <FileText size={10.5} aria-hidden="true" />
                                        <span>{cleanPath.split('/').pop() || cleanPath}</span>
                                      </button>
                                    ))}
                                  </div>
                                );
                              })()}
                            </m.div>
                          ))
                        ) : (
                          <div className="hi0-hier__l4-row">
                            <span className="hi0-hier__l4-summary">
                              {phase.targets.length > 0
                                ? phase.targets.join(', ')
                                : tp('activity.run.actionsCompleted', phase.stepCount)}
                            </span>
                          </div>
                        )}
                      </div>
                    </m.div>
                  ) : null}
                </AnimatePresence>
              </m.li>
            );
          })}
        </ul>
      </LayoutGroup>

      {!embedded ? (
        <div className="hi0-hier__footer">
          <span className="hi0-hier__footer-meta">
            {tp('activity.run.steps', active.stepCount)}
          </span>
          {onOpenRun ? (
            <button
              type="button"
              className="hi0-hier__open-run"
              onClick={() => onOpenRun(active.traceId)}
            >
              <span>{t('activity.run.openRun')}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface FullActivityStepNodeProps {
  step: LiveActivityEntry;
  standalone: boolean;
  expandedOverride?: boolean;
  activeTabOverride?: ConsolePaneTab;
  copiedOutput: boolean;
  copiedScript: boolean;
  reducedMotion: boolean;
  onToggleExpanded: (actionId: string, nextOpen: boolean) => void;
  onSelectTab: (actionId: string, tab: ConsolePaneTab) => void;
  onCopy: (key: string, text: string) => void;
}

const FullActivityStepNode = memo(function FullActivityStepNode({
  step,
  standalone,
  expandedOverride,
  activeTabOverride,
  copiedOutput,
  copiedScript,
  reducedMotion,
  onToggleExpanded,
  onSelectTab,
  onCopy,
}: FullActivityStepNodeProps) {
  const { t, locale } = useI18n();
  const drawerPreferredOpen =
    expandedOverride !== undefined ? expandedOverride : step.status === 'running';
  // Subscribe to live outputTail only when this leaf step is running or expanded.
  const subscribeOutputId =
    drawerPreferredOpen || step.status === 'running' ? step.actionId : null;
  const liveOutputTail = useActivityOutputTail(subscribeOutputId, step.outputTail ?? '');

  const summary = formatActivitySummary(step, locale);
  const toolLabel = formatMcpToolName(step.tool, locale);
  const elapsed = formatDurationMs(step.elapsedMs, step.status === 'running');

  const cleanedTail = liveOutputTail.trim();
  const cleanedResult = step.resultPreview?.trim() ?? '';
  const outputSpans = useMemo(
    () => (cleanedTail ? parseAnsiSpans(cleanedTail) : []),
    [cleanedTail],
  );

  const hasOutput = Boolean(
    step.command || outputSpans.length > 0 || cleanedResult || step.status === 'running',
  );
  const scriptText = (step.code || step.inputPreview || '').trim();
  const hasScript = scriptText.length > 0;
  const inspectable = hasOutput || hasScript;
  const drawerOpen = inspectable && drawerPreferredOpen;

  const activePane: ConsolePaneTab =
    hasOutput && hasScript
      ? activeTabOverride ?? 'output'
      : hasScript && !hasOutput
        ? 'script'
        : 'output';

  const copyContent =
    activePane === 'script'
      ? scriptText
      : [step.command ? `$ ${step.command}` : '', cleanedTail || cleanedResult]
          .filter(Boolean)
          .join('\n')
          .trim();

  const isCopied = activePane === 'script' ? copiedScript : copiedOutput;

  return (
    <div
      className={standalone ? 'hi0-act-step hi0-act-step--standalone' : 'hi0-act-step'}
      data-status={step.status}
      data-open={drawerOpen}
    >
      <div
        role={inspectable ? 'button' : undefined}
        tabIndex={inspectable ? 0 : undefined}
        aria-expanded={inspectable ? drawerOpen : undefined}
        className="hi0-act-step__row"
        data-clickable={inspectable}
        onClick={
          inspectable
            ? () => onToggleExpanded(step.actionId, !drawerOpen)
            : undefined
        }
        onKeyDown={
          inspectable
            ? (ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault();
                  onToggleExpanded(step.actionId, !drawerOpen);
                }
              }
            : undefined
        }
      >
        {standalone ? (
          <PhaseStatusCircle
            status={step.status}
            kind={step.tool.includes('exec') ? 'run' : undefined}
            size={18}
            reducedMotion={reducedMotion}
          />
        ) : (
          <span
            className="hi0-act-step__dot"
            data-status={step.status === 'running' ? 'running' : 'done'}
            aria-hidden="true"
          />
        )}

        <span className="hi0-act-step__summary">{summary}</span>

        <span className="hi0-act-step__meta">
          <span className="hi0-act-step__tool">{toolLabel}</span>
          {typeof step.exitCode === 'number' && step.exitCode !== 0 ? (
            <span className="hi0-act-step__exit">exit {step.exitCode}</span>
          ) : null}
          {elapsed ? <span className="hi0-act-step__time">{elapsed}</span> : null}
          {inspectable ? (
            <Terminal
              size={12}
              className="hi0-act-step__console-hint"
              data-open={drawerOpen}
              aria-hidden="true"
            />
          ) : null}
        </span>
      </div>

      {step.errorMessage ? (
        <div className="hi0-act-step__error" role="status">
          <span className="hi0-act-step__error-tag">{step.errorCode || 'ERROR'}</span>
          <span>{step.errorMessage}</span>
        </div>
      ) : null}

      <AnimatePresence initial={false}>
        {drawerOpen ? (
          <m.div
            key={`console-${step.actionId}`}
            className="hi0-act-console-wrap"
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
            {hasOutput && hasScript ? (
              <Tabs.Root
                value={activePane}
                onValueChange={(next) => onSelectTab(step.actionId, next as ConsolePaneTab)}
                asChild
              >
                <div className="hi0-act-console">
                  <div className="hi0-act-console__bar">
                    <LayoutGroup id={`console-tabs-${step.actionId}`}>
                      <Tabs.List
                        className="hi0-act-console__tabs"
                        aria-label={t('activity.console.output')}
                      >
                        {(['output', 'script'] as const).map((tab) => {
                          const selected = activePane === tab;
                          const tabLabel =
                            tab === 'output'
                              ? t('activity.console.output')
                              : step.code
                                ? (step.language ?? 'python').toLowerCase()
                                : t('activity.console.params');
                          return (
                            <Tabs.Trigger
                              key={tab}
                              value={tab}
                              className="hi0-act-console__tab"
                              data-active={selected}
                              onClick={(ev) => ev.stopPropagation()}
                            >
                              {selected ? (
                                <m.span
                                  layoutId={`console-pill-${step.actionId}`}
                                  className="hi0-act-console__tab-pill"
                                  transition={reducedMotion ? { duration: 0 } : PILL_SPRING}
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span className="hi0-act-console__tab-label">{tabLabel}</span>
                            </Tabs.Trigger>
                          );
                        })}
                      </Tabs.List>
                    </LayoutGroup>

                    {copyContent ? (
                      <SpamSafeCopyButton
                        copied={isCopied}
                        compact
                        title={t('activity.console.copy')}
                        reducedMotion={reducedMotion}
                        onCopy={() => onCopy(`step:${step.actionId}:${activePane}`, copyContent)}
                      />
                    ) : null}
                  </div>

                  <Tabs.Content value="output" className="hi0-act-console__body">
                    {step.command ? (
                      <div className="hi0-act-console__cmd">$ {step.command}</div>
                    ) : null}
                    {outputSpans.length > 0 || step.status === 'running' ? (
                      <StreamingConsolePre
                        running={step.status === 'running'}
                        tailLen={cleanedTail.length}
                      >
                        {outputSpans.map((span, idx) => (
                          <span
                            key={idx}
                            style={{
                              ...(span.color ? { color: span.color } : {}),
                              ...(span.bold ? { fontWeight: 600 } : {}),
                            }}
                          >
                            {span.text}
                          </span>
                        ))}
                        {step.status === 'running' ? (
                          <span className="hi0-act-cursor" aria-hidden="true" />
                        ) : null}
                      </StreamingConsolePre>
                    ) : cleanedResult ? (
                      <pre className="hi0-act-console__pre">{cleanedResult}</pre>
                    ) : null}
                  </Tabs.Content>

                  <Tabs.Content value="script" className="hi0-act-console__body">
                    <pre className="hi0-act-console__pre">{scriptText}</pre>
                  </Tabs.Content>
                </div>
              </Tabs.Root>
            ) : (
              <div className="hi0-act-console">
                <div className="hi0-act-console__bar">
                  <span className="hi0-act-console__caption">
                    {activePane === 'script'
                      ? step.language ?? 'python'
                      : step.command
                        ? `$ ${step.command}`
                        : step.cwd || toolLabel}
                  </span>

                  {copyContent ? (
                    <SpamSafeCopyButton
                      copied={isCopied}
                      compact
                      title={t('activity.console.copy')}
                      reducedMotion={reducedMotion}
                      onCopy={() => onCopy(`step:${step.actionId}:${activePane}`, copyContent)}
                    />
                  ) : null}
                </div>

                {activePane === 'output' ? (
                  <div className="hi0-act-console__body">
                    {outputSpans.length > 0 || step.status === 'running' ? (
                      <StreamingConsolePre
                        running={step.status === 'running'}
                        tailLen={cleanedTail.length}
                      >
                        {outputSpans.map((span, idx) => (
                          <span
                            key={idx}
                            style={{
                              ...(span.color ? { color: span.color } : {}),
                              ...(span.bold ? { fontWeight: 600 } : {}),
                            }}
                          >
                            {span.text}
                          </span>
                        ))}
                        {step.status === 'running' ? (
                          <span className="hi0-act-cursor" aria-hidden="true" />
                        ) : null}
                      </StreamingConsolePre>
                    ) : cleanedResult ? (
                      <pre className="hi0-act-console__pre">{cleanedResult}</pre>
                    ) : null}
                  </div>
                ) : (
                  <div className="hi0-act-console__body">
                    <pre className="hi0-act-console__pre">{scriptText}</pre>
                  </div>
                )}
              </div>
            )}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
});

function FullActivityTimeline({
  runId,
  phases,
  stepsByPhase,
  ungroupedSteps,
  showSegments = false,
  copiedKeys,
  onCopy,
}: FullActivityTimelineProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const [toggledPhases, setToggledPhases] = useState<Record<string, boolean>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [stepConsoleTabs, setStepConsoleTabs] = useState<Record<string, ConsolePaneTab>>({});

  function isPhaseOpen(phase: LiveTracePhase): boolean {
    const key = `${runId}::${phase.id}`;
    if (key in toggledPhases) return toggledPhases[key];
    if (phase.status === 'running') {
      return true;
    }
    if (phases.length === 1 && phase.stepCount <= 5) {
      return true;
    }
    return false;
  }

  function togglePhase(phase: LiveTracePhase, currentOpen: boolean) {
    const key = `${runId}::${phase.id}`;
    setToggledPhases((prev) => ({ ...prev, [key]: !currentOpen }));
  }

  const handleToggleStepExpanded = useCallback((actionId: string, nextOpen: boolean) => {
    setExpandedSteps((prev) => ({ ...prev, [actionId]: nextOpen }));
  }, []);

  const handleSelectStepTab = useCallback((actionId: string, tab: ConsolePaneTab) => {
    setStepConsoleTabs((prev) => ({ ...prev, [actionId]: tab }));
  }, []);

  function renderStepNode(step: LiveActivityEntry, standalone = false): ReactNode {
    return (
      <FullActivityStepNode
        key={step.actionId}
        step={step}
        standalone={standalone}
        expandedOverride={step.actionId in expandedSteps ? expandedSteps[step.actionId] : undefined}
        activeTabOverride={stepConsoleTabs[step.actionId]}
        copiedOutput={Boolean(copiedKeys[`step:${step.actionId}:output`])}
        copiedScript={Boolean(copiedKeys[`step:${step.actionId}:script`])}
        reducedMotion={reducedMotion}
        onToggleExpanded={handleToggleStepExpanded}
        onSelectTab={handleSelectStepTab}
        onCopy={onCopy}
      />
    );
  }

  return (
    <>
      {showSegments && phases.length > 0 ? (
        <PhaseSegmentStrip
          variant="full"
          phases={phases.slice(-12)}
          locale={locale}
          groupLabel={t('activity.run.phaseProgressAria')}
          isExpanded={isPhaseOpen}
          onToggle={togglePhase}
        />
      ) : null}

      {phases.length > 0 ? (
        <div className="hi0-act-checklist">
          {phases.map((phase) => {
            const open = isPhaseOpen(phase);
            const phaseSteps = stepsByPhase.get(phase.id) ?? [];
            const phaseRunning = phase.status === 'running';
            const phaseElapsed = formatDurationMs(phase.elapsedMs, phaseRunning);

            return (
              <div
                key={phase.id}
                className="hi0-act-phase"
                data-status={phase.status}
                data-open={open}
              >
                <button
                  type="button"
                  className="hi0-act-phase__row"
                  aria-expanded={open}
                  onClick={() => togglePhase(phase, open)}
                >
                  {phaseRunning ? (
                    <PhaseStatusCircle
                      status="running"
                      kind={phase.kind}
                      size={18}
                      reducedMotion={reducedMotion}
                    />
                  ) : (
                    <span className="hi0-act-phase__kind">
                      <PhaseKindIcon kind={phase.kind} size={14} />
                    </span>
                  )}

                  <span className="hi0-act-phase__title">
                    {phaseRunning ? (
                      <MorphingLabel text={localizePhaseTitle(phase.title, locale)} />
                    ) : (
                      localizePhaseTitle(phase.title, locale)
                    )}
                  </span>

                  <span className="hi0-act-phase__right">
                    {phase.stepCount > 1 ? (
                      <span className="hi0-act-phase__steps">
                        {tp('activity.run.steps', phase.stepCount)}
                      </span>
                    ) : null}
                    {phaseElapsed ? (
                      <span className="hi0-act-phase__time">{phaseElapsed}</span>
                    ) : null}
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
                      key={`track-${phase.id}`}
                      className="hi0-act-phase__expand"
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
                      <div className="hi0-act-subway">
                        {phaseSteps.length > 0 ? (
                          phaseSteps.map((step) => renderStepNode(step, false))
                        ) : (
                          <div className="hi0-act-subway__coalesced">
                            {phase.targets.length > 0
                              ? phase.targets.join(' · ')
                              : tp('activity.run.actionsCompleted', phase.stepCount)}
                          </div>
                        )}
                      </div>
                    </m.div>
                  ) : null}
                </AnimatePresence>
              </div>
            );
          })}

          {ungroupedSteps.length > 0 ? (
            <div className="hi0-act-flat-steps">
              {ungroupedSteps.map((step) => renderStepNode(step, true))}
            </div>
          ) : null}
        </div>
      ) : ungroupedSteps.length > 0 ? (
        <div className="hi0-act-checklist">
          {ungroupedSteps.map((step) => renderStepNode(step, true))}
        </div>
      ) : null}
    </>
  );
}
