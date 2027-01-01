import { z } from 'zod';
import type { LiveVoiceModel } from './managed-agent.js';
import type { SettingsOpenTarget } from './settings-routes.js';

export const DEFAULT_HI0_HUB_PORT = 1108;
export const DEFAULT_HI0_HUB_URL = `http://127.0.0.1:${DEFAULT_HI0_HUB_PORT}`;

export type ControlState =
  | 'AGENT_CONTROL'
  | 'HUMAN_TAKEOVER'
  | 'AWAITING_HUMAN'
  | 'PAUSED';

export type ActionTier = 'T0' | 'T1' | 'T2' | 'T2.5' | 'T3';

export interface Disposition {
  delivery: 'not_delivered' | 'dispatched' | 'confirmed';
  retry: 'safe' | 'reobserve_first';
}

export type ErrorCode =
  | 'HUMAN_IN_CONTROL'
  | 'STALE_EPOCH'
  | 'STALE_REF'
  | 'WINDOW_NOT_FOUND'
  | 'SEMANTIC_UNAVAILABLE'
  | 'ACTION_BLOCKED'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'EXEC_FAILED'
  | 'SCRIPT_ERROR'
  | 'INTERNAL_ERROR';

export const TakeoverKindSchema = z.enum([
  'login',
  '2fa',
  'captcha',
  'payment',
  'review',
  'other',
]);
export type TakeoverKind = z.infer<typeof TakeoverKindSchema>;

export type ChannelKind = 'cdp' | 'atspi' | 'compositor';

export interface WindowDescriptor {
  windowId: string;
  connId: number;
  surfaceId: number;
  pid: number | null;
  appId: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  z: number;
  focused: boolean;
  channels: ChannelKind[];
}

export type ActivityHighlightKind =
  | 'element'
  | 'click'
  | 'drag'
  | 'stroke'
  | 'move'
  | 'scroll'
  | 'type'
  | 'inspect';

export interface ActivityHighlightPoint {
  x: number;
  y: number;
}

export interface ActivityHighlight {
  x: number;
  y: number;
  width: number;
  height: number;
  space: 'viewport_logical';
  windowKey?: string;
  sessionId?: string;
  targetId?: string;
  client?: string;
  kind?: ActivityHighlightKind;
  from?: ActivityHighlightPoint;
  to?: ActivityHighlightPoint;
  points?: ActivityHighlightPoint[];
  durationMs?: number;
  /** Optional semantic element ref (e.g. `@e0:s1:n4`) for spatial aiming frame chip */
  refLabel?: string;
  /** Optional scroll wheel delta in logical pixels (positive = down, negative = up) */
  deltaY?: number;
  /** Optional non-secret keyboard shortcut / key echo label (never typed text/passwords) */
  keyLabel?: string;
}

export interface ActivitySummaryI18n {
  key: string;
  params?: Record<string, string | number>;
}

export type VisualTracePhaseKind =
  | 'read'
  | 'search'
  | 'edit'
  | 'run'
  | 'test'
  | 'gui'
  | 'browse'
  | 'inspect'
  | 'wait'
  | 'takeover'
  | 'custom';

export interface VisualTracePhase {
  id: string;
  index: number;
  kind: VisualTracePhaseKind;
  title: string;
  groupKey: string;
  source: 'declared' | 'coalesced';
  status: 'running' | 'ok' | 'error' | 'blocked';
  startedAt: number;
  finishedAt: number;
  elapsedMs: number;
  stepCount: number;
  stepSeqs: number[];
  targets: string[];
  outputs: string[];
  coverFrameFile?: string;
  userId?: string;
  client?: string;
}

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
  /** L3 Aggregated Semantic Phases (default Dynamic Island milestone rows) */
  phases: VisualTracePhase[];
  activePhaseId?: string;
  /** L4 Raw Step count (drill-down via GET /api/traces/:id or entry.phaseId) */
  stepCount: number;
}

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
  tier: ActionTier;
  tool: McpToolName;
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

export interface RuntimeVmReadiness {
  vmRunning: boolean;
  waylandReady: boolean;
  lifecycleState: 'running' | 'paused' | 'stopped';
}

export interface RuntimeBootstrapReadiness {
  phase: string;
  ready: boolean;
  percent: number;
  needsReboot: boolean;
  error: string | null;
  errorCode: string | null;
  runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
  containerDownloadUrl?: string;
}

export type HubServerEvent =
  | {
      type: 'session.state';
      seq: number;
      epoch: number;
      state: ControlState;
      controllerClientId: string | null;
      locked?: boolean;
      takeover?: {
        windowId: string;
        kind: TakeoverKind;
        reason: string;
        deadlineAt?: number | null;
      };
    }
  | {
      type: 'runtime.readiness';
      seq: number;
      vm?: RuntimeVmReadiness;
      bootstrap?: RuntimeBootstrapReadiness;
    }
  | {
      type: 'windows.sync';
      seq: number;
      epoch: number;
      viewport: { width: 1280; height: 800; scale: 1 };
      windows: WindowDescriptor[];
    }
  | {
      type: 'action.intent';
      seq: number;
      epoch: number;
      actionId: string;
      tier: ActionTier;
      tool: string;
      windowId?: string;
      summary: string;
      summaryI18n?: ActivitySummaryI18n;
      highlight?: ActivityHighlight;
    }
  | {
      type: 'action.result';
      seq: number;
      epoch: number;
      actionId: string;
      ok: boolean;
      elapsedMs: number;
      disposition: Disposition;
      errorCode?: ErrorCode;
      workspaceDiff?: string[];
    }
  | {
      type: 'takeover.requested';
      seq: number;
      epoch: number;
      windowId: string;
      kind: TakeoverKind;
      reason: string;
    }
  | {
      type: 'desktop.theme_updated';
      seq: number;
      revision: number;
      iconRevision: number;
      themeId: string;
    }
  | {
      type: 'wallpaper.changed';
      seq: number;
      hasCustom: boolean;
      url: string | null;
      updatedAt: number | null;
      state?: unknown | null;
    }
  | {
      type: 'theme.changed';
      seq: number;
      epoch: number;
      theme: 'light' | 'dark';
      preference?: 'system' | 'light' | 'dark';
      source?: string;
    }
  | {
      type: 'locale.changed';
      seq: number;
      epoch: number;
      locale: 'zh-Hans' | 'en';
      source?: string;
    }
  | {
      type: 'live_voice.changed';
      seq: number;
      voice?: string;
      model?: LiveVoiceModel;
      orbDefaultInteraction?: 'voice' | 'text';
      subtitles?: {
        visible: boolean;
        fontSizePx: number;
        color: string;
        placement: 'top' | 'bottom';
      };
      source?: string;
    }
  | {
      type: 'ui.open_settings';
      seq: number;
      route: SettingsOpenTarget;
      source?: string;
    }
  | {
      type: 'ui.stage_control';
      seq: number;
      action: 'dismiss_deliverable' | 'clear_deliverables' | 'set_volume' | 'end_voice';
      outputId?: string;
      title?: string;
      volume?: number;
      muted?: boolean;
      source?: string;
    }
  | {
      type: 'ui.timer_fired';
      seq: number;
      timerId: string;
      label: string;
      firedAt: number;
      durationSeconds?: number;
    }
  | {
      type: 'ui.spatial_deliverable';
      seq: number;
      sessionId?: string;
      outputId: string;
      kind: 'hi0-ui' | 'html' | 'image';
      title?: string;
      status: 'synthesizing' | 'streaming' | 'completed';
      phase?: 'generating' | 'validating' | 'repairing' | 'revalidating';
      milestone?: 'markup' | 'styles' | 'logic';
      charsReceived?: number;
      attempt?: number;
      delta?: string;
      text?: string;
      html?: string;
      previewUrl?: string;
      savedOutputPath?: string;
      artifactId?: string;
      artifactVersion?: number;
      sources?: Array<{ label: string; url: string; domain: string }>;
      final: boolean;
      timestamp: number;
      source?: string;
    };

export const HubClientCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('control.takeover'),
    clientId: z.string().min(1),
    locked: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('control.handback'),
    clientId: z.string().min(1),
    clearClipboard: z.boolean().optional(),
  }),
  z.object({ type: z.literal('control.pause'), clientId: z.string().min(1) }),
  z.object({ type: z.literal('control.resume'), clientId: z.string().min(1) }),
  z.object({
    type: z.literal('window.geometry_update'),
    clientId: z.string().min(1),
    windowId: z.string().min(1),
    x: z.number(),
    y: z.number(),
    z: z.number().int(),
  }),
  z.object({ type: z.literal('session.reset'), clientId: z.string().min(1) }),
  z.object({
    type: z.literal('ui.cancel_deliverable'),
    outputId: z.string().min(1).max(64).optional(),
  }),
]);
export type HubClientCommand = z.infer<typeof HubClientCommandSchema>;

/** Internal orthogonal runtime primitives invoked via Code Mode `hi0.*` SDK RPCs. */
export const MCP_TOOL_NAMES = [
  'app_list',
  'app_launch',
  'app_window',
  'ui_observe',
  'ui_act',
  'ui_pointer',
  'ui_type',
  'ui_screenshot',
  'ui_wait',
  'shell_exec',
  'workspace_files',
  'human_takeover',
] as const;

export type PrimitiveMcpToolName = (typeof MCP_TOOL_NAMES)[number];

/** Compact 4-tool Code Mode MCP surface (the ONLY tools exposed to external MCP clients). */
export const CODE_MODE_TOOL_NAMES = [
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
  'human_takeover',
] as const;

export type CodeModeToolName = (typeof CODE_MODE_TOOL_NAMES)[number];

/** Unified Artifact Platform MCP tools (shared by external MCP clients & built-in Managed Agent). */
export const ARTIFACT_TOOL_NAMES = [
  'hi0_artifact_publish',
  'hi0_artifact_read',
  'hi0_artifact_check',
  'hi0_artifact_data',
] as const;

export type ArtifactToolName = (typeof ARTIFACT_TOOL_NAMES)[number];

/** Complete set of internal + Code Mode + Artifact tool names supported inside Hi0 Hub. */
export const ALL_MCP_TOOL_NAMES = [
  ...MCP_TOOL_NAMES,
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
  ...ARTIFACT_TOOL_NAMES,
] as const;

export type McpToolName = (typeof ALL_MCP_TOOL_NAMES)[number];

export interface ToolError {
  code: ErrorCode;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export interface ToolDelta {
  settled: boolean;
  focusedWindowId?: string;
  titleChanged?: string;
  urlChanged?: string;
  newWindowIds?: string[];
  closedWindowIds?: string[];
}

export interface ToolControlContext {
  locked: boolean;
  canRunShell: boolean;
  canWriteFiles: boolean;
  canDriveGui: boolean;
  note?: string;
}

export interface ToolResponse<T = unknown> {
  ok: boolean;
  epoch: number;
  controlState: ControlState;
  control?: ToolControlContext;
  data?: T;
  error?: ToolError;
  disposition: Disposition;
  delta?: ToolDelta;
}

export interface ParsedNodeRef {
  epoch: number;
  snapId: string;
  nodeId: string;
}

const NODE_REF_RE = /^@e(\d+):([^:\s]+):([^:\s]+)$/;

export function formatNodeRef(epoch: number, snapId: string, nodeId: string): string {
  return `@e${epoch}:${snapId}:${nodeId}`;
}

export function parseNodeRef(ref: string): ParsedNodeRef | null {
  const match = NODE_REF_RE.exec(ref);
  if (!match) return null;
  const epoch = Number(match[1]);
  if (!Number.isSafeInteger(epoch)) return null;
  return {
    epoch,
    snapId: match[2],
    nodeId: match[3],
  };
}

export * from './managed-agent.js';
export * from './managed-agent-presets.js';
export * from './desktop-customization.js';
export * from './settings-routes.js';
export * from './subtitle-style.js';
export * from './strict-json.js';
export * from './live-transcript-sanitizer.js';
export * from './desktop-theme.js';
export * from './native-fusion.js';
export * from './personal-memory-contracts.js';
export * from './web-vault-contracts.js';
export * from './trust-and-budget-contracts.js';
export * from './watcher-contracts.js';
