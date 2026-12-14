import { z } from 'zod';

export const ControlStateSchema = z.enum([
  'AGENT_CONTROL',
  'HUMAN_TAKEOVER',
  'AWAITING_HUMAN',
  'PAUSED',
]);
export type ControlState = z.infer<typeof ControlStateSchema>;

export const ActionTierSchema = z.enum(['T0', 'T1', 'T2', 'T2.5', 'T3']);
export type ActionTier = z.infer<typeof ActionTierSchema>;

export const DispositionSchema = z.object({
  delivery: z.enum(['not_delivered', 'dispatched', 'confirmed']),
  retry: z.enum(['safe', 'reobserve_first']),
});
export type Disposition = z.infer<typeof DispositionSchema>;

export const ErrorCodeSchema = z.enum([
  'HUMAN_IN_CONTROL',
  'STALE_EPOCH',
  'STALE_REF',
  'WINDOW_NOT_FOUND',
  'SEMANTIC_UNAVAILABLE',
  'ACTION_BLOCKED',
  'TIMEOUT',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const TakeoverKindSchema = z.enum(['login', '2fa', 'captcha', 'review']);
export type TakeoverKind = z.infer<typeof TakeoverKindSchema>;

export const ChannelKindSchema = z.enum(['cdp', 'atspi', 'compositor']);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

export const WindowDescriptorSchema = z.object({
  windowId: z.string().min(1),
  connId: z.number().int().nonnegative(),
  surfaceId: z.number().int().nonnegative(),
  pid: z.number().int().positive().nullable(),
  appId: z.string(),
  title: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
  gx: z.number(),
  gy: z.number(),
  gw: z.number().nonnegative(),
  gh: z.number().nonnegative(),
  z: z.number().int(),
  focused: z.boolean(),
  channels: z.array(ChannelKindSchema),
});
export type WindowDescriptor = z.infer<typeof WindowDescriptorSchema>;

export const ActivityHighlightKindSchema = z.enum(['element', 'click', 'drag', 'stroke', 'move']);
export type ActivityHighlightKind = z.infer<typeof ActivityHighlightKindSchema>;

export const ActivityHighlightPointSchema = z.object({
  x: z.number(),
  y: z.number(),
});
export type ActivityHighlightPoint = z.infer<typeof ActivityHighlightPointSchema>;

export const ActivityHighlightSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
  space: z.literal('viewport_logical'),
  kind: ActivityHighlightKindSchema.optional(),
  from: ActivityHighlightPointSchema.optional(),
  to: ActivityHighlightPointSchema.optional(),
  points: z.array(ActivityHighlightPointSchema).optional(),
  durationMs: z.number().nonnegative().optional(),
});

export const ActivitySummaryI18nSchema = z.object({
  key: z.string().min(1),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type ActivitySummaryI18n = z.infer<typeof ActivitySummaryI18nSchema>;

export const HubServerEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session.state'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    state: ControlStateSchema,
    controllerClientId: z.string().nullable(),
    locked: z.boolean().optional(),
    takeover: z
      .object({
        windowId: z.string().min(1),
        kind: TakeoverKindSchema,
        reason: z.string(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('windows.sync'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    viewport: z.object({
      width: z.literal(1280),
      height: z.literal(800),
      scale: z.literal(1),
    }),
    windows: z.array(WindowDescriptorSchema),
  }),
  z.object({
    type: z.literal('action.intent'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    actionId: z.string().min(1),
    tier: ActionTierSchema,
    tool: z.string().min(1),
    windowId: z.string().min(1).optional(),
    summary: z.string(),
    summaryI18n: ActivitySummaryI18nSchema.optional(),
    highlight: ActivityHighlightSchema.optional(),
  }),
  z.object({
    type: z.literal('action.result'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    actionId: z.string().min(1),
    ok: z.boolean(),
    elapsedMs: z.number().nonnegative(),
    disposition: DispositionSchema,
    errorCode: ErrorCodeSchema.optional(),
    workspaceDiff: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal('takeover.requested'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    windowId: z.string().min(1),
    kind: TakeoverKindSchema,
    reason: z.string(),
  }),
  z.object({
    type: z.literal('wallpaper.changed'),
    seq: z.number().int().nonnegative(),
    hasCustom: z.boolean(),
    url: z.string().nullable(),
    updatedAt: z.number().nullable(),
    state: z.unknown().nullable().optional(),
  }),
  z.object({
    type: z.literal('theme.changed'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    theme: z.enum(['light', 'dark']),
    preference: z.enum(['system', 'light', 'dark']).optional(),
    source: z.string().optional(),
  }),
  z.object({
    type: z.literal('locale.changed'),
    seq: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    locale: z.enum(['zh-Hans', 'en']),
    source: z.string().optional(),
  }),
]);
export type HubServerEvent = z.infer<typeof HubServerEventSchema>;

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
]);
export type HubClientCommand = z.infer<typeof HubClientCommandSchema>;

/** Frozen V1 orthogonal MCP tool list (exactly 12 primitives). */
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

/** Compact 4-tool Code Mode MCP surface (Cloudflare Code Mode / Programmatic Tool Calling). */
export const CODE_MODE_TOOL_NAMES = [
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
  'human_takeover',
] as const;

export type CodeModeToolName = (typeof CODE_MODE_TOOL_NAMES)[number];

/** Complete set of MCP tools executable by Hi0 Hub (12 V1 primitives + Code Mode tools). */
export const ALL_MCP_TOOL_NAMES = [
  ...MCP_TOOL_NAMES,
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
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

export function assertRefEpoch(ref: string, currentEpoch: number): ParsedNodeRef {
  const parsed = parseNodeRef(ref);
  if (!parsed) {
    throw new Error(`Invalid node ref format: ${ref}`);
  }
  if (parsed.epoch !== currentEpoch) {
    throw new Error(`Stale node ref epoch ${parsed.epoch}; current epoch is ${currentEpoch}`);
  }
  return parsed;
}
