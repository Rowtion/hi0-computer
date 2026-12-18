export type ManagedProviderId =
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'gateway'
  | 'openrouter'
  | 'deepseek'
  | 'custom'
  | 'ollama'
  | 'lmstudio'
  | 'codex'
  | 'grok';

export type ManagedAuthKind = 'api_key' | 'oauth' | 'optional_key';

export type ManagedEffortMode = 'auto_fast' | 'low' | 'medium' | 'high';

export type ManagedSessionStatus =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'waiting_question'
  | 'cancelled'
  | 'error';

export type ManagedInputMode = 'auto' | 'prompt' | 'steer' | 'followup';

export interface ManagedProviderPreset {
  id: ManagedProviderId;
  label: string;
  authKind: ManagedAuthKind;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  supportsOAuth?: boolean;
  isLocal?: boolean;
}

export interface ManagedProviderEntrySummary {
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
  configuredProviders: Partial<Record<ManagedProviderId, ManagedProviderEntrySummary>>;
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

export type ManagedSessionEvent =
  | (ManagedSessionEventBase & {
      type: 'session.updated';
      session?: ManagedSessionSummary;
      status?: ManagedSessionStatus;
      title?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.started';
      turnId?: string;
      userMessage?: ManagedMessage;
      prompt?: string;
      mode?: 'prompt' | 'steer' | 'followup';
    })
  | (ManagedSessionEventBase & {
      type: 'text.delta';
      delta?: string;
      text?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'thought.delta';
      delta?: string;
      thought?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.started';
      callId?: string;
      toolName?: string;
      inputPreview?: string;
      tool?: ManagedToolTrace;
      trace?: ManagedToolTrace;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.completed';
      callId?: string;
      toolName?: string;
      outputPreview?: string;
      isError?: boolean;
      status?: 'completed' | 'failed';
      tool?: ManagedToolTrace;
      trace?: ManagedToolTrace;
    })
  | (ManagedSessionEventBase & {
      type: 'question.asked';
      question?: ManagedQuestionRequest;
      request?: ManagedQuestionRequest;
    })
  | (ManagedSessionEventBase & {
      type: 'question.answered';
      requestId: string;
      action?: 'answered' | 'declined';
    })
  | (ManagedSessionEventBase & {
      type: 'steer.accepted';
      text?: string;
      message?: ManagedMessage;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.completed';
      message?: ManagedMessage;
      text?: string;
      stopReason?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.failed';
      error?: string;
      message?: string;
      cancelled?: boolean;
    });

export interface ManagedAgentStatusResponse {
  ok: boolean;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  activeSession: ManagedSessionSummary | null;
  recentSessions: ManagedSessionSummary[];
}

export interface ManagedOAuthStartResponse {
  ok: boolean;
  flowId?: string;
  providerId?: 'codex' | 'grok';
  mode?: 'pkce' | 'device';
  url?: string;
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  intervalMs?: number;
  expiresAt?: number;
  error?: string;
}

export interface ManagedOAuthCompleteResponse {
  ok: boolean;
  status?: 'pending' | 'authorized' | 'completed';
  providerId?: 'codex' | 'grok';
  accountId?: string | null;
  accountLabel?: string | null;
  config?: ManagedProviderPublicConfig;
  error?: string;
}

export interface ManagedProviderTestResponse {
  ok: boolean;
  providerId?: ManagedProviderId;
  latencyMs?: number;
  models?: string[];
  error?: string;
}

export interface ManagedStreamingTurnState {
  sessionId: string;
  text: string;
  thought: string;
  tools: ManagedToolTrace[];
  startedAt: number;
  lastError?: string | null;
}

export const DEFAULT_MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    suggestedModels: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    authKind: 'api_key',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'codex',
    label: 'ChatGPT Plan',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-5-codex', 'o4-mini'],
    supportsOAuth: true,
  },
  {
    id: 'grok',
    label: 'Grok Plan',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'grok-4',
    suggestedModels: ['grok-4', 'grok-3'],
    supportsOAuth: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    authKind: 'api_key',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4.5',
    suggestedModels: [
      'anthropic/claude-sonnet-4.5',
      'anthropic/claude-opus-4.1',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-chat-v3',
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'gateway',
    label: 'AI Gateway',
    authKind: 'api_key',
    defaultBaseUrl: '',
    defaultModel: 'anthropic/claude-sonnet-4-5',
    suggestedModels: [
      'anthropic/claude-sonnet-4-5',
      'anthropic/claude-haiku-4-5',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
    ],
  },
  {
    id: 'ollama',
    label: 'Ollama',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    suggestedModels: ['qwen2.5-coder:14b', 'llama3.3:70b', 'deepseek-r1:14b'],
    isLocal: true,
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'default',
    suggestedModels: ['default'],
    isLocal: true,
  },
  {
    id: 'custom',
    label: 'Custom',
    authKind: 'api_key',
    defaultBaseUrl: '',
    defaultModel: 'gpt-4.1',
    suggestedModels: [],
  },
];

export const DEFAULT_MANAGED_PUBLIC_CONFIG: ManagedProviderPublicConfig = {
  activeProvider: 'anthropic',
  model: 'claude-sonnet-4-5',
  baseUrl: 'https://api.anthropic.com/v1',
  effortMode: 'auto_fast',
  hasApiKey: false,
  oauthConnected: false,
  configuredProviders: {},
};
