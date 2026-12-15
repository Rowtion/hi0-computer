import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpToolName, ToolResponse } from '@hi0/protocol';
import type { GuestAppInfo } from './vm-driver.js';

/**
 * Compact, high-signal external agent behavioral charter injected via MCP
 * `initialize.instructions` (and mirrored into tool descriptions/hints).
 * Kept short and imperative so external hosts (Claude Code, Codex, Cursor,
 * Antigravity) apply it reliably without context bloat.
 */
export const HI0_BEHAVIOR_CHARTER = [
  'Hi0 Efficiency Model (each extra tool round costs 10-30s of LLM latency):',
  '1. Compute in Code, Showcase on Stage: use workspace_files(action="edit") for targeted edits (never rewrite existing >=8KB files in full) and shell_exec scripts for data/doc/image generation; use GUI for real interactive steps and visual presentation.',
  '2. Batch & Never Bare-Sleep: pack predictable multi-step GUI sequences into ui_act(action="batch", steps=[...]) (supports wait/window/type steps) and multi-stroke drawing into ui_pointer(action="stroke", strokes=[...]); never call standalone ui_wait({ ms }) just to pause for animations.',
  '3. Ref & Layout First: prefer ui_act(query=...) or @e semantic refs over raw coordinates; pass layout ("maximize"|"left"|"right"|"center") or bounds in app_launch/app_window to position windows in one turn.',
  '4. Delta by Default: inspect returned windowDelta / autoObserve nodes before screenshotting; call ui_screenshot (or pass region=[x,y,w,h] for dense toolbars) only when visual verification is needed.',
  '5. Second-OS Dev Loop: your active harness workspace is auto-mounted at /host/<name> with zero restart (and linked folders at /projects/<name>), usable directly in shell_exec(cwd=...) and workspace_files (check app_list harnessRoots/devPorts); guest web servers auto-expose as http://<port|alias>.hi0.localhost:<hubPort>; host Docker is at unix:///run/hi0-docker/docker.sock when enabled.',
  '6. Session, Turn, Phase & Deliverable Declaration: on your FIRST Hi0 tool call of a new chat or user turn (via app_list or any tool), include declare={"action":"new_session"|"new_turn"|"continue_turn","sessionId":"<prior tr_... id>","sessionTitle":"<short topic in user language>","turnTitle":"<user goal>","plan":["<step 1>","<step 2>",...]} (check app_list recentSessions to resume prior work). On multi-stage tasks, advance progress via declare={"action":"continue_turn","stepIndex":2,"phaseTitle":"<milestone>"}. When producing final user-facing deliverables (finished HTML page, final image, report, exported PDF/table), publish ONLY the final artifact(s) via declare={"outputs":[{"path":"<file path>","title":"<short human title in user language>"}]} — never declare intermediate screenshots, CSS/JS/source modules, or scratch files. Hi0 pins sessionId/turnId automatically — omit declare on normal steps within the same phase.',
].join(' ');

export type EfficiencyChannel = 'shell' | 'files' | 'cdp' | 'atspi' | 'compositor' | 'meta';

export type AntiPatternKind =
  | 'bare_sleep'
  | 'full_file_rewrite'
  | 'window_pingpong'
  | 'redundant_observe'
  | 'noop_repeat'
  | 'early_env_probe';

export interface EfficiencyStepRecord {
  seq: number;
  tool: McpToolName;
  action?: string;
  channel: EfficiencyChannel;
  reqAt: number;
  resAt: number;
  toolExecMs: number;
  llmGapMs: number | null;
  ok: boolean;
  substeps: number;
  responseBytes: number;
  screenshotBytes: number;
  hasImage: boolean;
  antiPatterns: AntiPatternKind[];
  hintIssued?: string;
  hardBlocked?: boolean;
  targetSig?: string;
  stateSig?: string;
}

export interface EfficiencyScorecard {
  sessionKey: string;
  client: string;
  userId: string;
  startedAt: number;
  updatedAt: number;
  wallClockMs: number;
  steps: number;
  substeps: number;
  okSteps: number;
  errorSteps: number;
  llmThinkMs: number;
  toolExecMs: number;
  llmThinkRatio: number;
  medianLlmGapFirst25Ms: number | null;
  medianLlmGapLast25Ms: number | null;
  slowdownRatio: number | null;
  wastedTurns: number;
  wastedTurnRatio: number;
  screenshotCount: number;
  screenshotBytes: number;
  totalResponseBytes: number;
  channelMix: Record<EfficiencyChannel, number>;
  antiPatternCounts: Record<AntiPatternKind, number>;
  hintsIssued: number;
  hardBlocksIssued: number;
  recentSteps: Array<{
    seq: number;
    tool: McpToolName;
    action?: string;
    channel: EfficiencyChannel;
    toolExecMs: number;
    llmGapMs: number | null;
    ok: boolean;
    hasImage: boolean;
    antiPatterns: AntiPatternKind[];
  }>;
}

export interface SessionBehaviorContext {
  sessionKey: string;
  client: string;
  userId: string;
  workspaceDir?: string | null;
  installedApps?: readonly GuestAppInfo[];
  viewport?: { width: number; height: number };
  /** Disable automatic bootManifest/hint mutation (telemetry still recorded). */
  enableShaping?: boolean;
}

export interface PreCallGuardResult {
  blocked: boolean;
  antiPattern?: AntiPatternKind;
  message?: string;
  hint?: string;
}

interface SessionState {
  sessionKey: string;
  client: string;
  userId: string;
  startedAt: number;
  updatedAt: number;
  lastResAt: number | null;
  bootManifestInjected: boolean;
  hintCounts: Map<AntiPatternKind, number>;
  lastHintStep: Map<AntiPatternKind, number>;
  consecutiveBareSleeps: number;
  earlyProbeCount: number;
  nextSeq: number;
  steps: EfficiencyStepRecord[];
  hardBlocksIssued: number;
}

const MAX_TRACKED_SESSIONS = 24;
const MAX_STORED_STEPS_PER_SESSION = 300;
const MAX_LLM_GAP_MS = 180_000;
const MAX_HINTS_PER_KIND = 2;
const HINT_COOLDOWN_STEPS = 2;

const ENV_PROBE_CMD_RE =
  /^\s*(?:ls|which|command\s+-v|fc-list|dpkg|python3\s+-c\s+["']import|pwd|uname|whoami)\b/i;

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function isBareSleepWaitInput(input: Record<string, unknown>): boolean {
  const hasMs = typeof input.ms === 'number' && Number.isFinite(input.ms) && input.ms > 0;
  if (!hasMs) return false;
  const hasCondition = Boolean(
    (typeof input.app === 'string' && input.app.trim()) ||
      (typeof input.window === 'string' && input.window.trim()) ||
      (typeof input.text === 'string' && input.text.trim()) ||
      (typeof input.urlContains === 'string' && input.urlContains.trim()) ||
      (typeof input.selector === 'string' && input.selector.trim()) ||
      input.settled === true,
  );
  return !hasCondition;
}

function inferChannel(
  tool: McpToolName,
  input: Record<string, unknown>,
  result: ToolResponse<unknown>,
): EfficiencyChannel {
  if (tool === 'shell_exec' || tool === 'hi0_execute') return 'shell';
  if (tool === 'workspace_files') return 'files';
  if (tool === 'app_list' || tool === 'human_takeover' || tool === 'hi0_search') return 'meta';
  const data =
    result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null;
  const ch = typeof data?.channel === 'string' ? data.channel.toLowerCase() : '';
  if (ch === 'cdp') return 'cdp';
  if (ch === 'atspi') return 'atspi';
  if (ch === 'compositor') return 'compositor';
  if (
    tool === 'ui_pointer' ||
    tool === 'ui_screenshot' ||
    tool === 'hi0_screenshot' ||
    tool === 'app_window' ||
    tool === 'app_launch'
  ) {
    return 'compositor';
  }
  if (typeof input.channel === 'string') {
    const reqCh = input.channel.toLowerCase();
    if (reqCh === 'cdp' || reqCh === 'atspi' || reqCh === 'compositor') return reqCh;
  }
  return 'meta';
}

function buildTargetSignature(tool: McpToolName, input: Record<string, unknown>): string {
  if (tool === 'ui_act' || tool === 'ui_pointer') {
    return JSON.stringify({
      t: tool,
      a: input.action ?? '',
      r: input.ref ?? '',
      q: input.query ?? '',
      x: typeof input.x === 'number' ? Math.round(input.x / 6) * 6 : undefined,
      y: typeof input.y === 'number' ? Math.round(input.y / 6) * 6 : undefined,
      k: input.key ?? '',
      txt: typeof input.text === 'string' ? input.text.slice(0, 32) : undefined,
    });
  }
  if (tool === 'ui_observe') {
    return JSON.stringify({
      t: tool,
      app: input.app ?? '',
      w: input.windowId ?? '',
      q: input.query ?? '',
      ch: input.channel ?? 'auto',
    });
  }
  if (tool === 'ui_screenshot' || tool === 'hi0_screenshot') {
    return JSON.stringify({
      t: tool,
      s: input.scope ?? input.target ?? 'desktop',
      w: input.windowId ?? '',
      app: input.app ?? '',
      reg: input.region ?? null,
    });
  }
  if (tool === 'hi0_execute') {
    const code = typeof input.code === 'string' ? input.code : '';
    return JSON.stringify({
      t: tool,
      l: input.language ?? 'python',
      len: code.length,
      head: code.slice(0, 64),
      tail: code.slice(-64),
    });
  }
  return `${tool}:${String(input.action ?? '')}`;
}

function buildResultStateSignature(result: ToolResponse<unknown>): string {
  const data =
    result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null;
  const delta = result.delta;
  const winDelta =
    data?.windowDelta && typeof data.windowDelta === 'object'
      ? (data.windowDelta as Record<string, unknown>)
      : null;
  return JSON.stringify({
    ok: result.ok,
    url: delta?.urlChanged ?? data?.url ?? null,
    title: delta?.titleChanged ?? data?.title ?? null,
    focused: delta?.focusedWindowId ?? winDelta?.focusedWindowId ?? null,
    opened: Array.isArray(winDelta?.opened) ? winDelta.opened.length : 0,
    closed: Array.isArray(winDelta?.closed) ? winDelta.closed.length : 0,
    nodes: typeof data?.totalNodes === 'number' ? data.totalNodes : null,
  });
}

function countSubsteps(tool: McpToolName, input: Record<string, unknown>): number {
  if (tool === 'ui_act' && input.action === 'batch' && Array.isArray(input.steps)) {
    return Math.max(1, input.steps.length);
  }
  if (tool === 'ui_pointer' && input.action === 'stroke' && Array.isArray(input.strokes)) {
    return Math.max(1, input.strokes.length);
  }
  if (tool === 'workspace_files' && input.action === 'edit' && Array.isArray(input.edits)) {
    return Math.max(1, input.edits.length);
  }
  return 1;
}

/**
 * Build a compact (< 200 tokens) one-time session boot manifest summarizing workspace
 * top-level entries, installed GUI apps, and logical desktop geometry so external agents
 * skip the typical 4-6 turn cold-start reconnaissance sequence.
 */
export function buildCompactBootManifest(opts: {
  workspaceDir?: string | null;
  installedApps?: readonly GuestAppInfo[];
  viewport?: { width: number; height: number };
}): Record<string, unknown> {
  const workspaceTopLevel: string[] = [];
  if (opts.workspaceDir && existsSync(opts.workspaceDir)) {
    try {
      const entries = readdirSync(opts.workspaceDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.'))
        .slice(0, 16);
      for (const e of entries) {
        if (e.isDirectory()) {
          workspaceTopLevel.push(`${e.name}/`);
        } else {
          try {
            const st = statSync(join(opts.workspaceDir, e.name));
            workspaceTopLevel.push(`${e.name} (${Math.round(st.size / 1024)}KB)`);
          } catch {
            workspaceTopLevel.push(e.name);
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  const installedApps = (opts.installedApps ?? [])
    .filter((a) => a.installed && a.kind !== 'cli')
    .map((a) => a.id)
    .slice(0, 20);

  return {
    viewport: `${opts.viewport?.width ?? 1280}x${opts.viewport?.height ?? 800}`,
    workspaceRoot: '/workspace',
    outputsDir: '/workspace/out',
    ...(workspaceTopLevel.length > 0 ? { workspaceTopLevel } : {}),
    ...(installedApps.length > 0 ? { installedApps } : {}),
    fastPathReminder:
      'Use workspace_files(edit) for file patches, ui_act(batch) for multi-step GUI + wait, and app_launch(layout) for one-turn window placement.',
  };
}

export class McpBehaviorGovernor {
  private readonly sessions = new Map<string, SessionState>();

  private getOrCreate(ctx: SessionBehaviorContext, now: number): SessionState {
    let st = this.sessions.get(ctx.sessionKey);
    if (!st) {
      if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) {
          this.sessions.delete(oldestKey);
        }
      }
      st = {
        sessionKey: ctx.sessionKey,
        client: ctx.client,
        userId: ctx.userId,
        startedAt: now,
        updatedAt: now,
        lastResAt: null,
        bootManifestInjected: false,
        hintCounts: new Map<AntiPatternKind, number>(),
        lastHintStep: new Map<AntiPatternKind, number>(),
        consecutiveBareSleeps: 0,
        earlyProbeCount: 0,
        nextSeq: 0,
        steps: [],
        hardBlocksIssued: 0,
      };
      this.sessions.set(ctx.sessionKey, st);
    }
    st.client = ctx.client || st.client;
    st.userId = ctx.userId || st.userId;
    st.updatedAt = now;
    return st;
  }

  /**
   * Evaluate lightweight pre-call guardrails before tool execution.
   * Only hard-blocks high-confidence wasted loops (e.g. 3+ consecutive bare sleep waits).
   */
  beforeCall(
    ctx: SessionBehaviorContext,
    tool: McpToolName,
    input: Record<string, unknown>,
    now = Date.now(),
  ): PreCallGuardResult {
    const st = this.getOrCreate(ctx, now);
    if (!ctx.enableShaping) return { blocked: false };

    if (tool === 'ui_wait' && isBareSleepWaitInput(input) && input.force !== true) {
      const nextStreak = st.consecutiveBareSleeps + 1;
      if (nextStreak >= 3 && Number(input.ms) <= 5000) {
        st.hardBlocksIssued += 1;
        return {
          blocked: true,
          antiPattern: 'bare_sleep',
          message: `Blocked consecutive standalone ui_wait({ ms: ${String(input.ms)} }) #${nextStreak}. Standalone sleep wastes a full LLM turn.`,
          hint: 'Use ui_wait with a condition (text/window/selector/settled=true), or embed { action: "wait", ms: ... } inside ui_act(action="batch", steps=[...]). Pass force=true only if a bare sleep is strictly unavoidable.',
        };
      }
    }

    return { blocked: false };
  }

  /**
   * Record call telemetry and optionally apply progressive disclosure (bootManifest)
   * and rate-limited anti-pattern hints onto the tool response.
   */
  afterCall(
    ctx: SessionBehaviorContext,
    tool: McpToolName,
    input: Record<string, unknown>,
    result: ToolResponse<unknown>,
    timing: { reqAt: number; resAt: number; hardBlocked?: boolean; blockedPattern?: AntiPatternKind },
  ): ToolResponse<unknown> {
    const st = this.getOrCreate(ctx, timing.resAt);
    st.nextSeq += 1;
    const seq = st.nextSeq;
    const toolExecMs = Math.max(0, timing.resAt - timing.reqAt);
    const rawGap = st.lastResAt !== null ? timing.reqAt - st.lastResAt : null;
    const llmGapMs =
      rawGap !== null && rawGap >= 0 && rawGap <= MAX_LLM_GAP_MS ? rawGap : null;
    st.lastResAt = timing.resAt;

    const dataObj =
      result.data && typeof result.data === 'object' && !Array.isArray(result.data)
        ? (result.data as Record<string, unknown>)
        : null;
    const imageBase64 =
      typeof dataObj?.dataBase64 === 'string' ? dataObj.dataBase64 : '';
    const hasImage = imageBase64.length > 0;
    const screenshotBytes = hasImage ? Math.floor((imageBase64.length * 3) / 4) : 0;
    const responseBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const channel = inferChannel(tool, input, result);
    const action = typeof input.action === 'string' ? input.action : undefined;
    const targetSig = buildTargetSignature(tool, input);
    const stateSig = buildResultStateSignature(result);

    const antiPatterns: AntiPatternKind[] = [];
    if (timing.blockedPattern) {
      antiPatterns.push(timing.blockedPattern);
    }

    // 1. Bare sleep tracking
    if (tool === 'ui_wait' && isBareSleepWaitInput(input)) {
      st.consecutiveBareSleeps += 1;
      if (!antiPatterns.includes('bare_sleep')) {
        antiPatterns.push('bare_sleep');
      }
    } else {
      st.consecutiveBareSleeps = 0;
    }

    // 2. Full file rewrite detection (flagged by runtime guard or >8KB overwrite)
    if (
      tool === 'workspace_files' &&
      action === 'write' &&
      (result.error?.details?.reasonCode === 'FULL_REWRITE_GUARD' ||
        dataObj?.overwroteLargeFile === true)
    ) {
      antiPatterns.push('full_file_rewrite');
    }

    // 3. Window geometry ping-pong (3+ geometry tweaks in last 6 steps)
    if (
      tool === 'app_window' &&
      (action === 'move' || action === 'resize' || action === 'maximize' || action === 'restore')
    ) {
      const recentWindowTweaks = st.steps
        .slice(-5)
        .filter(
          (s) =>
            s.tool === 'app_window' &&
            (s.action === 'move' ||
              s.action === 'resize' ||
              s.action === 'maximize' ||
              s.action === 'restore'),
        ).length;
      if (recentWindowTweaks >= 2) {
        antiPatterns.push('window_pingpong');
      }
    }

    // 4. Redundant consecutive screenshot/observe with no mutating action in between
    const prevStep = st.steps[st.steps.length - 1];
    if (
      prevStep &&
      (tool === 'ui_screenshot' || tool === 'hi0_screenshot' || tool === 'ui_observe') &&
      prevStep.tool === tool &&
      prevStep.targetSig === targetSig
    ) {
      antiPatterns.push('redundant_observe');
    }

    // 5. No-op repeat GUI action (same target & unchanged state across 2 consecutive calls)
    if (
      prevStep &&
      (tool === 'ui_act' || tool === 'ui_pointer') &&
      action !== 'scroll' &&
      action !== 'batch' &&
      action !== 'stroke' &&
      prevStep.tool === tool &&
      prevStep.targetSig === targetSig &&
      prevStep.stateSig === stateSig
    ) {
      antiPatterns.push('noop_repeat');
    }

    // 6. Early environment reconnaissance repetition
    if (seq <= 5) {
      const isProbe =
        (tool === 'workspace_files' && action === 'list') ||
        (tool === 'shell_exec' &&
          typeof input.command === 'string' &&
          ENV_PROBE_CMD_RE.test(input.command));
      if (isProbe) {
        st.earlyProbeCount += 1;
        if (st.earlyProbeCount >= 2 && st.bootManifestInjected) {
          antiPatterns.push('early_env_probe');
        }
      }
    }

    // Shaping: pick at most 1 concise rate-limited hint + optional progressive disclosure
    let issuedHint: string | undefined;
    let shaped = result;

    if (ctx.enableShaping && result.ok && dataObj) {
      const additions: Record<string, unknown> = {};

      // Progressive disclosure: one-time compact boot manifest on first non-screenshot call
      if (!st.bootManifestInjected && tool !== 'ui_screenshot' && tool !== 'hi0_screenshot' && tool !== 'hi0_search') {
        st.bootManifestInjected = true;
        additions.bootManifest = buildCompactBootManifest({
          workspaceDir: ctx.workspaceDir,
          installedApps: ctx.installedApps,
          viewport: ctx.viewport,
        });
      }

      // Rate-limited anti-pattern nudge
      for (const pattern of antiPatterns) {
        const prevCount = st.hintCounts.get(pattern) ?? 0;
        const lastStep = st.lastHintStep.get(pattern) ?? -99;
        if (prevCount >= MAX_HINTS_PER_KIND || seq - lastStep < HINT_COOLDOWN_STEPS) {
          continue;
        }
        const hint = formatAntiPatternHint(pattern);
        if (hint) {
          st.hintCounts.set(pattern, prevCount + 1);
          st.lastHintStep.set(pattern, seq);
          issuedHint = hint;
          additions.efficiencyHint = hint;
          break;
        }
      }

      if (Object.keys(additions).length > 0) {
        shaped = {
          ...result,
          data: {
            ...dataObj,
            ...additions,
          },
        };
      }
    }

    const record: EfficiencyStepRecord = {
      seq,
      tool,
      ...(action ? { action } : {}),
      channel,
      reqAt: timing.reqAt,
      resAt: timing.resAt,
      toolExecMs,
      llmGapMs,
      ok: result.ok,
      substeps: countSubsteps(tool, input),
      responseBytes,
      screenshotBytes,
      hasImage,
      antiPatterns,
      ...(issuedHint ? { hintIssued: issuedHint } : {}),
      ...(timing.hardBlocked ? { hardBlocked: true } : {}),
      targetSig,
      stateSig,
    };

    st.steps.push(record);
    if (st.steps.length > MAX_STORED_STEPS_PER_SESSION) {
      st.steps.shift();
    }

    return shaped;
  }

  getScorecard(sessionKey: string): EfficiencyScorecard | null {
    const st = this.sessions.get(sessionKey);
    if (!st) return null;
    return this.buildScorecard(st);
  }

  listScorecards(): EfficiencyScorecard[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((st) => this.buildScorecard(st));
  }

  resetSession(sessionKey?: string): void {
    if (sessionKey) {
      this.sessions.delete(sessionKey);
    } else {
      this.sessions.clear();
    }
  }

  private buildScorecard(st: SessionState): EfficiencyScorecard {
    const channelMix: Record<EfficiencyChannel, number> = {
      shell: 0,
      files: 0,
      cdp: 0,
      atspi: 0,
      compositor: 0,
      meta: 0,
    };
    const antiPatternCounts: Record<AntiPatternKind, number> = {
      bare_sleep: 0,
      full_file_rewrite: 0,
      window_pingpong: 0,
      redundant_observe: 0,
      noop_repeat: 0,
      early_env_probe: 0,
    };

    let substeps = 0;
    let okSteps = 0;
    let errorSteps = 0;
    let llmThinkMs = 0;
    let toolExecMs = 0;
    let wastedTurns = 0;
    let screenshotCount = 0;
    let screenshotBytes = 0;
    let totalResponseBytes = 0;
    let hintsIssued = 0;
    const llmGaps: number[] = [];

    for (const s of st.steps) {
      channelMix[s.channel] += 1;
      substeps += s.substeps;
      if (s.ok) okSteps += 1;
      else errorSteps += 1;
      toolExecMs += s.toolExecMs;
      if (s.llmGapMs !== null) {
        llmThinkMs += s.llmGapMs;
        llmGaps.push(s.llmGapMs);
      }
      if (s.antiPatterns.length > 0) {
        wastedTurns += 1;
        for (const ap of s.antiPatterns) {
          antiPatternCounts[ap] += 1;
        }
      }
      if (s.hasImage) {
        screenshotCount += 1;
        screenshotBytes += s.screenshotBytes;
      }
      totalResponseBytes += s.responseBytes;
      if (s.hintIssued) hintsIssued += 1;
    }

    const totalSteps = st.steps.length;
    const wallClockMs =
      totalSteps > 0 ? Math.max(toolExecMs, st.updatedAt - st.startedAt) : 0;
    const activeTotal = llmThinkMs + toolExecMs;
    const llmThinkRatio = activeTotal > 0 ? Number((llmThinkMs / activeTotal).toFixed(3)) : 0;
    const wastedTurnRatio =
      totalSteps > 0 ? Number((wastedTurns / totalSteps).toFixed(3)) : 0;

    let medianLlmGapFirst25Ms: number | null = null;
    let medianLlmGapLast25Ms: number | null = null;
    let slowdownRatio: number | null = null;
    if (llmGaps.length >= 4) {
      const q = Math.max(1, Math.floor(llmGaps.length * 0.25));
      medianLlmGapFirst25Ms = computeMedian(llmGaps.slice(0, q));
      medianLlmGapLast25Ms = computeMedian(llmGaps.slice(-q));
      if (
        medianLlmGapFirst25Ms !== null &&
        medianLlmGapLast25Ms !== null &&
        medianLlmGapFirst25Ms > 0
      ) {
        slowdownRatio = Number((medianLlmGapLast25Ms / medianLlmGapFirst25Ms).toFixed(2));
      }
    }

    return {
      sessionKey: st.sessionKey,
      client: st.client,
      userId: st.userId,
      startedAt: st.startedAt,
      updatedAt: st.updatedAt,
      wallClockMs,
      steps: totalSteps,
      substeps,
      okSteps,
      errorSteps,
      llmThinkMs,
      toolExecMs,
      llmThinkRatio,
      medianLlmGapFirst25Ms,
      medianLlmGapLast25Ms,
      slowdownRatio,
      wastedTurns,
      wastedTurnRatio,
      screenshotCount,
      screenshotBytes,
      totalResponseBytes,
      channelMix,
      antiPatternCounts,
      hintsIssued,
      hardBlocksIssued: st.hardBlocksIssued,
      recentSteps: st.steps.slice(-20).map((s) => ({
        seq: s.seq,
        tool: s.tool,
        ...(s.action ? { action: s.action } : {}),
        channel: s.channel,
        toolExecMs: s.toolExecMs,
        llmGapMs: s.llmGapMs,
        ok: s.ok,
        hasImage: s.hasImage,
        antiPatterns: s.antiPatterns,
      })),
    };
  }
}

function formatAntiPatternHint(pattern: AntiPatternKind): string | null {
  switch (pattern) {
    case 'bare_sleep':
      return 'Avoid standalone ui_wait({ ms }): use ui_wait with a condition (text/window/settled) or add { action: "wait", ms } inside ui_act(action="batch").';
    case 'full_file_rewrite':
      return 'Use workspace_files(action="edit", path, edits=[{ oldText, newText }]) instead of rewriting large files in full.';
    case 'window_pingpong':
      return 'Use app_window(action="bounds", layout="maximize"|"left"|"right"|"center") or pass x/y/width/height together in one call instead of iterative move/resize.';
    case 'redundant_observe':
      return 'Same observation repeated without intervening state change. Combine actions into ui_act(batch) and pass includeScreenshot or wait for a condition.';
    case 'noop_repeat':
      return 'Action repeated with no detected UI delta. Re-observe with ui_observe or switch channel (AT-SPI/CDP/shell) instead of retrying the same click.';
    case 'early_env_probe':
      return 'Workspace overview & installed apps were already attached in bootManifest on turn 1; proceed directly to task execution.';
    default:
      return null;
  }
}
