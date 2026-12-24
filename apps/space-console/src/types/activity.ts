import type {
  ActionTier,
  ActivityEntry,
  ActivityHighlight,
  ActivityLiveHierarchy,
  ActivitySummaryI18n,
  McpToolName,
  VisualTracePhase,
  VisualTracePhaseKind,
  VisualTracePlan,
  VisualTracePlanStep,
  WorkspaceOutputItem,
} from '@hi0/protocol';

export interface LiveActivityHighlight extends ActivityHighlight {
  actionId?: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  tier?: ActionTier;
  tool?: string;
  summary?: string;
  summaryI18n?: ActivitySummaryI18n;
}

export type LiveTracePhaseKind = VisualTracePhaseKind;
export type LiveTracePlanStep = VisualTracePlanStep;
export type LiveTracePlan = VisualTracePlan;
export type LiveTracePhase = VisualTracePhase;
export type LiveActivityHierarchy = ActivityLiveHierarchy;

export interface LiveActivityEntry extends Omit<ActivityEntry, 'tool' | 'highlight'> {
  tool: McpToolName | (string & {});
  highlight?: LiveActivityHighlight;
}

export type LiveWorkspaceOutput = WorkspaceOutputItem;

export interface BlockedAgentNotice {
  actionId: string;
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  tool: string;
  summary: string;
  summaryI18n?: ActivitySummaryI18n;
  at: number;
}
