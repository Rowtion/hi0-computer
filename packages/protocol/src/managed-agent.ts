export const MANAGED_PROVIDER_IDS = [
  'anthropic',
  'openai',
  'gemini',
  'gateway',
  'openrouter',
  'deepseek',
  'zai',
  'moonshot',
  'qwen',
  'custom',
  'ollama',
  'lmstudio',
  'codex',
  'grok',
] as const;

export type ManagedBuiltinProviderId = (typeof MANAGED_PROVIDER_IDS)[number];
export type ManagedCustomProfileId = `custom:${string}`;

export const MANAGED_CUSTOM_PROFILE_ID_REGEX = /^custom:[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;

export type ManagedProviderId = ManagedBuiltinProviderId | ManagedCustomProfileId;

export const MANAGED_RELAY_PROTOCOLS = [
  'openai-chat-completions',
  'anthropic-messages',
] as const;
export type ManagedRelayProtocol = (typeof MANAGED_RELAY_PROTOCOLS)[number];

export const MANAGED_MODEL_SOURCES = ['live', 'catalog', 'preset'] as const;
export type ManagedModelSource = (typeof MANAGED_MODEL_SOURCES)[number];

export interface ManagedModelInfo {
  id: string;
  name?: string;
  provider?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  vision?: boolean;
  toolUse?: boolean;
  source?: ManagedModelSource;
}

export const MANAGED_AUTH_KINDS = ['api_key', 'oauth', 'optional_key'] as const;
export type ManagedAuthKind = (typeof MANAGED_AUTH_KINDS)[number];

export const MANAGED_EFFORT_MODES = ['auto_fast', 'low', 'medium', 'high'] as const;
export type ManagedEffortMode = (typeof MANAGED_EFFORT_MODES)[number];

export const MANAGED_SESSION_STATUSES = [
  'idle',
  'running',
  'waiting_human',
  'waiting_question',
  'cancelled',
  'error',
] as const;
export type ManagedSessionStatus = (typeof MANAGED_SESSION_STATUSES)[number];

export const MANAGED_INPUT_MODES = ['auto', 'prompt', 'steer', 'followup', 'ask'] as const;
export type ManagedInputMode = (typeof MANAGED_INPUT_MODES)[number];

export const MANAGED_TASK_PRIORITIES = ['URGENT', 'HIGH', 'MEDIUM', 'LOW'] as const;
export type ManagedTaskPriority = (typeof MANAGED_TASK_PRIORITIES)[number];

export type ManagedQueuedTaskStatus =
  | 'queued'
  | 'paused'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ManagedQueuedTask {
  id: string;
  sessionId: string | null;
  scheduleId: string | null;
  title: string;
  prompt: string;
  priority: ManagedTaskPriority;
  status: ManagedQueuedTaskStatus;
  queuedAt: number;
  scheduledFor: number | null;
  startedAt: number | null;
  completedAt: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export type ManagedTaskScheduleType = 'once' | 'cron';
export type ManagedScheduleMisfirePolicy = 'coalesce' | 'skip';
export type ManagedTaskScheduleStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export interface ManagedTaskSchedule {
  id: string;
  sessionId: string | null;
  title: string;
  prompt: string;
  priority: ManagedTaskPriority;
  scheduleType: ManagedTaskScheduleType;
  scheduledFor: number | null;
  cronExpression: string | null;
  timezone: string;
  misfirePolicy: ManagedScheduleMisfirePolicy;
  status: ManagedTaskScheduleStatus;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastQueuedTaskId: string | null;
  lastSessionId: string | null;
  runCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedQueueSnapshot {
  ok: true;
  tasks: ManagedQueuedTask[];
  schedules: ManagedTaskSchedule[];
  runningSessionId: string | null;
  blockedByHumanLock: boolean;
}

export const MANAGED_TURN_HEARTBEAT_PHASES = [
  'thinking',
  'generating_tool',
  'executing_tool',
] as const;
export type ManagedTurnHeartbeatPhase = (typeof MANAGED_TURN_HEARTBEAT_PHASES)[number];

export type ManagedProviderCategory = 'oauth' | 'cloud' | 'local' | 'custom';

export interface ManagedProviderPreset {
  id: ManagedProviderId;
  label: string;
  authKind: ManagedAuthKind;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  modelInfos?: ManagedModelInfo[];
  protocol?: ManagedRelayProtocol;
  category?: ManagedProviderCategory;
  supportsOAuth?: boolean;
  isLocal?: boolean;
  editableBaseUrl?: boolean;
  envVars?: string[];
}

export interface ManagedCustomRelayProfile {
  id: ManagedCustomProfileId;
  profileId: ManagedCustomProfileId;
  label: string;
  protocol: ManagedRelayProtocol;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  lastLatencyMs?: number;
  lastTestedAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface ManagedConfiguredProviderSummary {
  label?: string;
  protocol?: ManagedRelayProtocol;
  model?: string;
  baseUrl?: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  lastLatencyMs?: number;
  lastTestedAt?: number;
}

export interface ManagedProviderPublicConfig {
  activeProvider: ManagedProviderId;
  model: string;
  baseUrl: string;
  protocol?: ManagedRelayProtocol;
  label?: string;
  effortMode: ManagedEffortMode;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  lastLatencyMs?: number;
  lastTestedAt?: number;
  configuredProviders: Partial<Record<ManagedProviderId, ManagedConfiguredProviderSummary>>;
  customProfiles?: ManagedCustomRelayProfile[];
}

export interface ManagedQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface ManagedQuestionItem {
  id: string;
  question: string;
  header?: string;
  options?: ManagedQuestionOption[];
  allowMultiple?: boolean;
  allowFreeForm?: boolean;
}

export interface ManagedQuestionRequest {
  requestId: string;
  sessionId: string;
  allowPartialAnswers?: boolean;
  questions: ManagedQuestionItem[];
  createdAt: number;
}

export interface ManagedToolScreenshot {
  id: string;
  filename: string;
  mimeType: string;
  bytes: number;
  capturedAt: number;
}
export interface ManagedToolTrace {
  callId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  endedAt?: number;
  inputPreview?: string;
  outputPreview?: string;
  isError?: boolean;
  screenshots?: ManagedToolScreenshot[];
}

export type LiveVoiceModel = 'gemini-live-1' | 'gemini-live-duplex-1';
export const DEFAULT_LIVE_VOICE_MODEL: LiveVoiceModel = 'gemini-live-duplex-1';

export interface ManagedTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** True when the turn or live session terminated abnormally before terminal usage arrived. */
  partial?: boolean;
}

export interface ManagedSessionBudget {
  maxSteps?: number | null;
  maxSpendUsd?: number | null;
}

export interface ManagedMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  thought?: string;
  mode?: 'prompt' | 'steer' | 'followup' | 'ask';
  sidecar?: boolean;
  queryId?: string;
  /** Points to an isolated `sessionKind: 'task'` virtual desktop delegated from / reported back into the persistent `main` conversation. */
  linkedSessionId?: string;
  /** Origin modality of the turn (`'voice'` face-to-face orb vs `'text'` IM drawer). */
  channel?: 'voice' | 'text';
  /** Number of image attachments sent with this turn (allows image-only turns to render & persist). */
  imageCount?: number;
  toolTraces?: ManagedToolTrace[];
  usage?: ManagedTurnUsage;
  estimatedCostUsd?: number | null;
  createdAt: number;
  stopReason?: string;
  parentMessageId?: string | null;
  siblingIndex?: number;
  siblingCount?: number;
  siblingIds?: string[];
}


export type ManagedSessionKind = 'main' | 'task';

export const MAX_CONCURRENT_TASK_DESKTOPS = 3;

export interface ManagedDesktopDigestItem {
  desktopKind: 'hi0_task' | 'external_agent';
  sessionId: string;
  desktopSlot: number | null;
  title: string;
  status: ManagedSessionStatus | 'queued' | 'delivered';
  phase?: string;
  summary?: string;
  artifactId?: string | null;
  artifactTitle?: string | null;
  publicUrl?: string | null;
  client?: string | null;
  displayName?: string | null;
  color?: string | null;
  updatedAt: number;
}

export interface ManagedSessionSummary {
  id: string;
  agentId: string;
  title: string;
  status: ManagedSessionStatus;
  provider: ManagedProviderId;
  model: string;
  sessionKind?: ManagedSessionKind;
  desktopSlot?: number | null;
  parentSessionId?: string | null;
  desktopClosedAt?: number | null;
  lastMessagePreview?: string;
  pendingQuestion?: ManagedQuestionRequest | null;
  usage?: ManagedTurnUsage;
  estimatedCostUsd?: number | null;
  stepCount?: number;
  budget?: ManagedSessionBudget;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedSessionDetail extends ManagedSessionSummary {
  messages: ManagedMessage[];
}

export interface ManagedSessionEventBase {
  seq: number;
  sessionId: string;
  timestamp: number;
}

export type ManagedQuestionAnswers = Record<string, string | string[]>;

export type ManagedSessionEvent =
  | (ManagedSessionEventBase & {
      type: 'session.updated';
      session: ManagedSessionSummary;
      /** Present when a live/mirrored message was appended directly to this session (enables instant SSE sync). */
      appendedMessage?: ManagedMessage;
      /** Present when the active message branch changed (fork, regenerate, or sibling switch) for instant SSE sync. */
      messages?: ManagedMessage[];
    })
  | (ManagedSessionEventBase & {
      type: 'turn.started';
      turnId?: string;
      provider?: ManagedProviderId;
      model?: string;
      mode?: 'prompt' | 'steer' | 'followup';
      userMessage?: ManagedMessage;
    })
  | (ManagedSessionEventBase & {
      type: 'text.delta';
      delta: string;
      messageId?: string;
      turnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'thought.delta';
      delta: string;
      messageId?: string;
      turnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.started';
      tool: ManagedToolTrace;
      turnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.completed';
      tool: ManagedToolTrace;
      turnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'question.asked';
      question: ManagedQuestionRequest;
      turnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'question.answered';
      requestId: string;
      action: 'answered' | 'declined';
      answers?: ManagedQuestionAnswers;
    })
  | (ManagedSessionEventBase & {
      type: 'steer.accepted';
      text: string;
      messageId?: string;
      queuedAs?: 'steer' | 'followup';
    })
  | (ManagedSessionEventBase & {
      type: 'turn.completed';
      turnId?: string;
      stopReason?: string;
      message?: ManagedMessage;
      status?: ManagedSessionStatus;
      usage?: ManagedTurnUsage;
      estimatedCostUsd?: number | null;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.failed';
      turnId?: string;
      error: string;
      code?: string;
      cancelled?: boolean;
      usage?: ManagedTurnUsage;
      estimatedCostUsd?: number | null;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.heartbeat';
      turnId: string;
      phase: ManagedTurnHeartbeatPhase;
      elapsedMs: number;
      activeToolName?: string;
      detail?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.started';
      queryId: string;
      question: string;
      activeTurnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.delta';
      queryId: string;
      delta: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.completed';
      queryId: string;
      question: string;
      answer: string;
      durationMs: number;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.failed';
      queryId: string;
      error: string;
    })
  | (ManagedSessionEventBase & {
      type: 'queue.updated';
      task?: ManagedQueuedTask;
      deletedTaskId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'schedule.updated';
      schedule?: ManagedTaskSchedule;
      deletedScheduleId?: string;
    });

export type ManagedSessionEventType = ManagedSessionEvent['type'];

export type ManagedSessionEventInput = ManagedSessionEvent extends infer E
  ? E extends ManagedSessionEvent
    ? Omit<E, 'seq' | 'timestamp'> & { timestamp?: number }
    : never
  : never;


export interface ManagedAgentStatusResponse {
  ok: true;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  activeSession: ManagedSessionSummary | null;
  recentSessions: ManagedSessionSummary[];
}

export interface ManagedImageInput {
  mediaType: string;
  data: string;
}

export interface ManagedPromptRequest {
  text: string;
  mode?: ManagedInputMode;
  images?: ManagedImageInput[];
  autoRouteAsk?: boolean;
}

export interface ManagedAskRequest {
  text?: string;
  question?: string;
  images?: ManagedImageInput[];
  stream?: boolean;
  includeStageFrame?: boolean;
}

export interface ManagedAskResponse {
  ok: true;
  accepted: true;
  mode: 'ask';
  queryId: string;
  question: string;
  answer: string;
  durationMs: number;
  activeTurnId?: string;
  session: ManagedSessionSummary;
}

export interface ManagedSessionRenameRequest {
  title: string;
}

export interface ManagedSteerRequest {
  text: string;
}

export interface ManagedQuestionAnswerRequest {
  requestId: string;
  action?: 'answered' | 'declined';
  answers?: ManagedQuestionAnswers;
}

export interface ManagedProviderConfigUpdate {
  activeProvider?: ManagedProviderId;
  provider?: ManagedProviderId;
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

export interface ManagedCustomProfileUpsert {
  id?: string;
  profileId?: string;
  label: string;
  protocol?: ManagedRelayProtocol;
  baseUrl: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  effortMode?: ManagedEffortMode;
  setActive?: boolean;
}

export type ManagedProviderTestStage = 'inference' | 'models' | 'oauth';

export interface ManagedProviderModelsResponse {
  ok: boolean;
  provider: ManagedProviderId;
  providerId: ManagedProviderId;
  models: string[];
  modelInfos: ManagedModelInfo[];
  latencyMs: number;
  source: ManagedModelSource;
  config?: ManagedProviderPublicConfig;
  error?: string;
}

export interface ManagedCatalogResponse {
  ok: true;
  updatedAt: number;
  source: 'builtin' | 'synced';
  presets: readonly ManagedProviderPreset[];
  modelsByProvider: Partial<Record<ManagedProviderId, ManagedModelInfo[]>>;
  catalogModels: ManagedModelInfo[];
}

const VOICE_BOOTSTRAP_PHASES = [
  'inactive',
  'abyss',
  'revealing',
  'docked_missions',
] as const;

export type VoiceBootstrapPhase = (typeof VOICE_BOOTSTRAP_PHASES)[number];
