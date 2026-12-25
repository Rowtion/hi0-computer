import { z } from 'zod';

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

export const ManagedBuiltinProviderIdSchema = z.enum(MANAGED_PROVIDER_IDS);
export const ManagedCustomProfileIdSchema = z
  .string()
  .regex(MANAGED_CUSTOM_PROFILE_ID_REGEX) as unknown as z.ZodType<ManagedCustomProfileId>;

export const ManagedProviderIdSchema = z.union([
  ManagedBuiltinProviderIdSchema,
  ManagedCustomProfileIdSchema,
]);
export type ManagedProviderId = ManagedBuiltinProviderId | ManagedCustomProfileId;

export const MANAGED_RELAY_PROTOCOLS = [
  'openai-chat-completions',
  'anthropic-messages',
] as const;
export const ManagedRelayProtocolSchema = z.enum(MANAGED_RELAY_PROTOCOLS);
export type ManagedRelayProtocol = z.infer<typeof ManagedRelayProtocolSchema>;

export const MANAGED_MODEL_SOURCES = ['live', 'catalog', 'preset'] as const;
export const ManagedModelSourceSchema = z.enum(MANAGED_MODEL_SOURCES);
export type ManagedModelSource = z.infer<typeof ManagedModelSourceSchema>;

export const ManagedModelInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  provider: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  reasoning: z.boolean().optional(),
  vision: z.boolean().optional(),
  toolUse: z.boolean().optional(),
  source: ManagedModelSourceSchema.optional(),
});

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
export const ManagedAuthKindSchema = z.enum(MANAGED_AUTH_KINDS);
export type ManagedAuthKind = z.infer<typeof ManagedAuthKindSchema>;

export const MANAGED_EFFORT_MODES = ['auto_fast', 'low', 'medium', 'high'] as const;
export const ManagedEffortModeSchema = z.enum(MANAGED_EFFORT_MODES);
export type ManagedEffortMode = z.infer<typeof ManagedEffortModeSchema>;

export const MANAGED_SESSION_STATUSES = [
  'idle',
  'running',
  'waiting_human',
  'waiting_question',
  'cancelled',
  'error',
] as const;
export const ManagedSessionStatusSchema = z.enum(MANAGED_SESSION_STATUSES);
export type ManagedSessionStatus = z.infer<typeof ManagedSessionStatusSchema>;

export const MANAGED_INPUT_MODES = ['auto', 'prompt', 'steer', 'followup', 'ask'] as const;
export const ManagedInputModeSchema = z.enum(MANAGED_INPUT_MODES);
export type ManagedInputMode = z.infer<typeof ManagedInputModeSchema>;

export const MANAGED_TASK_PRIORITIES = ['URGENT', 'HIGH', 'MEDIUM', 'LOW'] as const;
const ManagedTaskPrioritySchema = z.enum(MANAGED_TASK_PRIORITIES);
export type ManagedTaskPriority = z.infer<typeof ManagedTaskPrioritySchema>;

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

const ManagedQueuedTaskSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().nullable(),
  scheduleId: z.string().nullable(),
  title: z.string(),
  prompt: z.string(),
  priority: ManagedTaskPrioritySchema,
  status: z.enum(['queued', 'paused', 'running', 'completed', 'failed', 'cancelled']),
  queuedAt: z.number(),
  scheduledFor: z.number().nullable(),
  startedAt: z.number().nullable(),
  completedAt: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const ManagedTaskScheduleSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().nullable(),
  title: z.string(),
  prompt: z.string(),
  priority: ManagedTaskPrioritySchema,
  scheduleType: z.enum(['once', 'cron']),
  scheduledFor: z.number().nullable(),
  cronExpression: z.string().nullable(),
  timezone: z.string(),
  misfirePolicy: z.enum(['coalesce', 'skip']),
  status: z.enum(['active', 'paused', 'completed', 'cancelled']),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  lastQueuedTaskId: z.string().nullable(),
  lastSessionId: z.string().nullable(),
  runCount: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const MANAGED_TURN_HEARTBEAT_PHASES = [
  'thinking',
  'generating_tool',
  'executing_tool',
] as const;
export const ManagedTurnHeartbeatPhaseSchema = z.enum(MANAGED_TURN_HEARTBEAT_PHASES);
export type ManagedTurnHeartbeatPhase = z.infer<typeof ManagedTurnHeartbeatPhaseSchema>;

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

export const ManagedQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
});

export interface ManagedQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export const ManagedQuestionItemSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  header: z.string().optional(),
  options: z.array(ManagedQuestionOptionSchema).optional(),
  allowMultiple: z.boolean().optional(),
  allowFreeForm: z.boolean().optional(),
});

export interface ManagedQuestionItem {
  id: string;
  question: string;
  header?: string;
  options?: ManagedQuestionOption[];
  allowMultiple?: boolean;
  allowFreeForm?: boolean;
}

export const ManagedQuestionRequestSchema = z.object({
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  allowPartialAnswers: z.boolean().optional(),
  questions: z.array(ManagedQuestionItemSchema).min(1),
  createdAt: z.number(),
});

export interface ManagedQuestionRequest {
  requestId: string;
  sessionId: string;
  allowPartialAnswers?: boolean;
  questions: ManagedQuestionItem[];
  createdAt: number;
}

export const ManagedToolTraceSchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['running', 'completed', 'failed']),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  inputPreview: z.string().optional(),
  outputPreview: z.string().optional(),
  isError: z.boolean().optional(),
});

export interface ManagedToolTrace {
  callId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  endedAt?: number;
  inputPreview?: string;
  outputPreview?: string;
  isError?: boolean;
}

export const ManagedMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  role: z.enum(['user', 'assistant', 'system']),
  text: z.string(),
  thought: z.string().optional(),
  mode: z.enum(['prompt', 'steer', 'followup', 'ask']).optional(),
  sidecar: z.boolean().optional(),
  queryId: z.string().optional(),
  toolTraces: z.array(ManagedToolTraceSchema).optional(),
  createdAt: z.number(),
  stopReason: z.string().optional(),
});

export interface ManagedMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  thought?: string;
  mode?: 'prompt' | 'steer' | 'followup' | 'ask';
  sidecar?: boolean;
  queryId?: string;
  toolTraces?: ManagedToolTrace[];
  createdAt: number;
  stopReason?: string;
}

export const ManagedSessionSummarySchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string(),
  status: ManagedSessionStatusSchema,
  provider: ManagedProviderIdSchema,
  model: z.string(),
  lastMessagePreview: z.string().optional(),
  pendingQuestion: ManagedQuestionRequestSchema.nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export interface ManagedSessionSummary {
  id: string;
  agentId: string;
  title: string;
  status: ManagedSessionStatus;
  provider: ManagedProviderId;
  model: string;
  lastMessagePreview?: string;
  pendingQuestion?: ManagedQuestionRequest | null;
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
    })
  | (ManagedSessionEventBase & {
      type: 'turn.failed';
      turnId?: string;
      error: string;
      code?: string;
      cancelled?: boolean;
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

const ManagedSessionEventBaseSchema = z.object({
  seq: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  timestamp: z.number(),
});

export const ManagedSessionEventSchema = z.discriminatedUnion('type', [
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('session.updated'),
    session: ManagedSessionSummarySchema,
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('turn.started'),
    turnId: z.string().optional(),
    provider: ManagedProviderIdSchema.optional(),
    model: z.string().optional(),
    mode: z.enum(['prompt', 'steer', 'followup']).optional(),
    userMessage: ManagedMessageSchema.optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('text.delta'),
    delta: z.string(),
    messageId: z.string().optional(),
    turnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('thought.delta'),
    delta: z.string(),
    messageId: z.string().optional(),
    turnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('tool.started'),
    tool: ManagedToolTraceSchema,
    turnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('tool.completed'),
    tool: ManagedToolTraceSchema,
    turnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('question.asked'),
    question: ManagedQuestionRequestSchema,
    turnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('question.answered'),
    requestId: z.string().min(1),
    action: z.enum(['answered', 'declined']),
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('steer.accepted'),
    text: z.string(),
    messageId: z.string().optional(),
    queuedAs: z.enum(['steer', 'followup']).optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('turn.completed'),
    turnId: z.string().optional(),
    stopReason: z.string().optional(),
    message: ManagedMessageSchema.optional(),
    status: ManagedSessionStatusSchema.optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('turn.failed'),
    turnId: z.string().optional(),
    error: z.string(),
    code: z.string().optional(),
    cancelled: z.boolean().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('turn.heartbeat'),
    turnId: z.string().min(1),
    phase: ManagedTurnHeartbeatPhaseSchema,
    elapsedMs: z.number().nonnegative(),
    activeToolName: z.string().optional(),
    detail: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('sidecar.started'),
    queryId: z.string().min(1),
    question: z.string(),
    activeTurnId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('sidecar.delta'),
    queryId: z.string().min(1),
    delta: z.string(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('sidecar.completed'),
    queryId: z.string().min(1),
    question: z.string(),
    answer: z.string(),
    durationMs: z.number().nonnegative(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('sidecar.failed'),
    queryId: z.string().min(1),
    error: z.string(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('queue.updated'),
    task: ManagedQueuedTaskSchema.optional(),
    deletedTaskId: z.string().optional(),
  }),
  ManagedSessionEventBaseSchema.extend({
    type: z.literal('schedule.updated'),
    schedule: ManagedTaskScheduleSchema.optional(),
    deletedScheduleId: z.string().optional(),
  }),
]);

export interface ManagedAgentStatusResponse {
  ok: true;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  activeSession: ManagedSessionSummary | null;
  recentSessions: ManagedSessionSummary[];
}

export const ManagedImageInputSchema = z.object({
  mediaType: z.string().min(1),
  data: z.string().min(1),
});

export type ManagedImageInput = z.infer<typeof ManagedImageInputSchema>;

export const ManagedPromptRequestSchema = z.object({
  text: z.string(),
  mode: ManagedInputModeSchema.optional(),
  images: z.array(ManagedImageInputSchema).optional(),
  autoRouteAsk: z.boolean().optional(),
});

export type ManagedPromptRequest = z.infer<typeof ManagedPromptRequestSchema>;

export const ManagedAskRequestSchema = z.object({
  text: z.string().optional(),
  question: z.string().optional(),
  images: z.array(ManagedImageInputSchema).optional(),
  stream: z.boolean().optional(),
  includeStageFrame: z.boolean().optional(),
});

export type ManagedAskRequest = z.infer<typeof ManagedAskRequestSchema>;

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

export const ManagedSessionRenameRequestSchema = z.object({
  title: z.string().min(1),
});

export type ManagedSessionRenameRequest = z.infer<typeof ManagedSessionRenameRequestSchema>;

export const ManagedSteerRequestSchema = z.object({
  text: z.string().min(1),
});

export type ManagedSteerRequest = z.infer<typeof ManagedSteerRequestSchema>;

export const ManagedQuestionAnswerRequestSchema = z.object({
  requestId: z.string().min(1),
  action: z.enum(['answered', 'declined']).optional(),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});

export type ManagedQuestionAnswerRequest = z.infer<typeof ManagedQuestionAnswerRequestSchema>;

export const ManagedProviderConfigUpdateSchema = z.object({
  activeProvider: ManagedProviderIdSchema.optional(),
  provider: ManagedProviderIdSchema.optional(),
  profileId: z.string().optional(),
  label: z.string().optional(),
  protocol: ManagedRelayProtocolSchema.optional(),
  model: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  effortMode: ManagedEffortModeSchema.optional(),
  setActive: z.boolean().optional(),
});

export type ManagedProviderConfigUpdate = z.infer<typeof ManagedProviderConfigUpdateSchema>;

export const ManagedCustomProfileUpsertSchema = z.object({
  id: z.string().optional(),
  profileId: z.string().optional(),
  label: z.string().min(1),
  protocol: ManagedRelayProtocolSchema.optional(),
  baseUrl: z.string().min(1),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  effortMode: ManagedEffortModeSchema.optional(),
  setActive: z.boolean().optional(),
});

export type ManagedCustomProfileUpsert = z.infer<typeof ManagedCustomProfileUpsertSchema>;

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

const VoiceBootstrapPhaseSchema = z.enum(VOICE_BOOTSTRAP_PHASES);
export type VoiceBootstrapPhase = z.infer<typeof VoiceBootstrapPhaseSchema>;
