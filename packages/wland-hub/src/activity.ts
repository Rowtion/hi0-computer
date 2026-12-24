import { randomBytes } from 'node:crypto';
import { type Dirent, existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import type {
  ActionTier,
  ActivityHighlightKind,
  ActivityHighlightPoint,
  ActivitySummaryI18n,
  ErrorCode,
  McpToolName,
} from '@hi0/protocol';
import {
  classifyStepForPhase,
  formatCoalescedPhaseTitle,
  inferPhaseKindFromTitle,
  isNoisePhaseArtifact,
  resolveDeclaredPhaseKind,
  type VisualTracePhase,
  type VisualTracePhaseKind,
  type VisualTracePlan,
} from './trace-phases.js';
import type { ShellRunRecord, ShellRunStatus } from './shell-stream.js';

export type { ShellRunRecord, ShellRunStatus };

export interface ActivityLiveHierarchy {
  /** Top-level User / Agent identity perspective */
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  client: string;
  /** L1 Session layer */
  sessionId?: string;
  traceId: string;
  traceTitle: string;
  traceSource: 'explicit' | 'declared' | 'inferred';
  /** L2 Turn / Subtask layer */
  turnId: string;
  turnIndex: number;
  turnTitle: string;
  turnStartedAt: number;
  turnElapsedMs: number;
  turnStatus: 'running' | 'ok' | 'error' | 'blocked';
  plan?: VisualTracePlan;
  /** L3 Aggregated Semantic Phases (default Dynamic Island milestone rows) */
  phases: VisualTracePhase[];
  activePhaseId?: string;
  /** L4 Raw Step count (drill-down via GET /api/traces/:id or entry.phaseId) */
  stepCount: number;
}

export interface ActivityHighlight {
  x: number;
  y: number;
  width: number;
  height: number;
  space: 'viewport_logical';
  windowKey?: string;
  kind?: ActivityHighlightKind;
  from?: ActivityHighlightPoint;
  to?: ActivityHighlightPoint;
  points?: ActivityHighlightPoint[];
  durationMs?: number;
}

export type ActivityToolName = McpToolName;

export interface ActivityEntry {
  actionId: string;
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  /** 4-tier execution hierarchy metadata for Dynamic Island (Session -> Turn -> Phase -> Step). */
  sessionId?: string;
  traceId?: string;
  traceTitle?: string;
  turnId?: string;
  turnTitle?: string;
  traceSource?: 'explicit' | 'declared' | 'inferred';
  phaseId?: string;
  phaseKind?: VisualTracePhaseKind;
  phaseTitle?: string;
  phaseStepCount?: number;
  phaseElapsedMs?: number;
  planStepIndex?: number;
  planTotalSteps?: number;
  tier: ActionTier;
  tool: ActivityToolName;
  summary: string;
  summaryI18n?: ActivitySummaryI18n;
  command?: string;
  cwd?: string;
  /** Source script executed by `hi0_execute` (redacted & bounded for TUI inspection). */
  code?: string;
  /** Script language for `hi0_execute` (`python` | `javascript`). */
  language?: 'python' | 'javascript';
  /** Compact TUI-formatted tool parameters (for non-shell/non-code tools). */
  inputPreview?: string;
  /** Compact TUI-formatted return result (e.g. `hi0.result(...)`, window info, observe summary). */
  resultPreview?: string;
  /** Nested `hi0.*` RPC count executed inside `hi0_execute`. */
  rpcCount?: number;
  /** User-facing deliverables published via `hi0.deliver(...)` during this action. */
  deliveredOutputs?: Array<{ path: string; title: string }>;
  savedPath?: string;
  strokeCount?: number;
  status: 'running' | 'ok' | 'error' | 'blocked';
  startedAt: number;
  finishedAt?: number;
  elapsedMs?: number;
  exitCode?: number;
  errorCode?: ErrorCode;
  errorMessage?: string;
  outputTail: string;
  workspaceDiff?: string[];
  highlight?: ActivityHighlight;
}

export interface OutputOwnerInfo {
  userId: string;
  displayName: string;
  color: string;
}

export interface StudioOutputAppSpec {
  studioId: string;
  port: number;
  entryPath: string;
  healthPath: string;
  scriptPath?: string;
}

export interface WorkspaceOutputItem {
  path: string;
  name: string;
  /** Human-readable deliverable title declared by the Agent (e.g. "太阳系交互网页") */
  title?: string;
  subtitle?: string;
  kind?: 'file' | 'studio';
  studio?: StudioOutputAppSpec;
  /** Optional workspace-relative preview cover image path for Studio thumbnails */
  previewPath?: string;
  /** Optional workspace-relative primary file or script path for host Finder reveal */
  revealPath?: string;
  area: 'out' | 'downloads' | 'user';
  size: number;
  /** First time this deliverable was declared (ms epoch) */
  createdAtMs?: number;
  mtimeMs: number;
  isDirectory: boolean;
  ownerUserId?: string;
  ownerDisplayName?: string;
  ownerColor?: string;
  sessionId?: string;
}

export interface PendingHostFolderLinkRequest {
  id: string;
  hostPath: string;
  name: string;
  client: string;
  reason?: string;
  requestedAt: number;
}

export type ActivityStreamEvent =
  | {
      type: 'activity.snapshot';
      entries: ActivityEntry[];
      recentOutputs: WorkspaceOutputItem[];
      recentClients: Array<{ name: string; lastSeenAt: number }>;
      pendingFolderLinkRequests?: PendingHostFolderLinkRequest[];
      liveHierarchies?: ActivityLiveHierarchy[];
      shellRuns?: ShellRunRecord[];
    }
  | {
      type: 'activity.start';
      entry: ActivityEntry;
      liveHierarchy?: ActivityLiveHierarchy;
    }
  | {
      type: 'activity.chunk';
      actionId: string;
      stream: 'stdout' | 'stderr';
      chunk: string;
    }
  | {
      type: 'activity.highlight';
      actionId: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      tier: ActionTier;
      tool: McpToolName;
      summary: string;
      summaryI18n?: ActivitySummaryI18n;
      highlight: ActivityHighlight;
    }
  | {
      type: 'activity.done';
      entry: ActivityEntry;
      recentOutputs?: WorkspaceOutputItem[];
      liveHierarchy?: ActivityLiveHierarchy;
    }
  | {
      type: 'activity.blocked';
      actionId: string;
      client: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      tool: McpToolName;
      summary: string;
      summaryI18n?: ActivitySummaryI18n;
      errorCode: ErrorCode;
      at: number;
    }
  | {
      type: 'space.folder_link.requested';
      request: PendingHostFolderLinkRequest;
    }
  | {
      type: 'space.folder_link.resolved';
      id: string;
      decision: 'allow' | 'deny';
      containerPath?: string;
    }
  | {
      type: 'space.linked_folders.updated';
      linkedFolders: Array<{
        id: string;
        name: string;
        hostPath: string;
        mountName: string;
        readOnly?: boolean;
        addedAt: string;
        addedBy?: string;
      }>;
    }
  | {
      type: 'shell.start';
      run: ShellRunRecord;
    }
  | {
      type: 'shell.chunk';
      runId: string;
      stream: 'stdout' | 'stderr';
      chunk: string;
    }
  | {
      type: 'shell.done';
      run: ShellRunRecord;
    };

function truncateInline(value: string, maxLen: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

/**
 * Formats an `app_launch` target argument (local file URL, container path, or web URL)
 * into a concise, human-readable label for Dynamic Island L4 steps without chopping filenames
 * behind repetitive `file:///workspace/out/` prefixes.
 */
function formatLaunchArgForSummary(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (/^file:\/\//i.test(clean)) {
    let pathPart = clean.replace(/^file:\/\//i, '');
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // Keep original if malformed escape sequence
    }
    const stripped = pathPart
      .replace(/^\/workspace\/out\//, '')
      .replace(/^\/workspace\/global\//, '')
      .replace(/^\/workspace\//, '')
      .replace(/^\/host\/[^/]+\//, '');
    return truncateInline(stripped || pathPart, 84);
  }
  if (/^\/(?:workspace|host)\//.test(clean)) {
    const stripped = clean
      .replace(/^\/workspace\/out\//, '')
      .replace(/^\/workspace\/global\//, '')
      .replace(/^\/workspace\//, '')
      .replace(/^\/host\/[^/]+\//, '');
    return truncateInline(stripped || clean, 84);
  }
  return truncateInline(clean, 84);
}

export function inferActionTier(tool: McpToolName, input: Record<string, unknown>): ActionTier {
  if (
    tool === 'ui_pointer' ||
    tool === 'ui_type' ||
    tool === 'ui_screenshot' ||
    tool === 'hi0_screenshot'
  ) {
    return 'T3';
  }
  if (tool === 'hi0_search' || tool === 'hi0_execute') {
    return 'T0';
  }
  if (tool === 'ui_act') {
    return typeof input.ref === 'string' ? 'T1' : 'T2.5';
  }
  if (tool === 'ui_observe') {
    if (input.channel === 'atspi') return 'T2';
    if (input.channel === 'cdp') return 'T1';
    return typeof input.app === 'string' && !/chrom|browser/i.test(input.app) ? 'T2' : 'T1';
  }
  return 'T0';
}

export interface DescribedMcpToolCall {
  summary: string;
  summaryI18n?: ActivitySummaryI18n;
}

export function describeMcpToolCall(
  tool: McpToolName,
  input: Record<string, unknown>,
): DescribedMcpToolCall {
  if (tool === 'hi0_search') {
    const q =
      typeof input.query === 'string' && input.query.trim() ? truncateInline(input.query, 72) : '';
    return {
      summary: q ? `Search Hi0 · ${q}` : 'Inspect Hi0 runtime & recipes',
    };
  }
  if (tool === 'hi0_execute') {
    const explicitTitle =
      typeof input.title === 'string' && input.title.trim() ? truncateInline(input.title, 140) : '';
    if (explicitTitle) {
      return { summary: explicitTitle };
    }
    const lang =
      typeof input.language === 'string' && input.language.toLowerCase() === 'javascript'
        ? 'JS'
        : 'Python';
    return { summary: `Run Hi0 ${lang} script` };
  }
  if (tool === 'hi0_screenshot') {
    const scope = typeof input.target === 'string' ? input.target : 'desktop';
    return {
      summary: `Screenshot (${scope})`,
      summaryI18n: { key: 'activity.tool.screenshot', params: { scope } },
    };
  }
  if (tool === 'shell_exec') {
    const jobAction = typeof input.jobAction === 'string' ? input.jobAction : '';
    if (jobAction) {
      const jobId = typeof input.jobId === 'string' ? input.jobId : '';
      return jobId
        ? {
            summary: `Background job ${jobAction} · ${jobId}`,
            summaryI18n: { key: 'activity.tool.bgJobWithId', params: { action: jobAction, jobId } },
          }
        : {
            summary: `Background job ${jobAction}`,
            summaryI18n: { key: 'activity.tool.bgJob', params: { action: jobAction } },
          };
    }
    const cmd = typeof input.command === 'string' ? truncateInline(input.command, 110) : '';
    if (input.background === true) {
      const targetCmd = cmd || 'shell';
      return {
        summary: `Run in background · ${targetCmd}`,
        summaryI18n: { key: 'activity.tool.bgRun', params: { command: targetCmd } },
      };
    }
    return { summary: cmd || 'shell_exec' };
  }
  if (tool === 'app_launch') {
    const app = typeof input.app === 'string' ? input.app.trim() : '';
    const args = Array.isArray(input.args) ? input.args.map(String).filter(Boolean) : [];
    const arg = args.length > 0 ? formatLaunchArgForSummary(args[0]) : '';
    if (!app) {
      return {
        summary: arg ? `Open app ${arg}` : 'Open app',
        summaryI18n: arg
          ? { key: 'activity.tool.appLaunchDefaultWithArg', params: { arg } }
          : { key: 'activity.tool.appLaunchDefault' },
      };
    }
    return arg
      ? {
          summary: `Open ${app} ${arg}`,
          summaryI18n: { key: 'activity.tool.appLaunchWithArg', params: { app, arg } },
        }
      : {
          summary: `Open ${app}`,
          summaryI18n: { key: 'activity.tool.appLaunch', params: { app } },
        };
  }
  if (tool === 'app_list') {
    return {
      summary: 'Check status & windows',
      summaryI18n: { key: 'activity.tool.appList' },
    };
  }
  if (tool === 'app_window') {
    const action = typeof input.action === 'string' ? input.action : 'list';
    if (action === 'navigate' && typeof input.url === 'string') {
      const url = truncateInline(input.url, 88);
      return {
        summary: `Visit ${url}`,
        summaryI18n: { key: 'activity.tool.windowNavigate', params: { url } },
      };
    }
    const target =
      (typeof input.app === 'string' && input.app) ||
      (typeof input.windowId === 'string' && input.windowId) ||
      '';
    return target
      ? {
          summary: `Window ${action} · ${target}`,
          summaryI18n: { key: 'activity.tool.windowActionTarget', params: { action, target } },
        }
      : {
          summary: `Window ${action}`,
          summaryI18n: { key: 'activity.tool.windowAction', params: { action } },
        };
  }
  if (tool === 'ui_observe') {
    const target =
      (typeof input.app === 'string' && input.app) ||
      (typeof input.channel === 'string' && input.channel !== 'auto' ? input.channel : '');
    return target
      ? {
          summary: `Inspect UI tree · ${target}`,
          summaryI18n: { key: 'activity.tool.observeTarget', params: { target } },
        }
      : {
          summary: 'Inspect UI tree · page',
          summaryI18n: { key: 'activity.tool.observePage' },
        };
  }
  if (tool === 'ui_act') {
    const action = typeof input.action === 'string' ? input.action : 'act';
    if (action === 'navigate' && typeof input.url === 'string') {
      const url = truncateInline(input.url, 88);
      return {
        summary: `Navigate ${url}`,
        summaryI18n: { key: 'activity.tool.actNavigate', params: { url } },
      };
    }
    if (typeof input.ref === 'string') {
      return { summary: `${action} ${input.ref}` };
    }
    if (typeof input.x === 'number' && typeof input.y === 'number') {
      return { summary: `${action} (${Math.round(input.x)}, ${Math.round(input.y)})` };
    }
    return { summary: `ui_act · ${action}` };
  }
  if (tool === 'ui_pointer') {
    const action = typeof input.action === 'string' ? input.action : 'click';
    if (action === 'stroke') {
      const strokes = Array.isArray(input.strokes)
        ? input.strokes.length
        : Array.isArray(input.points) && input.points.length > 0
          ? 1
          : 0;
      return strokes > 0
        ? {
            summary: `Canvas draw · ${strokes} strokes`,
            summaryI18n: { key: 'activity.tool.pointerStrokeCount', params: { count: strokes } },
          }
        : {
            summary: 'Canvas draw',
            summaryI18n: { key: 'activity.tool.pointerStroke' },
          };
    }
    if (action === 'key' && typeof input.key === 'string') {
      return {
        summary: `Press ${input.key}`,
        summaryI18n: { key: 'activity.tool.pointerKey', params: { key: input.key } },
      };
    }
    if (typeof input.x === 'number' && typeof input.y === 'number') {
      const x = Math.round(input.x);
      const y = Math.round(input.y);
      return {
        summary: `Pointer ${action} (${x}, ${y})`,
        summaryI18n: { key: 'activity.tool.pointerCoords', params: { action, x, y } },
      };
    }
    return {
      summary: `Pointer ${action}`,
      summaryI18n: { key: 'activity.tool.pointerAction', params: { action } },
    };
  }
  if (tool === 'ui_type') {
    const text = typeof input.text === 'string' ? input.text : '';
    return {
      summary: `Type text (${text.length} chars)`,
      summaryI18n: { key: 'activity.tool.typeText', params: { count: text.length } },
    };
  }
  if (tool === 'ui_screenshot') {
    const scope = typeof input.scope === 'string' ? input.scope : 'desktop';
    const saveAs =
      typeof input.saveAs === 'string' && input.saveAs.trim() ? input.saveAs.trim() : '';
    return saveAs
      ? {
          summary: `Screenshot (${scope}) → ${saveAs}`,
          summaryI18n: { key: 'activity.tool.screenshotSave', params: { scope, path: saveAs } },
        }
      : {
          summary: `Screenshot (${scope})`,
          summaryI18n: { key: 'activity.tool.screenshot', params: { scope } },
        };
  }
  if (tool === 'ui_wait') {
    if (typeof input.text === 'string') {
      const text = truncateInline(input.text, 28);
      return {
        summary: `Wait for text "${text}"`,
        summaryI18n: { key: 'activity.tool.waitText', params: { text } },
      };
    }
    if (typeof input.urlContains === 'string') {
      const url = truncateInline(input.urlContains, 32);
      return {
        summary: `Wait for URL containing ${url}`,
        summaryI18n: { key: 'activity.tool.waitUrl', params: { url } },
      };
    }
    if (typeof input.window === 'string' || typeof input.app === 'string') {
      const target = String(input.window ?? input.app);
      return {
        summary: `Wait for window ${target}`,
        summaryI18n: { key: 'activity.tool.waitWindow', params: { target } },
      };
    }
    return input.settled
      ? {
          summary: 'Wait for UI to settle',
          summaryI18n: { key: 'activity.tool.waitSettled' },
        }
      : {
          summary: 'Wait for condition',
          summaryI18n: { key: 'activity.tool.waitCondition' },
        };
  }
  if (tool === 'workspace_files') {
    const action = typeof input.action === 'string' ? input.action : 'list';
    const p =
      typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '/workspace';
    const path = truncateInline(p, 48);
    return {
      summary: `File ${action} · ${path}`,
      summaryI18n: { key: 'activity.tool.workspaceFiles', params: { action, path } },
    };
  }
  if (tool === 'human_takeover') {
    const reason = typeof input.reason === 'string' ? truncateInline(input.reason, 48) : '';
    return reason
      ? {
          summary: `Request takeover · ${reason}`,
          summaryI18n: { key: 'activity.tool.takeoverReason', params: { reason } },
        }
      : {
          summary: 'Request takeover',
          summaryI18n: { key: 'activity.tool.takeover' },
        };
  }
  return { summary: String(tool) };
}

export function summarizeMcpToolCall(tool: McpToolName, input: Record<string, unknown>): string {
  return describeMcpToolCall(tool, input).summary;
}

function compactValueForTui(value: unknown, maxLen = 240): string {
  if (typeof value === 'string') {
    const clean = value.replace(/\r\n/g, '\n');
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  try {
    const json = JSON.stringify(value);
    if (!json) return String(value);
    return json.length > maxLen ? `${json.slice(0, maxLen - 1)}…` : json;
  } catch {
    return String(value);
  }
}

/**
 * Formats non-shell / non-code MCP tool arguments into crisp key-value lines for TUI inspection.
 */
export function formatToolInputPreview(
  tool: McpToolName,
  input: Record<string, unknown>,
): string | undefined {
  if (tool === 'shell_exec' || tool === 'hi0_execute') return undefined;
  const lines: string[] = [];
  for (const [key, val] of Object.entries(input)) {
    if (
      key.startsWith('_') ||
      key === 'declare' ||
      val === undefined ||
      val === null ||
      val === ''
    ) {
      continue;
    }
    if (tool === 'ui_type' && key === 'text' && input.sensitive === true) {
      lines.push(`${key}: [REDACTED]`);
      continue;
    }
    if (Array.isArray(val) && val.length === 0) continue;
    lines.push(`${key}: ${compactValueForTui(val, 220)}`);
    if (lines.length >= 10) break;
  }
  if (lines.length === 0) return undefined;
  return lines.join('\n').slice(0, 1400);
}

function stripHeavyFieldsForPreview(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length > 360) return `${value.slice(0, 359)}…`;
    return value;
  }
  if (typeof value !== 'object') return value;
  if (depth >= 3) return Array.isArray(value) ? `[${value.length} items]` : '{…}';
  if (Array.isArray(value)) {
    const capped = value.slice(0, 8).map((item) => stripHeavyFieldsForPreview(item, depth + 1));
    if (value.length > 8) capped.push(`… (+${value.length - 8} more)`);
    return capped;
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (
      k === 'dataBase64' ||
      k === 'screenshotBase64' ||
      k === 'sdkReference' ||
      k === 'bootManifest' ||
      k === '_hi0TraceHint' ||
      v === undefined
    ) {
      continue;
    }
    out[k] = stripHeavyFieldsForPreview(v, depth + 1);
    count += 1;
    if (count >= 12) break;
  }
  return out;
}

/**
 * Formats structured MCP tool return payloads into concise, readable TUI output
 * (omitting base64 screenshots / giant SDK blobs).
 */
export function formatToolResultPreview(tool: McpToolName, data: unknown): string | undefined {
  if (data === null || data === undefined) return undefined;
  if (typeof data !== 'object') {
    return compactValueForTui(data, 1200);
  }
  const rd = data as Record<string, unknown>;
  if (tool === 'hi0_execute') {
    if (rd.result === undefined) return undefined;
    try {
      const text = typeof rd.result === 'string' ? rd.result : JSON.stringify(rd.result, null, 2);
      return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
    } catch {
      return String(rd.result);
    }
  }
  if (tool === 'hi0_search') {
    const apps = Array.isArray(rd.apps) ? rd.apps.length : 0;
    const wins = Array.isArray(rd.windows) ? rd.windows.length : 0;
    const recipes = Array.isArray(rd.recipes) ? rd.recipes : [];
    const recipeIds = recipes
      .map((r) =>
        r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string'
          ? (r as { id: string }).id
          : '',
      )
      .filter(Boolean);
    const lines = [
      `vm: ${rd.vmReady === false ? 'not ready' : 'ready'} · apps: ${apps} · windows: ${wins}`,
      ...(typeof rd.defaultCwd === 'string' ? [`cwd: ${rd.defaultCwd}`] : []),
      ...(recipeIds.length > 0 ? [`recipes: ${recipeIds.join(', ')}`] : []),
    ];
    return lines.join('\n');
  }
  if (tool === 'app_list') {
    const apps = Array.isArray(rd.apps) ? rd.apps.length : 0;
    const wins = Array.isArray(rd.windows) ? rd.windows : [];
    const winTitles = wins
      .slice(0, 5)
      .map((w) => {
        if (!w || typeof w !== 'object') return '';
        const obj = w as Record<string, unknown>;
        return [obj.app, obj.title].filter((x) => typeof x === 'string' && x).join(' · ');
      })
      .filter(Boolean);
    return [
      `apps: ${apps} · open windows: ${wins.length}`,
      ...winTitles.map((t) => `  - ${t}`),
    ].join('\n');
  }
  if (tool === 'ui_observe') {
    const nodes = Array.isArray(rd.nodes) ? rd.nodes.length : 0;
    const lines = [
      ...(typeof rd.channel === 'string' ? [`channel: ${rd.channel}`] : []),
      ...(typeof rd.title === 'string' && rd.title ? [`title: ${rd.title}`] : []),
      ...(typeof rd.url === 'string' && rd.url ? [`url: ${rd.url}`] : []),
      `nodes: ${nodes}`,
    ];
    return lines.join('\n');
  }
  if (tool === 'ui_screenshot' || tool === 'hi0_screenshot') {
    const w = typeof rd.width === 'number' ? rd.width : null;
    const h = typeof rd.height === 'number' ? rd.height : null;
    const parts = [
      w && h ? `${w}×${h}` : '',
      typeof rd.mimeType === 'string' ? rd.mimeType : '',
      typeof rd.savedPath === 'string' && rd.savedPath ? `→ ${rd.savedPath}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }
  try {
    const cleaned = stripHeavyFieldsForPreview(rd);
    const json = JSON.stringify(cleaned, null, 2);
    if (!json || json === '{}') return undefined;
    return json.length > 1600 ? `${json.slice(0, 1599)}…` : json;
  } catch {
    return undefined;
  }
}

const MAX_SCAN_ENTRIES = 600;
const MAX_SCAN_DEPTH = 3;
const IGNORED_OUTPUT_DIRS = new Set([
  'node_modules',
  '__pycache__',
  'venv',
  'env',
  'site-packages',
  'dist',
  'build',
]);

export function snapshotWorkspaceTree(
  workspaceDir: string | undefined,
): Map<string, { mtimeMs: number; size: number }> {
  const map = new Map<string, { mtimeMs: number; size: number }>();
  if (!workspaceDir) return map;
  let scanned = 0;

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || scanned >= MAX_SCAN_ENTRIES || !existsSync(absDir)) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= MAX_SCAN_ENTRIES) break;
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory() && IGNORED_OUTPUT_DIRS.has(ent.name)) continue;
      const absPath = join(absDir, ent.name);
      const relPath = posix.join('/workspace', relPrefix, ent.name);
      scanned += 1;
      try {
        const st = statSync(absPath);
        if (ent.isDirectory()) {
          walk(absPath, posix.join(relPrefix, ent.name), depth + 1);
        } else if (ent.isFile()) {
          map.set(relPath, { mtimeMs: Math.round(st.mtimeMs), size: st.size });
        }
      } catch {
        // Ignore transient files
      }
    }
  };

  walk(join(workspaceDir, 'out'), 'out', 0);
  walk(join(workspaceDir, 'downloads'), 'downloads', 0);
  return map;
}

export function diffWorkspaceTree(
  before: Map<string, { mtimeMs: number; size: number }>,
  after: Map<string, { mtimeMs: number; size: number }>,
): string[] {
  const changed: Array<{ path: string; mtimeMs: number }> = [];
  for (const [path, info] of after.entries()) {
    const prev = before.get(path);
    if (!prev || prev.mtimeMs !== info.mtimeMs || prev.size !== info.size) {
      changed.push({ path, mtimeMs: info.mtimeMs });
    }
  }
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return changed.slice(0, 24).map((item) => item.path);
}

const WEB_EXTS = new Set(['.html', '.htm', '.svg']);

export function resolveWorkspaceOpenTarget(
  workspacePath: string,
  isDirectory = false,
): { app: string; args: string[] } {
  const normalized = posix.normalize(
    workspacePath.startsWith('/workspace')
      ? workspacePath
      : posix.join('/workspace', workspacePath),
  );
  if (normalized !== '/workspace' && !normalized.startsWith('/workspace/')) {
    throw new Error(`Path escapes /workspace: ${workspacePath}`);
  }
  if (isDirectory) {
    return { app: 'foot', args: ['-D', normalized] };
  }
  const ext = extname(normalized).toLowerCase();
  if (WEB_EXTS.has(ext)) {
    const encoded = normalized
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return { app: 'chromium', args: [`file://${encoded}`] };
  }
  return { app: 'foot', args: ['-D', posix.dirname(normalized)] };
}

// ---------------------------------------------------------------------------
// Lightweight in-memory Session / Turn / Phase grouping (replaces 2,800 LOC
// trace-recorder.ts with a bounded O(1) ring buffer, zero deep JSON clones,
// and zero disk/frame persistence overhead).
// ---------------------------------------------------------------------------

export interface WorkDeclaration {
  action?: 'new_session' | 'new_turn' | 'continue_turn';
  sessionId?: string;
  sessionTitle?: string;
  turnId?: string;
  turnTitle?: string;
  phaseTitle?: string;
  phaseKind?: VisualTracePhaseKind;
  outputs?: Array<{ path: string; title: string }>;
}

export interface RecentSessionSummary {
  sessionId: string;
  title: string;
  turnCount: number;
  stepCount: number;
  updatedAt: number;
  status: 'running' | 'ok' | 'error' | 'blocked';
}

export interface ActivitySessionMeta {
  sessionId: string;
  traceId: string;
  traceTitle: string;
  turnId: string;
  turnTitle: string;
  traceSource: 'explicit' | 'declared' | 'inferred';
  phaseId?: string;
  phaseKind?: VisualTracePhaseKind;
  phaseTitle?: string;
  phaseStepCount?: number;
  phaseElapsedMs?: number;
  liveHierarchy: ActivityLiveHierarchy;
}

function cleanLabel(raw: unknown, maxLen = 120): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

export function parseWorkDeclaration(raw: unknown): WorkDeclaration | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawAction = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : '';
  const explicitAction: WorkDeclaration['action'] =
    rawAction === 'new_session' || rawAction === 'new_turn' || rawAction === 'continue_turn'
      ? rawAction
      : rawAction === 'complete_turn'
        ? 'continue_turn'
        : undefined;
  const sessionId = cleanLabel(obj.sessionId, 80);
  const sessionTitle = cleanLabel(obj.sessionTitle, 120);
  const turnId = cleanLabel(obj.turnId, 80);
  const turnTitle = cleanLabel(obj.turnTitle, 120);
  const phaseTitle = cleanLabel(obj.phaseTitle, 120);
  const VALID_PHASE_KINDS = new Set<VisualTracePhaseKind>([
    'read',
    'search',
    'edit',
    'run',
    'test',
    'gui',
    'browse',
    'inspect',
    'wait',
    'takeover',
    'custom',
  ]);
  const rawKind = typeof obj.phaseKind === 'string' ? obj.phaseKind.trim().toLowerCase() : '';
  const phaseKind = rawKind
    ? VALID_PHASE_KINDS.has(rawKind as VisualTracePhaseKind)
      ? (rawKind as VisualTracePhaseKind)
      : inferPhaseKindFromTitle(phaseTitle ?? rawKind)
    : undefined;

  let outputs: Array<{ path: string; title: string }> | undefined;
  if (Array.isArray(obj.outputs)) {
    const parsed: Array<{ path: string; title: string }> = [];
    for (const item of obj.outputs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      const path = cleanLabel(o.path, 260);
      const title = cleanLabel(o.title, 120);
      if (path && title) {
        parsed.push({ path, title });
      }
      if (parsed.length >= 24) break;
    }
    if (parsed.length > 0) outputs = parsed;
  }

  const action: WorkDeclaration['action'] =
    explicitAction ?? (outputs || phaseTitle || turnTitle ? 'continue_turn' : undefined);
  if (!action && !sessionId && !sessionTitle && !turnId && !turnTitle && !phaseTitle && !outputs) {
    return null;
  }
  return {
    ...(action ? { action } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(turnId ? { turnId } : {}),
    ...(turnTitle ? { turnTitle } : {}),
    ...(phaseTitle ? { phaseTitle } : {}),
    ...(phaseKind ? { phaseKind } : {}),
    ...(outputs ? { outputs } : {}),
  };
}

interface InternalTurnState {
  turnId: string;
  turnIndex: number;
  turnTitle: string;
  startedAt: number;
  finishedAt: number;
  status: 'running' | 'ok' | 'error' | 'blocked';
  stepCount: number;
  phases: VisualTracePhase[];
  activePhaseId?: string;
  pendingDeclaredPhase?: { title: string; kind: VisualTracePhaseKind };
}

interface InternalSessionState {
  bucketKey: string;
  sessionId: string;
  traceId: string;
  traceTitle: string;
  traceSource: 'explicit' | 'declared' | 'inferred';
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  totalSteps: number;
  turnBoundaryPending: boolean;
  currentTurn: InternalTurnState;
}

const MAX_TRACKED_SESSIONS = 24;
const MAX_PHASES_PER_TURN = 32;
const MAX_TARGETS_PER_PHASE = 8;
const MAX_OUTPUTS_PER_PHASE = 8;

function clonePhaseShallow(p: VisualTracePhase): VisualTracePhase {
  return {
    ...p,
    stepSeqs: [...p.stepSeqs],
    targets: [...p.targets],
    outputs: [...p.outputs],
  };
}

function buildHierarchySnapshot(s: InternalSessionState): ActivityLiveHierarchy {
  const turn = s.currentTurn;
  const now = Date.now();
  return {
    ...(s.userId ? { userId: s.userId } : {}),
    ...(s.userDisplayName ? { userDisplayName: s.userDisplayName } : {}),
    ...(s.userColor ? { userColor: s.userColor } : {}),
    client: s.client,
    sessionId: s.sessionId,
    traceId: s.traceId,
    traceTitle: s.traceTitle,
    traceSource: s.traceSource,
    turnId: turn.turnId,
    turnIndex: turn.turnIndex,
    turnTitle: turn.turnTitle,
    turnStartedAt: turn.startedAt,
    turnElapsedMs: Math.max(
      0,
      (turn.status === 'running' ? now : turn.finishedAt) - turn.startedAt,
    ),
    turnStatus: turn.status,
    phases: turn.phases.map(clonePhaseShallow),
    ...(turn.activePhaseId ? { activePhaseId: turn.activePhaseId } : {}),
    stepCount: turn.stepCount,
  };
}

export class ActivitySessionTracker {
  private readonly sessions = new Map<string, InternalSessionState>();
  private readonly bucketToTraceId = new Map<string, string>();
  private seq = 0;

  private makeId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  }

  private resolveBucketKey(ctx: { sessionId?: string; userId?: string; client?: string }): string {
    return ctx.sessionId?.trim() || ctx.userId?.trim() || ctx.client?.trim() || 'default';
  }

  private evictIfNeeded(): void {
    while (this.sessions.size > MAX_TRACKED_SESSIONS) {
      let oldestId: string | null = null;
      let oldestTs = Infinity;
      for (const [id, sess] of this.sessions.entries()) {
        if (sess.updatedAt < oldestTs) {
          oldestTs = sess.updatedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      const dropped = this.sessions.get(oldestId);
      this.sessions.delete(oldestId);
      if (dropped && this.bucketToTraceId.get(dropped.bucketKey) === oldestId) {
        this.bucketToTraceId.delete(dropped.bucketKey);
      }
    }
  }

  private createSession(
    bucketKey: string,
    ctx: {
      sessionId?: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      client?: string;
      title?: string;
      source?: 'explicit' | 'declared' | 'inferred';
      turnTitle?: string;
    },
  ): InternalSessionState {
    const now = Date.now();
    const traceId = this.makeId('tr');
    const sessionId = ctx.sessionId?.trim() || traceId;
    const title = cleanLabel(ctx.title, 120) || cleanLabel(ctx.turnTitle, 120) || 'Session';
    const turn: InternalTurnState = {
      turnId: this.makeId('turn'),
      turnIndex: 1,
      turnTitle: cleanLabel(ctx.turnTitle, 120) || title,
      startedAt: now,
      finishedAt: now,
      status: 'running',
      stepCount: 0,
      phases: [],
    };
    const sess: InternalSessionState = {
      bucketKey,
      sessionId,
      traceId,
      traceTitle: title,
      traceSource: ctx.source ?? 'inferred',
      client: ctx.client?.trim() || ctx.userId?.trim() || 'agent',
      ...(ctx.userId ? { userId: ctx.userId } : {}),
      ...(ctx.userDisplayName ? { userDisplayName: ctx.userDisplayName } : {}),
      ...(ctx.userColor ? { userColor: ctx.userColor } : {}),
      createdAt: now,
      updatedAt: now,
      turnCount: 1,
      totalSteps: 0,
      turnBoundaryPending: false,
      currentTurn: turn,
    };
    this.sessions.set(traceId, sess);
    this.bucketToTraceId.set(bucketKey, traceId);
    this.evictIfNeeded();
    return sess;
  }

  private getOrCreateSession(ctx: {
    sessionId?: string;
    userId?: string;
    userDisplayName?: string;
    userColor?: string;
    client?: string;
    title?: string;
  }): InternalSessionState {
    const bucketKey = this.resolveBucketKey(ctx);
    const activeId = this.bucketToTraceId.get(bucketKey);
    const existing = activeId ? this.sessions.get(activeId) : undefined;
    if (existing) {
      if (ctx.userId) existing.userId = ctx.userId;
      if (ctx.userDisplayName) existing.userDisplayName = ctx.userDisplayName;
      if (ctx.userColor) existing.userColor = ctx.userColor;
      if (ctx.client) existing.client = ctx.client;
      if (existing.turnBoundaryPending) {
        existing.turnBoundaryPending = false;
        const now = Date.now();
        existing.turnCount += 1;
        existing.currentTurn = {
          turnId: this.makeId('turn'),
          turnIndex: existing.turnCount,
          turnTitle: cleanLabel(ctx.title, 120) || existing.traceTitle,
          startedAt: now,
          finishedAt: now,
          status: 'running',
          stepCount: 0,
          phases: [],
        };
      }
      return existing;
    }
    return this.createSession(bucketKey, ctx);
  }

  applyDeclaration(
    decl: WorkDeclaration,
    ctx: {
      sessionId?: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      client?: string;
      title?: string;
    },
  ): ActivitySessionMeta {
    const bucketKey = this.resolveBucketKey({
      sessionId: decl.sessionId ?? ctx.sessionId,
      userId: ctx.userId,
      client: ctx.client,
    });
    const now = Date.now();
    let sess: InternalSessionState | undefined;

    if (decl.action === 'new_session') {
      const prevId = this.bucketToTraceId.get(bucketKey);
      const prevSess = prevId ? this.sessions.get(prevId) : undefined;
      if (prevSess) {
        if (prevSess.totalSteps === 0 && prevSess.currentTurn.phases.length === 0) {
          this.sessions.delete(prevSess.traceId);
        } else if (prevSess.currentTurn.status === 'running') {
          prevSess.currentTurn.status = 'ok';
          prevSess.currentTurn.finishedAt = now;
          for (const ph of prevSess.currentTurn.phases) {
            if (ph.status === 'running') {
              ph.status = 'ok';
              ph.finishedAt = now;
              ph.elapsedMs = Math.max(0, now - ph.startedAt);
            }
          }
        }
      }
      sess = this.createSession(bucketKey, {
        ...ctx,
        sessionId: decl.sessionId ?? ctx.sessionId,
        title: decl.sessionTitle ?? decl.turnTitle ?? ctx.title,
        turnTitle: decl.turnTitle ?? decl.sessionTitle ?? ctx.title,
        source: 'declared',
      });
    } else {
      const existingId = this.bucketToTraceId.get(bucketKey);
      sess = existingId ? this.sessions.get(existingId) : undefined;
      if (!sess) {
        sess = this.createSession(bucketKey, {
          ...ctx,
          sessionId: decl.sessionId ?? ctx.sessionId,
          title: decl.sessionTitle ?? decl.turnTitle ?? ctx.title,
          turnTitle: decl.turnTitle ?? decl.sessionTitle ?? ctx.title,
          source: 'declared',
        });
      } else {
        if (decl.sessionTitle) {
          sess.traceTitle = decl.sessionTitle;
          sess.traceSource = 'declared';
        }
        if (decl.action === 'new_turn' || sess.turnBoundaryPending) {
          sess.turnBoundaryPending = false;
          sess.turnCount += 1;
          sess.currentTurn = {
            turnId: decl.turnId || this.makeId('turn'),
            turnIndex: sess.turnCount,
            turnTitle: decl.turnTitle || cleanLabel(ctx.title, 120) || sess.traceTitle,
            startedAt: now,
            finishedAt: now,
            status: 'running',
            stepCount: 0,
            phases: [],
          };
        } else if (decl.turnTitle) {
          sess.currentTurn.turnTitle = decl.turnTitle;
        }
      }
    }

    if (decl.phaseTitle) {
      const kind = decl.phaseKind ?? inferPhaseKindFromTitle(decl.phaseTitle);
      const turn = sess.currentTurn;
      const declaredGroupKey = `declared:${decl.phaseTitle.toLowerCase()}`;
      const tailPhase = turn.phases[turn.phases.length - 1];
      if (
        tailPhase &&
        tailPhase.source === 'declared' &&
        tailPhase.status === 'running' &&
        tailPhase.groupKey === declaredGroupKey
      ) {
        // Deduplicate identical consecutive phase declarations (e.g. tool `declare.phaseTitle`
        // immediately followed by `hi0.phase(sameTitle)` inside the script).
        turn.pendingDeclaredPhase = { title: decl.phaseTitle, kind };
        turn.activePhaseId = tailPhase.id;
      } else {
        for (const prevPhase of turn.phases) {
          if (prevPhase.status === 'running') {
            prevPhase.status = 'ok';
            prevPhase.finishedAt = now;
            prevPhase.elapsedMs = Math.max(0, now - prevPhase.startedAt);
          }
        }
        turn.pendingDeclaredPhase = { title: decl.phaseTitle, kind };
        const phaseId = this.makeId('ph');
        const phase: VisualTracePhase = {
          id: phaseId,
          index: turn.phases.length,
          kind,
          title: decl.phaseTitle,
          groupKey: declaredGroupKey,
          source: 'declared',
          status: 'running',
          startedAt: now,
          finishedAt: now,
          elapsedMs: 0,
          stepCount: 0,
          stepSeqs: [],
          targets: [],
          outputs: [],
          ...(sess.userId ? { userId: sess.userId } : {}),
          client: sess.client,
        };
        turn.phases.push(phase);
        if (turn.phases.length > MAX_PHASES_PER_TURN) {
          turn.phases.splice(0, turn.phases.length - MAX_PHASES_PER_TURN);
        }
        turn.activePhaseId = phaseId;
      }
    }

    sess.updatedAt = now;
    const activePhase = sess.currentTurn.phases.find(
      (p) => p.id === sess!.currentTurn.activePhaseId,
    );
    return {
      sessionId: sess.sessionId,
      traceId: sess.traceId,
      traceTitle: sess.traceTitle,
      turnId: sess.currentTurn.turnId,
      turnTitle: sess.currentTurn.turnTitle,
      traceSource: sess.traceSource,
      ...(activePhase
        ? {
            phaseId: activePhase.id,
            phaseKind: activePhase.kind,
            phaseTitle: activePhase.title,
            phaseStepCount: activePhase.stepCount,
            phaseElapsedMs: activePhase.elapsedMs,
          }
        : {}),
      liveHierarchy: buildHierarchySnapshot(sess),
    };
  }

  declareLivePhase(
    phaseTitle: string,
    ctx: {
      sessionId?: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      client?: string;
    },
  ): ActivityLiveHierarchy | null {
    const clean = cleanLabel(phaseTitle, 120);
    if (!clean) return null;
    return this.applyDeclaration({ phaseTitle: clean }, ctx).liveHierarchy;
  }

  peekLiveMeta(ctx: {
    sessionId?: string;
    userId?: string;
    userDisplayName?: string;
    userColor?: string;
    client?: string;
    title?: string;
  }): ActivitySessionMeta {
    const sess = this.getOrCreateSession(ctx);
    const now = Date.now();
    sess.updatedAt = now;
    sess.currentTurn.status = 'running';
    if (sess.traceSource === 'inferred' && sess.totalSteps === 0 && ctx.title) {
      const lbl = cleanLabel(ctx.title, 120);
      if (lbl) {
        sess.traceTitle = lbl;
        sess.currentTurn.turnTitle = lbl;
      }
    }
    const activePhase = sess.currentTurn.phases.find(
      (p) => p.id === sess.currentTurn.activePhaseId,
    );
    return {
      sessionId: sess.sessionId,
      traceId: sess.traceId,
      traceTitle: sess.traceTitle,
      turnId: sess.currentTurn.turnId,
      turnTitle: sess.currentTurn.turnTitle,
      traceSource: sess.traceSource,
      ...(activePhase
        ? {
            phaseId: activePhase.id,
            phaseKind: activePhase.kind,
            phaseTitle: activePhase.title,
            phaseStepCount: activePhase.stepCount,
            phaseElapsedMs: activePhase.elapsedMs,
          }
        : {}),
      liveHierarchy: buildHierarchySnapshot(sess),
    };
  }

  recordCompletedActivity(
    entry: ActivityEntry,
    ctx: {
      sessionId?: string;
      input?: Record<string, unknown>;
      activeApp?: string;
      resultTitle?: string;
      resultUrl?: string;
    } = {},
  ): ActivitySessionMeta {
    const sess = this.getOrCreateSession({
      sessionId: ctx.sessionId ?? entry.sessionId,
      userId: entry.userId,
      userDisplayName: entry.userDisplayName,
      userColor: entry.userColor,
      client: entry.client,
      title: entry.summary,
    });
    const turn = sess.currentTurn;
    const now = entry.finishedAt ?? Date.now();
    this.seq += 1;
    const stepSeq = this.seq;

    const classified = classifyStepForPhase(entry, ctx.input, {
      activeApp: ctx.activeApp,
      resultTitle: ctx.resultTitle,
      resultUrl: ctx.resultUrl,
    });

    let phase = turn.phases[turn.phases.length - 1];
    const canCoalesce =
      Boolean(phase) &&
      ((phase!.source === 'declared' && turn.pendingDeclaredPhase !== undefined) ||
        phase!.groupKey === classified.groupKey ||
        (classified.absorbIntoGui && (phase!.kind === 'gui' || phase!.kind === 'browse')));

    if (!canCoalesce || !phase) {
      const phaseId = this.makeId('ph');
      phase = {
        id: phaseId,
        index: turn.phases.length,
        kind: classified.kind,
        title: classified.singleTitle,
        groupKey: classified.groupKey,
        source: 'coalesced',
        status: entry.status,
        startedAt: entry.startedAt,
        finishedAt: now,
        elapsedMs: Math.max(0, now - entry.startedAt),
        stepCount: 0,
        stepSeqs: [],
        targets: [],
        outputs: [],
        ...(entry.userId ? { userId: entry.userId } : {}),
        client: entry.client,
      };
      turn.phases.push(phase);
      if (turn.phases.length > MAX_PHASES_PER_TURN) {
        turn.phases.splice(0, turn.phases.length - MAX_PHASES_PER_TURN);
      }
    }

    for (const prevPhase of turn.phases) {
      if (prevPhase.id !== phase.id && prevPhase.status === 'running') {
        prevPhase.status = 'ok';
        prevPhase.finishedAt = now;
        prevPhase.elapsedMs = Math.max(0, now - prevPhase.startedAt);
      }
    }
    phase.stepCount += 1;
    phase.stepSeqs.push(stepSeq);
    if (phase.stepSeqs.length > 64) {
      phase.stepSeqs.splice(0, phase.stepSeqs.length - 64);
    }
    phase.finishedAt = now;
    phase.elapsedMs = Math.max(0, now - phase.startedAt);
    phase.status = entry.status;
    turn.pendingDeclaredPhase = undefined;
    if (
      classified.target &&
      !phase.targets.includes(classified.target) &&
      phase.targets.length < MAX_TARGETS_PER_PHASE
    ) {
      phase.targets.push(classified.target);
    }
    if (Array.isArray(entry.workspaceDiff)) {
      for (const p of entry.workspaceDiff) {
        if (
          !isNoisePhaseArtifact(p) &&
          !phase.outputs.includes(p) &&
          phase.outputs.length < MAX_OUTPUTS_PER_PHASE
        ) {
          phase.outputs.push(p);
        }
      }
    }
    if (phase.source !== 'declared') {
      phase.title = formatCoalescedPhaseTitle(phase, classified);
    }

    turn.activePhaseId = phase.id;
    turn.stepCount += 1;
    turn.finishedAt = now;
    turn.status = entry.status;
    sess.totalSteps += 1;
    sess.updatedAt = now;

    return {
      sessionId: sess.sessionId,
      traceId: sess.traceId,
      traceTitle: sess.traceTitle,
      turnId: turn.turnId,
      turnTitle: turn.turnTitle,
      traceSource: sess.traceSource,
      phaseId: phase.id,
      phaseKind: phase.kind,
      phaseTitle: phase.title,
      phaseStepCount: phase.stepCount,
      phaseElapsedMs: phase.elapsedMs,
      liveHierarchy: buildHierarchySnapshot(sess),
    };
  }

  markTurnBoundary(sessionId?: string): void {
    const now = Date.now();
    const settleSession = (sess: InternalSessionState): void => {
      sess.turnBoundaryPending = true;
      if (sess.currentTurn.status === 'running') {
        sess.currentTurn.status = 'ok';
        sess.currentTurn.finishedAt = now;
      }
      for (const ph of sess.currentTurn.phases) {
        if (ph.status === 'running') {
          ph.status = 'ok';
          ph.finishedAt = now;
          ph.elapsedMs = Math.max(0, now - ph.startedAt);
        }
      }
    };
    if (sessionId) {
      const id = this.bucketToTraceId.get(sessionId);
      const sess = id ? this.sessions.get(id) : undefined;
      if (sess) settleSession(sess);
      return;
    }
    for (const sess of this.sessions.values()) {
      settleSession(sess);
    }
  }

  endSessionBucket(sessionId: string): void {
    const clean = sessionId.trim();
    if (!clean) return;
    const id = this.bucketToTraceId.get(clean);
    if (id) {
      const sess = this.sessions.get(id);
      if (sess) {
        const now = Date.now();
        if (sess.currentTurn.status === 'running') {
          sess.currentTurn.status = 'ok';
          sess.currentTurn.finishedAt = now;
        }
        for (const ph of sess.currentTurn.phases) {
          if (ph.status === 'running') {
            ph.status = 'ok';
            ph.finishedAt = now;
            ph.elapsedMs = Math.max(0, now - ph.startedAt);
          }
        }
      }
      this.bucketToTraceId.delete(clean);
    }
  }

  listRecentSessions(limit = 5): RecentSessionSummary[] {
    const clamped = Math.max(1, Math.min(24, limit));
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, clamped)
      .map((s) => ({
        sessionId: s.sessionId,
        title: s.traceTitle,
        turnCount: s.turnCount,
        stepCount: s.totalSteps,
        updatedAt: s.updatedAt,
        status: s.currentTurn.status,
      }));
  }

  getLiveHierarchies(limit = 12): ActivityLiveHierarchy[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit))
      .map(buildHierarchySnapshot);
  }
}
