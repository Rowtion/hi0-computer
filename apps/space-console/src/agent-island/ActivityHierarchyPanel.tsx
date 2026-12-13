import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileText,
} from 'lucide-react';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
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
  embedded?: boolean;
  selectedTraceId?: string | null;
  selectedPhaseId?: string | null;
  selectedActionId?: string | null;
  onSelectSession?: (hierarchy: LiveActivityHierarchy) => void;
  onSelectPhase?: (hierarchy: LiveActivityHierarchy, phase: LiveTracePhase) => void;
  onSelectStep?: (entry: LiveActivityEntry) => void;
}

const CHECK_SPRING = { type: 'spring' as const, stiffness: 520, damping: 28, mass: 0.65 };
const EXPAND_SPRING = { type: 'spring' as const, stiffness: 380, damping: 34, mass: 0.78 };

function formatPhaseElapsed(ms: number, running: boolean): string {
  if (running && ms < 100) return '0.0s';
  if (ms < 1000) {
    return running ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(1, Math.round(ms))}ms`;
  }
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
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
        width: 9,
        height: 9,
        borderRadius: 999,
        backgroundColor: color || 'var(--hi0-accent, #1868c4)',
        display: 'block',
      }}
      aria-hidden="true"
    />
  );
}

function IslandProgressRing({
  segments,
  status,
  reducedMotion,
}: {
  segments: ReadonlyArray<'done' | 'active' | 'error' | 'pending'>;
  status: LiveActivityHierarchy['turnStatus'];
  reducedMotion: boolean;
}) {
  if (status === 'ok') {
    return (
      <motion.span
        className="hi0-hier__ring-badge hi0-hier__ring-badge--ok"
        initial={reducedMotion ? false : { scale: 0.75, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={reducedMotion ? { duration: 0 } : CHECK_SPRING}
        aria-hidden="true"
      >
        <svg width="22" height="22" viewBox="0 0 22 22" fill="none">
          <circle cx="11" cy="11" r="9.5" fill="currentColor" fillOpacity="0.15" />
          <circle cx="11" cy="11" r="8.8" stroke="currentColor" strokeWidth="1.65" strokeOpacity="0.88" />
          <path
            d="M7.4 11.3L9.8 13.7L14.8 8.6"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </motion.span>
    );
  }

  if (status === 'error' || status === 'blocked') {
    const tone = status === 'error' ? 'error' : 'blocked';
    return (
      <span className={`hi0-hier__ring-badge hi0-hier__ring-badge--${tone}`} aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 22 22" fill="none">
          <circle cx="11" cy="11" r="9.5" fill="currentColor" fillOpacity="0.15" />
          <circle cx="11" cy="11" r="8.8" stroke="currentColor" strokeWidth="1.65" strokeOpacity="0.88" />
          {status === 'error' ? (
            <path d="M8.5 8.5L13.5 13.5M13.5 8.5L8.5 13.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          ) : (
            <path d="M11 7.6V11.5M11 14.3H11.01" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" />
          )}
        </svg>
      </span>
    );
  }

  const count = Math.max(1, Math.min(8, segments.length || 1));
  const r = 8.75;
  const c = 2 * Math.PI * r;
  const gapDeg = count === 1 ? 72 : Math.min(28, 128 / count);
  const segDeg = 360 / count - gapDeg;
  const segLen = Math.max(2.2, (segDeg / 360) * c);

  return (
    <span className="hi0-hier__ring" aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 22 22" fill="none">
        {Array.from({ length: count }, (_, idx) => {
          const segState = segments[idx] ?? 'pending';
          const rot = -90 + idx * (360 / count) + gapDeg / 2;
          return (
            <circle
              key={idx}
              cx="11"
              cy="11"
              r={r}
              fill="none"
              strokeWidth="2.15"
              strokeLinecap="round"
              strokeDasharray={`${segLen} ${c}`}
              transform={`rotate(${rot} 11 11)`}
              className={`hi0-hier__ring-seg hi0-hier__ring-seg--${segState}`}
            />
          );
        })}
      </svg>
    </span>
  );
}

function PhaseCheckGlyph({
  status,
  kind,
  reducedMotion,
}: {
  status: LiveTracePhase['status'];
  kind: LiveTracePhase['kind'];
  reducedMotion: boolean;
}) {
  if (status === 'running') {
    return (
      <span className="hi0-hier__check-slot" aria-hidden="true">
        <PixelStatusMatrix
          variant={resolvePixelVariantForPhase(kind)}
          color="var(--hi0-accent, #1868c4)"
          size={13}
        />
      </span>
    );
  }

  if (status === 'error') {
    return (
      <span className="hi0-hier__check-circle hi0-hier__check-circle--error" aria-hidden="true">
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none">
          <path d="M2.8 2.8L7.2 7.2M7.2 2.8L2.8 7.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (status === 'blocked') {
    return (
      <span className="hi0-hier__check-circle hi0-hier__check-circle--blocked" aria-hidden="true">
        <svg width="9" height="9" viewBox="0 0 10 10" fill="none">
          <path d="M5 2.4V5.5M5 7.6H5.01" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  return (
    <motion.span
      className="hi0-hier__check-circle hi0-hier__check-circle--ok"
      initial={reducedMotion ? false : { scale: 0.68, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={reducedMotion ? { duration: 0 } : CHECK_SPRING}
      aria-hidden="true"
    >
      <svg width="9.5" height="9.5" viewBox="0 0 10 10" fill="none">
        <path
          d="M2.15 5.2L4.1 7.15L7.95 3.1"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </motion.span>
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

  const [internalTraceId] = useState<string | null>(null);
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
  const elapsedLabel = formatPhaseElapsed(elapsedMs, Boolean(isRunning));

  const localizedActivePhaseTitle = activePhase ? formatTracePhaseTitle(activePhase, locale) : '';
  const heroTitle =
    active.traceTitle?.trim() ||
    active.turnTitle?.trim() ||
    localizedActivePhaseTitle ||
    'Agent Run';

  const visiblePhases = embedded ? active.phases : active.phases.slice(-7);
  const ringSegments: Array<'done' | 'active' | 'error' | 'pending'> = active.phases
    .slice(-8)
    .map((p) =>
      p.status === 'ok'
        ? 'done'
        : p.status === 'running'
          ? 'active'
          : p.status === 'error' || p.status === 'blocked'
            ? 'error'
            : 'pending',
    );

  const donePhases = active.phases.filter((p) => p.status === 'ok').length;
  const progressMeta =
    isRunning && active.phases.length > 0
      ? `${donePhases}/${active.phases.length}`
      : tp('activity.run.steps', active.stepCount);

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
      {/* Compact Hero Row: Title + Agent Subline on left | Elapsed + Segmented Ring on right */}
      <div
        className="hi0-hier__hero"
        data-clickable={Boolean(embedded && onSelectSession)}
        onClick={embedded && onSelectSession ? () => onSelectSession(active) : undefined}
      >
        <div className="hi0-hier__hero-main">
          <MorphingLabel text={heroTitle} className="hi0-hier__hero-title" title={heroTitle} multiline />
          <div className="hi0-hier__hero-sub">
            <AgentAvatarSmall userId={active.userId} client={active.client} color={active.userColor} />
            <span className="hi0-hier__agent-name">{displayAgent}</span>
            <span className="hi0-hier__sep">·</span>
            <span>{progressMeta}</span>
          </div>
        </div>

        <div className="hi0-hier__hero-right">
          <span className="hi0-hier__clock" data-running={isRunning}>
            <RollingNumber value={elapsedLabel} />
          </span>
          <IslandProgressRing
            segments={ringSegments}
            status={active.turnStatus}
            reducedMotion={reducedMotion}
          />
        </div>
      </div>

      {/* Borderless Checklist & Subway-Line Phase Drill-Down */}
      <ul className="hi0-hier__phases">
        {visiblePhases.map((phase) => {
          const isExp = expandedPhaseId === phase.id;
          const isPhaseSelected = Boolean(embedded && selectedPhaseId === phase.id && !selectedActionId);
          const phaseSteps = stepsByPhase.get(phase.id) ?? [];
          const phaseRunning = phase.status === 'running';
          const phaseTitle = formatTracePhaseTitle(phase, locale);

          return (
            <li
              key={phase.id}
              className="hi0-hier__phase-item"
              data-status={phase.status}
              data-expanded={isExp}
              data-selected={isPhaseSelected}
            >
              <button
                type="button"
                className="hi0-hier__phase-btn"
                data-status={phase.status}
                aria-expanded={isExp}
                onClick={() => {
                  setExpandedPhaseId((cur) => (cur === phase.id ? null : phase.id));
                  onSelectPhase?.(active, phase);
                }}
              >
                <PhaseCheckGlyph
                  status={phase.status}
                  kind={phase.kind}
                  reducedMotion={reducedMotion}
                />
                <span className="hi0-hier__phase-title" title={phaseTitle}>
                  {phaseTitle}
                </span>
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
                            height: EXPAND_SPRING,
                            opacity: { duration: 0.15, ease: [0.16, 1, 0.3, 1] },
                          }
                    }
                  >
                    <div className="hi0-hier__l4">
                      {phaseSteps.length > 0 ? (
                        phaseSteps.map((step) => (
                          <div
                            key={step.actionId}
                            className="hi0-hier__l4-row"
                            data-selected={selectedActionId === step.actionId}
                            onClick={onSelectStep ? () => onSelectStep(step) : undefined}
                          >
                            <span className="hi0-hier__l4-dot" data-status={step.status} aria-hidden="true" />
                            <div className="hi0-hier__l4-head">
                              <span className="hi0-hier__l4-summary" title={step.summary}>
                                {formatActivitySummary(step, locale)}
                              </span>
                              <span className="hi0-hier__l4-tool" title={step.tool}>
                                {formatMcpToolName(step.tool, locale)}
                              </span>
                              {typeof step.elapsedMs === 'number' ? (
                                <span className="hi0-hier__l4-ms">
                                  {formatPhaseElapsed(step.elapsedMs, false)}
                                </span>
                              ) : null}
                            </div>

                            {step.command ? (
                              <div className="hi0-hier__l4-cmd">
                                <code>$ {step.command}</code>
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
                                {step.workspaceDiff.slice(0, 3).map((p) => (
                                  <button
                                    key={p}
                                    type="button"
                                    className="hi0-hier__l4-file"
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      onOpenOutput(p.replace(/^[+-~?]\s+/, '').trim());
                                    }}
                                  >
                                    <FileText size={10.5} aria-hidden="true" />
                                    <span>{p.replace(/^[+-~?]\s+/, '').split('/').pop() || p}</span>
                                  </button>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ))
                      ) : (
                        <div className="hi0-hier__l4-row">
                          <span className="hi0-hier__l4-dot" data-status={phase.status} aria-hidden="true" />
                          <span className="hi0-hier__l4-summary">
                            {phase.targets.length > 0
                              ? phase.targets.join(' · ')
                              : tp('activity.run.actionsCompleted', phase.stepCount)}
                          </span>
                        </div>
                      )}
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </li>
          );
        })}
      </ul>

      {/* Compact Footer → Open Full Activity Window */}
      {!embedded && onOpenRun ? (
        <div className="hi0-hier__footer">
          <button
            type="button"
            className="hi0-hier__open-run"
            onClick={() => onOpenRun(active.traceId)}
          >
            <span>{t('activity.openWindow')}</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
