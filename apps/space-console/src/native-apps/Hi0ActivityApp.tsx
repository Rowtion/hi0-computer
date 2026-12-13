import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';
import {
  Activity,
  ArrowUpRight,
  ChevronRight,
  Cpu,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Globe,
  PlugZap,
  Terminal,
} from 'lucide-react';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
  LiveWorkspaceOutput,
} from '../types/activity';
import type { RuntimeGpuInfo, RuntimeResourcesInfo } from '../chat/SettingsModal';
import { McpSettingsSection } from '../chat/McpSettingsSection';
import { ResourcesSettingsSection } from '../chat/ResourcesSettingsSection';
import '../chat/settings-macos.css';
import './hi0-activity.css';
import {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
} from '../agent-island';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { formatMcpToolName, formatTracePhaseTitle } from '../lib/trace-i18n';
import { BUILTIN_AGENT_META, type BuiltinClientId } from '../onboarding/ai-agents';
import {
  ACTIVITY_IMAGE_EXTS,
  extOfName,
  formatByteSize,
  formatClockTime,
  normalizeWorkspaceRel,
  selectRegisteredActivityAgents,
  type ActivityHostClientSummary,
  type ActivityOsUserSummary,
} from './activity-helpers';
import { classifyWorkspaceFile } from './file-types';

export interface Hi0ActivityAppProps {
  entries: LiveActivityEntry[];
  liveHierarchies?: LiveActivityHierarchy[];
  recentOutputs: LiveWorkspaceOutput[];
  resources?: RuntimeResourcesInfo | null;
  gpu?: RuntimeGpuInfo | null;
  demoMode?: boolean;
  resetting?: boolean;
  onResetVm?: () => void;
  agentRevision?: number;
  onAgentChanged?: () => void;
  initialTarget?: string | null;
  onOpenOutput: (path: string) => void;
  onOpenInFiles?: (dirPath: string) => void;
}

type TopMode = 'activity' | 'mcp' | 'resources';
type DeliverableTone = 'web' | 'image' | 'doc' | 'data' | 'code';
type ConsolePaneTab = 'output' | 'script';

interface AnsiSpan {
  text: string;
  color?: string;
  bold?: boolean;
}

interface RunDeliverable {
  relPath: string;
  rawPath: string;
  name: string;
  title?: string;
  size: number;
  mtimeMs?: number;
  tone: DeliverableTone;
  isImage: boolean;
}

interface RunStory {
  traceId: string;
  userId: string;
  client: string;
  agentName: string;
  agentColor?: string;
  title: string;
  subtitle?: string;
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
const CHECK_POP_SPRING = { type: 'spring' as const, stiffness: 520, damping: 28, mass: 0.65 };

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

function formatDurationMs(ms?: number, running = false): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return running ? '0.0s' : '';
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

/**
 * Kites Motion `onboarding-checklist-286937`:
 * Segmented circular SVG progress ring that morphs into a soft filled badge when completed.
 */
function SegmentedProgressRing({
  segments,
  status,
  reducedMotion,
}: {
  segments: ReadonlyArray<'done' | 'active' | 'error' | 'pending'>;
  status: RunStory['status'];
  reducedMotion: boolean;
}) {
  if (status === 'ok') {
    return (
      <motion.span
        key="ring-done"
        className="hi0-act-ring-badge hi0-act-ring-badge--ok"
        initial={reducedMotion ? false : { scale: 0.76, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={reducedMotion ? { duration: 0 } : CHECK_POP_SPRING}
        aria-hidden="true"
      >
        <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
          <circle cx="13" cy="13" r="11" fill="currentColor" fillOpacity="0.14" />
          <circle cx="13" cy="13" r="10.25" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.88" />
          <motion.path
            d="M8.8 13.3L11.6 16.1L17.4 10.2"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reducedMotion ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          />
        </svg>
      </motion.span>
    );
  }

  if (status === 'error' || status === 'blocked') {
    const tone = status === 'error' ? 'error' : 'blocked';
    return (
      <span className={`hi0-act-ring-badge hi0-act-ring-badge--${tone}`} aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
          <circle cx="13" cy="13" r="11" fill="currentColor" fillOpacity="0.14" />
          <circle cx="13" cy="13" r="10.25" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.88" />
          {status === 'error' ? (
            <path
              d="M10 10L16 16M16 10L10 16"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          ) : (
            <path
              d="M13 9V13.6M13 16.8H13.01"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          )}
        </svg>
      </span>
    );
  }

  const count = Math.max(1, Math.min(8, segments.length || 1));
  const r = 10.25;
  const c = 2 * Math.PI * r;
  const gapDeg = count === 1 ? 72 : Math.min(28, 128 / count);
  const segDeg = 360 / count - gapDeg;
  const segLen = Math.max(2.5, (segDeg / 360) * c);

  return (
    <span className="hi0-act-ring" aria-hidden="true">
      <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
        {Array.from({ length: count }, (_, idx) => {
          const segState = segments[idx] ?? 'pending';
          const rot = -90 + idx * (360 / count) + gapDeg / 2;
          return (
            <circle
              key={idx}
              cx="13"
              cy="13"
              r={r}
              fill="none"
              strokeWidth="2.35"
              strokeLinecap="round"
              strokeDasharray={`${segLen} ${c}`}
              transform={`rotate(${rot} 13 13)`}
              className={`hi0-act-ring__seg hi0-act-ring__seg--${segState}`}
            />
          );
        })}
      </svg>
    </span>
  );
}

/**
 * Solid filled status dot/check matching `onboarding-checklist-286937` & `ai-task-list-771709`.
 */
function ChecklistStatusGlyph({
  status,
  kind,
  reducedMotion,
}: {
  status: 'running' | 'ok' | 'error' | 'blocked';
  kind?: string | null;
  reducedMotion: boolean;
}) {
  if (status === 'running') {
    return (
      <span className="hi0-act-check-slot hi0-act-check-slot--running" aria-hidden="true">
        <PixelStatusMatrix
          variant={resolvePixelVariantForPhase(kind)}
          color="var(--hi0-accent, #1868c4)"
          size={15}
        />
      </span>
    );
  }

  if (status === 'error') {
    return (
      <span className="hi0-act-check-circle hi0-act-check-circle--error" aria-hidden="true">
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
          <path d="M2.8 2.8L7.2 7.2M7.2 2.8L2.8 7.2" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (status === 'blocked') {
    return (
      <span className="hi0-act-check-circle hi0-act-check-circle--blocked" aria-hidden="true">
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
          <path d="M5 2.4V5.5M5 7.6H5.01" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  return (
    <motion.span
      className="hi0-act-check-circle hi0-act-check-circle--ok"
      initial={reducedMotion ? false : { scale: 0.65, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={reducedMotion ? { duration: 0 } : CHECK_POP_SPRING}
      aria-hidden="true"
    >
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
        <path
          d="M2.15 5.2L4.1 7.15L7.95 3.1"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </motion.span>
  );
}

/**
 * Kites Motion `copy-button-that-survives-spam-clicks-973242`:
 * Timer-resetting copy trigger with animated stroke-draw checkmark.
 */
function SpamSafeCopyButton({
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
          <motion.span
            key="copied"
            className="hi0-act-copy-btn__glyph"
            initial={reducedMotion ? false : { scale: 0.72, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={reducedMotion ? undefined : { scale: 0.72, opacity: 0 }}
            transition={{ duration: 0.14 }}
            aria-hidden="true"
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <motion.path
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
          </motion.span>
        ) : (
          <motion.span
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
          </motion.span>
        )}
      </AnimatePresence>
      {label ? <span>{label}</span> : null}
    </button>
  );
}

function classifyDeliverableTone(name: string): { tone: DeliverableTone; isImage: boolean } {
  const ext = extOfName(name);
  if (ACTIVITY_IMAGE_EXTS.has(ext)) return { tone: 'image', isImage: true };
  if (ext === '.html' || ext === '.htm') return { tone: 'web', isImage: false };
  if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.parquet') {
    return { tone: 'data', isImage: false };
  }
  if (classifyWorkspaceFile(name).isCode) return { tone: 'code', isImage: false };
  return { tone: 'doc', isImage: false };
}

function DeliverableIcon({ tone }: { tone: DeliverableTone }) {
  if (tone === 'web') return <Globe size={14.5} aria-hidden="true" />;
  if (tone === 'data') return <FileSpreadsheet size={14.5} aria-hidden="true" />;
  if (tone === 'code') return <FileCode2 size={14.5} aria-hidden="true" />;
  return <FileText size={14.5} aria-hidden="true" />;
}

function buildDeliverableThumbUrl(relPath: string, mtimeMs?: number): string {
  const ext = extOfName(relPath);
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  if (ext === '.svg') {
    return `/api/space/file?path=${encodeURIComponent(relPath)}${qs}`;
  }
  return `/api/space/thumb?path=${encodeURIComponent(relPath)}&w=160${qs}`;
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

function stripInternalTags(raw: string): string {
  return raw
    .replace(/<hi0_present\b[^>]*\/?>/gi, '')
    .replace(/<\/hi0_present>/gi, '')
    .trim();
}

function buildStepCopyText(entry: LiveActivityEntry, localizedSummary: string): string {
  const parts: string[] = [`[${entry.tool}] ${localizedSummary}`];
  if (entry.command) parts.push(`$ ${entry.command}`);
  if (entry.code) parts.push(entry.code);
  if (entry.inputPreview) parts.push(entry.inputPreview);
  if (entry.outputTail) parts.push(stripInternalTags(entry.outputTail));
  if (entry.resultPreview) parts.push(stripInternalTags(entry.resultPreview));
  if (entry.errorMessage) parts.push(`ERROR: ${entry.errorMessage}`);
  return parts.filter(Boolean).join('\n\n').trim();
}

export function Hi0ActivityApp({
  entries,
  liveHierarchies = [],
  recentOutputs,
  resources = null,
  gpu = null,
  demoMode = false,
  resetting = false,
  onResetVm,
  agentRevision = 0,
  onAgentChanged,
  initialTarget,
  onOpenOutput,
}: Hi0ActivityAppProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const copyTimersRef = useRef<Record<string, number>>({});
  const autoSwitchedEmptyMcpRef = useRef(false);

  const [osUsers, setOsUsers] = useState<ActivityOsUserSummary[]>([]);
  const [hostClients, setHostClients] = useState<ActivityHostClientSummary[]>([]);
  const [clientsLoaded, setClientsLoaded] = useState(false);
  const [usersRev, setUsersRev] = useState(0);

  const [topMode, setTopMode] = useState<TopMode>(() =>
    initialTarget === 'mcp' || initialTarget === 'resources' ? initialTarget : 'activity',
  );
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const [autoNarrow, setAutoNarrow] = useState(false);

  const [toggledPhases, setToggledPhases] = useState<Record<string, boolean>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [stepConsoleTabs, setStepConsoleTabs] = useState<Record<string, ConsolePaneTab>>({});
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

  // Auto-collapse sidebar into 56px icon rail when Hi0NativeWindow is snapped narrow (< 680px)
  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((items) => {
      const w = items[0]?.contentRect.width ?? 900;
      const narrow = w < 680;
      setAutoNarrow((prev) => {
        if (prev !== narrow) {
          setManualCollapsed(null);
        }
        return narrow;
      });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Cmd/Ctrl + B keyboard shortcut to toggle sidebar ↔ icon rail
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'b') {
        const root = shellRef.current;
        if (!root) return;
        const winEl = root.closest('.hi0-window--native');
        if (winEl && winEl.getAttribute('data-focused') === 'false') return;
        ev.preventDefault();
        setManualCollapsed((cur) => !(cur ?? autoNarrow));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [autoNarrow]);

  useEffect(() => {
    if (initialTarget === 'mcp' || initialTarget === 'resources') {
      setTopMode(initialTarget);
    } else if (initialTarget === 'stream' || initialTarget === 'activity') {
      setTopMode('activity');
    }
  }, [initialTarget]);

  // Load registered OS user directory via /api/mcp/clients
  useEffect(() => {
    let cancelled = false;
    const loadUsers = async () => {
      try {
        const res = await fetch('/api/mcp/clients');
        if (!res.ok) return;
        const data = (await res.json()) as {
          ok?: boolean;
          clients?: ActivityHostClientSummary[];
          users?: ActivityOsUserSummary[];
        };
        if (!cancelled) {
          if (Array.isArray(data.clients)) setHostClients(data.clients);
          if (Array.isArray(data.users)) setOsUsers(data.users);
          setClientsLoaded(true);
        }
      } catch {
        // Ignore transient network errors
      }
    };
    void loadUsers();
    const timer = window.setInterval(() => {
      void loadUsers();
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [usersRev, agentRevision]);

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
    () => selectRegisteredActivityAgents(osUsers, entries, hostClients),
    [entries, hostClients, osUsers],
  );

  const agentById = useMemo(() => {
    const m = new Map<string, (typeof agents)[number]>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const outputByRel = useMemo(() => {
    const m = new Map<string, LiveWorkspaceOutput>();
    for (const o of recentOutputs) {
      if (!o.isDirectory) {
        m.set(normalizeWorkspaceRel(o.path), o);
      }
    }
    return m;
  }, [recentOutputs]);

  const fileOutputs = useMemo(
    () => recentOutputs.filter((o) => !o.isDirectory),
    [recentOutputs],
  );

  const connectedClientCount = useMemo(() => {
    const ids = new Set<string>();
    for (const c of hostClients) {
      if (c.connected) ids.add(c.userId || c.id);
    }
    for (const a of agents) {
      ids.add(a.id);
    }
    return ids.size;
  }, [agents, hostClients]);

  // Guide completely fresh unconnected workspaces directly to AI Clients setup
  useEffect(() => {
    if (demoMode || !clientsLoaded || autoSwitchedEmptyMcpRef.current) return;
    if (initialTarget === 'resources') return;
    const isEmptyUnconnected =
      connectedClientCount === 0 &&
      entries.length === 0 &&
      liveHierarchies.length === 0 &&
      fileOutputs.length === 0;
    if (isEmptyUnconnected) {
      autoSwitchedEmptyMcpRef.current = true;
      setTopMode('mcp');
    }
  }, [
    demoMode,
    clientsLoaded,
    connectedClientCount,
    entries.length,
    liveHierarchies.length,
    fileOutputs.length,
    initialTarget,
  ]);

  // Build unified RunStory objects (combining liveHierarchies + standalone entries)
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
        const { tone, isImage } = classifyDeliverableTone(name);
        list.push({
          relPath: rel,
          rawPath: clean,
          name,
          title: title && title !== name ? title : undefined,
          size: hit?.size ?? 0,
          mtimeMs: hit?.mtimeMs,
          tone,
          isImage,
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
      const localizedPhaseTitle = activePhase ? formatTracePhaseTitle(activePhase, locale) : '';
      const title =
        h.traceTitle?.trim() ||
        h.turnTitle?.trim() ||
        localizedPhaseTitle ||
        (matchedSteps[0] ? formatActivitySummary(matchedSteps[0], locale) : 'Agent Run');
      const subtitle =
        isRunning && localizedPhaseTitle && localizedPhaseTitle !== title
          ? localizedPhaseTitle
          : h.turnTitle && h.turnTitle !== title
            ? h.turnTitle
            : undefined;

      const agentMeta = agentById.get(uid);
      const agentName = h.userDisplayName || agentMeta?.name || h.client || 'Agent';
      const status: RunStory['status'] = isRunning
        ? 'running'
        : h.turnStatus === 'error' || matchedSteps.some((s) => s.status === 'error')
          ? 'error'
          : h.turnStatus === 'blocked' || matchedSteps.some((s) => s.status === 'blocked')
            ? 'blocked'
            : 'ok';

      stories.push({
        traceId: `${h.traceId}:${h.turnId || '0'}`,
        userId: uid,
        client: h.client,
        agentName,
        agentColor: h.userColor || agentMeta?.color,
        title,
        subtitle,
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
      const agentName = first.userDisplayName || agentMeta?.name || first.client || 'Agent';
      const status: RunStory['status'] = isRunning
        ? 'running'
        : sorted.some((s) => s.status === 'error')
          ? 'error'
          : sorted.some((s) => s.status === 'blocked')
            ? 'blocked'
            : 'ok';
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
  }, [agentById, entries, liveHierarchies, locale, outputByRel, selectedUserId]);

  function triggerCopy(key: string, text: string) {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => null);
    if (copyTimersRef.current[key]) {
      window.clearTimeout(copyTimersRef.current[key]);
    }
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

  function isPhaseOpen(story: RunStory, phase: LiveTracePhase): boolean {
    const key = `${story.traceId}::${phase.id}`;
    if (key in toggledPhases) {
      return toggledPhases[key];
    }
    if (phase.status === 'running' || phase.status === 'error' || phase.status === 'blocked') {
      return true;
    }
    if (story.phases.length === 1 && phase.stepCount <= 5) {
      return true;
    }
    return false;
  }

  function togglePhase(story: RunStory, phase: LiveTracePhase, currentOpen: boolean) {
    const key = `${story.traceId}::${phase.id}`;
    setToggledPhases((prev) => ({ ...prev, [key]: !currentOpen }));
  }

  function isStepDrawerOpen(step: LiveActivityEntry): boolean {
    if (step.actionId in expandedSteps) {
      return expandedSteps[step.actionId];
    }
    return step.status === 'running' || step.status === 'error';
  }

  function renderStepNode(step: LiveActivityEntry, standalone = false): ReactNode {
    const summary = formatActivitySummary(step, locale);
    const toolLabel = formatMcpToolName(step.tool, locale);
    const elapsed = formatDurationMs(step.elapsedMs, step.status === 'running');

    const cleanedTail = step.outputTail ? stripInternalTags(step.outputTail) : '';
    const cleanedResult = step.resultPreview ? stripInternalTags(step.resultPreview) : '';
    const outputSpans = cleanedTail ? parseAnsiSpans(cleanedTail) : [];

    const hasOutput = Boolean(step.command || outputSpans.length > 0 || cleanedResult || step.status === 'running');
    const scriptText = (step.code || step.inputPreview || '').trim();
    const hasScript = scriptText.length > 0;
    const inspectable = hasOutput || hasScript;
    const drawerOpen = inspectable && isStepDrawerOpen(step);

    const activePane: ConsolePaneTab =
      hasOutput && hasScript
        ? stepConsoleTabs[step.actionId] ?? 'output'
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

    return (
      <div
        key={step.actionId}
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
              ? () => setExpandedSteps((prev) => ({ ...prev, [step.actionId]: !drawerOpen }))
              : undefined
          }
          onKeyDown={
            inspectable
              ? (ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    setExpandedSteps((prev) => ({ ...prev, [step.actionId]: !drawerOpen }));
                  }
                }
              : undefined
          }
        >
          {standalone ? (
            <ChecklistStatusGlyph
              status={step.status}
              kind={step.tool.includes('exec') ? 'run' : undefined}
              reducedMotion={reducedMotion}
            />
          ) : (
            <span className="hi0-act-step__dot" data-status={step.status} aria-hidden="true" />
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
            <motion.div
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
              <div className="hi0-act-console">
                <div className="hi0-act-console__bar">
                  {hasOutput && hasScript ? (
                    <LayoutGroup id={`console-tabs-${step.actionId}`}>
                      <div className="hi0-act-console__tabs" role="tablist">
                        {(['output', 'script'] as const).map((tab) => {
                          const selected = activePane === tab;
                          const tabLabel =
                            tab === 'output'
                              ? t('activity.console.output')
                              : step.code
                                ? (step.language ?? 'python').toLowerCase()
                                : t('activity.console.params');
                          return (
                            <button
                              key={tab}
                              type="button"
                              role="tab"
                              aria-selected={selected}
                              className="hi0-act-console__tab"
                              data-active={selected}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                setStepConsoleTabs((prev) => ({ ...prev, [step.actionId]: tab }));
                              }}
                            >
                              {selected ? (
                                <motion.span
                                  layoutId={`console-pill-${step.actionId}`}
                                  className="hi0-act-console__tab-pill"
                                  transition={reducedMotion ? { duration: 0 } : PILL_SPRING}
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span className="hi0-act-console__tab-label">{tabLabel}</span>
                            </button>
                          );
                        })}
                      </div>
                    </LayoutGroup>
                  ) : (
                    <span className="hi0-act-console__caption">
                      {activePane === 'script'
                        ? step.language ?? 'python'
                        : step.command
                          ? `$ ${step.command}`
                          : step.cwd || toolLabel}
                    </span>
                  )}

                  {copyContent ? (
                    <SpamSafeCopyButton
                      copied={Boolean(copiedKeys[`step:${step.actionId}:${activePane}`])}
                      compact
                      title={t('activity.console.copy')}
                      reducedMotion={reducedMotion}
                      onCopy={() => triggerCopy(`step:${step.actionId}:${activePane}`, copyContent)}
                    />
                  ) : null}
                </div>

                {activePane === 'output' ? (
                  <div className="hi0-act-console__body">
                    {hasOutput && hasScript && step.command ? (
                      <div className="hi0-act-console__cmd">$ {step.command}</div>
                    ) : null}
                    {outputSpans.length > 0 || step.status === 'running' ? (
                      <pre className="hi0-act-console__pre">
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
                      </pre>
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
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  }

  function renderRunBody(story: RunStory): ReactNode {
    return (
      <>
        {story.deliverables.length > 0 ? (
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
                      src={buildDeliverableThumbUrl(item.relPath, item.mtimeMs)}
                      alt=""
                      loading="lazy"
                    />
                  </span>
                ) : (
                  <span className="hi0-act-deliverable__icon" data-tone={item.tone}>
                    <DeliverableIcon tone={item.tone} />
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
        ) : null}

        {story.phases.length > 0 ? (
          <div className="hi0-act-checklist">
            {story.phases.map((phase) => {
              const open = isPhaseOpen(story, phase);
              const phaseTitle = formatTracePhaseTitle(phase, locale);
              const phaseSteps = story.stepsByPhase.get(phase.id) ?? [];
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
                    onClick={() => togglePhase(story, phase, open)}
                  >
                    <ChecklistStatusGlyph
                      status={phase.status}
                      kind={phase.kind}
                      reducedMotion={reducedMotion}
                    />

                    <span className="hi0-act-phase__title">
                      {phaseRunning ? <MorphingLabel text={phaseTitle} /> : phaseTitle}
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
                      <motion.div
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
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </div>
              );
            })}

            {story.ungroupedSteps.length > 0 ? (
              <div className="hi0-act-flat-steps">
                {story.ungroupedSteps.map((step) => renderStepNode(step, true))}
              </div>
            ) : null}
          </div>
        ) : story.ungroupedSteps.length > 0 ? (
          <div className="hi0-act-checklist">
            {story.ungroupedSteps.map((step) => renderStepNode(step, true))}
          </div>
        ) : null}
      </>
    );
  }

  function renderPrimaryRun(story: RunStory): ReactNode {
    const isRunning = story.status === 'running';
    const liveElapsedMs = isRunning
      ? Math.max(story.elapsedMs, nowTick - story.startedAt)
      : story.elapsedMs;
    const elapsedText = formatDurationMs(liveElapsedMs, isRunning);
    const startClock = formatClockTime(story.startedAt, false);

    const totalUnits = story.phases.length > 0 ? story.phases.length : Math.max(1, story.allSteps.length);
    const doneUnits =
      story.phases.length > 0
        ? story.phases.filter((p) => p.status === 'ok').length
        : story.allSteps.filter((s) => s.status === 'ok').length;

    const ringSegments: Array<'done' | 'active' | 'error' | 'pending'> =
      story.phases.length > 0
        ? story.phases.slice(-8).map((p) =>
            p.status === 'ok'
              ? 'done'
              : p.status === 'running'
                ? 'active'
                : p.status === 'error' || p.status === 'blocked'
                  ? 'error'
                  : 'pending',
          )
        : story.allSteps.slice(-8).map((s) =>
            s.status === 'ok'
              ? 'done'
              : s.status === 'running'
                ? 'active'
                : s.status === 'error' || s.status === 'blocked'
                  ? 'error'
                  : 'pending',
          );

    const progressSummary = isRunning
      ? t('activity.run.progressRunning', { done: doneUnits, total: totalUnits })
      : tp('activity.run.progressDone', story.stepCount);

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

            <SegmentedProgressRing
              segments={ringSegments}
              status={story.status}
              reducedMotion={reducedMotion}
            />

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

        {renderRunBody(story)}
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
          <ChecklistStatusGlyph status={story.status} reducedMotion={reducedMotion} />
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
              <div className="hi0-act-history-item__inner">{renderRunBody(story)}</div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  }

  const memTotalGb = resources && resources.memoryTotalMb > 0 ? resources.memoryTotalMb / 1024 : 0;
  const memUsedMb =
    resources && resources.memoryTotalMb > 0
      ? Math.max(0, resources.memoryTotalMb - resources.memoryAvailableMb)
      : 0;
  const memUsedGb = memUsedMb / 1024;
  const memSummary = memTotalGb > 0 ? `${memUsedGb.toFixed(1)}/${Math.round(memTotalGb)}G` : '';

  const primaryStory = runStories[0] ?? null;
  const earlierStories = runStories.slice(1);

  const renderRailButton = (opts: {
    key: string;
    active: boolean;
    icon: ReactNode;
    label: string;
    live?: boolean;
    trailing?: string;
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
            {opts.live ? (
              <span className="hi0-act-rail__pip" aria-hidden="true" />
            ) : opts.trailing ? (
              <span className="hi0-act-rail__meta">{opts.trailing}</span>
            ) : null}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </button>
  );

  return (
    <div ref={shellRef} className="hi0-act-shell" data-collapsed={railCollapsed}>
      {/* Kites Motion `sidebar-that-collapses-into-an-icon-rail-530215`: Matte borderless sidebar */}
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
              active: topMode === 'activity' && selectedUserId === null,
              icon: <Activity size={15.5} strokeWidth={1.9} aria-hidden="true" />,
              label: t('activity.stream.allActivity'),
              live: anyRunning && selectedUserId !== null,
              onClick: () => {
                setTopMode('activity');
                setSelectedUserId(null);
              },
            })}

            {agents.map((agent) =>
              renderRailButton({
                key: `agent-${agent.id}`,
                active: topMode === 'activity' && selectedUserId === agent.id,
                icon: <AgentBrandMark id={agent.id} color={agent.color} size={15.5} colored />,
                label: agent.name,
                live: agent.working,
                onClick: () => {
                  if (topMode === 'activity' && selectedUserId === agent.id) {
                    setSelectedUserId(null);
                  } else {
                    setTopMode('activity');
                    setSelectedUserId(agent.id);
                  }
                },
              }),
            )}
          </nav>

          <div className="hi0-act-rail__footer">
            {renderRailButton({
              key: 'mcp',
              active: topMode === 'mcp',
              icon: <PlugZap size={15.5} strokeWidth={1.85} aria-hidden="true" />,
              label: t('settings.cat.mcp'),
              onClick: () => setTopMode('mcp'),
            })}

            {renderRailButton({
              key: 'resources',
              active: topMode === 'resources',
              icon: <Cpu size={15.5} strokeWidth={1.85} aria-hidden="true" />,
              label: t('settings.cat.resources'),
              trailing: memSummary || undefined,
              onClick: () => setTopMode('resources'),
            })}
          </div>
        </LayoutGroup>
      </motion.aside>

      {/* Single Continuous Inset Sheet — Pure Alabaster (Cloud) / Deep Obsidian (Abyss) */}
      <main className="hi0-act-sheet" style={{ '--hi0-sheet-pad': railCollapsed ? '28px' : '34px' } as CSSProperties}>
        <div className="hi0-act-sheet__scroll">
          <AnimatePresence mode="wait" initial={false}>
            {topMode === 'mcp' ? (
              <motion.section
                key="pane-mcp"
                className="hi0-act-panel arc-ui"
                aria-label={t('settings.cat.mcp')}
                initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
              >
                <div className="hi0-act-flow hi0-act-flow--settings">
                  <McpSettingsSection
                    settingsOpen={true}
                    onChanged={() => {
                      setUsersRev((r) => r + 1);
                      onAgentChanged?.();
                    }}
                  />
                </div>
              </motion.section>
            ) : topMode === 'resources' ? (
              <motion.section
                key="pane-resources"
                className="hi0-act-panel arc-ui"
                aria-label={t('settings.cat.resources')}
                initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
              >
                <div className="hi0-act-flow hi0-act-flow--settings">
                  <ResourcesSettingsSection
                    active={true}
                    demoMode={demoMode}
                    resources={resources}
                    gpu={gpu}
                    resetting={resetting}
                    onResetVm={onResetVm}
                  />
                </div>
              </motion.section>
            ) : (
              <motion.div
                key={`pane-activity-${selectedUserId ?? 'all'}`}
                className="hi0-act-flow"
                initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
              >
                {primaryStory ? (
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
                    <div className="hi0-act-empty__beacon" aria-hidden="true">
                      <span className="hi0-act-empty__ring" />
                      <span className="hi0-act-empty__core" />
                    </div>
                    <p className="hi0-act-empty__title">{t('activity.stream.emptyAll')}</p>
                    {connectedClientCount === 0 ? (
                      <button
                        type="button"
                        className="hi0-act-empty__action"
                        onClick={() => setTopMode('mcp')}
                      >
                        <PlugZap size={14} aria-hidden="true" />
                        <span>{t('settings.cat.mcp')}</span>
                      </button>
                    ) : null}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </main>
    </div>
  );
}
