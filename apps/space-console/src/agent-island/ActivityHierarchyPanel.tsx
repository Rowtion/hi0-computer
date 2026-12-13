import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  FilePenLine,
  FileSearch,
  FileText,
  FlaskConical,
  Globe,
  Hand,
  MousePointerClick,
  Search,
  Terminal,
} from 'lucide-react';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
  LiveTracePhaseKind,
} from '../types/activity';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { formatMcpToolName, formatTracePhaseTitle } from '../lib/trace-i18n';
import { BUILTIN_AGENT_META, type BuiltinClientId } from '../onboarding/ai-agents';
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
} from './MotionPrimitives';
import './activity-hierarchy.css';

export interface ActivityHierarchyPanelProps {
  hierarchies: readonly LiveActivityHierarchy[];
  entries: readonly LiveActivityEntry[];
  onOpenRun?: (traceId: string) => void;
  onOpenOutput: (path: string) => void;
  onRenamedSession?: (traceId: string, nextTitle: string) => void;
  /** Embedded inside standalone Activity window: show all phases, omit "Open run" footer, allow selecting Session/Phase/Step */
  embedded?: boolean;
  selectedTraceId?: string | null;
  selectedPhaseId?: string | null;
  selectedActionId?: string | null;
  onSelectSession?: (hierarchy: LiveActivityHierarchy) => void;
  onSelectPhase?: (hierarchy: LiveActivityHierarchy, phase: LiveTracePhase) => void;
  onSelectStep?: (entry: LiveActivityEntry) => void;
}

function formatClockElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

function formatPhaseElapsed(ms: number, running: boolean): string {
  if (running && ms < 1000) return '0s';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

function PhaseKindIcon({ kind, size = 14 }: { kind: LiveTracePhaseKind; size?: number }) {
  switch (kind) {
    case 'read':
      return <FileSearch size={size} aria-hidden="true" />;
    case 'search':
      return <Search size={size} aria-hidden="true" />;
    case 'edit':
      return <FilePenLine size={size} aria-hidden="true" />;
    case 'test':
      return <FlaskConical size={size} aria-hidden="true" />;
    case 'browse':
      return <Globe size={size} aria-hidden="true" />;
    case 'gui':
      return <MousePointerClick size={size} aria-hidden="true" />;
    case 'inspect':
      return <Eye size={size} aria-hidden="true" />;
    case 'wait':
      return <Clock size={size} aria-hidden="true" />;
    case 'takeover':
      return <Hand size={size} aria-hidden="true" />;
    case 'run':
      return <Terminal size={size} aria-hidden="true" />;
    default:
      return <FileText size={size} aria-hidden="true" />;
  }
}

function AgentAvatarSmall({ userId, client, color }: { userId?: string; client: string; color?: string }) {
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

export function ActivityHierarchyPanel({
  hierarchies,
  entries,
  onOpenRun,
  onOpenOutput,
  embedded = false,
  selectedTraceId: controlledTraceId,
  selectedPhaseId = null,
  selectedActionId = null,
  onSelectSession,
  onSelectPhase,
  onSelectStep,
}: ActivityHierarchyPanelProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const copyTimerRef = useRef<number | null>(null);
  const [internalTraceId, setInternalTraceId] = useState<string | null>(null);
  const effectiveTraceId = controlledTraceId !== undefined ? controlledTraceId : internalTraceId;
  const [expandedPhaseId, setExpandedPhaseId] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const active = useMemo(() => {
    if (hierarchies.length === 0) return null;
    if (embedded && effectiveTraceId) {
      const found = hierarchies.find((h) => h.traceId === effectiveTraceId);
      if (found) return found;
    }
    return hierarchies[0];
  }, [hierarchies, embedded, effectiveTraceId]);

  const isRunning = active?.turnStatus === 'running';

  useEffect(() => {
    if (!isRunning) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [isRunning]);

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
      if (e.turnId && e.turnId !== active.turnId) continue;
      if (!e.phaseId) continue;
      const list = map.get(e.phaseId) ?? [];
      list.push(e);
      map.set(e.phaseId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.startedAt - b.startedAt);
    }
    return map;
  }, [active, entries]);

  if (!active) return null;

  const displayAgent = active.userDisplayName || active.client || 'Agent';
  const elapsedMs = isRunning
    ? Math.max(active.turnElapsedMs, nowTick - active.turnStartedAt)
    : active.turnElapsedMs;
  const localizedActivePhaseTitle = activePhase ? formatTracePhaseTitle(activePhase, locale) : '';
  const heroTitle = isRunning
    ? localizedActivePhaseTitle || active.turnTitle || active.traceTitle
    : active.traceTitle || active.turnTitle || localizedActivePhaseTitle;
  const showTurnSubtitle =
    active.turnTitle &&
    active.turnTitle !== active.traceTitle &&
    active.turnTitle !== heroTitle;
  const visiblePhases = embedded ? active.phases : active.phases.slice(-8);
  const segmentPhases = active.phases.slice(-12);
  const showBreadcrumbSessionTitle = Boolean(
    active.traceTitle && active.traceTitle.trim() && active.traceTitle.trim() !== heroTitle.trim(),
  );

  const handleCopy = (cmd: string) => {
    void navigator.clipboard?.writeText(cmd).catch(() => null);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    setCopiedCmd(cmd);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedCmd((cur) => (cur === cmd ? null : cur));
      copyTimerRef.current = null;
    }, 1400);
  };

  return (
    <div className="hi0-hier">
      {/* Multi-Session Switcher Pills — shown ONLY inside standalone Activity window, never in Dynamic Island */}
      {embedded && hierarchies.length > 1 ? (
        <div className="hi0-hier__switcher" role="tablist" aria-label={t('activity.run.activeSessionsAria')}>
          {hierarchies.map((h) => {
            const isSel = h.traceId === active.traceId;
            return (
              <button
                key={h.traceId}
                type="button"
                role="tab"
                aria-selected={isSel}
                className="hi0-hier__session-pill"
                data-active={isSel}
                onClick={() => {
                  setInternalTraceId(h.traceId);
                  setExpandedPhaseId(null);
                  onSelectSession?.(h);
                }}
              >
                <span
                  className="hi0-hier__dot"
                  style={{ backgroundColor: h.userColor || 'var(--hi0-accent, #1868c4)' }}
                  aria-hidden="true"
                />
                <span>{h.userDisplayName || h.client}</span>
                <span style={{ opacity: 0.55 }}>·</span>
                <span style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {h.traceTitle}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Hero Bar: Agent Avatar + Semantic Kind Glyph / Pixel Matrix + Morphing Title + Rolling Clock */}
      <div
        className="hi0-hier__hero"
        data-clickable={Boolean(embedded && onSelectSession)}
        data-selected={Boolean(embedded && onSelectSession && !selectedPhaseId && !selectedActionId)}
        role={embedded && onSelectSession ? 'button' : undefined}
        tabIndex={embedded && onSelectSession ? 0 : undefined}
        onClick={embedded && onSelectSession ? () => onSelectSession(active) : undefined}
        onKeyDown={
          embedded && onSelectSession
            ? (ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault();
                  onSelectSession(active);
                }
              }
            : undefined
        }
      >
        <div className="hi0-hier__hero-left">
          <div className="hi0-hier__avatar-ring" data-running={isRunning}>
            <AgentAvatarSmall userId={active.userId} client={active.client} color={active.userColor} />
          </div>
          {isRunning ? (
            <span className="hi0-hier__hero-icon" aria-hidden="true">
              <PixelStatusMatrix
                variant={resolvePixelVariantForPhase(activePhase?.kind)}
                color="var(--hi0-accent-text, var(--hi0-accent, #1868c4))"
                size={14}
              />
            </span>
          ) : activePhase ? (
            <span className="hi0-hier__hero-icon">
              <PhaseKindIcon kind={activePhase.kind} size={14} />
            </span>
          ) : null}
          <MorphingLabel text={heroTitle} className="hi0-hier__hero-title" title={heroTitle} multiline />
        </div>
        <RollingNumber value={formatClockElapsed(elapsedMs)} className="hi0-hier__clock" />
      </div>

      {/* Subbar: Agent Name (plus non-duplicate Session Title when running a sub-phase) | Phase Count */}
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

      {/* Interactive Segmented Progress Bar (click any segment to jump & expand that phase) */}
      {segmentPhases.length > 0 ? (
        <div
          className="hi0-hier__segments"
          style={{ gridTemplateColumns: `repeat(${segmentPhases.length}, minmax(0, 1fr))` }}
          aria-label={t('activity.run.phaseProgressAria')}
        >
          {segmentPhases.map((p) => {
            const segStatus =
              p.status === 'running'
                ? 'active'
                : p.status === 'error'
                  ? 'error'
                  : p.status === 'blocked'
                    ? 'blocked'
                    : 'done';
            const segTitle = formatTracePhaseTitle(p, locale);
            return (
              <button
                key={p.id}
                type="button"
                className="hi0-hier__segment"
                data-status={segStatus}
                data-active={expandedPhaseId === p.id}
                title={`${segTitle} (${formatPhaseElapsed(p.elapsedMs, p.status === 'running')})`}
                aria-label={segTitle}
                onClick={() => {
                  setExpandedPhaseId((cur) => (cur === p.id ? null : p.id));
                  onSelectPhase?.(active, p);
                }}
              />
            );
          })}
        </div>
      ) : (
        <div className="hi0-hier__flow-bar" aria-hidden="true">
          <div className="hi0-hier__flow-fill" data-running={isRunning} />
        </div>
      )}

      {/* L2 Turn / Subtask subtitle when distinct */}
      {showTurnSubtitle ? (
        <div className="hi0-hier__turn-note" title={active.turnTitle}>
          {active.turnTitle}
        </div>
      ) : null}

      {/* L3 Semantic Phase Milestones (monochrome glyphs + step pills + subway L4 drill-down) */}
      <LayoutGroup id={`hi0-hier-${embedded ? 'win' : 'di'}-${active.traceId}`}>
        <ul className="hi0-hier__phases">
          {visiblePhases.map((phase) => {
            const isExp = expandedPhaseId === phase.id;
            const isPhaseSelected = Boolean(embedded && selectedPhaseId === phase.id && !selectedActionId);
            const phaseSteps = stepsByPhase.get(phase.id) ?? [];
            const phaseRunning = phase.status === 'running';
            const phaseTitle = formatTracePhaseTitle(phase, locale);
            return (
              <motion.li
                key={phase.id}
                layout={reducedMotion ? false : 'position'}
                transition={{ type: 'spring', stiffness: 380, damping: 34, mass: 0.8 }}
                className="hi0-hier__phase-item"
                data-expanded={isExp}
                data-selected={isPhaseSelected}
                data-status={phase.status}
              >
                <button
                  type="button"
                  className="hi0-hier__phase-btn"
                  data-status={phase.status}
                  aria-expanded={isExp}
                  onClick={() => {
                    if (embedded && onSelectPhase) {
                      if (!isExp) {
                        setExpandedPhaseId(phase.id);
                      } else if (isPhaseSelected) {
                        setExpandedPhaseId(null);
                      }
                      onSelectPhase(active, phase);
                    } else {
                      setExpandedPhaseId((cur) => (cur === phase.id ? null : phase.id));
                    }
                  }}
                >
                  <span className="hi0-hier__phase-icon">
                    {phaseRunning ? (
                      <PixelStatusMatrix
                        variant={resolvePixelVariantForPhase(phase.kind)}
                        color="var(--hi0-accent-text, var(--hi0-accent, #1868c4))"
                        size={13}
                      />
                    ) : (
                      <PhaseKindIcon kind={phase.kind} size={14} />
                    )}
                  </span>
                  <span className="hi0-hier__phase-title" title={phaseTitle}>
                    {phaseTitle}
                  </span>
                  {phase.status === 'error' || phase.status === 'blocked' ? (
                    <span
                      className="hi0-hier__phase-alert-dot"
                      data-status={phase.status}
                      aria-hidden="true"
                    />
                  ) : null}
                  {phase.stepCount > 1 ? (
                    <span className="hi0-hier__phase-count">
                      <RollingNumber value={phase.stepCount} />
                    </span>
                  ) : null}
                  <span className="hi0-hier__phase-elapsed">
                    {formatPhaseElapsed(phase.elapsedMs, phaseRunning)}
                  </span>
                  <ChevronRight
                    size={12}
                    className="hi0-hier__phase-chev"
                    data-open={isExp}
                    aria-hidden="true"
                  />
                </button>

                {/* L4 Raw Steps Drill-Down with Subway Track Expansion */}
                <AnimatePresence initial={false}>
                  {isExp ? (
                    <motion.div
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
                            <motion.div
                              key={step.actionId}
                              className="hi0-hier__l4-row"
                              data-selected={selectedActionId === step.actionId}
                              data-clickable={Boolean(onSelectStep)}
                              onClick={onSelectStep ? () => onSelectStep(step) : undefined}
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
                                {typeof step.elapsedMs === 'number' ? (
                                  <span className="hi0-hier__l4-ms">
                                    {formatPhaseElapsed(step.elapsedMs, false)}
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
                                    {copiedCmd === step.command ? (
                                      <Check size={11} aria-hidden="true" />
                                    ) : (
                                      <Copy size={11} aria-hidden="true" />
                                    )}
                                  </button>
                                </div>
                              ) : null}
                              {step.workspaceDiff && step.workspaceDiff.length > 0 ? (
                                <div className="hi0-hier__l4-files">
                                  {step.workspaceDiff.slice(0, 4).map((rawPath) => {
                                    const cleanPath = rawPath.replace(/^[+-~?]\s+/, '').trim();
                                    return (
                                      <button
                                        key={rawPath}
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
                                    );
                                  })}
                                </div>
                              ) : null}
                            </motion.div>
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
                    </motion.div>
                  ) : null}
                </AnimatePresence>
              </motion.li>
            );
          })}
        </ul>
      </LayoutGroup>

      {/* Bottom Action Footer: Step Summary + Open run ↗ (omitted when already inside Activity window) */}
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
