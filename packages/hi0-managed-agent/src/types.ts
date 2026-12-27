import type {
  ControlState,
  ManagedAgentStatusResponse,
  ManagedAskRequest,
  ManagedAskResponse,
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
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionKind,
  ManagedSessionRenameRequest,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedToolTrace,
  ManagedTurnHeartbeatPhase,
  ManagedTurnUsage,
} from '@hi0/protocol';

export type {
  ControlState,
  ManagedAgentStatusResponse,
  ManagedAskRequest,
  ManagedAskResponse,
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
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionKind,
  ManagedSessionRenameRequest,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedToolTrace,
  ManagedTurnHeartbeatPhase,
  ManagedTurnUsage,
};

export interface ManagedOAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  accountId?: string;
  expiresAt?: number;
}

export type ManagedModelRoutingMode = 'official_google' | 'direct';

export interface ManagedResolvedProviderConfig {
  providerId: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  label?: string;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  routingMode?: ManagedModelRoutingMode;
  apiKey?: string;
  oauth?: ManagedOAuthCredentials | null;
  discoveredModels?: string[];
}

export type ManagedQuestionAnswerValue = string | string[];

export interface ManagedQuestionAnswerPayload {
  action?: 'answered' | 'declined';
  answers?: Record<string, ManagedQuestionAnswerValue>;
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
      routingSource?: 'decisions_api' | 'local_fast_path' | 'heuristic_fallback' | 'direct';
      routingReason?:
        | 'fast_default'
        | 'frontier_complexity'
        | 'uncertainty_escalation'
        | 'session_continuation'
        | 'explicit_deep_audit'
        | 'user_correction_escalation'
        | 'tool_error_escalation';
    }
  | {
      type: 'text.delta';
      turnId: string;
      messageId: string;
      delta: string;
      text?: string;
    }
  | {
      type: 'thought.delta';
      turnId: string;
      messageId: string;
      delta: string;
      thought?: string;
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
      usage?: ManagedTurnUsage;
    }
  | {
      type: 'turn.heartbeat';
      turnId: string;
      phase: ManagedTurnHeartbeatPhase;
      elapsedMs: number;
      activeToolName?: string;
      detail?: string;
    }
  | {
      type: 'sidecar.started';
      queryId: string;
      question: string;
      activeTurnId?: string;
    }
  | {
      type: 'sidecar.delta';
      queryId: string;
      delta: string;
    }
  | {
      type: 'sidecar.completed';
      queryId: string;
      question: string;
      answer: string;
      durationMs: number;
    }
  | {
      type: 'sidecar.failed';
      queryId: string;
      error: string;
    };

export type ManagedDriverEvent = ManagedEventEnvelope & ManagedSessionEventPayload;

export interface ManagedInputImage {
  mimeType: string;
  data: string;
  sourceRef?: string;
}
