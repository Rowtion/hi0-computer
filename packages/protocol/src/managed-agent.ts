import { z } from 'zod';

export const MANAGED_PROVIDER_IDS = [
  'anthropic',
  'openai',
  'gemini',
  'gateway',
  'openrouter',
  'deepseek',
  'custom',
  'ollama',
  'lmstudio',
  'codex',
  'grok',
] as const;

export const ManagedProviderIdSchema = z.enum(MANAGED_PROVIDER_IDS);
export type ManagedProviderId = z.infer<typeof ManagedProviderIdSchema>;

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

export const MANAGED_INPUT_MODES = ['auto', 'prompt', 'steer', 'followup'] as const;
export const ManagedInputModeSchema = z.enum(MANAGED_INPUT_MODES);
export type ManagedInputMode = z.infer<typeof ManagedInputModeSchema>;

export interface ManagedProviderPreset {
  id: ManagedProviderId;
  label: string;
  authKind: ManagedAuthKind;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  supportsOAuth?: boolean;
  isLocal?: boolean;
  editableBaseUrl?: boolean;
  envVars?: string[];
}

export interface ManagedConfiguredProviderSummary {
  model?: string;
  baseUrl?: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
}

export interface ManagedProviderPublicConfig {
  activeProvider: ManagedProviderId;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  configuredProviders: Partial<Record<ManagedProviderId, ManagedConfiguredProviderSummary>>;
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
  mode: z.enum(['prompt', 'steer', 'followup']).optional(),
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
  mode?: 'prompt' | 'steer' | 'followup';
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
});

export type ManagedPromptRequest = z.infer<typeof ManagedPromptRequestSchema>;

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
  model: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  effortMode: ManagedEffortModeSchema.optional(),
});

export type ManagedProviderConfigUpdate = z.infer<typeof ManagedProviderConfigUpdateSchema>;
