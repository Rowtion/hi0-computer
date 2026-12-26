import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import {
  createCoreSharedCapabilities,
  createDesktopCustomizationTools,
  createSandboxKernelTools,
  DesktopCustomizationStore,
  forgetUserProfileFact,
  type DesktopCustomizationPatch,
  type DesktopCustomizationState,
  type ForgetUserProfileResult,
  isValidManagedProviderId as isValidManagedProviderIdCore,
  MANAGED_PROVIDER_PRESETS,
  maskSecretToken,
  MAX_IMAGE_FILE_BYTES,
  rememberUserProfileFact,
  type FxAgentHostTool,
  type FxToolContext,
  type FxToolResult,
  type IntelligentUiSynthesisRequest,
  type ManagedHistoryRecallItem,
  type ManagedLiveExecutionSnapshot,
  type ManagedLiveToolActivitySnapshot,
  type ManagedSidecarUiSynthesisResult,
  type ManagedStageFrame,
  type ManagedStepScreenshotFile,
  type ProviderSecretStore,
  type RememberUserProfileResult,
  type SandboxExecutionBackend,
  type SandboxImageAttachment,
  type SandboxToolActivityEvent,
  type SharedCapabilityRegistry,
  type UiSynthesisProgressEvent,
} from '@hi0/managed-agent';
import type {
  HubServerEvent,
  ManagedAgentStatusResponse,
  ManagedAskResponse,
  ManagedCatalogResponse,
  ManagedCustomProfileUpsert,
  ManagedCustomRelayProfile,
  ManagedEffortMode,
  ManagedInputMode,
  ManagedMessage,
  ManagedModelInfo,
  ManagedProviderId,
  ManagedProviderModelsResponse,
  ManagedProviderPreset,
  ManagedProviderPublicConfig,
  ManagedProviderTestStage,
  ManagedQueuedTask,
  ManagedQueuedTaskStatus,
  ManagedQueueSnapshot,
  ManagedQuestionItem,
  ManagedRelayProtocol,
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionEvent,
  ManagedSessionSummary,
  ManagedTaskPriority,
  ManagedTaskSchedule,
  ManagedTurnUsage,
  McpToolName,
  ToolResponse,
} from '@hi0/protocol';
import {
  ManagedTaskScheduler,
  type ManagedScheduleCreateInput,
  type ManagedScheduleDispatchInfo,
  type ManagedSchedulePromoteInput,
  type ManagedSchedulePromoteResult,
  type ManagedScheduleUpdatePatch,
  type ManagedTaskEnqueueInput,
  type ManagedTaskSchedulerBackend,
  type ManagedTaskUpdatePatch,
} from './task-scheduler.js';
import { isValidManagedEffortMode } from './managed-agent-backend-helpers.js';
import {
  createDurableManagedAgentBackend,
  type DurableManagedAgentBackendOptions,
} from './managed-agent-durable-backend.js';
import {
  diffWorkspaceTree,
  resolveWorkspaceOpenTarget,
  snapshotWorkspaceTree,
  type ActivityEntry,
  type ActivitySessionTracker,
  type ActivityStreamEvent,
  type WorkspaceOutputItem,
} from './activity.js';
import { isExplicitPrivacyTakeoverActive, type InputArbiter } from './arbiter.js';
import { CODE_MODE_MCP_TOOL_DEFINITIONS } from './code-mode-mcp.js';
import type { DeclaredOutputsStore } from './declared-outputs.js';
import type { McpToolCallMeta } from './mcp-action-runner.js';
import { formatToolCallJsonRpcResult } from './mcp-protocol-core.js';
import type { McpToolSchemaDescriptor } from './mcp-runtime.js';
import {
  verifyDeliverableFileBeforePresent,
  type OffscreenPageVerificationResult,
} from './deliverable-quality-gate.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { ShellRunRegistry } from './shell-stream.js';
import { resolveSafeSpacePath, type LinkedHostFolder, type SpaceState } from './space-config.js';
import {
  spillJsonPayloadToWorkspace,
  TOOL_RESULT_INLINE_MAX_BYTES,
} from './tool-result-spill.js';
import type { OsUserManager } from './users.js';
import type { LaunchAppResult, ShellExecResult, VmStatus } from './vm-driver.js';

export {
  createDurableManagedAgentBackend,
  isValidManagedEffortMode,
  type DurableManagedAgentBackendOptions,
};
const MAX_ACTIVITY_ENTRIES = 500;
const MAX_OUTPUT_TAIL_CHARS = 16_000;
const BUILTIN_CLIENT_NAME = 'hi0-builtin';

export const MANAGED_WHOLE_COMPUTER_TOOL_NAMES = [
  'hi0_search',
  'hi0_execute',
  'hi0_screenshot',
  'human_takeover',
  'hi0_present',
] as const;

export type ManagedWholeComputerToolName = (typeof MANAGED_WHOLE_COMPUTER_TOOL_NAMES)[number];

export const DEFAULT_MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] =
  MANAGED_PROVIDER_PRESETS;

export function isValidManagedProviderId(value: unknown): value is ManagedProviderId {
  return isValidManagedProviderIdCore(value);
}

export function maskSecretKey(rawKey: string): string {
  return (
    maskSecretToken(rawKey, {
      prefixLength: 4,
      suffixLength: 4,
      minRevealLength: 9,
      mask: '••••',
      emptyValue: '',
      shortFallback: (trimmed) => `${trimmed.slice(0, 2)}••••`,
    }) ?? ''
  );
}

export type ManagedOAuthProviderId = 'codex' | 'grok';

export interface ManagedProviderConfigPatch {
  provider?: ManagedProviderId;
  activeProvider?: ManagedProviderId;
  profileId?: string;
  label?: string;
  protocol?: ManagedRelayProtocol;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  effortMode?: ManagedEffortMode;
  setActive?: boolean;
}

export interface ManagedProviderModelsInput {
  provider?: ManagedProviderId;
  providerId?: ManagedProviderId;
  activeProvider?: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  baseUrl?: string;
  apiKey?: string;
}

export interface ManagedProviderTestInput {
  provider?: ManagedProviderId;
  providerId?: ManagedProviderId;
  activeProvider?: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  verifyInference?: boolean;
}

export interface ManagedProviderTestResult {
  ok: boolean;
  provider: ManagedProviderId;
  providerId: ManagedProviderId;
  model: string;
  verifiedModel: string;
  latencyMs: number;
  models: string[];
  modelInfos: ManagedModelInfo[];
  stage: ManagedProviderTestStage;
  message?: string;
  error?: string;
  config?: ManagedProviderPublicConfig;
}

export type ManagedOAuthStartResult =
  | {
      ok: true;
      flowId: string;
      provider: ManagedOAuthProviderId;
      providerId: ManagedOAuthProviderId;
      mode: 'pkce';
      url: string;
      authUrl: string;
    }
  | {
      ok: true;
      flowId: string;
      provider: ManagedOAuthProviderId;
      providerId: ManagedOAuthProviderId;
      mode: 'device';
      verificationUrl: string;
      url: string;
      authUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
    };

export interface ManagedOAuthCompleteInput {
  flowId: string;
  callbackUrl?: string;
  providerId?: ManagedOAuthProviderId;
}

export interface ManagedOAuthCompleteResult {
  ok: true;
  status: 'authorized' | 'pending';
  provider: ManagedOAuthProviderId;
  providerId: ManagedOAuthProviderId;
  accountLabel?: string | null;
  config: ManagedProviderPublicConfig;
}

export interface ManagedPromptImageInput {
  mimeType: string;
  data: string;
}

export interface ManagedSubmitInputOptions {
  mode?: ManagedInputMode;
  images?: readonly ManagedPromptImageInput[];
  autoRouteAsk?: boolean;
  includeStageFrame?: boolean;
  priority?: ManagedTaskPriority;
  scheduledFor?: number | null;
}

export interface ManagedSubmitInputResult {
  accepted: true;
  mode: 'prompt' | 'steer' | 'followup' | 'ask' | 'queued';
  session: ManagedSessionDetail | ManagedSessionSummary;
  queued?: boolean;
  task?: ManagedQueuedTask;
  queryId?: string;
  question?: string;
  answer?: string;
  durationMs?: number;
  activeTurnId?: string;
}

export interface ManagedAskSessionOptions {
  images?: readonly ManagedPromptImageInput[];
  includeStageFrame?: boolean;
  signal?: AbortSignal;
}

export interface ManagedAnswerInput {
  requestId: string;
  action?: 'answered' | 'declined';
  answers?: Record<string, string | string[]>;
}

/**
 * Pluggable execution & persistence backend interface for `ManagedAgentHost`.
 * `integrator` can supply a durable SQLite + `ManagedFxDriver` implementation directly
 * via `createManagedAgentHost({ backend })`, while tests or unconfigured startups run
 * cleanly against the built-in in-memory implementation.
 */
export interface ManagedSynthesizeUiOptions extends IntelligentUiSynthesisRequest {
  outputId?: string;
  onDelta?: (delta: string, accumulated: string) => void | Promise<void>;
  onProgress?: (progress: UiSynthesisProgressEvent) => void | Promise<void>;
  progressThrottleMs?: number;
  signal?: AbortSignal;
}

export interface ManagedAgentBackend {
  getPresets(): readonly ManagedProviderPreset[];
  getPublicConfig(): ManagedProviderPublicConfig;
  isConfigured(): boolean;
  updateProviderConfig(patch: ManagedProviderConfigPatch): Promise<ManagedProviderPublicConfig>;
  upsertCustomProfile(input: ManagedCustomProfileUpsert): Promise<{
    profile: ManagedCustomRelayProfile;
    config: ManagedProviderPublicConfig;
  }>;
  deleteProvider(providerId: ManagedProviderId): Promise<{
    deleted: boolean;
    config: ManagedProviderPublicConfig;
  }>;
  fetchProviderModels(input: ManagedProviderModelsInput): Promise<ManagedProviderModelsResponse>;
  getCatalog(options?: { refresh?: boolean }): Promise<ManagedCatalogResponse>;
  testProviderConnection(input: ManagedProviderTestInput): Promise<ManagedProviderTestResult>;
  startOAuth(
    providerId: ManagedOAuthProviderId,
    mode?: 'pkce' | 'device',
  ): Promise<ManagedOAuthStartResult>;
  completeOAuth(input: ManagedOAuthCompleteInput): Promise<ManagedOAuthCompleteResult>;
  logoutOAuth(providerId: ManagedOAuthProviderId): Promise<ManagedProviderPublicConfig>;
  listSessions(limit?: number): ManagedSessionSummary[];
  getActiveSession(): ManagedSessionSummary | null;
  createSession(input?: {
    title?: string;
    agentId?: string;
    provider?: ManagedProviderId;
    model?: string;
    budget?: ManagedSessionBudget;
  }): ManagedSessionDetail;
  getSession(sessionId: string): ManagedSessionDetail | null;
  renameSession(sessionId: string, title: string): ManagedSessionSummary | null;
  updateSessionBudget?(
    sessionId: string,
    budget: ManagedSessionBudget | null,
  ): ManagedSessionSummary | null;
  deleteSession(sessionId: string): Promise<boolean>;
  readStepScreenshot?(sessionId: string, filename: string): ManagedStepScreenshotFile | null;
  askSession(
    sessionId: string,
    question: string,
    options?: ManagedAskSessionOptions,
  ): Promise<ManagedAskResponse>;
  submitInput(
    sessionId: string,
    text: string,
    options?: ManagedSubmitInputOptions,
  ): Promise<ManagedSubmitInputResult>;
  steerSession(sessionId: string, text: string): Promise<ManagedSubmitInputResult>;
  cancelSession(sessionId: string): Promise<ManagedSessionSummary | null>;
  answerQuestion(
    sessionId: string,
    input: ManagedAnswerInput,
  ): Promise<{ resolved: boolean; session: ManagedSessionSummary | null }>;
  listEventsAfter(afterSeq: number, sessionId?: string): ManagedSessionEvent[];
  subscribeEvents(listener: (event: ManagedSessionEvent) => void): () => void;
  notifyWaitingHuman?(sessionId: string, waiting: boolean): void;
  resolveLiveVoiceCredentials?(sessionId?: string): {
    apiKey: string;
    baseUrl?: string;
    model?: string;
  } | null;
  getLiveExecutionSnapshot?(
    sessionId: string,
    options?: { includeStageFrame?: boolean; includeRecentMessages?: boolean },
  ): Promise<ManagedLiveExecutionSnapshot>;
  synthesizeIntelligentUi?(
    sessionId: string,
    options: ManagedSynthesizeUiOptions,
  ): Promise<ManagedSidecarUiSynthesisResult>;
  appendLiveMessage?(
    sessionId: string,
    input: {
      role: 'user' | 'assistant';
      text: string;
      titleHint?: string;
    },
  ): void;
  getUserContextBlock?(fallbackLocale?: string | null): string;
  searchHistory?(options?: {
    query?: string;
    days?: number;
    limit?: number;
    excludeSessionId?: string;
  }): ManagedHistoryRecallItem[];
  updateUserProfile?(input: {
    action: 'remember' | 'forget';
    fact: string;
  }): RememberUserProfileResult | ForgetUserProfileResult;
  listQueuedTasks?(options?: {
    statuses?: readonly ManagedQueuedTaskStatus[];
    limit?: number;
  }): ManagedQueuedTask[];
  getQueuedTask?(taskId: string): ManagedQueuedTask | null;
  enqueueTask?(input: ManagedTaskEnqueueInput): ManagedQueuedTask;
  updateQueuedTask?(taskId: string, patch: ManagedTaskUpdatePatch): ManagedQueuedTask | null;
  deleteQueuedTask?(taskId: string): boolean;
  claimNextReadyTask?(now?: number): ManagedQueuedTask | null;
  hasPendingTaskForSchedule?(scheduleId: string): boolean;
  listSchedules?(options?: { limit?: number }): ManagedTaskSchedule[];
  getSchedule?(scheduleId: string): ManagedTaskSchedule | null;
  listDueSchedules?(now?: number): ManagedTaskSchedule[];
  createSchedule?(input: ManagedScheduleCreateInput): ManagedTaskSchedule;
  updateSchedule?(
    scheduleId: string,
    patch: ManagedScheduleUpdatePatch,
  ): ManagedTaskSchedule | null;
  markScheduleDispatched?(
    scheduleId: string,
    info: ManagedScheduleDispatchInfo,
  ): ManagedTaskSchedule | null;
  promoteSchedule?(
    scheduleId: string,
    input: ManagedSchedulePromoteInput,
  ): ManagedSchedulePromoteResult | null;
  deleteSchedule?(scheduleId: string): boolean;
  hasActiveTurn?(): boolean;
  getRunningSessionId?(): string | null;
  startQueuedTaskTurn?(sessionId: string, prompt: string, taskId?: string): Promise<void>;
  close(): Promise<void> | void;
}

export interface ManagedAgentBackendFactoryContext {
  tools: FxAgentHostTool[];
  baseDataDir?: string;
  getSpaceDir: () => string | undefined;
  getUiLanguage?: () => string | null | undefined;
  getLinkedProjectPaths?: () => string[];
  getLiveToolActivity?: (
    sessionId: string,
    activeToolName?: string,
    options?: { includeRecentFiles?: boolean },
  ) =>
    | ManagedLiveToolActivitySnapshot
    | null
    | Promise<ManagedLiveToolActivitySnapshot | null>;
  captureStageFrame?: (sessionId: string) => Promise<ManagedStageFrame | null>;
  onTurnStarted: (info: { sessionId: string; sessionTitle: string; turnTitle: string }) => void;
  onTurnFinished: (info: { sessionId: string; hasRemainingActiveTurns: boolean }) => void;
}

export interface ManagedTurnExecutorContext {
  sessionId: string;
  text: string;
  images?: readonly ManagedPromptImageInput[];
  tools: readonly FxAgentHostTool[];
  signal: AbortSignal;
  emitTextDelta: (delta: string) => void;
  emitThoughtDelta: (delta: string) => void;
  askQuestions: (
    questions: readonly ManagedQuestionItem[],
    allowPartialAnswers?: boolean,
  ) => Promise<{
    action: 'answered' | 'declined';
    answers: Record<string, string | string[]>;
  }>;
  consumeSteers: () => string[];
}

export interface ManagedSidecarExecutorContext {
  sessionId: string;
  queryId: string;
  question: string;
  isRunning: boolean;
  recentMessages: readonly ManagedMessage[];
  liveToolActivity: ManagedLiveToolActivitySnapshot | null;
  stageFrame: ManagedStageFrame | null;
  images?: readonly ManagedPromptImageInput[];
  signal: AbortSignal;
  emitDelta: (delta: string) => void;
}

export interface DefaultManagedBackendHooks {
  turnExecutor?: (ctx: ManagedTurnExecutorContext) => Promise<{
    text?: string;
    thought?: string;
    stopReason?: string;
    usage?: ManagedTurnUsage;
    estimatedCostUsd?: number | null;
  } | void>;
  sidecarExecutor?: (
    ctx: ManagedSidecarExecutorContext,
  ) => Promise<string | { answer: string }>;
  captureStageFrame?: (sessionId: string) => Promise<ManagedStageFrame | null>;
  probeProvider?: (params: {
    provider: ManagedProviderId;
    model: string;
    baseUrl: string;
    apiKey?: string;
    oauthConnected: boolean;
  }) => Promise<{ ok: boolean; message?: string; error?: string }>;
  oauthDriver?: {
    start?: (
      providerId: ManagedOAuthProviderId,
      mode?: 'pkce' | 'device',
    ) => Promise<Omit<ManagedOAuthStartResult, 'ok' | 'provider' | 'providerId'>>;
    complete?: (input: {
      flowId: string;
      providerId: ManagedOAuthProviderId;
      mode: 'pkce' | 'device';
      callbackUrl?: string;
    }) => Promise<{ status: 'authorized' | 'pending'; accountLabel?: string | null }>;
  };
}

export interface ManagedAgentHostDeps {
  baseDataDir?: string;
  workspaceDir?: string;
  autoYieldOnAgentTask?: boolean;
  arbiter: InputArbiter;
  osUsers: OsUserManager;
  shellRuns: ShellRunRegistry;
  declaredOutputs: DeclaredOutputsStore;
  activityLog: ActivityEntry[];
  vm?: {
    status: () => Promise<VmStatus>;
    ensureRunning?: () => Promise<VmStatus>;
    launchApp?: (app: string, args?: string[]) => Promise<LaunchAppResult>;
    execShell?: (
      command: string,
      options?: {
        cwd?: string;
        timeoutMs?: number;
        signal?: AbortSignal;
        onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
      },
    ) => Promise<ShellExecResult>;
  };
  getShadow?: () => ShadowCompositor | undefined;
  tryLaunchHostBrowser?: (
    app: string,
    args?: string[],
  ) => Promise<{ ok: boolean } | null | undefined>;
  verifyHtmlDeliverableOffscreen?: (
    wsRoot: string,
    relPath: string,
  ) => Promise<OffscreenPageVerificationResult | null>;
  getSessionTracker: () => ActivitySessionTracker | null;
  getCurrentSpaceState: () => SpaceState;
  getEffectiveSpaceRoots: () => LinkedHostFolder[];
  listOutputsWithOwners: (
    wsRoot: string | undefined,
    limit?: number,
  ) => Promise<WorkspaceOutputItem[]> | WorkspaceOutputItem[];
  recordMcpClient: (clientName: string | undefined) => string;
  getLastHumanClientId: () => string;
  setLastHumanClientId: (clientId: string) => void;
  settleExternalAgentIdle: () => boolean;
  runMcpTool: (
    tool: McpToolName,
    input: Record<string, unknown>,
    meta?: McpToolCallMeta,
  ) => Promise<ToolResponse<unknown>>;
  nextSeq: () => number;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
  /** Mints an isolated separate-origin preview URL for `/workspace/out/*` HTML & image deliverables. */
  issueFilePreviewUrl?: (spaceDir: string, relPath: string) => string | null;
  /** Broadcasts a presented HTML report or image directly onto Hi0's Spatial Canvas window strip. */
  broadcastSpatialDeliverable?: (payload: {
    sessionId: string;
    outputId: string;
    kind: 'hi0-ui' | 'html' | 'image';
    title?: string;
    status: 'synthesizing' | 'streaming' | 'completed';
    previewUrl?: string;
    savedOutputPath?: string;
    final: boolean;
    timestamp: number;
  }) => void;
  backend?:
    | ManagedAgentBackend
    | ((ctx: ManagedAgentBackendFactoryContext) => ManagedAgentBackend);
  defaultBackendHooks?: DefaultManagedBackendHooks;
  extraTools?: readonly FxAgentHostTool[];
  /** Unified SharedCapabilityRegistry shared with Live Voice (single source of truth). */
  sharedCapabilities?: SharedCapabilityRegistry;
  getUiLanguage?: () => string | null | undefined;
  /** Optional external OS-vault secret store for provider API keys (e.g. GeminiKeyVault). */
  secretStore?: ProviderSecretStore;
  /** Optional scheduler tick interval override (ms), primarily for tests. */
  schedulerTickIntervalMs?: number;
}

export interface ManagedAgentHost {
  readonly tools: readonly FxAgentHostTool[];
  isConfigured(): boolean;
  getStatus(): ManagedAgentStatusResponse;
  getProviders(): {
    ok: true;
    presets: readonly ManagedProviderPreset[];
    config: ManagedProviderPublicConfig;
    customProfiles: ManagedCustomRelayProfile[];
    configured: boolean;
  };
  getCatalog(options?: { refresh?: boolean }): Promise<ManagedCatalogResponse>;
  updateProviderConfig(patch: ManagedProviderConfigPatch): Promise<{
    ok: true;
    configured: boolean;
    config: ManagedProviderPublicConfig;
    customProfiles: ManagedCustomRelayProfile[];
  }>;
  upsertCustomProfile(input: ManagedCustomProfileUpsert): Promise<{
    ok: true;
    profile: ManagedCustomRelayProfile;
    profiles: ManagedCustomRelayProfile[];
    customProfiles: ManagedCustomRelayProfile[];
    configured: boolean;
    config: ManagedProviderPublicConfig;
  }>;
  deleteProvider(providerId: ManagedProviderId): Promise<{
    ok: true;
    deleted: boolean;
    providerId: ManagedProviderId;
    configured: boolean;
    config: ManagedProviderPublicConfig;
    customProfiles: ManagedCustomRelayProfile[];
  }>;
  fetchProviderModels(input: ManagedProviderModelsInput): Promise<ManagedProviderModelsResponse>;
  testProviderConnection(input: ManagedProviderTestInput): Promise<ManagedProviderTestResult>;
  startOAuth(
    providerId: ManagedOAuthProviderId,
    mode?: 'pkce' | 'device',
  ): Promise<ManagedOAuthStartResult>;
  completeOAuth(input: ManagedOAuthCompleteInput): Promise<ManagedOAuthCompleteResult>;
  logoutOAuth(providerId: ManagedOAuthProviderId): Promise<{
    ok: true;
    provider: ManagedOAuthProviderId;
    providerId: ManagedOAuthProviderId;
    config: ManagedProviderPublicConfig;
  }>;
  listSessions(limit?: number): {
    ok: true;
    sessions: ManagedSessionSummary[];
    activeSessionId: string | null;
  };
  createSession(input?: {
    title?: string;
    agentId?: string;
    provider?: ManagedProviderId;
    model?: string;
    budget?: ManagedSessionBudget;
  }): ManagedSessionDetail;
  getSession(sessionId: string): ManagedSessionDetail | null;
  renameSession(sessionId: string, title: string): ManagedSessionSummary | null;
  updateSessionBudget(
    sessionId: string,
    budget: ManagedSessionBudget | null,
  ): ManagedSessionSummary | null;
  deleteSession(sessionId: string): Promise<boolean>;
  readStepScreenshot(sessionId: string, filename: string): ManagedStepScreenshotFile | null;
  askSession(
    sessionId: string,
    question: string,
    options?: ManagedAskSessionOptions,
  ): Promise<ManagedAskResponse>;
  submitInput(
    sessionId: string,
    text: string,
    options?: ManagedSubmitInputOptions,
  ): Promise<ManagedSubmitInputResult>;
  steerSession(sessionId: string, text: string): Promise<ManagedSubmitInputResult>;
  cancelSession(sessionId: string): Promise<ManagedSessionSummary | null>;
  answerQuestion(
    sessionId: string,
    input: ManagedAnswerInput,
  ): Promise<{ resolved: boolean; session: ManagedSessionSummary | null }>;
  listEventsAfter(afterSeq: number, sessionId?: string): ManagedSessionEvent[];
  subscribeEvents(listener: (event: ManagedSessionEvent) => void): () => void;
  getDesktopCustomization(): DesktopCustomizationState;
  updateDesktopCustomization(patch: DesktopCustomizationPatch): DesktopCustomizationState;
  subscribeDesktopCustomization(listener: (state: DesktopCustomizationState) => void): () => void;
  resolveLiveVoiceCredentials(sessionId?: string): {
    apiKey: string;
    baseUrl?: string;
    model?: string;
  } | null;
  getLiveExecutionSnapshot(
    sessionId: string,
    options?: { includeStageFrame?: boolean; includeRecentMessages?: boolean },
  ): Promise<ManagedLiveExecutionSnapshot>;
  synthesizeIntelligentUi(
    sessionId: string,
    options: ManagedSynthesizeUiOptions,
  ): Promise<ManagedSidecarUiSynthesisResult>;
  appendLiveMessage?(
    sessionId: string,
    input: {
      role: 'user' | 'assistant';
      text: string;
      titleHint?: string;
    },
  ): void;
  getUserContextBlock?(fallbackLocale?: string | null): string;
  searchHistory?(options?: {
    query?: string;
    days?: number;
    limit?: number;
    excludeSessionId?: string;
  }): ManagedHistoryRecallItem[];
  updateUserProfile?(input: {
    action: 'remember' | 'forget';
    fact: string;
  }): RememberUserProfileResult | ForgetUserProfileResult;
  getQueueSnapshot(): ManagedQueueSnapshot;
  enqueueTask(input: ManagedTaskEnqueueInput): ManagedQueuedTask;
  updateQueuedTask(
    taskId: string,
    patch: ManagedTaskUpdatePatch,
  ): Promise<ManagedQueuedTask | null>;
  deleteQueuedTask(taskId: string): boolean;
  listSchedules(limit?: number): { ok: true; schedules: ManagedTaskSchedule[] };
  createSchedule(input: ManagedScheduleCreateInput): ManagedTaskSchedule;
  updateSchedule(
    scheduleId: string,
    patch: ManagedScheduleUpdatePatch,
  ): ManagedTaskSchedule | null;
  deleteSchedule(scheduleId: string): boolean;
  nudgeScheduler(): void;
  runSchedulerTick(now?: number): Promise<void>;
  close(): Promise<void>;
}

const HI0_PRESENT_SCHEMA: McpToolSchemaDescriptor = {
  name: 'hi0_present',
  description:
    'Publish one or more final user-facing deliverables from /workspace (or linked /projects/<name>) into Hi0 Outputs Board and directly showcase HTML reports (supporting relative ./figure.png sibling images & inline JS/SVG/Canvas) or featured plots as a live window on Hi0’s Spatial Canvas.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Primary deliverable path inside /workspace/out/... (e.g. a rich self-contained /workspace/out/report.html) or /projects/<name>/...',
      },
      title: {
        type: 'string',
        description: 'Human-readable deliverable title in the user conversation language.',
      },
      outputs: {
        type: 'array',
        description: 'Optional batch of deliverables [{ path, title }] to publish together (e.g. companion PNG figures and CSV tables).',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            title: { type: 'string' },
          },
          required: ['path', 'title'],
          additionalProperties: false,
        },
      },
      openOnStage: {
        type: 'boolean',
        description:
          'Showcase the primary deliverable directly on the Spatial Canvas (defaults to true for .html reports; set true for standalone image plots or other files you want opened on stage).',
      },
    },
    additionalProperties: false,
  },
};

export interface ConvertMcpToolResponseOptions {
  workspaceDir?: string;
  spillId?: string;
}

/**
 * Convert an in-process Hi0 MCP `ToolResponse` (`hi0_screenshot`, `hi0_execute(..., includeScreenshot: true)`, etc.)
 * into either a plain JSON text string or a multimodal `libfx` `FxToolResult` (`{ type: 'libfx.tool-result', text, images }`)
 * so the built-in Managed Agent actually sees desktop/window screenshots in its multimodal context.
 * Enforces the 48 KiB (`TOOL_RESULT_INLINE_MAX_BYTES`) inline text ceiling by spilling oversized
 * payloads to `/workspace/.hi0/tool-results/<id>.json` and returning a valid JSON descriptor.
 */
export async function convertMcpToolResponseToFxResult(
  toolName: string,
  rawResult: ToolResponse<unknown>,
  options?: ConvertMcpToolResponseOptions,
): Promise<string | FxToolResult> {
  const formatted = formatToolCallJsonRpcResult(toolName, rawResult);
  const textParts: string[] = [];
  const images: SandboxImageAttachment[] = [];

  for (const block of formatted.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      block.data.length > 0
    ) {
      const mimeType =
        typeof block.mimeType === 'string' && block.mimeType.trim()
          ? block.mimeType.trim()
          : 'image/png';
      const estimatedRawBytes = Math.floor((block.data.length * 3) / 4);
      if (estimatedRawBytes <= MAX_IMAGE_FILE_BYTES && images.length < 8) {
        images.push({
          type: 'image',
          mimeType,
          mediaType: mimeType,
          data: block.data,
        });
      }
    }
  }

  let text = textParts.join('\n') || JSON.stringify(rawResult);
  if (Buffer.byteLength(text, 'utf8') > TOOL_RESULT_INLINE_MAX_BYTES) {
    const spillId =
      options?.spillId || `${toolName}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    const descriptor = await spillJsonPayloadToWorkspace(text, {
      workspaceDir: options?.workspaceDir,
      runId: spillId,
    });
    const safeError = rawResult.error
      ? {
          code: rawResult.error.code,
          message:
            rawResult.error.message.length > 1024
              ? `${rawResult.error.message.slice(0, 1024)}...`
              : rawResult.error.message,
        }
      : undefined;
    const spillEnvelope: Record<string, unknown> = {
      ok: Boolean(rawResult.ok),
      ...(rawResult.epoch !== undefined ? { epoch: rawResult.epoch } : {}),
      ...(rawResult.controlState !== undefined ? { controlState: rawResult.controlState } : {}),
      ...(safeError ? { error: safeError } : {}),
      data: descriptor,
      ...(rawResult.disposition !== undefined ? { disposition: rawResult.disposition } : {}),
    };
    text = JSON.stringify(spillEnvelope);
    if (Buffer.byteLength(text, 'utf8') > TOOL_RESULT_INLINE_MAX_BYTES) {
      text = JSON.stringify({
        ok: Boolean(rawResult.ok),
        data: { ...descriptor, preview: descriptor.preview.slice(0, 256) },
      });
    }
  }
  if (images.length > 0) {
    return {
      type: 'libfx.tool-result',
      text,
      images,
      ...(formatted.isError ? { isError: true } : {}),
    };
  }
  if (formatted.isError) {
    return {
      type: 'libfx.tool-result',
      text,
      images: [],
      isError: true,
    };
  }
  return text;
}

/**
 * Built-In Managed Agent Host inside `wland-hub`:
 * - Assembles the 6 Sandboxed `fx` Kernel Coding Primitives + 5 Hi0 Whole-Computer Tools (11 tools).
 * - Coordinates `AGENT_CONTROL` acquisition/yield with `InputArbiter` & `ControlCoordinator`.
 * - Streams live execution milestones to `ActivitySessionTracker`, `ShellRunRegistry`, and `DeclaredOutputsStore`
 *   so Dynamic Island, `StageLiveStreamStrip`, and Outputs Board light up seamlessly.
 */
export function createManagedAgentHost(deps: ManagedAgentHostDeps): ManagedAgentHost {
  let kernelActionSeq = 0;
  const inflightKernelEntries = new Map<
    string,
    {
      entry: ActivityEntry;
      wsBefore: ReturnType<typeof snapshotWorkspaceTree> | null;
      shellRunId: string | null;
    }
  >();

  function resolveBuiltinUser() {
    const admin = deps.osUsers.get('admin');
    return {
      userId: admin?.id ?? 'admin',
      displayName: admin?.displayName ?? 'Hi0 Agent',
      color: admin?.color ?? '#2563eb',
    };
  }

  function recordKernelToolActivity(ev: SandboxToolActivityEvent): void {
    const user = resolveBuiltinUser();
    const client = deps.recordMcpClient(BUILTIN_CLIENT_NAME);
    const tracker = deps.getSessionTracker();
    const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
    const mappedTool: McpToolName = ev.toolName === 'shell' ? 'shell_exec' : 'workspace_files';
    const isMutatingKernelTool =
      ev.toolName === 'edit_file' || ev.toolName === 'write_file' || ev.toolName === 'shell';
    const tier = ev.toolName === 'shell' ? 'T2' : isMutatingKernelTool ? 'T1' : 'T0';
    const rawSummary = ev.summary || ev.toolName;
    const safeSummary = redactSecretText(rawSummary);
    const key = `${ev.sessionId}:${ev.callId}`;

    if (ev.phase === 'blocked') {
      kernelActionSeq += 1;
      const actionId = `mact_${kernelActionSeq}`;
      const now = Date.now();
      const entry: ActivityEntry = {
        actionId,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        sessionId: ev.sessionId,
        tier,
        tool: mappedTool,
        summary: safeSummary,
        status: 'blocked',
        startedAt: now - (ev.elapsedMs ?? 0),
        finishedAt: now,
        elapsedMs: ev.elapsedMs ?? 0,
        errorCode: ev.errorCode ?? 'HUMAN_IN_CONTROL',
        ...(ev.outputPreview ? { errorMessage: redactSecretText(ev.outputPreview) } : {}),
        outputTail: '',
      };
      deps.activityLog.unshift(entry);
      if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
        deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
      }
      deps.broadcastActivityEvent({
        type: 'activity.blocked',
        actionId,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        tool: mappedTool,
        summary: safeSummary,
        errorCode: ev.errorCode ?? 'HUMAN_IN_CONTROL',
        at: now,
      });
      deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...entry } });
      return;
    }

    if (ev.phase === 'start') {
      kernelActionSeq += 1;
      const actionId = `mact_${kernelActionSeq}`;
      const now = Date.now();
      const livePreview = tracker?.peekLiveMeta({
        sessionId: ev.sessionId,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        title: safeSummary,
      });

      const commandText =
        ev.toolName === 'shell' && typeof ev.input?.command === 'string'
          ? redactSecretText(ev.input.command)
          : undefined;
      const cwdText =
        ev.toolName === 'shell' && typeof ev.input?.cwd === 'string' && ev.input.cwd.trim()
          ? ev.input.cwd.trim()
          : '/workspace';

      const entry: ActivityEntry = {
        actionId,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        sessionId: livePreview?.sessionId ?? ev.sessionId,
        ...(livePreview?.traceId ? { traceId: livePreview.traceId } : {}),
        ...(livePreview?.traceTitle ? { traceTitle: livePreview.traceTitle } : {}),
        ...(livePreview?.turnId ? { turnId: livePreview.turnId } : {}),
        ...(livePreview?.turnTitle ? { turnTitle: livePreview.turnTitle } : {}),
        ...(livePreview?.traceSource ? { traceSource: livePreview.traceSource } : {}),
        ...(livePreview?.phaseId ? { phaseId: livePreview.phaseId } : {}),
        ...(livePreview?.phaseKind ? { phaseKind: livePreview.phaseKind } : {}),
        ...(livePreview?.phaseTitle ? { phaseTitle: livePreview.phaseTitle } : {}),
        tier,
        tool: mappedTool,
        summary: safeSummary,
        ...(commandText ? { command: commandText, cwd: cwdText } : {}),
        ...(ev.input ? { inputPreview: redactSecretText(JSON.stringify(ev.input).slice(0, 240)) } : {}),
        status: 'running',
        startedAt: now,
        outputTail: '',
      };
      deps.activityLog.unshift(entry);
      if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
        deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
      }

      const wsBefore = isMutatingKernelTool
        ? snapshotWorkspaceTree(wsRoot).catch(
            () => new Map<string, { mtimeMs: number; size: number }>(),
          )
        : null;
      const shellRunId = ev.toolName === 'shell' && commandText ? actionId : null;
      if (shellRunId && commandText) {
        deps.shellRuns.startRun(
          {
            runId: shellRunId,
            actionId,
            client,
            userId: user.userId,
            userDisplayName: user.displayName,
            userColor: user.color,
            command: commandText,
            cwd: cwdText,
            background: false,
          },
          null,
        );
      }

      inflightKernelEntries.set(key, { entry, wsBefore, shellRunId });
      deps.broadcastControlEvent({
        type: 'action.intent',
        seq: deps.nextSeq(),
        epoch: deps.arbiter.getSnapshot().epoch,
        actionId,
        tier,
        tool: mappedTool,
        summary: safeSummary,
      });
      deps.broadcastActivityEvent({
        type: 'activity.start',
        entry: { ...entry },
        ...(livePreview?.liveHierarchy ? { liveHierarchy: livePreview.liveHierarchy } : {}),
      });
      return;
    }

    if (ev.phase === 'chunk') {
      const inflight = inflightKernelEntries.get(key);
      if (!inflight || !ev.chunk) return;
      const stream = ev.stream ?? 'stdout';
      const safeChunk = redactSecretText(ev.chunk);
      inflight.entry.outputTail = (inflight.entry.outputTail + safeChunk).slice(
        -MAX_OUTPUT_TAIL_CHARS,
      );
      if (inflight.shellRunId) {
        deps.shellRuns.appendChunk(inflight.shellRunId, stream, safeChunk);
      }
      deps.broadcastActivityEvent({
        type: 'activity.chunk',
        actionId: inflight.entry.actionId,
        stream,
        chunk: safeChunk,
      });
      return;
    }

    if (ev.phase === 'done') {
      const inflight = inflightKernelEntries.get(key);
      if (!inflight) return;
      inflightKernelEntries.delete(key);

      const finishedAt = Date.now();
      const elapsedMs = ev.elapsedMs ?? Math.max(0, finishedAt - inflight.entry.startedAt);
      const ok = ev.ok !== false && !ev.isError;
      inflight.entry.status = ok ? 'ok' : 'error';
      inflight.entry.finishedAt = finishedAt;
      inflight.entry.elapsedMs = elapsedMs;
      if (ev.outputPreview) {
        const cleanPreview = redactSecretText(ev.outputPreview);
        inflight.entry.resultPreview = cleanPreview;
        if (!inflight.entry.outputTail) {
          inflight.entry.outputTail = cleanPreview;
        }
        if (!ok) {
          inflight.entry.errorCode = ev.errorCode ?? 'EXEC_FAILED';
          inflight.entry.errorMessage = cleanPreview;
        }
      }

      if (inflight.shellRunId) {
        deps.shellRuns.finishRun(inflight.shellRunId, {
          status: ok ? 'completed' : 'failed',
          exitCode: ok ? 0 : 1,
        });
      }

      const finalizeDone = () => {
        const completedMeta = tracker?.recordCompletedActivity(inflight.entry, {
          sessionId: ev.sessionId,
          input: ev.input,
        });
        if (completedMeta) {
          inflight.entry.phaseId = completedMeta.phaseId;
          inflight.entry.phaseKind = completedMeta.phaseKind;
          inflight.entry.phaseTitle = completedMeta.phaseTitle;
          inflight.entry.phaseStepCount = completedMeta.phaseStepCount;
          inflight.entry.phaseElapsedMs = completedMeta.phaseElapsedMs;
        }

        deps.broadcastControlEvent({
          type: 'action.result',
          seq: deps.nextSeq(),
          epoch: deps.arbiter.getSnapshot().epoch,
          actionId: inflight.entry.actionId,
          ok,
          elapsedMs,
          disposition: {
            delivery: ok ? 'confirmed' : 'not_delivered',
            retry: 'safe',
          },
          ...(inflight.entry.errorCode ? { errorCode: inflight.entry.errorCode } : {}),
          ...(inflight.entry.workspaceDiff ? { workspaceDiff: inflight.entry.workspaceDiff } : {}),
        });
        const outputsOrPromise = deps.listOutputsWithOwners(wsRoot);
        const emitDone = (recentOutputs: WorkspaceOutputItem[]) => {
          deps.broadcastActivityEvent({
            type: 'activity.done',
            entry: { ...inflight.entry },
            recentOutputs,
            ...(completedMeta?.liveHierarchy ? { liveHierarchy: completedMeta.liveHierarchy } : {}),
          });
        };
        if (Array.isArray(outputsOrPromise)) {
          emitDone(outputsOrPromise);
        } else {
          void outputsOrPromise.then(emitDone, () => {
            emitDone([]);
          });
        }
      };

      if (inflight.wsBefore) {
        const beforePromise = inflight.wsBefore;
        void (async () => {
          try {
            const before = await beforePromise;
            const wsAfter = await snapshotWorkspaceTree(wsRoot).catch(
              () => new Map<string, { mtimeMs: number; size: number }>(),
            );
            const diff = diffWorkspaceTree(before, wsAfter);
            if (diff.length > 0) {
              inflight.entry.workspaceDiff = diff;
            }
          } catch {
            // Never drop action.result or activity.done on filesystem errors
          } finally {
            finalizeDone();
          }
        })();
      } else {
        finalizeDone();
      }
    }
  }

  function checkSandboxControlGate() {
    const snap = deps.arbiter.getSnapshot();
    // Built-in Managed Agent operates co-operatively on the user's unlocked desktop
    // (`AGENT_CONTROL` or unlocked `HUMAN_TAKEOVER`), while strictly failing closed whenever
    // the user explicitly locks takeover (`locked === true`), during `AWAITING_HUMAN`, or `PAUSED`.
    if (snap.state === 'AGENT_CONTROL' || (snap.state === 'HUMAN_TAKEOVER' && !snap.locked)) {
      return { allowed: true as const, controlState: 'AGENT_CONTROL' as const };
    }
    return {
      allowed: false as const,
      controlState: snap.state,
      code: 'HUMAN_IN_CONTROL' as const,
      message: `Tool execution blocked because Hi0 is in "${snap.state}" (HUMAN_IN_CONTROL). Hand control back to Agent in Hi0 before running tools.`,
    };
  }

  const sandboxBackend: SandboxExecutionBackend = {
    checkControlGate: checkSandboxControlGate,
    getWorkspaceRoot: () => deps.getCurrentSpaceState().spaceDir || deps.workspaceDir,
    getLinkedRoots: () =>
      deps.getEffectiveSpaceRoots().map((folder) => ({
        mountName: folder.mountName,
        hostPath: folder.hostPath,
        readOnly: Boolean(folder.readOnly),
      })),
    isContainerAvailable: async () => {
      if (!deps.vm?.execShell) return false;
      const st = await deps.vm.status().catch(() => null);
      if (st?.vmRunning) return true;
      if (st?.lifecycleState === 'paused') return false;
      if (deps.vm.ensureRunning) {
        const started = await deps.vm.ensureRunning().catch(() => null);
        return Boolean(started?.vmRunning);
      }
      return false;
    },
    execInContainer: async (command, opts) => {
      if (!deps.vm?.execShell) {
        throw new Error('Hi0 container runtime is not configured');
      }
      const res = await deps.vm.execShell(command, {
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onChunk: opts.onChunk,
      });
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
      };
    },
    onActivity: recordKernelToolActivity,
  };

  const sandboxKernelTools = createSandboxKernelTools(sandboxBackend);

  // Build the 5 Hi0 Whole-Computer Tools bridged in-process as FxAgentHostTool[]
  let backendRef: ManagedAgentBackend | null = null;
  let latestCachedStageFrame: { frame: ManagedStageFrame; capturedAt: number } | null = null;
  const codeModeByName = new Map(CODE_MODE_MCP_TOOL_DEFINITIONS.map((d) => [d.name, d]));
  const BUILTIN_HI0_SEARCH_DESCRIPTION =
    'On-demand Hi0 Computer inspector: query open Wayland windows, installed desktop apps, linked /projects mounts, devPorts, or recipes when unknown. Do NOT call routinely at task start; jump directly to file/shell tools or `hi0_execute` unless you specifically need to discover unknown windows/ports.';
  const BUILTIN_HI0_EXECUTE_SDK_HINT =
    ' Pre-imported `hi0` Python SDK: `hi0.phase`, `hi0.deliver`, `hi0.result`, `hi0.out_path`, `hi0.app.{launch,open_sources,list,window,expose,unexpose}`, `hi0.ui.{snapshot,observe,click,click_text,fill,type,press,pointer,console,network,wait,screenshot,eval}`, `hi0.desktop.{list,pin_ui,pin_widget,remove,clear}`.';

  const resolveHi0SessionId = (context: FxToolContext): string => {
    if (
      context.context &&
      typeof context.context === 'object' &&
      !Array.isArray(context.context) &&
      typeof (context.context as Record<string, unknown>).hi0SessionId === 'string'
    ) {
      const raw = ((context.context as Record<string, unknown>).hi0SessionId as string).trim();
      if (raw) return raw;
    }
    return context.sessionId;
  };

  const makeWholeComputerTool = (
    name: 'hi0_search' | 'hi0_execute' | 'hi0_screenshot' | 'human_takeover',
    flags: { idempotent: boolean; writes: boolean },
  ): FxAgentHostTool<Record<string, unknown>> => {
    const def = codeModeByName.get(name)!;
    return {
      name,
      description:
        name === 'hi0_search'
          ? BUILTIN_HI0_SEARCH_DESCRIPTION
          : name === 'hi0_execute'
            ? `${def.description}${BUILTIN_HI0_EXECUTE_SDK_HINT}`
            : def.description,
      inputSchema: def.inputSchema,
      idempotent: flags.idempotent,
      writes: flags.writes,
      execute: async (rawInput, context) => {
        const hi0SessionId = resolveHi0SessionId(context);
        const input =
          rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
        if (name !== 'human_takeover') {
          const gate = checkSandboxControlGate();
          if (!gate.allowed) {
            return {
              type: 'libfx.tool-result',
              text: `[HUMAN_IN_CONTROL] ${gate.message}`,
              images: [],
              isError: true,
            };
          }
        } else {
          backendRef?.notifyWaitingHuman?.(hi0SessionId, true);
        }

        // Acquire `AGENT_CONTROL` ONLY for the brief execution of this MCP GUI tool call
        // (never across 15-20s of LLM thinking or file/shell tools), and yield back to unlocked
        // co-op desktop immediately when the tool finishes.
        const acquiredTransientControl =
          name !== 'human_takeover' ? acquireAgentControlIfUnlocked() : false;

        try {
          const rawRes = await deps.runMcpTool(name, input, {
            client: BUILTIN_CLIENT_NAME,
            sessionId: hi0SessionId,
            trustedInternalAdmin: true,
            signal: context.signal,
          });
          const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
          const converted = await convertMcpToolResponseToFxResult(name, rawRes, {
            workspaceDir: wsRoot,
            spillId: `${name}_${context.executionId || randomUUID()}`,
          });
          if (
            typeof converted === 'object' &&
            converted.type === 'libfx.tool-result' &&
            converted.images.length > 0
          ) {
            const newest = converted.images[converted.images.length - 1];
            if (newest && typeof newest.data === 'string' && newest.data) {
              latestCachedStageFrame = {
                frame: {
                  mimeType: newest.mimeType || 'image/png',
                  data: newest.data,
                },
                capturedAt: Date.now(),
              };
            }
          }
          return converted;
        } finally {
          if (name === 'human_takeover') {
            backendRef?.notifyWaitingHuman?.(hi0SessionId, false);
          } else if (acquiredTransientControl && deps.autoYieldOnAgentTask) {
            deps.settleExternalAgentIdle();
          }
        }
      },
    };
  };

  const hi0PresentTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'hi0_present',
    description: HI0_PRESENT_SCHEMA.description,
    inputSchema: HI0_PRESENT_SCHEMA.inputSchema,
    idempotent: false,
    writes: true,
    execute: async (rawInput, context) => {
      const gate = checkSandboxControlGate();
      if (!gate.allowed) {
        return {
          type: 'libfx.tool-result',
          text: `[HUMAN_IN_CONTROL] ${gate.message}`,
          images: [],
          isError: true,
        };
      }

      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const items: Array<{ path: string; title: string }> = [];
      const seenItemPaths = new Set<string>();
      const pushUniqueItem = (rawPath: string, rawTitle: string) => {
        const trimmedPath = rawPath.trim();
        if (!trimmedPath) return;
        const canonicalKey = posix.normalize(
          trimmedPath.startsWith('/') ? trimmedPath : `/workspace/${trimmedPath}`,
        );
        if (seenItemPaths.has(canonicalKey)) return;
        seenItemPaths.add(canonicalKey);
        items.push({ path: trimmedPath, title: rawTitle.trim() });
      };
      if (typeof input.path === 'string' && input.path.trim()) {
        pushUniqueItem(input.path, typeof input.title === 'string' ? input.title : '');
      }
      if (Array.isArray(input.outputs)) {
        for (const entry of input.outputs) {
          if (!entry || typeof entry !== 'object') continue;
          const obj = entry as Record<string, unknown>;
          if (typeof obj.path === 'string' && obj.path.trim()) {
            pushUniqueItem(obj.path, typeof obj.title === 'string' ? obj.title : '');
          }
        }
      }

      if (items.length === 0) {
        return {
          type: 'libfx.tool-result',
          text: '[INVALID_INPUT] hi0_present requires `{ path, title }` or non-empty `outputs: [{ path, title }]`.',
          images: [],
          isError: true,
        };
      }

      const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
      const extraRoots = deps.getEffectiveSpaceRoots();
      const user = resolveBuiltinUser();
      const client = deps.recordMcpClient(BUILTIN_CLIENT_NAME);
      const tracker = deps.getSessionTracker();

      for (const item of items) {
        if (wsRoot) {
          try {
            const rel = item.path.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
            const abs = resolveSafeSpacePath(wsRoot, rel, extraRoots);
            let itemStat: Awaited<ReturnType<typeof stat>> | null = null;
            try {
              itemStat = await stat(abs);
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code;
              if (code === 'ENOENT' || code === 'ENOTDIR') {
                itemStat = null;
              } else {
                throw err;
              }
            }
            if (!itemStat || itemStat.isDirectory()) {
              return {
                type: 'libfx.tool-result',
                text: `[NOT_FOUND] Deliverable file does not exist or is a directory: ${item.path}`,
                images: [],
                isError: true,
              };
            }
            if (input.skipVerify !== true) {
              const gateRes = await verifyDeliverableFileBeforePresent(abs, {
                relOrDisplayPath: item.path,
                verifyHtmlOffscreen: deps.verifyHtmlDeliverableOffscreen
                  ? () => deps.verifyHtmlDeliverableOffscreen!(wsRoot, rel)
                  : undefined,
              });
              if (!gateRes.ok) {
                return {
                  type: 'libfx.tool-result',
                  text: `[DELIVERABLE_RENDER_ERROR] ${gateRes.reason} Fix the deliverable file before calling hi0_present so the user never sees a broken or blank Spotlight screen.`,
                  images: [],
                  isError: true,
                };
              }
            }
          } catch (err) {
            return {
              type: 'libfx.tool-result',
              text: `[ACTION_BLOCKED] ${(err as Error).message}`,
              images: [],
              isError: true,
            };
          }
        }
      }

      const hi0SessionId = resolveHi0SessionId(context);
      const declared = deps.declaredOutputs.declareOutputs(items, {
        owner: {
          userId: user.userId,
          displayName: user.displayName,
          color: user.color,
        },
        sessionId: hi0SessionId,
        wsRoot,
        extraRoots,
      });

      if (declared.length === 0) {
        return {
          type: 'libfx.tool-result',
          text: '[ACTION_BLOCKED] Deliverable paths were rejected by workspace path validation.',
          images: [],
          isError: true,
        };
      }

      let openedOnStage = false;
      const primaryDeclared = declared[0];
      if (primaryDeclared) {
        const primaryRel = primaryDeclared.path.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
        const primaryExt = extname(primaryRel).toLowerCase();
        const isPrimaryHtml = primaryExt === '.html' || primaryExt === '.htm';
        const isPrimaryImage =
          primaryExt === '.png' ||
          primaryExt === '.jpg' ||
          primaryExt === '.jpeg' ||
          primaryExt === '.webp' ||
          primaryExt === '.gif' ||
          primaryExt === '.svg';
        const shouldShowcaseOnCanvas =
          (isPrimaryHtml && input.openOnStage !== false) ||
          (isPrimaryImage && input.openOnStage === true);

        if (
          shouldShowcaseOnCanvas &&
          wsRoot &&
          deps.issueFilePreviewUrl &&
          deps.broadcastSpatialDeliverable
        ) {
          const previewUrl = deps.issueFilePreviewUrl(wsRoot, primaryRel);
          if (previewUrl) {
            const stableSlug = primaryRel
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_')
              .replace(/^_+|_+$/g, '')
              .slice(0, 44);
            deps.broadcastSpatialDeliverable({
              sessionId: hi0SessionId,
              outputId: `pres_${stableSlug || randomUUID().slice(0, 8)}`,
              kind: isPrimaryImage ? 'image' : 'html',
              title: primaryDeclared.title || primaryRel.split('/').pop() || 'Report',
              status: 'completed',
              previewUrl,
              savedOutputPath: primaryRel,
              final: true,
              timestamp: Date.now(),
            });
            openedOnStage = true;
          }
        }

        if (!openedOnStage && input.openOnStage === true) {
          try {
            const openTarget = resolveWorkspaceOpenTarget(primaryDeclared.path, false);
            const hostRes = deps.tryLaunchHostBrowser
              ? await deps.tryLaunchHostBrowser(openTarget.app, openTarget.args)
              : null;
            if (hostRes) {
              openedOnStage = Boolean(hostRes.ok);
            } else if (deps.vm?.launchApp) {
              const launchRes = await deps.vm.launchApp(openTarget.app, openTarget.args);
              openedOnStage = Boolean(launchRes.ok);
            }
          } catch {
            openedOnStage = false;
          }
        }
      }

      kernelActionSeq += 1;
      const now = Date.now();
      const summary = `Present deliverable: ${declared.map((d) => d.title).join(', ')}`;
      const actEntry: ActivityEntry = {
        actionId: `mact_${kernelActionSeq}`,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        sessionId: hi0SessionId,
        tier: 'T1',
        tool: 'workspace_files',
        summary,
        deliveredOutputs: declared.map((d) => ({ path: d.path, title: d.title })),
        status: 'ok',
        startedAt: now,
        finishedAt: now,
        elapsedMs: 0,
        outputTail: summary,
      };
      deps.activityLog.unshift(actEntry);
      if (deps.activityLog.length > MAX_ACTIVITY_ENTRIES) {
        deps.activityLog.length = MAX_ACTIVITY_ENTRIES;
      }
      const completedMeta = tracker?.recordCompletedActivity(actEntry, {
        sessionId: hi0SessionId,
        input,
      });
      deps.broadcastActivityEvent({
        type: 'activity.done',
        entry: { ...actEntry },
        recentOutputs: await deps.listOutputsWithOwners(wsRoot),
        ...(completedMeta?.liveHierarchy ? { liveHierarchy: completedMeta.liveHierarchy } : {}),
      });

      return JSON.stringify({
        ok: true,
        presented: declared.map((d) => ({ path: d.path, title: d.title })),
        openedOnStage,
      });
    },
  };

  // Host-private data directory for desktop state & user profile (isolated from guest-writable `/workspace`)
  const resolvePrivateHostDataDir = (): string | null => deps.baseDataDir?.trim() || null;

  const desktopStore = new DesktopCustomizationStore({
    resolveRootDir: () => resolvePrivateHostDataDir(),
  });
  const desktopCustomizationTools = createDesktopCustomizationTools(desktopStore);

  const sharedRegistry =
    deps.sharedCapabilities ??
    createCoreSharedCapabilities({
      getPrivateDataDir: () => resolvePrivateHostDataDir(),
      recallHistory: ({ query, days, limit }) =>
        backendRef?.searchHistory?.({
          ...(query ? { query } : {}),
          ...(days !== undefined ? { days } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }) ?? [],
      rememberPreference: ({ action, fact }) => {
        if (backendRef?.updateUserProfile) {
          return backendRef.updateUserProfile({ action, fact });
        }
        const privateDir = resolvePrivateHostDataDir();
        if (!privateDir) {
          return { ok: false, error: 'private_data_dir_unavailable' };
        }
        return action === 'forget'
          ? forgetUserProfileFact(privateDir, fact)
          : rememberUserProfileFact(privateDir, fact);
      },
    });

  const guardMutatingHostTool = (tool: FxAgentHostTool): FxAgentHostTool => {
    if (!tool.writes) return tool;
    return {
      ...tool,
      execute: async (input, context) => {
        const gate = checkSandboxControlGate();
        if (!gate.allowed) {
          return {
            type: 'libfx.tool-result',
            text: `[HUMAN_IN_CONTROL] ${gate.message}`,
            images: [],
            isError: true,
          };
        }
        return tool.execute(input, context);
      },
    };
  };

  const hybridTools: FxAgentHostTool[] = [
    ...sandboxKernelTools,
    makeWholeComputerTool('hi0_search', { idempotent: true, writes: false }),
    makeWholeComputerTool('hi0_execute', { idempotent: false, writes: true }),
    makeWholeComputerTool('hi0_screenshot', { idempotent: true, writes: false }),
    makeWholeComputerTool('human_takeover', { idempotent: false, writes: true }),
    hi0PresentTool,
    ...sharedRegistry.toFxHostTools().map(guardMutatingHostTool),
    ...desktopCustomizationTools.map(guardMutatingHostTool),
    ...(deps.extraTools ?? []),
  ];

  /**
   * When the human starts a Managed Agent prompt from an unlocked desktop (`!snap.locked`),
   * seamlessly enter `AGENT_CONTROL`. Never overrides an explicit human lock or `PAUSED` state!
   */
  function acquireAgentControlIfUnlocked(): boolean {
    const snap = deps.arbiter.getSnapshot();
    if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
      if (snap.controllerClientId) {
        deps.setLastHumanClientId(snap.controllerClientId);
      }
      deps.arbiter.handback(snap.controllerClientId ?? deps.getLastHumanClientId(), {
        clearClipboard: false,
        preserveEpochIfIdle: true,
      });
      deps.broadcastControlEvent(deps.makeStateEvent());
      const shadow = deps.getShadow?.();
      if (shadow) {
        void shadow.ensureConnected().catch(() => null);
      }
      return true;
    }
    return false;
  }

  function onTurnStarted(info: {
    sessionId: string;
    sessionTitle: string;
    turnTitle: string;
  }): void {
    const user = resolveBuiltinUser();
    const client = deps.recordMcpClient(BUILTIN_CLIENT_NAME);
    const tracker = deps.getSessionTracker();
    tracker?.applyDeclaration(
      {
        action: 'new_turn',
        sessionId: info.sessionId,
        sessionTitle: info.sessionTitle,
        turnTitle: info.turnTitle,
      },
      {
        sessionId: info.sessionId,
        client,
        userId: user.userId,
        userDisplayName: user.displayName,
        userColor: user.color,
        title: info.turnTitle,
      },
    );
  }

  let schedulerRef: ManagedTaskScheduler | null = null;

  function onTurnFinished(info: { sessionId: string; hasRemainingActiveTurns: boolean }): void {
    const tracker = deps.getSessionTracker();
    tracker?.markTurnBoundary();
    if (!info.hasRemainingActiveTurns && deps.autoYieldOnAgentTask) {
      deps.settleExternalAgentIdle();
    }
    schedulerRef?.onTurnFinished(info);
  }

  const MAX_RECENT_SCAN_ENTRIES = 600;

  async function collectRecentWorkspaceFiles(
    wsRoot: string | undefined,
    sinceMs: number,
  ): Promise<Array<{ path: string; preview: string }>> {
    if (!wsRoot) return [];
    const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.cache']);
    const candidates: Array<{ virtualPath: string; hostPath: string; mtimeMs: number }> = [];
    let scannedEntries = 0;

    const scanDir = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > 3 || candidates.length >= 24 || scannedEntries >= MAX_RECENT_SCAN_ENTRIES) {
        return;
      }
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of entries) {
        if (candidates.length >= 24 || scannedEntries >= MAX_RECENT_SCAN_ENTRIES) break;
        if (d.name.startsWith('.')) continue;
        if (d.isDirectory() && SKIP_DIRS.has(d.name)) continue;
        scannedEntries += 1;
        const full = join(dirPath, d.name);
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        if (d.isDirectory()) {
          await scanDir(full, rel, depth + 1);
          continue;
        }
        if (!d.isFile()) continue;
        try {
          const st = await stat(full);
          if (st.size > 0 && st.size <= 16_384 && st.mtimeMs >= sinceMs) {
            candidates.push({
              virtualPath: `/workspace/${rel}`,
              hostPath: full,
              mtimeMs: st.mtimeMs,
            });
          }
        } catch {
          // Ignore transient unlink races while worker script runs
        }
      }
    };

    await scanDir(wsRoot, '', 0);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const results: Array<{ path: string; preview: string }> = [];
    for (const c of candidates.slice(0, 4)) {
      try {
        const buf = await readFile(c.hostPath);
        const slice = buf.subarray(0, Math.min(buf.length, 600));
        if (slice.includes(0x00)) continue;
        const preview = redactSecretText(slice.toString('utf8')).trim();
        if (preview) {
          results.push({ path: c.virtualPath, preview });
        }
      } catch {
        // Ignore unreadable transient files
      }
    }
    return results;
  }

  function getLiveToolActivity(
    sessionId: string,
    _activeToolName?: string,
    options?: { includeRecentFiles?: boolean },
  ):
    | ManagedLiveToolActivitySnapshot
    | null
    | Promise<ManagedLiveToolActivitySnapshot | null> {
    const runningEntry =
      deps.activityLog.find((e) => e.status === 'running' && e.sessionId === sessionId) ??
      deps.activityLog.find((e) => e.status === 'running' && e.client === BUILTIN_CLIENT_NAME) ??
      null;

    const shellRun = runningEntry ? deps.shellRuns.getRun(runningEntry.actionId) : null;
    const rawTail =
      shellRun && shellRun.output.length > (runningEntry?.outputTail?.length ?? 0)
        ? shellRun.output
        : (runningEntry?.outputTail ?? '');
    const safeTail = rawTail ? redactSecretText(rawTail) : '';
    const stdoutBytes = safeTail ? Buffer.byteLength(safeTail, 'utf8') : 0;

    if (!options?.includeRecentFiles) {
      if (!runningEntry) {
        return null;
      }
      return {
        ...(runningEntry.phaseTitle ? { phaseTitle: runningEntry.phaseTitle } : {}),
        stdoutBytes,
        ...(safeTail ? { outputTail: safeTail } : {}),
      };
    }

    const wsRoot = deps.getCurrentSpaceState().spaceDir || deps.workspaceDir;
    const sinceMs = (runningEntry?.startedAt ?? Date.now()) - 1_500;
    return collectRecentWorkspaceFiles(wsRoot, sinceMs).then((recentFiles) => {
      if (!runningEntry && recentFiles.length === 0) {
        return null;
      }

      return {
        ...(runningEntry?.phaseTitle ? { phaseTitle: runningEntry.phaseTitle } : {}),
        stdoutBytes,
        ...(safeTail ? { outputTail: safeTail } : {}),
        ...(recentFiles.length > 0 ? { recentFiles } : {}),
      };
    });
  }

  async function captureStageFrame(sessionId: string): Promise<ManagedStageFrame | null> {
    // Privacy Fence (`runtime-v1.md` §1.2 & §2.2 Rule 2): Suppress both fresh screenshots and cached
    // stage frames whenever an explicit human takeover or pause is locked (`AWAITING_HUMAN`, `PAUSED`,
    // or locked `HUMAN_TAKEOVER`), without blinding first-party Live Voice / Sidecar during unlocked hover.
    if (isExplicitPrivacyTakeoverActive(deps.arbiter)) {
      return null;
    }

    if (deps.defaultBackendHooks?.captureStageFrame) {
      return (await deps.defaultBackendHooks.captureStageFrame(sessionId)) ?? null;
    }

    const shadow = deps.getShadow?.();
    if (shadow && deps.vm) {
      const vmSt = await deps.vm.status().catch(() => null);
      if (vmSt?.vmRunning && vmSt?.waylandReady) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          const shot = await Promise.race([
            shadow.screenshotEncoded(undefined, {
              format: 'jpeg',
              quality: 72,
              scale: 0.75,
            }),
            new Promise<null>((resolveTimeout) => {
              timer = setTimeout(() => resolveTimeout(null), 600);
              timer.unref?.();
            }),
          ]);
          if (shot && shot.data.length > 0) {
            const frame: ManagedStageFrame = {
              mimeType: shot.mimeType,
              data: shot.data.toString('base64'),
            };
            latestCachedStageFrame = { frame, capturedAt: Date.now() };
            return frame;
          }
        } catch {
          // Fall back to cached frame below
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    }

    if (latestCachedStageFrame && Date.now() - latestCachedStageFrame.capturedAt <= 60_000) {
      return latestCachedStageFrame.frame;
    }
    return null;
  }

  const factoryCtx: ManagedAgentBackendFactoryContext = {
    tools: hybridTools,
    baseDataDir: deps.baseDataDir,
    getSpaceDir: () => deps.getCurrentSpaceState().spaceDir || deps.workspaceDir,
    getUiLanguage: deps.getUiLanguage,
    getLinkedProjectPaths: () =>
      deps.getEffectiveSpaceRoots().map((folder) => `/projects/${folder.mountName}`),
    getLiveToolActivity,
    captureStageFrame,
    onTurnStarted,
    onTurnFinished,
  };

  const backend: ManagedAgentBackend =
    typeof deps.backend === 'function'
      ? deps.backend(factoryCtx)
      : deps.backend
        ? deps.backend
        : createDurableManagedAgentBackend(factoryCtx, {
            hooks: deps.defaultBackendHooks,
            ...(deps.secretStore ? { secretStore: deps.secretStore } : {}),
          });
  backendRef = backend;

  const schedulerBackend: ManagedTaskSchedulerBackend | null =
    backend.listQueuedTasks &&
    backend.getQueuedTask &&
    backend.enqueueTask &&
    backend.updateQueuedTask &&
    backend.deleteQueuedTask &&
    backend.claimNextReadyTask &&
    backend.hasPendingTaskForSchedule &&
    backend.listSchedules &&
    backend.getSchedule &&
    backend.listDueSchedules &&
    backend.createSchedule &&
    backend.updateSchedule &&
    backend.markScheduleDispatched &&
    backend.deleteSchedule &&
    backend.hasActiveTurn &&
    backend.getRunningSessionId &&
    backend.startQueuedTaskTurn
      ? (backend as ManagedTaskSchedulerBackend)
      : null;

  if (schedulerBackend) {
    schedulerRef = new ManagedTaskScheduler({
      backend: schedulerBackend,
      isHumanLocked: () => isExplicitPrivacyTakeoverActive(deps.arbiter),
      acquireAgentControlIfUnlocked,
      tickIntervalMs: deps.schedulerTickIntervalMs,
    });
  }

  function requireSchedulerBackend(): ManagedTaskSchedulerBackend {
    if (!schedulerBackend) {
      const err = new Error('Task queue and scheduler are not supported by the active backend.') as Error & {
        statusCode?: number;
      };
      err.statusCode = 501;
      throw err;
    }
    return schedulerBackend;
  }

  return {
    tools: hybridTools,
    isConfigured(): boolean {
      return backend.isConfigured();
    },
    getStatus(): ManagedAgentStatusResponse {
      return {
        ok: true,
        configured: backend.isConfigured(),
        config: backend.getPublicConfig(),
        activeSession: backend.getActiveSession(),
        recentSessions: backend.listSessions(20),
      };
    },
    getProviders() {
      const config = backend.getPublicConfig();
      return {
        ok: true,
        presets: backend.getPresets(),
        config,
        customProfiles: config.customProfiles ?? [],
        configured: backend.isConfigured(),
      };
    },
    async getCatalog(options) {
      return await backend.getCatalog(options);
    },
    async updateProviderConfig(patch) {
      const config = await backend.updateProviderConfig(patch);
      if (backend.isConfigured()) {
        schedulerRef?.nudge();
      }
      return {
        ok: true,
        configured: backend.isConfigured(),
        config,
        customProfiles: config.customProfiles ?? [],
      };
    },
    async upsertCustomProfile(input) {
      const { profile, config } = await backend.upsertCustomProfile(input);
      if (backend.isConfigured()) {
        schedulerRef?.nudge();
      }
      const customProfiles = config.customProfiles ?? [];
      return {
        ok: true,
        profile,
        profiles: customProfiles,
        customProfiles,
        configured: backend.isConfigured(),
        config,
      };
    },
    async deleteProvider(providerId) {
      const { deleted, config } = await backend.deleteProvider(providerId);
      return {
        ok: true,
        deleted,
        providerId,
        configured: backend.isConfigured(),
        config,
        customProfiles: config.customProfiles ?? [],
      };
    },
    async fetchProviderModels(input) {
      return await backend.fetchProviderModels(input);
    },
    async testProviderConnection(input) {
      return await backend.testProviderConnection(input);
    },
    async startOAuth(providerId, mode) {
      return await backend.startOAuth(providerId, mode);
    },
    async completeOAuth(input) {
      const completed = await backend.completeOAuth(input);
      if (backend.isConfigured()) {
        schedulerRef?.nudge();
      }
      return completed;
    },
    async logoutOAuth(providerId) {
      const config = await backend.logoutOAuth(providerId);
      return {
        ok: true,
        provider: providerId,
        providerId,
        config,
      };
    },
    listSessions(limit) {
      const active = backend.getActiveSession();
      return {
        ok: true,
        sessions: backend.listSessions(limit),
        activeSessionId: active?.id ?? null,
      };
    },
    createSession(input) {
      return backend.createSession(input);
    },
    getSession(sessionId) {
      return backend.getSession(sessionId);
    },
    renameSession(sessionId, title) {
      return backend.renameSession(sessionId, title);
    },
    updateSessionBudget(sessionId, budget) {
      return backend.updateSessionBudget ? backend.updateSessionBudget(sessionId, budget) : null;
    },
    async deleteSession(sessionId) {
      return await backend.deleteSession(sessionId);
    },
    readStepScreenshot(sessionId, filename) {
      return backend.readStepScreenshot?.(sessionId, filename) ?? null;
    },
    async askSession(sessionId, question, options) {
      return await backend.askSession(sessionId, question, options);
    },
    async submitInput(sessionId, text, options) {
      const res = await backend.submitInput(sessionId, text, options);
      if (res.mode === 'queued') {
        schedulerRef?.nudge();
      }
      return res;
    },
    async steerSession(sessionId, text) {
      return await backend.steerSession(sessionId, text);
    },
    async cancelSession(sessionId) {
      return await backend.cancelSession(sessionId);
    },
    async answerQuestion(sessionId, input) {
      return await backend.answerQuestion(sessionId, input);
    },
    listEventsAfter(afterSeq, sessionId) {
      return backend.listEventsAfter(afterSeq, sessionId);
    },
    subscribeEvents(listener) {
      return backend.subscribeEvents(listener);
    },
    getDesktopCustomization() {
      return desktopStore.getState();
    },
    updateDesktopCustomization(patch) {
      return desktopStore.applyPatch(patch);
    },
    subscribeDesktopCustomization(listener) {
      return desktopStore.subscribe(listener);
    },
    resolveLiveVoiceCredentials(sessionId) {
      if (backend.resolveLiveVoiceCredentials) {
        return backend.resolveLiveVoiceCredentials(sessionId);
      }
      const envKey =
        process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || '';
      return envKey ? { apiKey: envKey } : null;
    },
    async getLiveExecutionSnapshot(sessionId, snapOpts) {
      if (backend.getLiveExecutionSnapshot) {
        return await backend.getLiveExecutionSnapshot(sessionId, snapOpts);
      }
      const sess = backend.getSession(sessionId);
      const stageFrame =
        snapOpts?.includeStageFrame !== false ? await captureStageFrame(sessionId) : null;
      return {
        sessionId,
        ...(sess?.title ? { sessionTitle: sess.title } : {}),
        isRunning: sess?.status === 'running',
        recentMessages:
          snapOpts?.includeRecentMessages !== false ? (sess?.messages?.slice(-6) ?? []) : [],
        activeTurn: null,
        stageFrame,
      };
    },
    async synthesizeIntelligentUi(sessionId, options) {
      if (backend.synthesizeIntelligentUi) {
        return await backend.synthesizeIntelligentUi(sessionId, options);
      }
      const { buildGroundedFallbackHi0UiDocument } = await import('@hi0/managed-agent');
      const doc = buildGroundedFallbackHi0UiDocument(options);
      const serialized = JSON.stringify(doc, null, 2);
      await options.onDelta?.(serialized, serialized);
      return {
        ok: true,
        outputId: options.outputId ?? `iui_${randomBytes(4).toString('hex')}`,
        sessionId,
        mode: 'dashboard',
        rawText: serialized,
        durationMs: 1,
        model: 'hi0-grounded-fallback',
      };
    },
    appendLiveMessage(sessionId, input) {
      backend.appendLiveMessage?.(sessionId, input);
    },
    getUserContextBlock(fallbackLocale) {
      return backend.getUserContextBlock?.(fallbackLocale ?? deps.getUiLanguage?.() ?? null) ?? '';
    },
    searchHistory(searchOpts) {
      return backend.searchHistory?.(searchOpts) ?? [];
    },
    updateUserProfile(input) {
      if (backend.updateUserProfile) {
        return backend.updateUserProfile(input);
      }
      const privateDir = resolvePrivateHostDataDir();
      if (!privateDir) {
        return {
          ok: false,
          ...(input.action === 'forget' ? { removed: [] } : { added: false }),
          entries: [],
          path: '',
        };
      }
      return input.action === 'forget'
        ? forgetUserProfileFact(privateDir, input.fact)
        : rememberUserProfileFact(privateDir, input.fact);
    },
    getQueueSnapshot(): ManagedQueueSnapshot {
      return {
        ok: true,
        tasks: schedulerBackend ? schedulerBackend.listQueuedTasks() : [],
        schedules: schedulerBackend ? schedulerBackend.listSchedules() : [],
        runningSessionId: schedulerBackend ? schedulerBackend.getRunningSessionId() : null,
        blockedByHumanLock: isExplicitPrivacyTakeoverActive(deps.arbiter),
      };
    },
    enqueueTask(input) {
      const task = requireSchedulerBackend().enqueueTask(input);
      schedulerRef?.nudge();
      return task;
    },
    async updateQueuedTask(taskId, patch) {
      const sb = requireSchedulerBackend();
      const existing = sb.getQueuedTask(taskId);
      if (!existing) return null;
      if (
        patch.status !== undefined &&
        patch.status !== existing.status &&
        (existing.status === 'completed' ||
          existing.status === 'failed' ||
          existing.status === 'cancelled')
      ) {
        const err = new Error(
          `Cannot transition terminal task "${taskId}" (${existing.status}) to "${patch.status}".`,
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 409;
        err.code = 'INVALID_STATE_TRANSITION';
        throw err;
      }
      const updated = sb.updateQueuedTask(taskId, patch);
      if (patch.status === 'cancelled' && existing.status === 'running' && existing.sessionId) {
        await backend.cancelSession(existing.sessionId);
      }
      if (
        updated &&
        (updated.status === 'queued' || patch.priority !== undefined || patch.scheduledFor !== undefined)
      ) {
        schedulerRef?.nudge();
      }
      return updated;
    },
    deleteQueuedTask(taskId) {
      return requireSchedulerBackend().deleteQueuedTask(taskId);
    },
    listSchedules(limit) {
      return {
        ok: true,
        schedules: schedulerBackend ? schedulerBackend.listSchedules({ limit }) : [],
      };
    },
    createSchedule(input) {
      const schedule = requireSchedulerBackend().createSchedule(input);
      schedulerRef?.nudge();
      return schedule;
    },
    updateSchedule(scheduleId, patch) {
      const updated = requireSchedulerBackend().updateSchedule(scheduleId, patch);
      if (updated && updated.status === 'active') {
        schedulerRef?.nudge();
      }
      return updated;
    },
    deleteSchedule(scheduleId) {
      return requireSchedulerBackend().deleteSchedule(scheduleId);
    },
    nudgeScheduler() {
      schedulerRef?.nudge();
    },
    async runSchedulerTick(now) {
      if (schedulerRef) {
        await schedulerRef.tick(now);
      }
    },
    async close() {
      schedulerRef?.close();
      await backend.close();
    },
  };
}
