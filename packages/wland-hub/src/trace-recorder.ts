import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ActionTier, ErrorCode } from '@hi0/protocol';
import type { ActivityEntry, ActivityHighlight, ActivityLiveHierarchy, ActivityToolName } from './activity.js';
import type { DeclaredOutputInput } from './declared-outputs.js';
import type { EfficiencyScorecard } from './mcp-behavior.js';
import { redactSecretText } from './redaction.js';
import {
  applyPlanUpdate,
  classifyStepForPhase,
  finalizePlanOnTurnEnd,
  formatCoalescedPhaseTitle,
  inferPhaseKindFromTitle,
  isNoisePhaseArtifact,
  resolveDeclaredPhaseKind,
  type VisualTracePhase,
  type VisualTracePhaseKind,
  type VisualTracePlan,
} from './trace-phases.js';

export type TraceHierarchySource = 'explicit' | 'declared' | 'inferred';

export type TraceWorkDeclarationAction = 'new_session' | 'new_turn' | 'continue_turn';

export interface TraceWorkDeclaration {
  action: TraceWorkDeclarationAction;
  sessionId?: string;
  sessionTitle?: string;
  turnId?: string;
  turnTitle?: string;
  plan?: string[];
  stepIndex?: number;
  totalSteps?: number;
  phaseTitle?: string;
  outputs?: DeclaredOutputInput[];
}

export interface RecentSessionHint {
  sessionId: string;
  sessionTitle: string;
  lastTurnId?: string;
  lastTurnTitle?: string;
  updatedAt: number;
  active: boolean;
  source?: TraceHierarchySource;
}

export interface VisualTraceStep {
  seq: number;
  turnId: string;
  phaseId?: string;
  actionId: string;
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  tier: ActionTier;
  tool: ActivityToolName;
  action?: string;
  summary: string;
  command?: string;
  cwd?: string;
  savedPath?: string;
  strokeCount?: number;
  status: 'ok' | 'error' | 'blocked';
  startedAt: number;
  finishedAt: number;
  elapsedMs: number;
  llmGapMs: number | null;
  exitCode?: number;
  errorCode?: ErrorCode;
  errorMessage?: string;
  outputTail?: string;
  workspaceDiff?: string[];
  highlight?: ActivityHighlight;
  frameFile?: string;
  frameWidth?: number;
  frameHeight?: number;
  privacySkippedFrame?: boolean;
}

export interface VisualTraceTurn {
  id: string;
  index: number;
  title: string;
  customTitle?: boolean;
  source?: TraceHierarchySource;
  plan?: VisualTracePlan;
  phases: VisualTracePhase[];
  startedAt: number;
  finishedAt: number;
  elapsedMs: number;
  llmGapMs: number;
  stepCount: number;
  frameCount: number;
  startSeq: number;
  endSeq: number;
  status: 'ok' | 'error' | 'blocked';
  outputs: string[];
  coverFrameFile?: string;
}

export interface VisualTraceScorecardSummary {
  steps: number;
  substeps: number;
  llmThinkMs: number;
  toolExecMs: number;
  llmThinkRatio: number;
  wastedTurns: number;
  wastedTurnRatio: number;
  screenshotCount: number;
  channelMix: Record<string, number>;
}

export interface VisualTraceRecord {
  version: 1;
  id: string;
  sessionId?: string;
  title: string;
  customTitle?: boolean;
  source?: TraceHierarchySource;
  workspaceName?: string;
  createdAt: number;
  updatedAt: number;
  viewport: { width: number; height: number };
  clients: string[];
  turnCount: number;
  stepCount: number;
  frameCount: number;
  totalExecMs: number;
  totalLlmGapMs: number;
  wallClockMs: number;
  outputs: string[];
  scorecard?: VisualTraceScorecardSummary;
  turns: VisualTraceTurn[];
  steps: VisualTraceStep[];
}

export interface VisualTraceSummary {
  id: string;
  sessionId?: string;
  title: string;
  source?: TraceHierarchySource;
  workspaceName?: string;
  createdAt: number;
  updatedAt: number;
  clients: string[];
  turnCount: number;
  stepCount: number;
  frameCount: number;
  totalExecMs: number;
  totalLlmGapMs: number;
  wallClockMs: number;
  outputs: string[];
  recentTurns: Array<{
    id: string;
    index: number;
    title: string;
    source?: TraceHierarchySource;
    phaseCount: number;
    stepCount: number;
    status: 'ok' | 'error' | 'blocked';
    plan?: VisualTracePlan;
  }>;
  coverFrameFile?: string;
  sizeBytes: number;
  active: boolean;
}

export interface VisualTraceLiveMeta {
  sessionId?: string;
  traceId: string;
  traceTitle: string;
  turnId: string;
  turnTitle: string;
  traceSource: TraceHierarchySource;
  phaseId?: string;
  phaseKind?: VisualTracePhaseKind;
  phaseTitle?: string;
  phaseStepCount?: number;
  phaseElapsedMs?: number;
  planStepIndex?: number;
  planTotalSteps?: number;
  liveHierarchy?: ActivityLiveHierarchy;
}

export interface VisualTraceExportOptions {
  title?: string;
  turnId?: string;
  turnIds?: readonly string[];
  startSeq?: number;
  endSeq?: number;
  excludeSeqs?: readonly number[];
  includeOutputs?: boolean;
}

export interface VisualTraceFrameCaptureResult {
  data: Buffer;
  width: number;
  height: number;
  commitSeq: number;
}

export interface VisualTraceRecorderOptions {
  /** Directory where `.hi0/traces` folders are stored. */
  getTracesDir: () => string | null;
  /** Optional non-waking frame capture callback (must return null when idle). */
  captureFrame?: () => VisualTraceFrameCaptureResult | null;
  /** Current logical desktop viewport for highlight alignment. */
  getViewport?: () => { width: number; height: number };
  /** Maximum number of retained traces on disk (default 30). */
  maxTraces?: number;
  /** Maximum total disk footprint across all traces in bytes (default 150 MB). */
  maxTotalBytes?: number;
  /** Inactivity gap (ms) before starting a fresh inferred Session trace (default 30 min). */
  sessionIdleSplitMs?: number;
  /** Inactivity gap (ms) before splitting an undeclared inferred Turn (default 10 min; declared/explicit turns never split on idle). */
  turnIdleSplitMs?: number;
  /** Minimum interval (ms) between consecutive JPEG frame captures (default 600ms). */
  minFrameIntervalMs?: number;
  /** Enable/disable recording (default true). */
  enabled?: boolean;
}

const GUI_CAPTURE_TOOLS = new Set<ActivityToolName>([
  'app_launch',
  'app_window',
  'ui_act',
  'ui_pointer',
  'ui_type',
  'ui_screenshot',
]);

/** Housekeeping / probe tools that should not lock in a Session or Turn title. */
const LOW_SIGNAL_TITLE_TOOLS = new Set<ActivityToolName>([
  'app_list',
  'ui_observe',
  'ui_wait',
  'ui_screenshot',
  'hi0_search',
  'hi0_screenshot',
]);

const SAFE_TRACE_ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/i;
const SAFE_TURN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SAFE_FRAME_FILE_RE = /^step-\d{4}\.jpg$/;

/**
 * Redact common API keys, tokens, passwords, and private keys before persisting
 * or exporting trace text fields (delegates to the unified scrubber in redaction.ts).
 */
export function redactTraceText(raw: string): string {
  return redactSecretText(raw, {
    placeholder: '[REDACTED]',
    privateKeyPlaceholder: '[REDACTED_PRIVATE_KEY]',
  });
}

export function isPrivacySensitiveStep(
  tool: ActivityToolName,
  input?: Record<string, unknown>,
  entry?: Pick<ActivityEntry, 'summary' | 'command'>,
): boolean {
  if (tool === 'human_takeover') {
    const kind = typeof input?.kind === 'string' ? input.kind.toLowerCase() : '';
    if (!kind || kind === 'login' || kind === '2fa' || kind === 'captcha') {
      return true;
    }
  }
  if (tool === 'ui_act' && typeof input?.action === 'string' && input.action === 'fill_credential') {
    return true;
  }
  if (tool === 'ui_type' && input?.sensitive === true) {
    return true;
  }
  const summary = entry?.summary ?? '';
  if (/\b(?:fill_credential|credential|password|2fa|otp|passcode)\b/i.test(summary)) {
    return true;
  }
  return false;
}

function summarizeScorecard(sc: EfficiencyScorecard | null | undefined): VisualTraceScorecardSummary | undefined {
  if (!sc) return undefined;
  return {
    steps: sc.steps,
    substeps: sc.substeps,
    llmThinkMs: sc.llmThinkMs,
    toolExecMs: sc.toolExecMs,
    llmThinkRatio: sc.llmThinkRatio,
    wastedTurns: sc.wastedTurns,
    wastedTurnRatio: sc.wastedTurnRatio,
    screenshotCount: sc.screenshotCount,
    channelMix: { ...sc.channelMix },
  };
}

function dirSizeBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, ent.name);
      if (ent.isDirectory()) {
        total += dirSizeBytes(full);
      } else if (ent.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // Ignore
        }
      }
    }
  } catch {
    // Ignore
  }
  return total;
}

function isMeaningfulTitleStep(tool: ActivityToolName, action?: string): boolean {
  if (LOW_SIGNAL_TITLE_TOOLS.has(tool)) return false;
  if (tool === 'workspace_files' && (action === 'list' || action === 'stat' || action === 'resolve_host_path')) {
    return false;
  }
  return true;
}

function cleanShortTitle(raw: string, maxLen = 140): string {
  const clean = redactTraceText(raw).replace(/\s+/g, ' ').trim();
  return clean.slice(0, maxLen);
}

/**
 * Parse and sanitize an optional `declare` JSON payload attached to any MCP tool call.
 * Forgivingly infers `action` if omitted so real-world external LLMs succeed reliably.
 */
export function parseTraceWorkDeclaration(raw: unknown): TraceWorkDeclaration | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawAction = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : '';
  const rawSessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  const sessionId = rawSessionId && SAFE_TRACE_ID_RE.test(rawSessionId) ? rawSessionId : undefined;
  const rawTurnId = typeof obj.turnId === 'string' ? obj.turnId.trim() : '';
  const turnId = rawTurnId && SAFE_TURN_ID_RE.test(rawTurnId) ? rawTurnId : undefined;
  const sessionTitle =
    typeof obj.sessionTitle === 'string' && obj.sessionTitle.trim()
      ? cleanShortTitle(obj.sessionTitle)
      : undefined;
  const turnTitle =
    typeof obj.turnTitle === 'string' && obj.turnTitle.trim()
      ? cleanShortTitle(obj.turnTitle)
      : undefined;
  const phaseTitle =
    typeof obj.phaseTitle === 'string' && obj.phaseTitle.trim()
      ? cleanShortTitle(obj.phaseTitle)
      : undefined;
  const plan = Array.isArray(obj.plan)
    ? obj.plan
        .filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
        .map((s) => cleanShortTitle(s, 120))
        .filter(Boolean)
        .slice(0, 12)
    : undefined;
  const stepIndex =
    typeof obj.stepIndex === 'number' && Number.isFinite(obj.stepIndex) && obj.stepIndex >= 1
      ? Math.min(12, Math.round(obj.stepIndex))
      : undefined;
  const totalSteps =
    typeof obj.totalSteps === 'number' && Number.isFinite(obj.totalSteps) && obj.totalSteps >= 1
      ? Math.min(12, Math.round(obj.totalSteps))
      : undefined;
  const outputs: DeclaredOutputInput[] | undefined = Array.isArray(obj.outputs)
    ? obj.outputs
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
        .map((item) => {
          const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
          const rawTitle = typeof item.title === 'string' ? cleanShortTitle(item.title, 96) : '';
          return rawPath ? { path: rawPath, title: rawTitle } : null;
        })
        .filter((item): item is DeclaredOutputInput => Boolean(item))
        .slice(0, 12)
    : undefined;

  let action: TraceWorkDeclarationAction | null = null;
  if (rawAction === 'new_session' || rawAction === 'new_turn' || rawAction === 'continue_turn') {
    action = rawAction;
  } else if (rawAction === 'complete_turn') {
    action = 'continue_turn';
  } else if (sessionId && turnTitle && !turnId) {
    action = 'new_turn';
  } else if (
    sessionId &&
    (turnId || !turnTitle || stepIndex !== undefined || phaseTitle !== undefined || (outputs && outputs.length > 0))
  ) {
    action = 'continue_turn';
  } else if (
    !sessionTitle &&
    !turnTitle &&
    (stepIndex !== undefined ||
      phaseTitle !== undefined ||
      (plan && plan.length > 0) ||
      (outputs && outputs.length > 0))
  ) {
    action = 'continue_turn';
  } else if (sessionTitle || turnTitle) {
    action = 'new_session';
  }

  if (!action) return null;
  return {
    action,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(turnId ? { turnId } : {}),
    ...(turnTitle ? { turnTitle } : {}),
    ...(plan && plan.length > 0 ? { plan } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(phaseTitle ? { phaseTitle } : {}),
    ...(outputs && outputs.length > 0 ? { outputs } : {}),
  };
}

function deriveStepTitle(step: Pick<VisualTraceStep, 'summary' | 'client' | 'tool'>): string {
  const clean = cleanShortTitle(step.summary);
  if (clean) return clean;
  return `${step.client || 'Agent'} · ${step.tool}`;
}

function deriveInitialSessionTitle(
  client: string,
  workspaceName?: string,
  fallbackTitle?: string,
): { title: string; promoted: boolean } {
  if (workspaceName?.trim()) {
    const label = client?.trim() && client !== 'mcp-stdio' ? client.trim() : 'Hi0 Session';
    return { title: cleanShortTitle(`${label} · ${workspaceName.trim()}`), promoted: true };
  }
  if (fallbackTitle?.trim()) {
    return { title: cleanShortTitle(fallbackTitle), promoted: false };
  }
  return { title: cleanShortTitle(`${client || 'Agent'} Session`), promoted: false };
}

interface ActiveTraceBucket {
  trace: VisualTraceRecord;
  traceDir: string;
  lastStepFinishedAt: number;
  sessionTitlePromoted: boolean;
  turnTitlePromoted: Map<string, boolean>;
  forceNextTurnBoundary: boolean;
}

interface TransportPin {
  transportKey: string;
  traceId: string;
  turnId?: string;
  declared: boolean;
  reminderIssued: boolean;
  pinnedAt: number;
  workspaceName?: string;
  client?: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  lastActiveApp?: string;
  declaredPhaseKey?: string;
  declaredPhaseTitle?: string;
  pendingBackfillTraceId?: string;
  pendingBackfillSteps: number;
  pendingBackfillCreatedAt?: number;
}

const MAX_ACTIVE_TRACES = 32;
const MAX_TRANSPORT_PINS = 64;
const BACKFILL_MAX_STEPS = 3;
const BACKFILL_MAX_WINDOW_MS = 120_000;

/**
 * Side-channel, zero-drag Visual Trace recorder with 3-tier hierarchy:
 *   Session (`traceId`) -> Turn (`turnId`) -> Step (`actionId` / `seq`)
 *
 * - External MCP agents declare Session & Turn intent once per chat/turn via an optional
 *   `declare` JSON object on any of the 12 MCP tools (`new_session` | `new_turn` | `continue_turn`).
 *   Hub pins the declared `(traceId, turnId)` for subsequent tool calls, supports cross-restart
 *   resume from disk, and backfills 1-3 undeclared initial steps if an agent declares on Call 2.
 * - Built-in Hi0 Agent maps 1:1 from chat `threadId` + exact user prompt (`source: 'explicit'`).
 * - Undeclared external agents degrade honestly (`source: 'inferred'`) using structural boundaries
 *   (workspace root switch, human takeover, or long 10m idle) instead of artificial 30s cuts.
 * - Never blocks MCP tool execution and never wakes an idle ShadowCompositor.
 */
export class VisualTraceRecorder {
  private readonly getTracesDir: () => string | null;
  private readonly captureFrame?: () => VisualTraceFrameCaptureResult | null;
  private readonly getViewport: () => { width: number; height: number };
  private readonly maxTraces: number;
  private readonly maxTotalBytes: number;
  private readonly sessionIdleSplitMs: number;
  private readonly turnIdleSplitMs: number;
  private readonly minFrameIntervalMs: number;

  private enabled: boolean;
  private activeTraces = new Map<string, ActiveTraceBucket>();
  private memoryArchive = new Map<string, VisualTraceRecord>();
  private transportPins = new Map<string, TransportPin>();
  private lastActiveTraceId: string | null = null;
  private lastFrameCapturedAt = 0;
  private lastCapturedCommitSeq = -1;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: VisualTraceRecorderOptions) {
    this.getTracesDir = options.getTracesDir;
    this.captureFrame = options.captureFrame;
    this.getViewport = options.getViewport ?? (() => ({ width: 1280, height: 800 }));
    this.maxTraces = Math.max(1, options.maxTraces ?? 30);
    this.maxTotalBytes = Math.max(2 * 1024 * 1024, options.maxTotalBytes ?? 150 * 1024 * 1024);
    this.sessionIdleSplitMs = Math.max(5_000, options.sessionIdleSplitMs ?? 30 * 60_000);
    this.turnIdleSplitMs = Math.max(1_000, options.turnIdleSplitMs ?? 10 * 60_000);
    this.minFrameIntervalMs = Math.max(0, options.minFrameIntervalMs ?? 600);
    this.enabled = options.enabled ?? true;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  getActiveTraceId(sessionId?: string): string | null {
    const clean = sessionId?.trim();
    if (clean) {
      const pinned = this.transportPins.get(clean);
      if (pinned) return pinned.traceId;
      if (this.activeTraces.has(clean)) return clean;
      return null;
    }
    return this.lastActiveTraceId;
  }

  getActiveTraceIds(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, pin] of this.transportPins.entries()) {
      out[key] = pin.traceId;
    }
    return out;
  }

  /**
   * Signal that a human takeover / explicit pause occurred, so the next undeclared
   * or post-takeover step opens a new Conversation Turn.
   */
  markTurnBoundary(sessionId?: string): void {
    const clean = sessionId?.trim();
    if (clean) {
      const pin = this.transportPins.get(clean);
      const bucket = pin ? this.activeTraces.get(pin.traceId) : this.activeTraces.get(clean);
      if (bucket) bucket.forceNextTurnBoundary = true;
      return;
    }
    for (const b of this.activeTraces.values()) {
      b.forceNextTurnBoundary = true;
    }
  }

  /**
   * Signal that an external MCP session changed its active `/host` workspace root.
   * For undeclared external agents, switching project root cleanly opens a new Turn.
   */
  onWorkspaceRootChanged(transportSessionId: string, workspaceName?: string): void {
    const clean = transportSessionId.trim();
    if (!clean) return;
    const pin = this.transportPins.get(clean);
    if (!pin) return;
    const nextWs = workspaceName?.trim() || undefined;
    if (nextWs && pin.workspaceName && pin.workspaceName !== nextWs && !pin.declared) {
      const bucket = this.activeTraces.get(pin.traceId);
      if (bucket) bucket.forceNextTurnBoundary = true;
    }
    if (nextWs) {
      pin.workspaceName = nextWs;
    }
  }

  /**
   * Return true at most once per undeclared external transport so Hub can attach a
   * single non-blocking reminder to declare Session/Turn context.
   */
  consumeDeclarationReminder(context: {
    sessionId?: string;
    client?: string;
    userId?: string;
  }): boolean {
    const { transportKey } = this.resolveTransportKey(
      { client: context.client || '', userId: context.userId },
      context.sessionId,
    );
    const pin = this.transportPins.get(transportKey);
    if (!pin || pin.declared || pin.reminderIssued) return false;
    pin.reminderIssued = true;
    return true;
  }

  /**
   * Close a specific MCP transport's active pin when the client disconnects.
   */
  endSessionBucket(sessionId: string): boolean {
    const clean = sessionId.trim();
    if (!clean) return false;
    const pin = this.transportPins.get(clean);
    if (!pin) return false;
    this.transportPins.delete(clean);
    const stillPinned = Array.from(this.transportPins.values()).some((p) => p.traceId === pin.traceId);
    if (!stillPinned) {
      const bucket = this.activeTraces.get(pin.traceId);
      if (bucket && bucket.trace.turns.length > 0) {
        const snapshot = JSON.parse(JSON.stringify(bucket.trace)) as VisualTraceRecord;
        for (const turn of snapshot.turns) {
          for (const phase of turn.phases) {
            if (phase.status === 'running') phase.status = 'ok';
          }
        }
        this.memoryArchive.set(snapshot.id, snapshot);
        if (this.memoryArchive.size > this.maxTraces) {
          const oldestKey = this.memoryArchive.keys().next().value;
          if (oldestKey) this.memoryArchive.delete(oldestKey);
        }
      }
      this.activeTraces.delete(pin.traceId);
    }
    if (this.lastActiveTraceId === pin.traceId && !stillPinned) {
      const next = Array.from(this.activeTraces.values()).pop();
      this.lastActiveTraceId = next?.trace.id ?? null;
    }
    return true;
  }

  /**
   * Explicitly close the current active trace (for a specific sessionId or all buckets)
   * so the next action starts a fresh Session run.
   */
  startNewRun(title?: string, sessionId?: string): { previousTraceId: string | null } {
    const cleanSid = sessionId?.trim();
    if (cleanSid) {
      const prevPin = this.transportPins.get(cleanSid);
      const previousTraceId = prevPin?.traceId ?? null;
      this.endSessionBucket(cleanSid);
      if (title?.trim()) {
        const root = this.ensureTracesRoot();
        if (root) {
          const bucket = this.createActiveBucket(root, cleanShortTitle(title), {
            sessionId: cleanSid,
            customTitle: true,
            source: 'explicit',
          });
          this.setTransportPin({
            transportKey: cleanSid,
            traceId: bucket.trace.id,
            declared: true,
            reminderIssued: true,
            pinnedAt: Date.now(),
            pendingBackfillSteps: 0,
          });
        }
      }
      return { previousTraceId };
    }

    const previousTraceId = this.lastActiveTraceId;
    this.transportPins.clear();
    this.activeTraces.clear();
    this.lastActiveTraceId = null;
    this.lastCapturedCommitSeq = -1;
    if (title?.trim()) {
      const root = this.ensureTracesRoot();
      if (root) {
        const bucket = this.createActiveBucket(root, cleanShortTitle(title), {
          customTitle: true,
          source: 'explicit',
        });
        this.setTransportPin({
          transportKey: '__default__',
          traceId: bucket.trace.id,
          declared: true,
          reminderIssued: true,
          pinnedAt: Date.now(),
          pendingBackfillSteps: 0,
        });
      }
    }
    return { previousTraceId };
  }

  /**
   * Wait for any queued async disk writes to flush (handy for tests & export).
   */
  async flush(): Promise<void> {
    while (true) {
      const current = this.persistQueue;
      await current;
      if (this.persistQueue === current) break;
    }
  }

  private resolveTransportKey(
    entry: Pick<ActivityEntry, 'client' | 'userId'>,
    sessionId?: string,
  ): { transportKey: string; sessionId?: string } {
    const sid = sessionId?.trim();
    if (sid) return { transportKey: sid, sessionId: sid };
    if (this.transportPins.has('__default__')) {
      return { transportKey: '__default__' };
    }
    const fallback = entry.client?.trim() || entry.userId?.trim() || '__default__';
    return { transportKey: fallback };
  }

  private setTransportPin(pin: TransportPin): void {
    if (!this.transportPins.has(pin.transportKey) && this.transportPins.size >= MAX_TRANSPORT_PINS) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, p] of this.transportPins.entries()) {
        if (p.pinnedAt < oldestAt) {
          oldestAt = p.pinnedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) this.transportPins.delete(oldestKey);
    }
    this.transportPins.set(pin.transportKey, pin);
  }

  private isProbeOnlyTrace(trace: VisualTraceRecord): boolean {
    if (trace.frameCount > 0) return false;
    if (trace.steps.length === 0) return true;
    if (trace.steps.length > BACKFILL_MAX_STEPS) return false;
    return trace.steps.every((s) => !isMeaningfulTitleStep(s.tool, s.action));
  }

  private hydrateBucketFromDisk(traceId: string): ActiveTraceBucket | null {
    if (!SAFE_TRACE_ID_RE.test(traceId)) return null;
    const existing = this.activeTraces.get(traceId);
    if (existing) return existing;
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return null;
    const diskTrace = this.readTraceFromDisk(tracesRoot, traceId);
    if (!diskTrace) return null;

    const turnTitlePromoted = new Map<string, boolean>();
    for (const t of diskTrace.turns) {
      turnTitlePromoted.set(t.id, true);
    }
    const bucket: ActiveTraceBucket = {
      trace: diskTrace,
      traceDir: join(tracesRoot, traceId),
      lastStepFinishedAt: diskTrace.updatedAt || diskTrace.createdAt || Date.now(),
      sessionTitlePromoted: true,
      turnTitlePromoted,
      forceNextTurnBoundary: false,
    };
    this.registerActiveBucket(bucket);
    return bucket;
  }

  private registerActiveBucket(bucket: ActiveTraceBucket): void {
    if (!this.activeTraces.has(bucket.trace.id) && this.activeTraces.size >= MAX_ACTIVE_TRACES) {
      const pinnedTraceIds = new Set(Array.from(this.transportPins.values()).map((p) => p.traceId));
      let oldestId: string | null = null;
      let oldestAt = Infinity;
      for (const [id, b] of this.activeTraces.entries()) {
        if (pinnedTraceIds.has(id)) continue;
        const ts = b.lastStepFinishedAt || b.trace.createdAt;
        if (ts < oldestAt) {
          oldestAt = ts;
          oldestId = id;
        }
      }
      if (!oldestId) {
        for (const [id, b] of this.activeTraces.entries()) {
          const ts = b.lastStepFinishedAt || b.trace.createdAt;
          if (ts < oldestAt) {
            oldestAt = ts;
            oldestId = id;
          }
        }
      }
      if (oldestId) this.activeTraces.delete(oldestId);
    }
    this.activeTraces.set(bucket.trace.id, bucket);
    this.lastActiveTraceId = bucket.trace.id;
  }

  private queueTraceJsonWrite(bucket: ActiveTraceBucket, tracesRoot?: string): void {
    const traceDir = bucket.traceDir;
    if (traceDir.startsWith('__memory__')) {
      this.memoryArchive.set(bucket.trace.id, JSON.parse(JSON.stringify(bucket.trace)) as VisualTraceRecord);
      return;
    }
    const jsonSnapshot = JSON.stringify(bucket.trace, null, 2);
    this.persistQueue = this.persistQueue
      .then(() => {
        mkdirSync(join(traceDir, 'frames'), { recursive: true });
        writeFileSync(join(traceDir, 'trace.json'), jsonSnapshot, 'utf8');
        if (tracesRoot) {
          this.enforceRetentionQuota(tracesRoot);
        }
      })
      .catch(() => {
        // Non-fatal persistence failure
      });
  }

  private buildLiveHierarchy(
    bucket: ActiveTraceBucket,
    turn: VisualTraceTurn,
    opts: {
      sessionId?: string;
      client: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      phasesOverride?: VisualTracePhase[];
      activePhaseId?: string;
      turnStatusOverride?: 'running' | 'ok' | 'error' | 'blocked';
      now?: number;
    },
  ): ActivityLiveHierarchy {
    const trace = bucket.trace;
    const phases = opts.phasesOverride ?? turn.phases.map((p) => ({ ...p, stepSeqs: [...p.stepSeqs], targets: [...p.targets], outputs: [...p.outputs] }));
    const now = opts.now ?? Date.now();
    const turnStatus = opts.turnStatusOverride ?? turn.status;
    const turnElapsedMs =
      turnStatus === 'running'
        ? Math.max(turn.elapsedMs, now - turn.startedAt)
        : Math.max(turn.elapsedMs, turn.finishedAt - turn.startedAt);
    return {
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.userDisplayName ? { userDisplayName: opts.userDisplayName } : {}),
      ...(opts.userColor ? { userColor: opts.userColor } : {}),
      client: opts.client || trace.clients[trace.clients.length - 1] || 'agent',
      ...(opts.sessionId || trace.sessionId ? { sessionId: opts.sessionId || trace.sessionId } : {}),
      traceId: trace.id,
      traceTitle: trace.title,
      traceSource: turn.source ?? trace.source ?? 'inferred',
      turnId: turn.id,
      turnIndex: turn.index,
      turnTitle: turn.title,
      turnStartedAt: turn.startedAt,
      turnElapsedMs,
      turnStatus,
      ...(turn.plan
        ? {
            plan: {
              ...turn.plan,
              steps: turn.plan.steps.map((s) => ({ ...s })),
            },
          }
        : {}),
      phases,
      ...(opts.activePhaseId
        ? { activePhaseId: opts.activePhaseId }
        : phases.length > 0
          ? { activePhaseId: phases[phases.length - 1].id }
          : {}),
      stepCount: turn.stepCount,
    };
  }

  private resolveDeclaredPhaseFromDeclaration(
    declaration: TraceWorkDeclaration,
    plan?: VisualTracePlan,
  ): { key?: string; title?: string } {
    if (declaration.phaseTitle) {
      const idxPart = declaration.stepIndex ?? plan?.currentStepIndex ?? 0;
      return {
        key: `declared:${idxPart}:${declaration.phaseTitle}`,
        title: declaration.phaseTitle,
      };
    }
    if (declaration.stepIndex !== undefined && plan) {
      const matched = plan.steps.find((s) => s.index === declaration.stepIndex);
      if (matched?.title) {
        return {
          key: `declared:${matched.index}:${matched.title}`,
          title: matched.title,
        };
      }
    }
    return {};
  }

  /**
   * Return live 4-tier hierarchy snapshots across all active transports AND recently archived
   * in-memory sessions (e.g. Streamable HTTP MCP clients that cleanly send DELETE /mcp after a turn)
   * for Dynamic Island and Activity window hydration.
   */
  getLiveHierarchies(): ActivityLiveHierarchy[] {
    const out: Array<{ sortAt: number; hierarchy: ActivityLiveHierarchy }> = [];
    const seenTraceIds = new Set<string>();
    for (const pin of this.transportPins.values()) {
      const bucket = this.activeTraces.get(pin.traceId);
      if (!bucket) continue;
      const turn =
        (pin.turnId ? bucket.trace.turns.find((t) => t.id === pin.turnId) : undefined) ??
        bucket.trace.turns[bucket.trace.turns.length - 1];
      if (!turn) continue;
      seenTraceIds.add(bucket.trace.id);
      const lastStep = bucket.trace.steps[bucket.trace.steps.length - 1];
      out.push({
        sortAt: Math.max(pin.pinnedAt, bucket.trace.updatedAt || 0, turn.finishedAt || turn.startedAt || 0),
        hierarchy: this.buildLiveHierarchy(bucket, turn, {
          sessionId: bucket.trace.sessionId,
          client: pin.client || lastStep?.client || bucket.trace.clients[0] || 'agent',
          userId: pin.userId || lastStep?.userId,
          userDisplayName: pin.userDisplayName || lastStep?.userDisplayName,
          userColor: pin.userColor || lastStep?.userColor,
        }),
      });
    }
    for (const archived of this.memoryArchive.values()) {
      if (seenTraceIds.has(archived.id)) continue;
      const turn = archived.turns[archived.turns.length - 1];
      if (!turn) continue;
      seenTraceIds.add(archived.id);
      const lastStep = archived.steps[archived.steps.length - 1];
      const settledPhases = turn.phases.map((p) => ({
        ...p,
        status: p.status === 'running' ? ('ok' as const) : p.status,
        stepSeqs: [...p.stepSeqs],
        targets: [...p.targets],
        outputs: [...p.outputs],
      }));
      const syntheticBucket: ActiveTraceBucket = {
        trace: archived,
        traceDir: `__memory__/${archived.id}`,
        lastStepFinishedAt: archived.updatedAt || turn.finishedAt || turn.startedAt,
        sessionTitlePromoted: true,
        turnTitlePromoted: new Map(),
        forceNextTurnBoundary: false,
      };
      out.push({
        sortAt: Math.max(archived.updatedAt || 0, turn.finishedAt || turn.startedAt || 0),
        hierarchy: this.buildLiveHierarchy(syntheticBucket, turn, {
          sessionId: archived.sessionId,
          client: lastStep?.client || archived.clients[archived.clients.length - 1] || 'agent',
          userId: lastStep?.userId,
          userDisplayName: lastStep?.userDisplayName,
          userColor: lastStep?.userColor,
          phasesOverride: settledPhases,
          turnStatusOverride: turn.status,
        }),
      });
    }
    return out
      .sort((a, b) => b.sortAt - a.sortAt)
      .slice(0, 12)
      .map((item) => item.hierarchy);
  }

  /**
   * Apply a structured JSON work declaration from an external MCP agent (`new_session` |
   * `new_turn` | `continue_turn`), pinning `(traceId, turnId)` and optional L2 `plan` / L3 `phase`.
   * Supports cross-restart resume from disk and automatic backfill if declared on Call 2.
   */
  applyDeclaration(
    declaration: TraceWorkDeclaration,
    context: {
      sessionId?: string;
      client?: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      workspaceName?: string;
      now?: number;
    },
  ): VisualTraceLiveMeta | null {
    if (!this.enabled) return null;
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return null;

    const now = context.now ?? Date.now();
    const client = context.client?.trim() || context.userId?.trim() || 'agent';
    const { transportKey, sessionId: transportSessionId } = this.resolveTransportKey(
      { client, userId: context.userId },
      context.sessionId,
    );
    const existingPin = this.transportPins.get(transportKey);

    const createNewDeclaredSession = (): VisualTraceLiveMeta => {
      // Backfill in-place if this transport just ran 1-3 undeclared steps before declaring new_session
      if (
        existingPin &&
        !existingPin.declared &&
        existingPin.pendingBackfillTraceId &&
        existingPin.pendingBackfillSteps > 0 &&
        existingPin.pendingBackfillSteps <= BACKFILL_MAX_STEPS &&
        (!existingPin.pendingBackfillCreatedAt || now - existingPin.pendingBackfillCreatedAt <= BACKFILL_MAX_WINDOW_MS)
      ) {
        const backfillBucket = this.activeTraces.get(existingPin.pendingBackfillTraceId);
        if (backfillBucket && backfillBucket.trace.source !== 'explicit' && backfillBucket.trace.source !== 'declared') {
          const trace = backfillBucket.trace;
          const nextSessionTitle =
            declaration.sessionTitle || declaration.turnTitle || trace.title;
          trace.title = nextSessionTitle;
          trace.customTitle = true;
          trace.source = 'declared';
          trace.updatedAt = Math.max(trace.updatedAt, now);
          if (context.workspaceName && !trace.workspaceName) {
            trace.workspaceName = context.workspaceName;
          }
          backfillBucket.sessionTitlePromoted = true;
          backfillBucket.forceNextTurnBoundary = false;

          let turn = trace.turns[0];
          const nextTurnTitle = declaration.turnTitle || declaration.sessionTitle || turn?.title || nextSessionTitle;
          if (!turn) {
            turn = {
              id: 'turn_1',
              index: 1,
              title: nextTurnTitle,
              customTitle: true,
              source: 'declared',
              phases: [],
              startedAt: now,
              finishedAt: now,
              elapsedMs: 0,
              llmGapMs: 0,
              stepCount: 0,
              frameCount: 0,
              startSeq: 1,
              endSeq: 0,
              status: 'ok',
              outputs: [],
            };
            trace.turns.push(turn);
            trace.turnCount = trace.turns.length;
          } else {
            turn.title = nextTurnTitle;
            turn.customTitle = true;
            turn.source = 'declared';
            if (!Array.isArray(turn.phases)) turn.phases = [];
          }
          const updatedPlan = applyPlanUpdate(turn.plan, {
            plan: declaration.plan,
            stepIndex: declaration.stepIndex,
            totalSteps: declaration.totalSteps,
            phaseTitle: declaration.phaseTitle,
          });
          if (updatedPlan) turn.plan = updatedPlan;
          const declaredPhase = this.resolveDeclaredPhaseFromDeclaration(declaration, turn.plan);
          backfillBucket.turnTitlePromoted.set(turn.id, true);

          this.setTransportPin({
            transportKey,
            traceId: trace.id,
            turnId: turn.id,
            declared: true,
            reminderIssued: true,
            pinnedAt: now,
            workspaceName: context.workspaceName ?? existingPin.workspaceName,
            client,
            userId: context.userId ?? existingPin.userId,
            userDisplayName: context.userDisplayName ?? existingPin.userDisplayName,
            userColor: context.userColor ?? existingPin.userColor,
            lastActiveApp: existingPin.lastActiveApp,
            ...(declaredPhase.key ? { declaredPhaseKey: declaredPhase.key, declaredPhaseTitle: declaredPhase.title } : {}),
            pendingBackfillSteps: 0,
          });
          this.queueTraceJsonWrite(backfillBucket);
          return {
            ...(transportSessionId ? { sessionId: transportSessionId } : {}),
            traceId: trace.id,
            traceTitle: trace.title,
            turnId: turn.id,
            turnTitle: turn.title,
            traceSource: 'declared',
            ...(turn.plan ? { planStepIndex: turn.plan.currentStepIndex, planTotalSteps: turn.plan.totalSteps } : {}),
            liveHierarchy: this.buildLiveHierarchy(backfillBucket, turn, {
              sessionId: transportSessionId,
              client,
              userId: context.userId,
              userDisplayName: context.userDisplayName,
              userColor: context.userColor,
              now,
            }),
          };
        }
      }

      const init = deriveInitialSessionTitle(
        context.userDisplayName || client,
        context.workspaceName,
        declaration.sessionTitle || declaration.turnTitle || declaration.phaseTitle,
      );
      const sessionTitle =
        declaration.sessionTitle || declaration.turnTitle || declaration.phaseTitle || init.title;
      const turnTitle =
        declaration.turnTitle || declaration.sessionTitle || declaration.phaseTitle || sessionTitle;
      const bucket = this.createActiveBucket(tracesRoot, sessionTitle, {
        sessionId: transportSessionId,
        workspaceName: context.workspaceName,
        customTitle: Boolean(declaration.sessionTitle || declaration.turnTitle),
        promoted: Boolean(declaration.sessionTitle || declaration.turnTitle || declaration.phaseTitle || init.promoted),
        source: 'declared',
      });
      if (client && !bucket.trace.clients.includes(client)) {
        bucket.trace.clients.push(client);
      }
      const plan = applyPlanUpdate(undefined, {
        plan: declaration.plan,
        stepIndex: declaration.stepIndex,
        totalSteps: declaration.totalSteps,
        phaseTitle: declaration.phaseTitle,
      });
      const turn: VisualTraceTurn = {
        id: 'turn_1',
        index: 1,
        title: turnTitle,
        customTitle: Boolean(declaration.turnTitle || declaration.sessionTitle),
        source: 'declared',
        ...(plan ? { plan } : {}),
        phases: [],
        startedAt: now,
        finishedAt: now,
        elapsedMs: 0,
        llmGapMs: 0,
        stepCount: 0,
        frameCount: 0,
        startSeq: 1,
        endSeq: 0,
        status: 'ok',
        outputs: [],
      };
      bucket.trace.turns.push(turn);
      bucket.trace.turnCount = 1;
      bucket.turnTitlePromoted.set(turn.id, true);
      const declaredPhase = this.resolveDeclaredPhaseFromDeclaration(declaration, turn.plan);

      this.setTransportPin({
        transportKey,
        traceId: bucket.trace.id,
        turnId: turn.id,
        declared: true,
        reminderIssued: true,
        pinnedAt: now,
        workspaceName: context.workspaceName ?? existingPin?.workspaceName,
        client,
        userId: context.userId ?? existingPin?.userId,
        userDisplayName: context.userDisplayName ?? existingPin?.userDisplayName,
        userColor: context.userColor ?? existingPin?.userColor,
        ...(declaredPhase.key ? { declaredPhaseKey: declaredPhase.key, declaredPhaseTitle: declaredPhase.title } : {}),
        pendingBackfillSteps: 0,
      });
      this.queueTraceJsonWrite(bucket, tracesRoot);
      return {
        ...(transportSessionId ? { sessionId: transportSessionId } : {}),
        traceId: bucket.trace.id,
        traceTitle: bucket.trace.title,
        turnId: turn.id,
        turnTitle: turn.title,
        traceSource: 'declared',
        ...(turn.plan ? { planStepIndex: turn.plan.currentStepIndex, planTotalSteps: turn.plan.totalSteps } : {}),
        liveHierarchy: this.buildLiveHierarchy(bucket, turn, {
          sessionId: transportSessionId,
          client,
          userId: context.userId,
          userDisplayName: context.userDisplayName,
          userColor: context.userColor,
          now,
        }),
      };
    };

    if (declaration.action === 'new_session') {
      return createNewDeclaredSession();
    }

    // Resolve target Session bucket for new_turn / continue_turn (memory or disk resume!)
    const requestedTraceId = declaration.sessionId || existingPin?.traceId;
    const targetBucket = requestedTraceId
      ? this.activeTraces.get(requestedTraceId) ?? this.hydrateBucketFromDisk(requestedTraceId)
      : null;

    if (!targetBucket) {
      return createNewDeclaredSession();
    }

    // If switching away from an undeclared probe-only temp trace (e.g. Call 1 was bare app_list), clean it up
    if (
      existingPin &&
      !existingPin.declared &&
      existingPin.pendingBackfillTraceId &&
      existingPin.pendingBackfillTraceId !== targetBucket.trace.id
    ) {
      const tempBucket = this.activeTraces.get(existingPin.pendingBackfillTraceId);
      if (tempBucket && this.isProbeOnlyTrace(tempBucket.trace)) {
        this.deleteTrace(existingPin.pendingBackfillTraceId);
      }
    }

    const trace = targetBucket.trace;
    if (declaration.sessionTitle && !trace.customTitle) {
      trace.title = declaration.sessionTitle;
      trace.customTitle = true;
      targetBucket.sessionTitlePromoted = true;
    }
    if (trace.source !== 'explicit') {
      trace.source = 'declared';
    }
    if (context.workspaceName && !trace.workspaceName) {
      trace.workspaceName = context.workspaceName;
    }
    if (client && !trace.clients.includes(client)) {
      trace.clients.push(client);
    }
    trace.updatedAt = Math.max(trace.updatedAt, now);
    targetBucket.forceNextTurnBoundary = false;

    let targetTurn: VisualTraceTurn;
    let preservePhase = false;
    if (declaration.action === 'new_turn') {
      const prevTurn = trace.turns[trace.turns.length - 1];
      if (prevTurn) {
        finalizePlanOnTurnEnd(prevTurn.plan, prevTurn.status);
      }
      const nextIndex = trace.turns.length + 1;
      const newTurnId = `turn_${nextIndex}`;
      const plan = applyPlanUpdate(undefined, {
        plan: declaration.plan,
        stepIndex: declaration.stepIndex,
        totalSteps: declaration.totalSteps,
        phaseTitle: declaration.phaseTitle,
      });
      targetTurn = {
        id: newTurnId,
        index: nextIndex,
        title: declaration.turnTitle || `Turn ${nextIndex}`,
        ...(declaration.turnTitle ? { customTitle: true } : {}),
        source: 'declared',
        ...(plan ? { plan } : {}),
        phases: [],
        startedAt: now,
        finishedAt: now,
        elapsedMs: 0,
        llmGapMs: 0,
        stepCount: 0,
        frameCount: 0,
        startSeq: trace.steps.length + 1,
        endSeq: trace.steps.length,
        status: 'ok',
        outputs: [],
      };
      trace.turns.push(targetTurn);
      trace.turnCount = trace.turns.length;
      targetBucket.turnTitlePromoted.set(targetTurn.id, Boolean(declaration.turnTitle));
    } else {
      // continue_turn
      const matched =
        (declaration.turnId ? trace.turns.find((t) => t.id === declaration.turnId) : undefined) ??
        trace.turns[trace.turns.length - 1];
      if (matched) {
        targetTurn = matched;
        if (!Array.isArray(targetTurn.phases)) targetTurn.phases = [];
        if (declaration.turnTitle && !targetTurn.customTitle) {
          targetTurn.title = declaration.turnTitle;
          targetTurn.customTitle = true;
          targetBucket.turnTitlePromoted.set(targetTurn.id, true);
        }
        if (targetTurn.source !== 'explicit') {
          targetTurn.source = 'declared';
        }
        const updatedPlan = applyPlanUpdate(targetTurn.plan, {
          plan: declaration.plan,
          stepIndex: declaration.stepIndex,
          totalSteps: declaration.totalSteps,
          phaseTitle: declaration.phaseTitle,
        });
        if (updatedPlan) targetTurn.plan = updatedPlan;
        preservePhase =
          declaration.phaseTitle === undefined &&
          declaration.stepIndex === undefined &&
          existingPin?.traceId === trace.id &&
          existingPin?.turnId === targetTurn.id;
      } else {
        const plan = applyPlanUpdate(undefined, {
          plan: declaration.plan,
          stepIndex: declaration.stepIndex,
          totalSteps: declaration.totalSteps,
          phaseTitle: declaration.phaseTitle,
        });
        targetTurn = {
          id: declaration.turnId || 'turn_1',
          index: 1,
          title: declaration.turnTitle || trace.title,
          ...(declaration.turnTitle ? { customTitle: true } : {}),
          source: 'declared',
          ...(plan ? { plan } : {}),
          phases: [],
          startedAt: now,
          finishedAt: now,
          elapsedMs: 0,
          llmGapMs: 0,
          stepCount: 0,
          frameCount: 0,
          startSeq: trace.steps.length + 1,
          endSeq: trace.steps.length,
          status: 'ok',
          outputs: [],
        };
        trace.turns.push(targetTurn);
        trace.turnCount = trace.turns.length;
        targetBucket.turnTitlePromoted.set(targetTurn.id, Boolean(declaration.turnTitle));
      }
    }

    const declaredPhase = preservePhase
      ? { key: existingPin?.declaredPhaseKey, title: existingPin?.declaredPhaseTitle }
      : this.resolveDeclaredPhaseFromDeclaration(declaration, targetTurn.plan);

    this.lastActiveTraceId = trace.id;
    this.setTransportPin({
      transportKey,
      traceId: trace.id,
      turnId: targetTurn.id,
      declared: true,
      reminderIssued: true,
      pinnedAt: now,
      workspaceName: context.workspaceName ?? existingPin?.workspaceName,
      client,
      userId: context.userId ?? existingPin?.userId,
      userDisplayName: context.userDisplayName ?? existingPin?.userDisplayName,
      userColor: context.userColor ?? existingPin?.userColor,
      lastActiveApp: existingPin?.lastActiveApp,
      ...(declaredPhase.key ? { declaredPhaseKey: declaredPhase.key, declaredPhaseTitle: declaredPhase.title } : {}),
      pendingBackfillSteps: 0,
    });
    this.queueTraceJsonWrite(targetBucket);

    return {
      ...(transportSessionId ? { sessionId: transportSessionId } : {}),
      traceId: trace.id,
      traceTitle: trace.title,
      turnId: targetTurn.id,
      turnTitle: targetTurn.title,
      traceSource: targetTurn.source ?? trace.source ?? 'declared',
      ...(targetTurn.plan
        ? { planStepIndex: targetTurn.plan.currentStepIndex, planTotalSteps: targetTurn.plan.totalSteps }
        : {}),
      liveHierarchy: this.buildLiveHierarchy(targetBucket, targetTurn, {
        sessionId: transportSessionId,
        client,
        userId: context.userId,
        userDisplayName: context.userDisplayName,
        userColor: context.userColor,
        now,
      }),
    };
  }

  /**
   * Immediately switch/record a live declared phase (used by `hi0.phase(title)` inside Code Mode)
   * so the Dynamic Island highlights milestone progress in real time even during pure-Python blocks.
   */
  declareLivePhase(
    title: string,
    context: {
      sessionId?: string;
      client?: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      workspaceName?: string;
      now?: number;
    },
  ): ActivityLiveHierarchy | null {
    const cleanTitle = cleanShortTitle(title, 140);
    if (!cleanTitle || !this.enabled) return null;
    const now = context.now ?? Date.now();
    const meta = this.applyDeclaration(
      { action: 'continue_turn', phaseTitle: cleanTitle },
      { ...context, now },
    );
    if (!meta) return null;

    const bucket = this.activeTraces.get(meta.traceId);
    const turn = bucket?.trace.turns.find((t) => t.id === meta.turnId);
    if (!bucket || !turn) return meta.liveHierarchy ?? null;

    // Promote low-signal probe titles (e.g. `Search Hi0 · ...` from Turn 1) once the first real phase arrives
    if (!turn.customTitle && !bucket.turnTitlePromoted.get(turn.id)) {
      turn.title = cleanTitle;
      bucket.turnTitlePromoted.set(turn.id, true);
    }
    if (!bucket.trace.customTitle && !bucket.sessionTitlePromoted) {
      bucket.trace.title = cleanTitle;
      bucket.sessionTitlePromoted = true;
    }

    const client = context.client?.trim() || context.userId?.trim() || 'agent';
    const { transportKey, sessionId: transportSessionId } = this.resolveTransportKey(
      { client, userId: context.userId },
      context.sessionId,
    );
    const pin = this.transportPins.get(transportKey);
    const groupKey = pin?.declaredPhaseKey || `declared:0:${cleanTitle}`;

    // Close any prior running phases cleanly with their elapsed duration
    for (const prev of turn.phases) {
      if (prev.status === 'running') {
        prev.status = 'ok';
        prev.finishedAt = Math.max(prev.finishedAt, now);
        prev.elapsedMs = Math.max(prev.elapsedMs, Math.max(1, now - prev.startedAt));
      }
    }

    const lastPhase = turn.phases[turn.phases.length - 1];
    let activePhase: VisualTracePhase;
    if (lastPhase && lastPhase.source === 'declared' && lastPhase.groupKey === groupKey) {
      lastPhase.status = 'running';
      lastPhase.title = cleanTitle;
      activePhase = lastPhase;
    } else {
      // Absorb an initial lone probe (e.g. hi0_search / app_list) into the first real declared milestone
      if (
        turn.phases.length === 1 &&
        lastPhase &&
        lastPhase.source === 'coalesced' &&
        lastPhase.kind === 'inspect' &&
        lastPhase.stepCount <= 2
      ) {
        lastPhase.source = 'declared';
        lastPhase.kind = inferPhaseKindFromTitle(cleanTitle);
        lastPhase.title = cleanTitle;
        lastPhase.groupKey = groupKey;
        lastPhase.status = 'running';
        activePhase = lastPhase;
      } else {
        activePhase = {
          id: `phase_${turn.phases.length + 1}`,
          index: turn.phases.length + 1,
          kind: inferPhaseKindFromTitle(cleanTitle),
          title: cleanTitle,
          groupKey,
          source: 'declared',
          status: 'running',
          startedAt: now,
          finishedAt: now,
          elapsedMs: 0,
          stepCount: 0,
          stepSeqs: [],
          targets: [],
          outputs: [],
          ...(context.userId ? { userId: context.userId } : {}),
          client,
        };
        turn.phases.push(activePhase);
      }
    }

    this.queueTraceJsonWrite(bucket);
    return this.buildLiveHierarchy(bucket, turn, {
      sessionId: transportSessionId,
      client,
      userId: context.userId,
      userDisplayName: context.userDisplayName,
      userColor: context.userColor,
      activePhaseId: activePhase.id,
      turnStatusOverride: 'running',
      now,
    });
  }

  /**
   * Peek current 4-tier Session / Turn / Phase metadata (plus live running Phase preview)
   * for `activity.start` streaming without mutating any files on disk.
   */
  peekLiveMeta(
    entry: Pick<ActivityEntry, 'client' | 'userId' | 'userDisplayName' | 'userColor' | 'summary' | 'tool' | 'command'>,
    context?: {
      input?: Record<string, unknown>;
      sessionId?: string;
      turnId?: string;
      turnTitle?: string;
      workspaceName?: string;
      now?: number;
    },
  ): Partial<VisualTraceLiveMeta> {
    if (!this.enabled) return {};
    const { transportKey, sessionId } = this.resolveTransportKey(entry, context?.sessionId);
    const pin = this.transportPins.get(transportKey);
    const bucket = pin ? this.activeTraces.get(pin.traceId) : undefined;
    const now = context?.now ?? Date.now();
    const explicitTurn = Boolean(context?.turnId);
    const classification = classifyStepForPhase(
      {
        tool: entry.tool,
        summary: entry.summary,
        command: entry.command,
        status: 'running',
        outputTail: '',
      },
      context?.input,
      { activeApp: pin?.lastActiveApp },
    );

    const previewRunningPhase = (
      existingPhases: readonly VisualTracePhase[],
    ): { phases: VisualTracePhase[]; activePhase: VisualTracePhase } => {
      const cloned = existingPhases.map((p) => ({
        ...p,
        stepSeqs: [...p.stepSeqs],
        targets: [...p.targets],
        outputs: [...p.outputs],
      }));
      const last = cloned[cloned.length - 1];
      if (pin?.declaredPhaseKey && pin.declaredPhaseTitle) {
        if (last && last.source === 'declared' && last.groupKey === pin.declaredPhaseKey) {
          last.status = 'running';
          last.stepCount += 1;
          last.finishedAt = now;
          return { phases: cloned, activePhase: last };
        }
        const created: VisualTracePhase = {
          id: `phase_${cloned.length + 1}`,
          index: cloned.length + 1,
          kind: classification.kind,
          title: pin.declaredPhaseTitle,
          groupKey: pin.declaredPhaseKey,
          source: 'declared',
          status: 'running',
          startedAt: now,
          finishedAt: now,
          elapsedMs: 0,
          stepCount: 1,
          stepSeqs: [],
          targets: classification.target ? [classification.target] : [],
          outputs: [],
          userId: entry.userId,
          client: entry.client,
        };
        cloned.push(created);
        return { phases: cloned, activePhase: created };
      }

      const guiPhaseFull =
        last &&
        (last.kind === 'gui' || last.kind === 'browse') &&
        !classification.absorbIntoGui &&
        (last.stepCount >= 12 || now - last.finishedAt > 120_000);
      const canFold =
        last &&
        last.source === 'coalesced' &&
        !guiPhaseFull &&
        ((last.groupKey === classification.groupKey && classification.kind !== 'takeover') ||
          (classification.absorbIntoGui && (last.kind === 'gui' || last.kind === 'browse')));
      if (canFold && last) {
        last.status = 'running';
        last.stepCount += 1;
        last.finishedAt = now;
        if (classification.target && !last.targets.includes(classification.target) && last.targets.length < 12) {
          last.targets.push(classification.target);
        }
        last.title = formatCoalescedPhaseTitle(last, classification);
        return { phases: cloned, activePhase: last };
      }

      // Absorb an initial lone probe-only inspect phase (e.g. app_list / hi0_search) into the first real work phase
      if (
        cloned.length === 1 &&
        last &&
        last.source === 'coalesced' &&
        last.kind === 'inspect' &&
        last.stepCount <= 2 &&
        classification.kind !== 'inspect' &&
        classification.kind !== 'wait'
      ) {
        last.kind = classification.kind;
        last.groupKey = classification.groupKey;
        last.title = classification.singleTitle;
        last.status = 'running';
        last.stepCount += 1;
        last.finishedAt = now;
        last.targets = classification.target ? [classification.target] : [];
        return { phases: cloned, activePhase: last };
      }

      const created: VisualTracePhase = {
        id: `phase_${cloned.length + 1}`,
        index: cloned.length + 1,
        kind: classification.kind,
        title: classification.singleTitle,
        groupKey: classification.groupKey,
        source: 'coalesced',
        status: 'running',
        startedAt: now,
        finishedAt: now,
        elapsedMs: 0,
        stepCount: 1,
        stepSeqs: [],
        targets: classification.target ? [classification.target] : [],
        outputs: [],
        userId: entry.userId,
        client: entry.client,
      };
      cloned.push(created);
      return { phases: cloned, activePhase: created };
    };

    if (!bucket || !pin) {
      const initial = deriveInitialSessionTitle(
        entry.userDisplayName || entry.client,
        context?.workspaceName,
        entry.summary,
      );
      const { activePhase } = previewRunningPhase([]);
      return {
        ...(sessionId ? { sessionId } : {}),
        traceTitle: initial.title,
        ...(context?.turnId ? { turnId: context.turnId } : {}),
        turnTitle: cleanShortTitle(context?.turnTitle || entry.summary || entry.tool),
        traceSource: explicitTurn ? 'explicit' : 'inferred',
        phaseId: activePhase.id,
        phaseKind: activePhase.kind,
        phaseTitle: activePhase.title,
        phaseStepCount: activePhase.stepCount,
        phaseElapsedMs: 0,
      };
    }

    if (pin.declared && !explicitTurn) {
      const pinnedTurn =
        (pin.turnId ? bucket.trace.turns.find((t) => t.id === pin.turnId) : undefined) ??
        bucket.trace.turns[bucket.trace.turns.length - 1];
      const { phases, activePhase } = previewRunningPhase(pinnedTurn?.phases ?? []);
      return {
        ...(sessionId ? { sessionId } : {}),
        traceId: bucket.trace.id,
        traceTitle: bucket.trace.title,
        turnId: pinnedTurn?.id || pin.turnId || 'turn_1',
        turnTitle: pinnedTurn?.title || cleanShortTitle(entry.summary || entry.tool),
        traceSource: pinnedTurn?.source ?? bucket.trace.source ?? 'declared',
        phaseId: activePhase.id,
        phaseKind: activePhase.kind,
        phaseTitle: activePhase.title,
        phaseStepCount: activePhase.stepCount,
        phaseElapsedMs: activePhase.elapsedMs,
        ...(pinnedTurn?.plan
          ? { planStepIndex: pinnedTurn.plan.currentStepIndex, planTotalSteps: pinnedTurn.plan.totalSteps }
          : {}),
        ...(pinnedTurn
          ? {
              liveHierarchy: this.buildLiveHierarchy(bucket, pinnedTurn, {
                sessionId,
                client: entry.client,
                userId: entry.userId,
                userDisplayName: entry.userDisplayName,
                userColor: entry.userColor,
                phasesOverride: phases,
                activePhaseId: activePhase.id,
                turnStatusOverride: 'running',
                now,
              }),
            }
          : {}),
      };
    }

    const lastTurn = bucket.trace.turns[bucket.trace.turns.length - 1];
    const wouldSplitTurn =
      Boolean(context?.turnId && lastTurn && lastTurn.id !== context.turnId) ||
      bucket.forceNextTurnBoundary ||
      (!explicitTurn &&
        !pin.declared &&
        bucket.lastStepFinishedAt > 0 &&
        now - bucket.lastStepFinishedAt > this.turnIdleSplitMs);
    const turnId = wouldSplitTurn
      ? context?.turnId || `turn_${bucket.trace.turns.length + 1}`
      : lastTurn?.id || context?.turnId || 'turn_1';
    const turnTitle = wouldSplitTurn
      ? cleanShortTitle(context?.turnTitle || entry.summary || entry.tool)
      : lastTurn?.title || cleanShortTitle(context?.turnTitle || entry.summary || entry.tool);
    const { phases, activePhase } = previewRunningPhase(wouldSplitTurn ? [] : lastTurn?.phases ?? []);
    return {
      ...(sessionId ? { sessionId } : {}),
      traceId: bucket.trace.id,
      traceTitle: bucket.trace.title,
      turnId,
      turnTitle,
      traceSource: explicitTurn
        ? 'explicit'
        : lastTurn?.source ?? bucket.trace.source ?? 'inferred',
      phaseId: activePhase.id,
      phaseKind: activePhase.kind,
      phaseTitle: activePhase.title,
      phaseStepCount: activePhase.stepCount,
      phaseElapsedMs: activePhase.elapsedMs,
      ...(!wouldSplitTurn && lastTurn?.plan
        ? { planStepIndex: lastTurn.plan.currentStepIndex, planTotalSteps: lastTurn.plan.totalSteps }
        : {}),
      ...(!wouldSplitTurn && lastTurn
        ? {
            liveHierarchy: this.buildLiveHierarchy(bucket, lastTurn, {
              sessionId,
              client: entry.client,
              userId: entry.userId,
              userDisplayName: entry.userDisplayName,
              userColor: entry.userColor,
              phasesOverride: phases,
              activePhaseId: activePhase.id,
              turnStatusOverride: 'running',
              now,
            }),
          }
        : {}),
    };
  }

  /**
   * Record a completed activity entry: updates in-memory Session/Turn state synchronously
   * so the live `/ws/activity` stream gets exact `traceId`/`traceTitle`/`turnId`/`turnTitle`,
   * while queuing disk writes asynchronously without delaying tool return.
   */
  recordCompletedActivity(
    entry: ActivityEntry,
    context?: {
      input?: Record<string, unknown>;
      sessionId?: string;
      turnId?: string;
      turnTitle?: string;
      workspaceName?: string;
      resultTitle?: string;
      resultUrl?: string;
      scorecard?: EfficiencyScorecard | null;
    },
  ): VisualTraceLiveMeta | null {
    if (!this.enabled) return null;
    if (entry.status === 'running') return null;

    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return null;

    const finishedAt = entry.finishedAt ?? Date.now();
    const startedAt = entry.startedAt ?? finishedAt;
    const elapsedMs = Math.max(0, entry.elapsedMs ?? finishedAt - startedAt);
    const inputSnap = context?.input ? { ...context.input } : undefined;
    const scorecardSnap = summarizeScorecard(context?.scorecard);
    const { transportKey, sessionId } = this.resolveTransportKey(entry, context?.sessionId);
    const explicitTurnId = context?.turnId?.trim() || undefined;
    const explicitTurnTitle = context?.turnTitle?.trim() ? cleanShortTitle(context.turnTitle) : undefined;
    const privacySensitive = isPrivacySensitiveStep(entry.tool, inputSnap, entry);
    const shouldConsiderFrame = GUI_CAPTURE_TOOLS.has(entry.tool) || Boolean(entry.highlight);

    let pin = this.transportPins.get(transportKey);
    let bucket = pin ? this.activeTraces.get(pin.traceId) : undefined;

    // Capture frame synchronously at activity.done so rapid consecutive steps never mix frames
    let capturedFrame: VisualTraceFrameCaptureResult | null = null;
    if (shouldConsiderFrame && !privacySensitive && this.captureFrame) {
      const now = Date.now();
      const firstFrame = !bucket || bucket.trace.frameCount === 0;
      if (firstFrame || now - this.lastFrameCapturedAt >= this.minFrameIntervalMs) {
        try {
          const candidate = this.captureFrame();
          if (
            candidate &&
            candidate.data.length > 0 &&
            (firstFrame || candidate.commitSeq !== this.lastCapturedCommitSeq)
          ) {
            capturedFrame = candidate;
            this.lastFrameCapturedAt = now;
            this.lastCapturedCommitSeq = candidate.commitSeq;
          }
        } catch {
          // Non-fatal frame capture failure
        }
      }
    }

    // Expire inferred (undeclared, non-explicit) sessions only after long sessionIdleSplitMs
    if (
      bucket &&
      pin &&
      (!bucket.traceDir.startsWith(tracesRoot) ||
        (!pin.declared &&
          !explicitTurnId &&
          bucket.lastStepFinishedAt > 0 &&
          startedAt - bucket.lastStepFinishedAt > this.sessionIdleSplitMs))
    ) {
      this.endSessionBucket(transportKey);
      pin = undefined;
      bucket = undefined;
    }

    const actionName =
      typeof inputSnap?.action === 'string' && inputSnap.action.trim()
        ? inputSnap.action.trim()
        : undefined;
    const meaningful = isMeaningfulTitleStep(entry.tool, actionName);
    const cleanSummary = redactTraceText(entry.summary || entry.tool);

    let createdNewTrace = false;
    if (!bucket || !pin) {
      const source: TraceHierarchySource = explicitTurnId ? 'explicit' : 'inferred';
      const initTitle = deriveInitialSessionTitle(
        entry.userDisplayName || entry.client || 'agent',
        context?.workspaceName,
        explicitTurnTitle || (meaningful ? cleanSummary : undefined),
      );
      bucket = this.createActiveBucket(tracesRoot, initTitle.title, {
        sessionId,
        workspaceName: context?.workspaceName,
        promoted: initTitle.promoted || Boolean(explicitTurnTitle) || meaningful,
        source,
      });
      pin = {
        transportKey,
        traceId: bucket.trace.id,
        declared: Boolean(explicitTurnId),
        reminderIssued: Boolean(explicitTurnId),
        pinnedAt: startedAt,
        workspaceName: context?.workspaceName,
        client: entry.client || 'agent',
        userId: entry.userId,
        userDisplayName: entry.userDisplayName,
        userColor: entry.userColor,
        pendingBackfillTraceId: explicitTurnId ? undefined : bucket.trace.id,
        pendingBackfillSteps: 0,
        pendingBackfillCreatedAt: explicitTurnId ? undefined : startedAt,
      };
      this.setTransportPin(pin);
      createdNewTrace = true;
    } else {
      if (context?.workspaceName && !bucket.trace.workspaceName) {
        bucket.trace.workspaceName = context.workspaceName;
      }
      if (context?.workspaceName && !pin.workspaceName) {
        pin.workspaceName = context.workspaceName;
      }
      if (entry.client) pin.client = entry.client;
      if (entry.userId) pin.userId = entry.userId;
      if (entry.userDisplayName) pin.userDisplayName = entry.userDisplayName;
      if (entry.userColor) pin.userColor = entry.userColor;
      pin.pinnedAt = finishedAt;
    }

    const { trace, traceDir } = bucket;
    this.lastActiveTraceId = trace.id;

    // Resolve or start the Conversation Turn inside this Session bucket
    const lastTurn = trace.turns[trace.turns.length - 1];
    const gapSincePrevMs =
      bucket.lastStepFinishedAt > 0 && startedAt >= bucket.lastStepFinishedAt
        ? startedAt - bucket.lastStepFinishedAt
        : null;

    let turn: VisualTraceTurn;
    let startedNewTurn = false;

    if (explicitTurnId) {
      // Built-in Hi0 Agent chat turn (1:1 exact user turn)
      const existingById = trace.turns.find((t) => t.id === explicitTurnId);
      if (existingById) {
        turn = existingById;
        if (explicitTurnTitle && !turn.customTitle) {
          turn.title = explicitTurnTitle;
          turn.customTitle = true;
          turn.source = 'explicit';
          bucket.turnTitlePromoted.set(turn.id, true);
        }
      } else {
        const nextIndex = trace.turns.length + 1;
        turn = {
          id: explicitTurnId,
          index: nextIndex,
          title: explicitTurnTitle || deriveStepTitle({ summary: cleanSummary, client: entry.client, tool: entry.tool }),
          ...(explicitTurnTitle ? { customTitle: true } : {}),
          source: 'explicit',
          phases: [],
          startedAt,
          finishedAt,
          elapsedMs: 0,
          llmGapMs: 0,
          stepCount: 0,
          frameCount: 0,
          startSeq: trace.steps.length + 1,
          endSeq: trace.steps.length,
          status: 'ok',
          outputs: [],
        };
        trace.turns.push(turn);
        bucket.turnTitlePromoted.set(turn.id, Boolean(explicitTurnTitle || meaningful));
        startedNewTurn = true;
      }
      bucket.forceNextTurnBoundary = false;
      pin.turnId = turn.id;
    } else if (pin.declared && !bucket.forceNextTurnBoundary) {
      // External agent pinned a declared Turn via `declare` JSON -> NEVER split on idle!
      const pinnedTurn =
        (pin.turnId ? trace.turns.find((t) => t.id === pin.turnId) : undefined) ?? lastTurn;
      if (pinnedTurn) {
        turn = pinnedTurn;
        if (!turn.customTitle && !bucket.turnTitlePromoted.get(turn.id) && meaningful) {
          turn.title = deriveStepTitle({ summary: cleanSummary, client: entry.client, tool: entry.tool });
          bucket.turnTitlePromoted.set(turn.id, true);
        }
      } else {
        const nextIndex = trace.turns.length + 1;
        turn = {
          id: pin.turnId || `turn_${nextIndex}`,
          index: nextIndex,
          title: deriveStepTitle({ summary: cleanSummary, client: entry.client, tool: entry.tool }),
          source: 'declared',
          phases: [],
          startedAt,
          finishedAt,
          elapsedMs: 0,
          llmGapMs: 0,
          stepCount: 0,
          frameCount: 0,
          startSeq: trace.steps.length + 1,
          endSeq: trace.steps.length,
          status: 'ok',
          outputs: [],
        };
        trace.turns.push(turn);
        bucket.turnTitlePromoted.set(turn.id, meaningful);
        startedNewTurn = true;
      }
      pin.turnId = turn.id;
    } else {
      // Undeclared fallback (or post-takeover boundary): split ONLY on structural boundary or long idle
      const shouldStartNewTurn =
        !lastTurn ||
        bucket.forceNextTurnBoundary ||
        (gapSincePrevMs !== null && gapSincePrevMs > this.turnIdleSplitMs);

      if (shouldStartNewTurn) {
        const nextIndex = trace.turns.length + 1;
        const newTurnId = `turn_${nextIndex}`;
        turn = {
          id: newTurnId,
          index: nextIndex,
          title: deriveStepTitle({ summary: cleanSummary, client: entry.client, tool: entry.tool }),
          source: 'inferred',
          phases: [],
          startedAt,
          finishedAt,
          elapsedMs: 0,
          llmGapMs: 0,
          stepCount: 0,
          frameCount: 0,
          startSeq: trace.steps.length + 1,
          endSeq: trace.steps.length,
          status: 'ok',
          outputs: [],
        };
        trace.turns.push(turn);
        bucket.turnTitlePromoted.set(turn.id, meaningful);
        bucket.forceNextTurnBoundary = false;
        startedNewTurn = true;
      } else {
        turn = lastTurn;
        if (!turn.customTitle && !bucket.turnTitlePromoted.get(turn.id) && meaningful) {
          turn.title = deriveStepTitle({ summary: cleanSummary, client: entry.client, tool: entry.tool });
          bucket.turnTitlePromoted.set(turn.id, true);
        }
      }
      pin.turnId = turn.id;
    }
    if (!Array.isArray(turn.phases)) {
      turn.phases = [];
    }

    // Auto-promote Session title once the first meaningful Turn title is available (unless custom/workspace-named)
    if (!trace.customTitle && !bucket.sessionTitlePromoted && (explicitTurnTitle || meaningful)) {
      trace.title = turn.title;
      bucket.sessionTitlePromoted = true;
    }

    const llmGapMs =
      gapSincePrevMs !== null && !startedNewTurn ? Math.min(gapSincePrevMs, 180_000) : null;

    const seq = trace.steps.length + 1;
    let frameFile: string | undefined;
    let frameBufferToWrite: Buffer | null = null;
    if (shouldConsiderFrame && !privacySensitive && capturedFrame && capturedFrame.data.length > 0) {
      frameFile = `step-${String(seq).padStart(4, '0')}.jpg`;
      frameBufferToWrite = capturedFrame.data;
      trace.frameCount += 1;
      turn.frameCount += 1;
      turn.coverFrameFile = frameFile;
    }

    // Classify & coalesce this L4 step into an L3 semantic milestone phase
    const classification = classifyStepForPhase(entry, inputSnap, {
      activeApp: pin.lastActiveApp,
      resultTitle: context?.resultTitle,
      resultUrl: context?.resultUrl,
    });
    if (
      (entry.tool === 'app_launch' || entry.tool === 'app_window') &&
      classification.target &&
      classification.target !== 'Desktop'
    ) {
      pin.lastActiveApp = classification.target;
    }

    const lastPhase = turn.phases[turn.phases.length - 1];
    let phase: VisualTracePhase;
    if (pin.declaredPhaseKey && pin.declaredPhaseTitle) {
      if (lastPhase && lastPhase.source === 'declared' && lastPhase.groupKey === pin.declaredPhaseKey) {
        phase = lastPhase;
        phase.kind = resolveDeclaredPhaseKind(phase.kind, classification.kind, phase.stepCount);
      } else {
        const declaredKind =
          classification.kind === 'run'
            ? inferPhaseKindFromTitle(pin.declaredPhaseTitle)
            : classification.kind;
        phase = {
          id: `phase_${turn.phases.length + 1}`,
          index: turn.phases.length + 1,
          kind: declaredKind,
          title: pin.declaredPhaseTitle,
          groupKey: pin.declaredPhaseKey,
          source: 'declared',
          status: 'ok',
          startedAt,
          finishedAt,
          elapsedMs: 0,
          stepCount: 0,
          stepSeqs: [],
          targets: [],
          outputs: [],
          ...(entry.userId ? { userId: entry.userId } : {}),
          client: entry.client || 'agent',
        };
        turn.phases.push(phase);
      }
    } else {
      const guiPhaseFull =
        lastPhase &&
        (lastPhase.kind === 'gui' || lastPhase.kind === 'browse') &&
        !classification.absorbIntoGui &&
        (lastPhase.stepCount >= 12 || startedAt - lastPhase.finishedAt > 120_000);
      const canCoalesce =
        lastPhase &&
        lastPhase.source === 'coalesced' &&
        !guiPhaseFull &&
        ((lastPhase.groupKey === classification.groupKey && classification.kind !== 'takeover') ||
          (classification.absorbIntoGui && (lastPhase.kind === 'gui' || lastPhase.kind === 'browse')));
      const canUpgradeInitialProbe =
        turn.phases.length === 1 &&
        lastPhase &&
        lastPhase.source === 'coalesced' &&
        lastPhase.kind === 'inspect' &&
        lastPhase.stepCount <= 2 &&
        classification.kind !== 'inspect' &&
        classification.kind !== 'wait';
      if (canCoalesce && lastPhase) {
        phase = lastPhase;
      } else if (canUpgradeInitialProbe && lastPhase) {
        lastPhase.kind = classification.kind;
        lastPhase.groupKey = classification.groupKey;
        lastPhase.title = cleanShortTitle(classification.singleTitle);
        lastPhase.targets = [];
        phase = lastPhase;
      } else {
        phase = {
          id: `phase_${turn.phases.length + 1}`,
          index: turn.phases.length + 1,
          kind: classification.kind,
          title: cleanShortTitle(classification.singleTitle),
          groupKey: classification.groupKey,
          source: 'coalesced',
          status: 'ok',
          startedAt,
          finishedAt,
          elapsedMs: 0,
          stepCount: 0,
          stepSeqs: [],
          targets: [],
          outputs: [],
          ...(entry.userId ? { userId: entry.userId } : {}),
          client: entry.client || 'agent',
        };
        turn.phases.push(phase);
      }
    }

    phase.stepSeqs.push(seq);
    phase.stepCount += 1;
    phase.finishedAt = finishedAt;
    phase.elapsedMs += elapsedMs;
    if (classification.target && !phase.targets.includes(classification.target) && phase.targets.length < 12) {
      phase.targets.push(classification.target);
    }
    const isScreenshotEntry = entry.tool === 'ui_screenshot' || (entry.tool as string) === 'hi0_screenshot';
    if (!isScreenshotEntry) {
      const phaseOutSet = new Set(phase.outputs);
      if (entry.savedPath && !isNoisePhaseArtifact(entry.savedPath)) {
        phaseOutSet.add(entry.savedPath);
      }
      if (entry.workspaceDiff) {
        for (const p of entry.workspaceDiff) {
          if (!isNoisePhaseArtifact(p)) phaseOutSet.add(p);
        }
      }
      phase.outputs = Array.from(phaseOutSet);
    }
    if (frameFile) phase.coverFrameFile = frameFile;
    if (entry.status === 'blocked') phase.status = 'blocked';
    else if (entry.status === 'error' && phase.status !== 'blocked') phase.status = 'error';
    else if (phase.status === 'running') phase.status = 'ok';
    // Also close any earlier declared running phases left open by pure-code hi0.phase() calls
    for (const p of turn.phases) {
      if (p.id !== phase.id && p.status === 'running') {
        p.status = 'ok';
        p.finishedAt = Math.max(p.finishedAt, finishedAt);
        p.elapsedMs = Math.max(p.elapsedMs, Math.max(1, finishedAt - p.startedAt));
      }
    }
    if (phase.source === 'coalesced') {
      phase.title = cleanShortTitle(formatCoalescedPhaseTitle(phase, classification));
    }

    const step: VisualTraceStep = {
      seq,
      turnId: turn.id,
      phaseId: phase.id,
      actionId: entry.actionId,
      client: entry.client || 'agent',
      ...(entry.userId ? { userId: entry.userId } : {}),
      ...(entry.userDisplayName ? { userDisplayName: entry.userDisplayName } : {}),
      ...(entry.userColor ? { userColor: entry.userColor } : {}),
      tier: entry.tier,
      tool: entry.tool,
      ...(actionName ? { action: actionName } : {}),
      summary: cleanSummary,
      ...(entry.command ? { command: redactTraceText(entry.command).slice(0, 1000) } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      ...(entry.savedPath ? { savedPath: entry.savedPath } : {}),
      ...(typeof entry.strokeCount === 'number' ? { strokeCount: entry.strokeCount } : {}),
      status: entry.status,
      startedAt,
      finishedAt,
      elapsedMs,
      llmGapMs,
      ...(typeof entry.exitCode === 'number' ? { exitCode: entry.exitCode } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      ...(entry.errorMessage ? { errorMessage: redactTraceText(entry.errorMessage).slice(0, 500) } : {}),
      ...(entry.outputTail ? { outputTail: redactTraceText(entry.outputTail).slice(-2048) } : {}),
      ...(entry.workspaceDiff?.length ? { workspaceDiff: [...entry.workspaceDiff] } : {}),
      ...(entry.highlight
        ? {
            highlight: {
              ...entry.highlight,
              from: entry.highlight.from ? { ...entry.highlight.from } : undefined,
              to: entry.highlight.to ? { ...entry.highlight.to } : undefined,
              points: entry.highlight.points ? entry.highlight.points.map((p) => ({ ...p })) : undefined,
            },
          }
        : {}),
      ...(frameFile
        ? {
            frameFile,
            frameWidth: capturedFrame!.width,
            frameHeight: capturedFrame!.height,
          }
        : {}),
      ...(shouldConsiderFrame && privacySensitive ? { privacySkippedFrame: true } : {}),
    };

    trace.steps.push(step);
    trace.stepCount = trace.steps.length;
    trace.turnCount = trace.turns.length;
    trace.updatedAt = finishedAt;
    trace.viewport = this.getViewport();
    trace.totalExecMs += elapsedMs;
    if (llmGapMs !== null) {
      trace.totalLlmGapMs += llmGapMs;
    }
    trace.wallClockMs = Math.max(0, trace.updatedAt - trace.createdAt);
    if (step.client && !trace.clients.includes(step.client)) {
      trace.clients.push(step.client);
    }

    // Roll up Turn counters & outputs (sync startSeq/startedAt on first real step of a pre-declared turn)
    if (turn.stepCount === 0) {
      turn.startSeq = seq;
      turn.startedAt = startedAt;
    }
    turn.finishedAt = finishedAt;
    turn.elapsedMs += elapsedMs;
    if (llmGapMs !== null) turn.llmGapMs += llmGapMs;
    turn.stepCount += 1;
    turn.endSeq = seq;
    if (step.status === 'blocked') turn.status = 'blocked';
    else if (step.status === 'error' && turn.status !== 'blocked') turn.status = 'error';

    const traceOutputSet = new Set(trace.outputs);
    const turnOutputSet = new Set(turn.outputs);
    if (step.savedPath) {
      traceOutputSet.add(step.savedPath);
      turnOutputSet.add(step.savedPath);
    }
    if (step.workspaceDiff) {
      for (const p of step.workspaceDiff) {
        traceOutputSet.add(p);
        turnOutputSet.add(p);
      }
    }
    trace.outputs = Array.from(traceOutputSet);
    turn.outputs = Array.from(turnOutputSet);
    if (scorecardSnap) {
      trace.scorecard = scorecardSnap;
    }

    bucket.lastStepFinishedAt = finishedAt;
    if (!pin.declared && pin.pendingBackfillTraceId === trace.id) {
      pin.pendingBackfillSteps += 1;
    }

    if (tracesRoot === '__memory__') {
      this.memoryArchive.set(trace.id, JSON.parse(JSON.stringify(trace)) as VisualTraceRecord);
    } else {
      // Snapshot JSON string synchronously; write JPEG + trace.json + retention check asynchronously
      const jsonSnapshot = JSON.stringify(trace, null, 2);
      const shouldEnforceQuota = createdNewTrace || (Boolean(frameFile) && trace.frameCount % 20 === 0);

      this.persistQueue = this.persistQueue
        .then(() => {
          mkdirSync(join(traceDir, 'frames'), { recursive: true });
          if (frameFile && frameBufferToWrite) {
            writeFileSync(join(traceDir, 'frames', frameFile), frameBufferToWrite);
          }
          writeFileSync(join(traceDir, 'trace.json'), jsonSnapshot, 'utf8');
          if (shouldEnforceQuota) {
            this.enforceRetentionQuota(tracesRoot);
          }
        })
        .catch(() => {
          // Never crash Hub on trace persistence failure
        });
    }

    return {
      ...(sessionId ? { sessionId } : {}),
      traceId: trace.id,
      traceTitle: trace.title,
      turnId: turn.id,
      turnTitle: turn.title,
      traceSource: turn.source ?? trace.source ?? 'inferred',
      phaseId: phase.id,
      phaseKind: phase.kind,
      phaseTitle: phase.title,
      phaseStepCount: phase.stepCount,
      phaseElapsedMs: phase.elapsedMs,
      ...(turn.plan
        ? { planStepIndex: turn.plan.currentStepIndex, planTotalSteps: turn.plan.totalSteps }
        : {}),
      liveHierarchy: this.buildLiveHierarchy(bucket, turn, {
        sessionId,
        client: entry.client || 'agent',
        userId: entry.userId,
        userDisplayName: entry.userDisplayName,
        userColor: entry.userColor,
        activePhaseId: phase.id,
        now: finishedAt,
      }),
    };
  }

  /**
   * Rename a Session Trace title and/or a specific Turn's title (persists to disk & locks auto-title).
   */
  renameTrace(
    traceId: string,
    updates: { title?: string; turnId?: string; turnTitle?: string },
  ): VisualTraceRecord | null {
    if (!SAFE_TRACE_ID_RE.test(traceId)) return null;
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return null;

    const activeBucket = this.activeTraces.get(traceId);
    const trace = activeBucket?.trace ?? this.getTrace(traceId);
    if (!trace) return null;

    if (typeof updates.title === 'string' && updates.title.trim()) {
      trace.title = cleanShortTitle(updates.title);
      trace.customTitle = true;
      trace.source = 'explicit';
      if (activeBucket) activeBucket.sessionTitlePromoted = true;
    }
    if (updates.turnId && typeof updates.turnTitle === 'string' && updates.turnTitle.trim()) {
      const targetTurn = trace.turns?.find((t) => t.id === updates.turnId);
      if (targetTurn) {
        targetTurn.title = cleanShortTitle(updates.turnTitle);
        targetTurn.customTitle = true;
        targetTurn.source = 'explicit';
        activeBucket?.turnTitlePromoted.set(targetTurn.id, true);
      }
    }

    if (tracesRoot !== '__memory__') {
      const traceDir = activeBucket?.traceDir ?? join(tracesRoot, traceId);
      if (!traceDir.startsWith('__memory__')) {
        mkdirSync(traceDir, { recursive: true });
        writeFileSync(join(traceDir, 'trace.json'), JSON.stringify(trace, null, 2), 'utf8');
      }
    }
    return trace;
  }

  /**
   * Return compact recent Session summaries for `app_list` so external agents can
   * resume an existing Session across restarts or client switches via `declare`.
   */
  listRecentSessions(limit = 5): RecentSessionHint[] {
    const byId = new Map<string, RecentSessionHint>();
    for (const s of this.listTraces()) {
      const lastTurn = s.recentTurns[s.recentTurns.length - 1];
      byId.set(s.id, {
        sessionId: s.id,
        sessionTitle: s.title,
        ...(lastTurn ? { lastTurnId: lastTurn.id, lastTurnTitle: lastTurn.title } : {}),
        updatedAt: s.updatedAt,
        active: s.active,
        ...(s.source ? { source: s.source } : {}),
      });
    }
    // Include any in-memory active trace whose initial write may still be queued
    for (const b of this.activeTraces.values()) {
      const t = b.trace;
      const lastTurn = t.turns[t.turns.length - 1];
      byId.set(t.id, {
        sessionId: t.id,
        sessionTitle: t.title,
        ...(lastTurn ? { lastTurnId: lastTurn.id, lastTurnTitle: lastTurn.title } : {}),
        updatedAt: t.updatedAt,
        active: true,
        ...(t.source ? { source: t.source } : {}),
      });
    }
    return Array.from(byId.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit));
  }

  private ensureTracesRoot(): string | null {
    const dir = this.getTracesDir();
    if (!dir) return '__memory__';
    const abs = resolve(dir);
    try {
      mkdirSync(abs, { recursive: true });
      return abs;
    } catch {
      return null;
    }
  }

  private createActiveBucket(
    tracesRoot: string,
    title: string,
    opts?: {
      sessionId?: string;
      workspaceName?: string;
      customTitle?: boolean;
      promoted?: boolean;
      source?: TraceHierarchySource;
    },
  ): ActiveTraceBucket {
    const now = Date.now();
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const id = `tr_${stamp}_${randomBytes(3).toString('hex')}`;
    const isMemoryOnly = tracesRoot === '__memory__';
    const traceDir = isMemoryOnly ? `__memory__/${id}` : join(tracesRoot, id);
    if (!isMemoryOnly) {
      mkdirSync(join(traceDir, 'frames'), { recursive: true });
    }

    const trace: VisualTraceRecord = {
      version: 1,
      id,
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      title,
      ...(opts?.customTitle ? { customTitle: true } : {}),
      ...(opts?.source ? { source: opts.source } : {}),
      ...(opts?.workspaceName ? { workspaceName: opts.workspaceName } : {}),
      createdAt: now,
      updatedAt: now,
      viewport: this.getViewport(),
      clients: [],
      turnCount: 0,
      stepCount: 0,
      frameCount: 0,
      totalExecMs: 0,
      totalLlmGapMs: 0,
      wallClockMs: 0,
      outputs: [],
      turns: [],
      steps: [],
    };
    const bucket: ActiveTraceBucket = {
      trace,
      traceDir,
      lastStepFinishedAt: 0,
      sessionTitlePromoted: Boolean(opts?.customTitle || opts?.promoted),
      turnTitlePromoted: new Map(),
      forceNextTurnBoundary: false,
    };

    this.registerActiveBucket(bucket);
    if (tracesRoot !== '__memory__') {
      this.enforceRetentionQuota(tracesRoot);
    }
    return bucket;
  }

  private enforceRetentionQuota(tracesRoot: string): void {
    try {
      const protectedIds = new Set<string>(this.activeTraces.keys());
      const entries = readdirSync(tracesRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && SAFE_TRACE_ID_RE.test(d.name))
        .map((d) => {
          const full = join(tracesRoot, d.name);
          let updatedAt = 0;
          try {
            updatedAt = statSync(join(full, 'trace.json')).mtimeMs;
          } catch {
            try {
              updatedAt = statSync(full).mtimeMs;
            } catch {
              updatedAt = 0;
            }
          }
          return { id: d.name, dir: full, updatedAt, sizeBytes: dirSizeBytes(full) };
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);

      let totalBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const item = entries[i];
        if (protectedIds.has(item.id)) continue;
        const overCount = i >= this.maxTraces;
        const overBytes = totalBytes > this.maxTotalBytes;
        if (overCount || overBytes) {
          rmSync(item.dir, { recursive: true, force: true });
          totalBytes -= item.sizeBytes;
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  listTraces(): VisualTraceSummary[] {
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return [];
    const activeIds = new Set<string>(this.activeTraces.keys());
    const toSummary = (raw: VisualTraceRecord, sizeBytes: number): VisualTraceSummary => {
      const lastFramed = [...(raw.steps ?? [])].reverse().find((s) => s.frameFile);
      const turns = Array.isArray(raw.turns) ? raw.turns : [];
      return {
        id: raw.id,
        ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
        title: raw.title || raw.id,
        ...(raw.source ? { source: raw.source } : {}),
        ...(raw.workspaceName ? { workspaceName: raw.workspaceName } : {}),
        createdAt: raw.createdAt || 0,
        updatedAt: raw.updatedAt || raw.createdAt || 0,
        clients: Array.isArray(raw.clients) ? raw.clients : [],
        turnCount: raw.turnCount ?? turns.length,
        stepCount: raw.stepCount ?? raw.steps?.length ?? 0,
        frameCount: raw.frameCount ?? 0,
        totalExecMs: raw.totalExecMs ?? 0,
        totalLlmGapMs: raw.totalLlmGapMs ?? 0,
        wallClockMs: raw.wallClockMs ?? 0,
        outputs: Array.isArray(raw.outputs) ? raw.outputs : [],
        recentTurns: turns.slice(-5).map((t) => ({
          id: t.id,
          index: t.index,
          title: t.title,
          ...(t.source ? { source: t.source } : {}),
          phaseCount: Array.isArray(t.phases) ? t.phases.length : 0,
          stepCount: t.stepCount,
          status: t.status,
          ...(t.plan ? { plan: t.plan } : {}),
        })),
        ...(lastFramed?.frameFile ? { coverFrameFile: lastFramed.frameFile } : {}),
        sizeBytes,
        active: activeIds.has(raw.id),
      };
    };

    if (tracesRoot === '__memory__') {
      const merged = new Map<string, VisualTraceRecord>(this.memoryArchive);
      for (const [id, b] of this.activeTraces.entries()) {
        merged.set(id, b.trace);
      }
      return Array.from(merged.values())
        .map((raw) => toSummary(raw, 0))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    const list: VisualTraceSummary[] = [];
    for (const ent of readdirSync(tracesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !SAFE_TRACE_ID_RE.test(ent.name)) continue;
      const dir = join(tracesRoot, ent.name);
      const jsonPath = join(dir, 'trace.json');
      if (!existsSync(jsonPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as VisualTraceRecord;
        if (!raw.id) raw.id = ent.name;
        list.push(toSummary(raw, dirSizeBytes(dir)));
      } catch {
        // Skip corrupt trace
      }
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private readTraceFromDisk(tracesRoot: string, traceId: string): VisualTraceRecord | null {
    if (tracesRoot === '__memory__') {
      const mem = this.memoryArchive.get(traceId);
      return mem ? (JSON.parse(JSON.stringify(mem)) as VisualTraceRecord) : null;
    }
    const jsonPath = join(tracesRoot, traceId, 'trace.json');
    if (!existsSync(jsonPath)) return null;
    try {
      const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as VisualTraceRecord;
      if (!Array.isArray(raw.turns)) raw.turns = [];
      for (const t of raw.turns) {
        if (!Array.isArray(t.phases)) t.phases = [];
      }
      if (typeof raw.turnCount !== 'number') raw.turnCount = raw.turns.length;
      return raw;
    } catch {
      return null;
    }
  }

  getTrace(traceId: string): VisualTraceRecord | null {
    if (!SAFE_TRACE_ID_RE.test(traceId)) return null;
    const active = this.activeTraces.get(traceId);
    if (active) {
      return JSON.parse(JSON.stringify(active.trace)) as VisualTraceRecord;
    }
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return null;
    return this.readTraceFromDisk(tracesRoot, traceId);
  }

  deleteTrace(traceId: string): boolean {
    if (!SAFE_TRACE_ID_RE.test(traceId)) return false;
    const tracesRoot = this.ensureTracesRoot();
    if (!tracesRoot) return false;
    const isMemoryOnly = tracesRoot === '__memory__';
    const dir = isMemoryOnly ? '' : join(tracesRoot, traceId);
    const existed =
      (!isMemoryOnly && existsSync(dir)) ||
      this.activeTraces.has(traceId) ||
      this.memoryArchive.has(traceId);
    if (!existed) return false;
    this.activeTraces.delete(traceId);
    this.memoryArchive.delete(traceId);
    for (const [k, p] of Array.from(this.transportPins.entries())) {
      if (p.traceId === traceId) {
        this.transportPins.delete(k);
      }
    }
    if (this.lastActiveTraceId === traceId) {
      const next = Array.from(this.activeTraces.values()).pop();
      this.lastActiveTraceId = next?.trace.id ?? null;
    }
    if (!isMemoryOnly && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    return true;
  }

  /**
   * Build a curated, privacy-trimmed copy of a trace (whole Session or specific Turn(s)) for sharing/export.
   * Excluded steps and their frame files are COMPLETELY stripped (never merely hidden).
   */
  buildCuratedTrace(
    traceId: string,
    opts: VisualTraceExportOptions = {},
  ): { trace: VisualTraceRecord; framesBase64: Record<string, string> } | null {
    const original = this.getTrace(traceId);
    if (!original) return null;
    const excluded = new Set(opts.excludeSeqs ?? []);
    const startSeq = typeof opts.startSeq === 'number' && Number.isFinite(opts.startSeq) ? opts.startSeq : 1;
    const endSeq =
      typeof opts.endSeq === 'number' && Number.isFinite(opts.endSeq)
        ? opts.endSeq
        : Number.MAX_SAFE_INTEGER;
    const allowedTurnIds = new Set<string>();
    if (opts.turnId?.trim()) allowedTurnIds.add(opts.turnId.trim());
    if (opts.turnIds?.length) {
      for (const tid of opts.turnIds) {
        if (tid.trim()) allowedTurnIds.add(tid.trim());
      }
    }

    const keptSteps = original.steps
      .filter((s) => {
        if (s.seq < startSeq || s.seq > endSeq) return false;
        if (excluded.has(s.seq)) return false;
        if (allowedTurnIds.size > 0 && !allowedTurnIds.has(s.turnId)) return false;
        return true;
      })
      .map((s, idx) => ({
        ...s,
        seq: idx + 1,
        summary: redactTraceText(s.summary),
        ...(s.command ? { command: redactTraceText(s.command) } : {}),
        ...(s.outputTail ? { outputTail: redactTraceText(s.outputTail) } : {}),
        ...(s.errorMessage ? { errorMessage: redactTraceText(s.errorMessage) } : {}),
      }));

    const framesBase64: Record<string, string> = {};
    let frameCount = 0;
    const outputSet = new Set<string>();
    const clientSet = new Set<string>();
    let totalExecMs = 0;
    let totalLlmGapMs = 0;

    // Rebuild curated turns strictly from kept steps
    const origTurnMap = new Map<string, VisualTraceTurn>();
    for (const t of original.turns ?? []) origTurnMap.set(t.id, t);
    const curatedTurnMap = new Map<string, VisualTraceTurn>();
    const curatedTurns: VisualTraceTurn[] = [];

    for (const step of keptSteps) {
      totalExecMs += step.elapsedMs;
      if (step.llmGapMs !== null) totalLlmGapMs += step.llmGapMs;
      if (step.client) clientSet.add(step.client);
      if (opts.includeOutputs !== false) {
        if (step.savedPath) outputSet.add(step.savedPath);
        if (step.workspaceDiff) {
          for (const p of step.workspaceDiff) outputSet.add(p);
        }
      }
      if (step.frameFile) {
        let buf: Buffer | null = null;
        const cleanFile = basename(step.frameFile);
        const tracesRoot =
          SAFE_TRACE_ID_RE.test(traceId) && SAFE_FRAME_FILE_RE.test(cleanFile)
            ? this.ensureTracesRoot()
            : null;
        if (tracesRoot && tracesRoot !== '__memory__') {
          const abs = join(tracesRoot, traceId, 'frames', cleanFile);
          if (existsSync(abs)) {
            try {
              buf = readFileSync(abs);
            } catch {
              buf = null;
            }
          }
        }
        if (buf) {
          framesBase64[step.frameFile] = `data:image/jpeg;base64,${buf.toString('base64')}`;
          frameCount += 1;
        } else {
          delete step.frameFile;
        }
      }

      const tid = step.turnId || 'turn_1';
      let ct = curatedTurnMap.get(tid);
      if (!ct) {
        const origT = origTurnMap.get(tid);
        ct = {
          id: tid,
          index: curatedTurns.length + 1,
          title: redactTraceText(origT?.title || step.summary),
          ...(origT?.source ? { source: origT.source } : {}),
          ...(origT?.plan
            ? {
                plan: {
                  ...origT.plan,
                  steps: origT.plan.steps.map((ps) => ({ ...ps, title: redactTraceText(ps.title) })),
                },
              }
            : {}),
          phases: [],
          startedAt: step.startedAt,
          finishedAt: step.finishedAt,
          elapsedMs: 0,
          llmGapMs: 0,
          stepCount: 0,
          frameCount: 0,
          startSeq: step.seq,
          endSeq: step.seq,
          status: 'ok',
          outputs: [],
        };
        curatedTurnMap.set(tid, ct);
        curatedTurns.push(ct);
      }
      ct.finishedAt = step.finishedAt;
      ct.elapsedMs += step.elapsedMs;
      if (step.llmGapMs !== null) ct.llmGapMs += step.llmGapMs;
      ct.stepCount += 1;
      ct.endSeq = step.seq;
      if (step.frameFile) {
        ct.frameCount += 1;
        ct.coverFrameFile = step.frameFile;
      }
      if (step.status === 'blocked') ct.status = 'blocked';
      else if (step.status === 'error' && ct.status !== 'blocked') ct.status = 'error';
      if (opts.includeOutputs !== false) {
        const tOut = new Set(ct.outputs);
        if (step.savedPath) tOut.add(step.savedPath);
        if (step.workspaceDiff) {
          for (const p of step.workspaceDiff) tOut.add(p);
        }
        ct.outputs = Array.from(tOut);
      }

      // Rebuild curated L3 phase strictly from kept steps
      const origT = origTurnMap.get(tid);
      const origPhase = step.phaseId ? origT?.phases?.find((p) => p.id === step.phaseId) : undefined;
      const curPhaseId = step.phaseId || 'phase_1';
      let cp = ct.phases.find((p) => p.id === curPhaseId);
      if (!cp) {
        cp = {
          id: curPhaseId,
          index: ct.phases.length + 1,
          kind: origPhase?.kind ?? 'run',
          title: redactTraceText(origPhase?.title || step.summary),
          groupKey: origPhase?.groupKey ?? 'run',
          source: origPhase?.source ?? 'coalesced',
          status: 'ok',
          startedAt: step.startedAt,
          finishedAt: step.finishedAt,
          elapsedMs: 0,
          stepCount: 0,
          stepSeqs: [],
          targets: origPhase?.targets ? [...origPhase.targets] : [],
          outputs: [],
          ...(step.userId ? { userId: step.userId } : {}),
          client: step.client,
        };
        ct.phases.push(cp);
      }
      cp.stepSeqs.push(step.seq);
      cp.stepCount += 1;
      cp.finishedAt = step.finishedAt;
      cp.elapsedMs += step.elapsedMs;
      if (step.frameFile) cp.coverFrameFile = step.frameFile;
      if (step.status === 'blocked') cp.status = 'blocked';
      else if (step.status === 'error' && cp.status !== 'blocked') cp.status = 'error';
      if (opts.includeOutputs !== false) {
        const pOut = new Set(cp.outputs);
        if (step.savedPath) pOut.add(step.savedPath);
        if (step.workspaceDiff) {
          for (const p of step.workspaceDiff) pOut.add(p);
        }
        cp.outputs = Array.from(pOut);
      }
    }

    const firstAt = keptSteps[0]?.startedAt ?? original.createdAt;
    const lastAt = keptSteps[keptSteps.length - 1]?.finishedAt ?? original.updatedAt;
    const defaultTitle =
      allowedTurnIds.size === 1 && curatedTurns.length === 1
        ? curatedTurns[0].title
        : original.title;
    const curated: VisualTraceRecord = {
      ...original,
      title: redactTraceText(opts.title?.trim() || defaultTitle),
      createdAt: firstAt,
      updatedAt: lastAt,
      clients: Array.from(clientSet),
      turnCount: curatedTurns.length,
      stepCount: keptSteps.length,
      frameCount,
      totalExecMs,
      totalLlmGapMs,
      wallClockMs: Math.max(0, lastAt - firstAt),
      outputs: Array.from(outputSet),
      turns: curatedTurns,
      steps: keptSteps,
    };
    return { trace: curated, framesBase64 };
  }
}
