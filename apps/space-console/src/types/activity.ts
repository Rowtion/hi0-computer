import type {
  ActionTier,
  ActivityHighlightKind,
  ActivityHighlightPoint,
  ActivitySummaryI18n,
  ErrorCode,
} from '@hi0/protocol';

export interface LiveActivityHighlight {
  actionId?: string;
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
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  tier?: ActionTier;
  tool?: string;
  summary?: string;
  summaryI18n?: ActivitySummaryI18n;
}

export type LiveTracePhaseKind =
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

export interface LiveTracePlanStep {
  index: number;
  title: string;
  status: 'pending' | 'active' | 'done' | 'error';
}

export interface LiveTracePlan {
  steps: LiveTracePlanStep[];
  currentStepIndex: number;
  totalSteps: number;
}

export interface LiveTracePhase {
  id: string;
  index: number;
  kind: LiveTracePhaseKind;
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

export interface LiveActivityHierarchy {
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  client: string;
  sessionId?: string;
  traceId: string;
  traceTitle: string;
  traceSource: 'explicit' | 'declared' | 'inferred';
  turnId: string;
  turnIndex: number;
  turnTitle: string;
  turnStartedAt: number;
  turnElapsedMs: number;
  turnStatus: 'running' | 'ok' | 'error' | 'blocked';
  plan?: LiveTracePlan;
  phases: LiveTracePhase[];
  activePhaseId?: string;
  stepCount: number;
}

export interface LiveActivityEntry {
  actionId: string;
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  sessionId?: string;
  traceId?: string;
  traceTitle?: string;
  turnId?: string;
  turnTitle?: string;
  traceSource?: 'explicit' | 'declared' | 'inferred';
  phaseId?: string;
  phaseKind?: LiveTracePhaseKind;
  phaseTitle?: string;
  phaseStepCount?: number;
  phaseElapsedMs?: number;
  planStepIndex?: number;
  planTotalSteps?: number;
  tier: ActionTier;
  tool: string;
  summary: string;
  summaryI18n?: ActivitySummaryI18n;
  command?: string;
  cwd?: string;
  code?: string;
  language?: 'python' | 'javascript';
  inputPreview?: string;
  resultPreview?: string;
  rpcCount?: number;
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
  highlight?: LiveActivityHighlight;
}

export interface LiveWorkspaceOutput {
  path: string;
  name: string;
  /** Human-readable deliverable title declared by the Agent */
  title?: string;
  subtitle?: string;
  kind?: 'file' | 'studio';
  studio?: {
    studioId: string;
    port: number;
    entryPath: string;
    healthPath: string;
    scriptPath?: string;
  };
  previewPath?: string;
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
}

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
