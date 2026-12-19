import type {
  ControlState,
  ManagedAgentStatusResponse,
  ManagedAuthKind,
  ManagedBuiltinProviderId,
  ManagedCatalogResponse,
  ManagedConfiguredProviderSummary,
  ManagedCustomProfileId,
  ManagedCustomProfileUpsert,
  ManagedCustomRelayProfile,
  ManagedEffortMode,
  ManagedInputMode,
  ManagedMessage,
  ManagedModelInfo,
  ManagedModelSource,
  ManagedProviderCategory,
  ManagedProviderId,
  ManagedProviderModelsResponse,
  ManagedProviderPreset,
  ManagedProviderPublicConfig,
  ManagedProviderTestStage,
  ManagedQuestionItem,
  ManagedQuestionOption,
  ManagedQuestionRequest,
  ManagedRelayProtocol,
  ManagedSessionDetail,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedToolTrace,
} from '@hi0/protocol';

export type {
  ControlState,
  ManagedAgentStatusResponse,
  ManagedAuthKind,
  ManagedBuiltinProviderId,
  ManagedCatalogResponse,
  ManagedConfiguredProviderSummary,
  ManagedCustomProfileId,
  ManagedCustomProfileUpsert,
  ManagedCustomRelayProfile,
  ManagedEffortMode,
  ManagedInputMode,
  ManagedMessage,
  ManagedModelInfo,
  ManagedModelSource,
  ManagedProviderCategory,
  ManagedProviderId,
  ManagedProviderModelsResponse,
  ManagedProviderPreset,
  ManagedProviderPublicConfig,
  ManagedProviderTestStage,
  ManagedQuestionItem,
  ManagedQuestionOption,
  ManagedQuestionRequest,
  ManagedRelayProtocol,
  ManagedSessionDetail,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedToolTrace,
};

export interface ManagedOAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  accountId?: string;
  expiresAt?: number;
}

export interface ManagedResolvedProviderConfig {
  providerId: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  label?: string;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  apiKey?: string;
  oauth?: ManagedOAuthCredentials | null;
  discoveredModels?: string[];
}

export type ManagedQuestionAnswerValue = string | string[];

export interface ManagedQuestionAnswerPayload {
  action?: 'answered' | 'declined';
  answers?: Record<string, ManagedQuestionAnswerValue>;
}

export interface ManagedTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface ManagedEventEnvelope {
  seq: number;
  sessionId: string;
  timestamp: number;
}

export type ManagedSessionEventPayload =
  | {
      type: 'session.updated';
      status: ManagedSessionStatus;
      session?: ManagedSessionSummary;
    }
  | {
      type: 'turn.started';
      turnId: string;
      messageId: string;
      mode: 'prompt' | 'steer' | 'followup';
      provider: ManagedProviderId;
      model: string;
      effort?: string;
      fast?: boolean;
    }
  | {
      type: 'text.delta';
      turnId: string;
      messageId: string;
      delta: string;
      text: string;
    }
  | {
      type: 'thought.delta';
      turnId: string;
      messageId: string;
      delta: string;
      thought: string;
    }
  | {
      type: 'tool.started';
      turnId: string;
      callId: string;
      toolName: string;
      inputPreview?: string;
    }
  | {
      type: 'tool.completed';
      turnId: string;
      callId: string;
      toolName: string;
      isError: boolean;
      outputPreview?: string;
      durationMs: number;
    }
  | {
      type: 'question.asked';
      turnId: string;
      request: ManagedQuestionRequest;
    }
  | {
      type: 'question.answered';
      requestId: string;
      action: 'answered' | 'declined';
      answers: Record<string, ManagedQuestionAnswerValue>;
    }
  | {
      type: 'steer.accepted';
      messageId: string;
      text: string;
      mode: 'steer' | 'followup';
    }
  | {
      type: 'turn.completed';
      turnId: string;
      messageId: string;
      text: string;
      thought?: string;
      stopReason: string;
      usage?: ManagedTurnUsage;
    }
  | {
      type: 'turn.failed';
      turnId?: string;
      messageId?: string;
      error: string;
      code?: string;
    };

export type ManagedDriverEvent = ManagedEventEnvelope & ManagedSessionEventPayload;
export type ManagedSessionEvent = ManagedDriverEvent;

export interface ManagedInputImage {
  mimeType: string;
  data: string;
  sourceRef?: string;
}
