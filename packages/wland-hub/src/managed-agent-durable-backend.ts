import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AdaptiveEffortPolicy,
  classifyRunningInputIntent,
  composeManagedAgentInstructions,
  createSqliteDurability,
  estimateUsageCostUsd,
  EXTERNAL_CATALOG_CACHE_TTL_MS,
  forgetUserProfileFact,
  formatUserMemoryContextBlock,
  getManagedProviderPreset,
  inferPrimarySpokenLanguage,
  isGoogleAutoModelAlias,
  isNativeGoogleGeminiUrl,
  isValidManagedProviderId,
  MANAGED_PROVIDER_PRESETS,
  ManagedDuplexSidecar,
  ManagedFxDriver,
  ManagedOAuthRefreshCoordinator,
  ManagedOAuthSessionManager,
  ManagedSessionStore,
  ManagedStepScreenshotStore,
  mintCustomProfileId,
  normalizeRelayProtocol,
  normalizeTurnUsage,
  openManagedSqliteDb,
  readUserProfileEntries,
  rememberUserProfileFact,
  SqliteDurableWorld,
  syncExternalModelCatalog,
  type FxAgentHostTool,
  type FxToolContext,
  type FxToolResult,
  type ForgetUserProfileResult,
  type ManagedActiveTurnTelemetry,
  type ManagedHistoryRecallItem,
  type ManagedInputImage,
  type ManagedLiveExecutionSnapshot,
  type ManagedQuestionAnswerValue,
  type ManagedResolvedProviderConfig,
  type ManagedSessionEventPayload,
  type ManagedTurnCompletion,
  type ProviderSecretStore,
  type RememberUserProfileResult,
  type ResolvedProviderCredentials,
  type SubmitManagedInputResult,
} from '@hi0/managed-agent';
import type {
  ManagedAskResponse,
  ManagedInputMode,
  ManagedMessage,
  ManagedProviderId,
  ManagedQuestionRequest,
  ManagedSessionStatus,
  ManagedToolScreenshot,
  ManagedToolTrace,
} from '@hi0/protocol';
import {
  createSharedManagedProviderOps,
  formatManagedTurnTitle,
  formatOAuthStartResult,
  isValidManagedEffortMode,
} from './managed-agent-backend-helpers.js';
import { redactSecretText } from './redaction.js';
import type {
  DefaultManagedBackendHooks,
  ManagedAgentBackend,
  ManagedAgentBackendFactoryContext,
} from './managed-agent-host.js';

export interface DurableManagedAgentBackendOptions {
  /** Override SQLite file path (defaults to `<baseDataDir>/managed-agent/managed-agent.sqlite` or `':memory:'`). */
  dbPath?: string;
  /** Optional custom `fetch` for model requests / provider probes / OAuth flows in isolated tests. */
  fetchImpl?: typeof fetch;
  /** Optional silent-gap heartbeat interval override in ms (defaults to `2500` ms). */
  heartbeatIntervalMs?: number;
  /** Optional hooks for partial test overrides (`turnExecutor`, `sidecarExecutor`, `probeProvider`, `oauthDriver`). */
  hooks?: DefaultManagedBackendHooks;
  /** Optional external OS-vault secret store for provider API keys (e.g. GeminiKeyVault). */
  secretStore?: ProviderSecretStore;
  /** Optional delta coalescing flush window in ms (defaults to 40ms). */
  deltaCoalesceWindowMs?: number;
  /** Optional delta coalescing max buffered bytes per session (defaults to 2048). */
  deltaCoalesceMaxBytes?: number;
}

interface InflightTurnAccumulator {
  assistantMsgId: string;
  provider?: ManagedProviderId;
  model?: string;
  text: string;
  thought: string;
  toolTraces: ManagedToolTrace[];
  toolByCallId: Map<string, ManagedToolTrace>;
}

interface TurnDriverLike {
  isSessionRunning(sessionId: string): boolean;
  getPendingQuestion(sessionId: string): ManagedQuestionRequest | null;
  getActiveTurnTelemetry(sessionId: string): Promise<ManagedActiveTurnTelemetry | null>;
  submitInput(
    sessionId: string,
    text: string,
    options?: {
      mode?: ManagedInputMode;
      images?: readonly ManagedInputImage[];
      messageId?: string;
    },
  ): Promise<SubmitManagedInputResult>;
  cancelSession(sessionId: string): Promise<boolean>;
  answerQuestion(
    sessionId: string,
    requestId: string,
    payload: {
      action: 'answered' | 'declined';
      answers: Record<string, ManagedQuestionAnswerValue>;
    },
  ): Promise<{ ok: boolean }>;
  close(): Promise<void>;
}

function toDriverProviderConfig(
  creds: ResolvedProviderCredentials,
  modelOverride?: string,
): ManagedResolvedProviderConfig {
  const effectiveModel = modelOverride?.trim() || creds.model;
  const officialGoogleRouting =
    creds.provider === 'gemini' &&
    (isGoogleAutoModelAlias(effectiveModel) ||
      process.env.HI0_OFFICIAL_GOOGLE_ROUTING === '1');
  return {
    providerId: creds.provider,
    ...(creds.protocol ? { protocol: creds.protocol } : {}),
    ...(creds.label ? { label: creds.label } : {}),
    model: effectiveModel,
    baseUrl: creds.baseUrl,
    effortMode: creds.effortMode,
    ...(officialGoogleRouting ? { routingMode: 'official_google' } : {}),
    ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
    ...(creds.discoveredModels ? { discoveredModels: creds.discoveredModels } : {}),
    oauth: creds.oauth
      ? {
          accessToken: creds.oauth.accessToken,
          ...(creds.oauth.refreshToken ? { refreshToken: creds.oauth.refreshToken } : {}),
          ...(creds.oauth.accountLabel ? { accountId: creds.oauth.accountLabel } : {}),
          ...(creds.oauth.expiresAt !== undefined ? { expiresAt: creds.oauth.expiresAt } : {}),
        }
      : null,
  };
}

/**
 * Production SQLite WAL + `libfx@0.0.20` (`SqliteDurableWorld` + `ManagedSessionStore` + `ManagedFxDriver`)
 * backend for `ManagedAgentHost`.
 */
export function createDurableManagedAgentBackend(
  factoryCtx: ManagedAgentBackendFactoryContext,
  options: DurableManagedAgentBackendOptions = {},
): ManagedAgentBackend {
  const dbPath =
    options.dbPath ??
    (factoryCtx.baseDataDir
      ? join(resolve(factoryCtx.baseDataDir), 'managed-agent', 'managed-agent.sqlite')
      : ':memory:');

  const db = openManagedSqliteDb(dbPath);
  const worldInstance = new SqliteDurableWorld({ db, dbPath });
  const durability = createSqliteDurability(worldInstance);
  const store = new ManagedSessionStore({
    db,
    dbPath,
    recoverRunningOnOpen: true,
    ...(options.secretStore ? { secretStore: options.secretStore } : {}),
    ...(options.deltaCoalesceWindowMs !== undefined
      ? { deltaCoalesceWindowMs: options.deltaCoalesceWindowMs }
      : {}),
    ...(options.deltaCoalesceMaxBytes !== undefined
      ? { deltaCoalesceMaxBytes: options.deltaCoalesceMaxBytes }
      : {}),
  });

  const effortPolicy = new AdaptiveEffortPolicy();
  const hooks = options.hooks;

  const persistRefreshedOAuth = (
    providerId: 'codex' | 'grok',
    refreshed: {
      accessToken: string;
      refreshToken?: string;
      accountId?: string;
      expiresAt?: number;
    },
  ): void => {
    const prev = store.getProviderCredentials(providerId);
    store.setOAuthCredentials(providerId, {
      accessToken: refreshed.accessToken,
      ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
      ...(refreshed.accountId || prev.oauth?.accountLabel
        ? { accountLabel: refreshed.accountId ?? prev.oauth?.accountLabel }
        : {}),
      ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
      setActive: false,
      source: 'refresh',
    });
  };

  const oauthCoordinator = new ManagedOAuthRefreshCoordinator({
    fetchImpl: options.fetchImpl,
    loadCredentials: (providerId) => {
      const saved = store.getProviderCredentials(providerId);
      if (!saved.oauth?.accessToken) return null;
      return {
        accessToken: saved.oauth.accessToken,
        ...(saved.oauth.refreshToken ? { refreshToken: saved.oauth.refreshToken } : {}),
        ...(saved.oauth.accountLabel ? { accountId: saved.oauth.accountLabel } : {}),
        ...(saved.oauth.expiresAt !== undefined ? { expiresAt: saved.oauth.expiresAt } : {}),
      };
    },
    onCredentialsRefreshed: persistRefreshedOAuth,
  });

  const oauthManager = new ManagedOAuthSessionManager({
    fetchImpl: options.fetchImpl,
    coordinator: oauthCoordinator,
    sink: {
      saveOAuthCredentials: (providerId, creds, meta) => {
        const isRefresh = meta?.source === 'refresh';
        store.setOAuthCredentials(providerId, {
          accessToken: creds.accessToken,
          ...(creds.refreshToken ? { refreshToken: creds.refreshToken } : {}),
          accountLabel: creds.accountId ?? `${providerId}-plan`,
          ...(creds.expiresAt !== undefined ? { expiresAt: creds.expiresAt } : {}),
          setActive: !isRefresh,
          source: isRefresh ? 'refresh' : 'sign_in',
        });
      },
      clearOAuthCredentials: (providerId) => {
        store.clearOAuthCredentials(providerId);
      },
    },
  });

  const persistedUserMessages = new Map<string, ManagedMessage>();
  const inflightTurns = new Map<string, InflightTurnAccumulator>();
  const activeTurnIds = new Set<string>();
  const activeTurnSessions = new Set<string>();
  const pendingHookFollowupSessions = new Set<string>();
  const turnCostOverrides = new Map<string, number>();
  const nonAbortedTurnCompletedIds = new Set<string>();
  const queuedTaskImagesById = new Map<string, ManagedInputImage[]>();
  const existingSessionIds = new Set<string>();
  let tempScreenshotsRootDir: string | null = null;
  let screenshotStore: ManagedStepScreenshotStore | null = store.screenshotsDir
    ? new ManagedStepScreenshotStore({ rootDir: store.screenshotsDir })
    : null;
  const ensureScreenshotStore = (): ManagedStepScreenshotStore => {
    if (!screenshotStore) {
      tempScreenshotsRootDir = mkdtempSync(join(tmpdir(), 'hi0-durable-shots-'));
      screenshotStore = new ManagedStepScreenshotStore({ rootDir: tempScreenshotsRootDir });
    }
    return screenshotStore;
  };
  const pendingScreenshotsByCallId = new Map<
    string,
    { sessionId: string; screenshots: ManagedToolScreenshot[] }
  >();

  const clearPendingScreenshotsForSession = (sessionId: string): void => {
    for (const [key, entry] of pendingScreenshotsByCallId.entries()) {
      if (entry.sessionId === sessionId) {
        pendingScreenshotsByCallId.delete(key);
      }
    }
  };

  let closed = false;
  let storeClosed = false;

  const sessionExists = (sessionId: string): boolean => {
    if (closed || storeClosed) {
      return false;
    }
    if (existingSessionIds.has(sessionId)) {
      return true;
    }
    if (store.getSession(sessionId)) {
      existingSessionIds.add(sessionId);
      return true;
    }
    return false;
  };

  let turnDriver!: TurnDriverLike;

  const handleDriverEvent = (sessionId: string, payload: ManagedSessionEventPayload): void => {
    if (closed || storeClosed || !sessionExists(sessionId)) {
      return;
    }

    switch (payload.type) {
      case 'session.updated': {
        const pendingQ =
          payload.status === 'waiting_question'
            ? (turnDriver?.getPendingQuestion(sessionId) ?? store.getSession(sessionId)?.pendingQuestion ?? null)
            : null;
        const updated = store.updateSession(sessionId, {
          status: payload.status,
          pendingQuestion: pendingQ,
          emitEvent: false,
        });
        if (updated) {
          store.appendEvent({
            type: 'session.updated',
            sessionId,
            session: updated,
          });
        }
        return;
      }

      case 'turn.started': {
        activeTurnIds.add(payload.turnId);
        activeTurnSessions.add(sessionId);
        const assistantMsgId = `asst_${payload.turnId}`;
        inflightTurns.set(payload.turnId, {
          assistantMsgId,
          provider: payload.provider,
          model: payload.model,
          text: '',
          thought: '',
          toolTraces: [],
          toolByCallId: new Map(),
        });

        const userMsg = persistedUserMessages.get(payload.messageId);
        persistedUserMessages.delete(payload.messageId);

        const updated = store.updateSession(sessionId, {
          status: 'running',
          provider: payload.provider,
          model: payload.model,
          pendingQuestion: null,
          emitEvent: false,
        });

        factoryCtx.onTurnStarted({
          sessionId,
          sessionTitle: updated?.title || 'Managed Session',
          turnTitle: userMsg?.text
            ? formatManagedTurnTitle(userMsg.text, 'Managed Turn')
            : updated?.title || 'Managed Turn',
        });

        store.appendEvent({
          type: 'turn.started',
          sessionId,
          turnId: payload.turnId,
          provider: payload.provider,
          model: payload.model,
          mode: payload.mode,
          ...(userMsg ? { userMessage: userMsg } : {}),
        });
        return;
      }

      case 'text.delta': {
        const acc = inflightTurns.get(payload.turnId);
        if (acc) {
          acc.text += payload.delta;
        }
        store.enqueueDeltaEvent({
          type: 'text.delta',
          sessionId,
          turnId: payload.turnId,
          messageId: acc?.assistantMsgId ?? payload.messageId,
          delta: payload.delta,
        });
        return;
      }

      case 'thought.delta': {
        const acc = inflightTurns.get(payload.turnId);
        if (acc) {
          acc.thought += payload.delta;
        }
        store.enqueueDeltaEvent({
          type: 'thought.delta',
          sessionId,
          turnId: payload.turnId,
          messageId: acc?.assistantMsgId ?? payload.messageId,
          delta: payload.delta,
        });
        return;
      }

      case 'tool.started': {
        const acc = inflightTurns.get(payload.turnId);
        const trace: ManagedToolTrace = {
          callId: payload.callId,
          toolName: payload.toolName,
          status: 'running',
          startedAt: Date.now(),
          ...(payload.inputPreview ? { inputPreview: payload.inputPreview } : {}),
        };
        if (acc) {
          acc.toolTraces.push(trace);
          acc.toolByCallId.set(payload.callId, trace);
        }
        store.appendEvent({
          type: 'tool.started',
          sessionId,
          turnId: payload.turnId,
          tool: { ...trace },
        });
        return;
      }

      case 'tool.completed': {
        const now = Date.now();
        const acc = inflightTurns.get(payload.turnId);
        const existing = acc?.toolByCallId.get(payload.callId);
        const trace: ManagedToolTrace = existing ?? {
          callId: payload.callId,
          toolName: payload.toolName,
          status: payload.isError ? 'failed' : 'completed',
          startedAt: Math.max(0, now - payload.durationMs),
        };
        trace.status = payload.isError ? 'failed' : 'completed';
        trace.endedAt = now;
        trace.isError = payload.isError;
        if (payload.outputPreview !== undefined) {
          trace.outputPreview = payload.outputPreview;
        }
        const savedShots = pendingScreenshotsByCallId.get(payload.callId);
        if (savedShots && savedShots.sessionId === sessionId) {
          pendingScreenshotsByCallId.delete(payload.callId);
          if (savedShots.screenshots.length > 0) {
            trace.screenshots = savedShots.screenshots;
          }
        }
        if (!existing && acc) {
          acc.toolTraces.push(trace);
          acc.toolByCallId.set(payload.callId, trace);
        }
        store.appendEvent({
          type: 'tool.completed',
          sessionId,
          turnId: payload.turnId,
          tool: { ...trace },
        });
        return;
      }

      case 'question.asked': {
        store.updateSession(sessionId, {
          status: 'waiting_question',
          pendingQuestion: payload.request,
          emitEvent: false,
        });
        store.appendEvent({
          type: 'question.asked',
          sessionId,
          turnId: payload.turnId,
          question: payload.request,
        });
        return;
      }

      case 'question.answered': {
        store.updateSession(sessionId, {
          status: turnDriver.isSessionRunning(sessionId) ? 'running' : 'idle',
          pendingQuestion: null,
          emitEvent: false,
        });
        store.appendEvent({
          type: 'question.answered',
          sessionId,
          requestId: payload.requestId,
          action: payload.action,
          answers: payload.answers,
        });
        return;
      }

      case 'steer.accepted': {
        store.appendEvent({
          type: 'steer.accepted',
          sessionId,
          text: payload.text,
          messageId: payload.messageId,
          queuedAs: payload.mode,
        });
        return;
      }

      case 'turn.completed': {
        activeTurnIds.delete(payload.turnId);
        const hasPendingHookFollowup = pendingHookFollowupSessions.has(sessionId);
        if (!hasPendingHookFollowup) {
          activeTurnSessions.delete(sessionId);
        }
        const acc = inflightTurns.get(payload.turnId);
        inflightTurns.delete(payload.turnId);

        const finalText = payload.text || acc?.text || '';
        const finalThought = payload.thought || acc?.thought || undefined;
        const toolTraces =
          acc && acc.toolTraces.length > 0 ? acc.toolTraces.map((t) => ({ ...t })) : undefined;
        const nonAborted = nonAbortedTurnCompletedIds.delete(payload.turnId);
        const isCancelled = payload.stopReason === 'cancelled' && !nonAborted;

        const currentSession = store.getSession(sessionId);
        const turnProvider = acc?.provider ?? currentSession?.provider ?? 'anthropic';
        const turnModel = acc?.model ?? currentSession?.model ?? '';
        const turnUsage = normalizeTurnUsage(payload.usage);
        const overrideCost = turnCostOverrides.get(payload.turnId);
        turnCostOverrides.delete(payload.turnId);
        const estimatedCostUsd =
          overrideCost !== undefined
            ? overrideCost
            : turnUsage
              ? estimateUsageCostUsd(turnProvider, turnModel, turnUsage)
              : null;

        const assistantMsg =
          finalText || finalThought || toolTraces || turnUsage
            ? store.appendMessage({
                id: acc?.assistantMsgId ?? `asst_${payload.turnId}`,
                sessionId,
                role: 'assistant',
                text: finalText,
                ...(finalThought ? { thought: finalThought } : {}),
                ...(toolTraces ? { toolTraces } : {}),
                ...(turnUsage ? { usage: turnUsage } : {}),
                ...(estimatedCostUsd !== null ? { estimatedCostUsd } : {}),
                stopReason: payload.stopReason,
              })
            : undefined;

        const stepsDelta = toolTraces
          ? toolTraces.filter((t) => t.toolName !== 'ask_user_questions').length
          : 0;
        if (turnUsage || stepsDelta > 0 || estimatedCostUsd !== null) {
          store.recordSessionUsage(sessionId, {
            usage: turnUsage,
            estimatedCostUsd,
            stepsDelta,
          });
        }

        const nextStatus: ManagedSessionStatus = isCancelled
          ? 'cancelled'
          : hasPendingHookFollowup
            ? 'running'
            : 'idle';
        store.updateSession(sessionId, {
          status: nextStatus,
          pendingQuestion: null,
          emitEvent: false,
        });

        if (isCancelled) {
          store.appendEvent({
            type: 'turn.failed',
            sessionId,
            turnId: payload.turnId,
            error: 'Turn cancelled by user.',
            code: 'CANCELLED',
            cancelled: true,
            ...(turnUsage ? { usage: turnUsage } : {}),
            ...(estimatedCostUsd !== null ? { estimatedCostUsd } : {}),
          });
        } else {
          store.appendEvent({
            type: 'turn.completed',
            sessionId,
            turnId: payload.turnId,
            stopReason: payload.stopReason,
            ...(assistantMsg ? { message: assistantMsg } : {}),
            ...(turnUsage ? { usage: turnUsage } : {}),
            ...(estimatedCostUsd !== null ? { estimatedCostUsd } : {}),
            ...(!hasPendingHookFollowup ? { status: 'idle' as const } : {}),
          });
        }

        if (!hasPendingHookFollowup) {
          factoryCtx.onTurnFinished({
            sessionId,
            hasRemainingActiveTurns: activeTurnIds.size > 0 || pendingHookFollowupSessions.size > 0,
          });
        }
        return;
      }

      case 'turn.failed': {
        const acc = payload.turnId ? inflightTurns.get(payload.turnId) : undefined;
        if (payload.turnId) {
          activeTurnIds.delete(payload.turnId);
          inflightTurns.delete(payload.turnId);
          turnCostOverrides.delete(payload.turnId);
          nonAbortedTurnCompletedIds.delete(payload.turnId);
        }
        pendingHookFollowupSessions.delete(sessionId);
        activeTurnSessions.delete(sessionId);
        const currentSession = store.getSession(sessionId);
        const turnProvider = acc?.provider ?? currentSession?.provider ?? 'anthropic';
        const turnModel = acc?.model ?? currentSession?.model ?? '';
        const turnUsage = normalizeTurnUsage(payload.usage);
        const estimatedCostUsd = turnUsage
          ? estimateUsageCostUsd(turnProvider, turnModel, turnUsage)
          : null;
        const stepsDelta = acc
          ? acc.toolTraces.filter((t) => t.toolName !== 'ask_user_questions').length
          : 0;
        if (turnUsage || stepsDelta > 0 || estimatedCostUsd !== null) {
          store.recordSessionUsage(sessionId, {
            usage: turnUsage,
            estimatedCostUsd,
            stepsDelta,
          });
        }
        store.updateSession(sessionId, {
          status: 'error',
          pendingQuestion: null,
          lastMessagePreview: payload.error,
          emitEvent: false,
        });
        store.appendEvent({
          type: 'turn.failed',
          sessionId,
          ...(payload.turnId ? { turnId: payload.turnId } : {}),
          error: payload.error,
          ...(payload.code ? { code: payload.code } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
          ...(estimatedCostUsd !== null ? { estimatedCostUsd } : {}),
        });
        factoryCtx.onTurnFinished({
          sessionId,
          hasRemainingActiveTurns: activeTurnIds.size > 0,
        });
        return;
      }

      case 'turn.heartbeat': {
        store.appendEvent({
          type: 'turn.heartbeat',
          sessionId,
          turnId: payload.turnId,
          phase: payload.phase,
          elapsedMs: payload.elapsedMs,
          ...(payload.activeToolName ? { activeToolName: payload.activeToolName } : {}),
          ...(payload.detail ? { detail: payload.detail } : {}),
        });
        return;
      }

      case 'sidecar.started': {
        store.appendEvent({
          type: 'sidecar.started',
          sessionId,
          queryId: payload.queryId,
          question: payload.question,
          ...(payload.activeTurnId ? { activeTurnId: payload.activeTurnId } : {}),
        });
        return;
      }

      case 'sidecar.delta': {
        store.enqueueDeltaEvent({
          type: 'sidecar.delta',
          sessionId,
          queryId: payload.queryId,
          delta: payload.delta,
        });
        return;
      }

      case 'sidecar.completed': {
        store.appendEvent({
          type: 'sidecar.completed',
          sessionId,
          queryId: payload.queryId,
          question: payload.question,
          answer: payload.answer,
          durationMs: payload.durationMs,
        });
        return;
      }

      case 'sidecar.failed': {
        store.appendEvent({
          type: 'sidecar.failed',
          sessionId,
          queryId: payload.queryId,
          error: payload.error,
        });
        return;
      }
    }
  };

  const resolveSessionProviderConfig = (sessionId?: string): ManagedResolvedProviderConfig => {
    const activeCreds = store.getProviderCredentials();
    if (sessionId) {
      const sess = store.getSession(sessionId);
      if (
        sess &&
        sess.provider !== activeCreds.provider &&
        !store.isProviderConfigured(activeCreds.provider) &&
        store.isProviderConfigured(sess.provider)
      ) {
        return toDriverProviderConfig(store.getProviderCredentials(sess.provider), sess.model);
      }
    }
    return toDriverProviderConfig(activeCreds);
  };

  const resolveSynthesisProviderConfig = (
    sessionId?: string,
  ): ManagedResolvedProviderConfig | null => {
    const sanitizeNonLiveModel = (
      cfg: ManagedResolvedProviderConfig,
    ): ManagedResolvedProviderConfig => {
      if (/\blive\b/i.test(cfg.model)) {
        const preset = getManagedProviderPreset(cfg.providerId);
        return { ...cfg, model: preset.defaultModel };
      }
      return cfg;
    };

    const activeCreds = store.getProviderCredentials();
    if (store.isProviderConfigured(activeCreds.provider)) {
      return sanitizeNonLiveModel(toDriverProviderConfig(activeCreds));
    }

    if (sessionId) {
      const sess = store.getSession(sessionId);
      if (sess && store.isProviderConfigured(sess.provider)) {
        return sanitizeNonLiveModel(
          toDriverProviderConfig(store.getProviderCredentials(sess.provider), sess.model),
        );
      }
    }

    for (const preset of MANAGED_PROVIDER_PRESETS) {
      if (store.isProviderConfigured(preset.id)) {
        return sanitizeNonLiveModel(toDriverProviderConfig(store.getProviderCredentials(preset.id)));
      }
    }

    const pub = store.getPublicConfig();
    for (const profile of pub.customProfiles ?? []) {
      const pid = (profile.id || profile.profileId) as ManagedProviderId;
      if (pid && isValidManagedProviderId(pid) && store.isProviderConfigured(pid)) {
        return sanitizeNonLiveModel(toDriverProviderConfig(store.getProviderCredentials(pid)));
      }
    }

    const envGeminiKey =
      process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || '';
    if (envGeminiKey) {
      const geminiPreset = getManagedProviderPreset('gemini');
      return {
        providerId: 'gemini',
        model: geminiPreset.defaultModel,
        baseUrl: geminiPreset.defaultBaseUrl,
        effortMode: 'low',
        apiKey: envGeminiKey,
        oauth: null,
      };
    }

    return null;
  };

  // Session-pinned user context snapshots so multi-turn libfx sessions never invalidate Prompt Prefix Caching
  const pinnedUserContextBySession = new Map<string, string>();

  // Host-private directory for user profile memory (strictly isolated from guest-writable `/workspace`)
  const resolvePrivateProfileDir = (): string | null => factoryCtx.baseDataDir?.trim() || null;

  const buildCurrentUserContextBlock = (fallbackLocale?: string | null): string => {
    const recentUserTexts = store.listRecentUserTexts(25);
    const primaryLanguage = inferPrimarySpokenLanguage(
      recentUserTexts,
      fallbackLocale ?? factoryCtx.getUiLanguage?.() ?? null,
    );
    const profileDir = resolvePrivateProfileDir();
    const profileEntries = readUserProfileEntries(profileDir);
    return formatUserMemoryContextBlock({
      primaryLanguage,
      profileEntries,
    });
  };

  const wrappedDriverTools: FxAgentHostTool[] = factoryCtx.tools.map((tool) => ({
    ...tool,
    execute: async (toolInput: unknown, toolCtx: FxToolContext) => {
      const out = await tool.execute(toolInput, toolCtx);
      if (
        out &&
        typeof out === 'object' &&
        Array.isArray((out as FxToolResult).images) &&
        (out as FxToolResult).images!.length > 0
      ) {
        const ctxSessionId =
          toolCtx?.context &&
          typeof toolCtx.context === 'object' &&
          !Array.isArray(toolCtx.context) &&
          typeof (toolCtx.context as Record<string, unknown>).hi0SessionId === 'string'
            ? ((toolCtx.context as Record<string, unknown>).hi0SessionId as string)
            : toolCtx?.sessionId;
        const callId = toolCtx?.executionId;
        if (ctxSessionId && callId) {
          const saved = ensureScreenshotStore().saveStepScreenshots(
            ctxSessionId,
            callId,
            (out as FxToolResult).images!,
            Date.now(),
          );
          if (saved.length > 0) {
            pendingScreenshotsByCallId.set(callId, {
              sessionId: ctxSessionId,
              screenshots: saved,
            });
          }
        }
      }
      return out;
    },
  }));

  const createHookTurnDriver = (
    turnExecutor: NonNullable<DefaultManagedBackendHooks['turnExecutor']>,
  ): TurnDriverLike => {
    interface HookQueuedFollowup {
      text: string;
      images?: readonly ManagedInputImage[];
      messageId: string;
      resolve: (result: ManagedTurnCompletion) => void;
      reject: (error: unknown) => void;
    }

    interface HookActiveRun {
      turnId: string;
      messageId: string;
      promptText: string;
      startedAt: number;
      abortController: AbortController;
      steers: string[];
      followups: HookQueuedFollowup[];
      pendingQuestion: ManagedQuestionRequest | null;
      pendingQuestionResolver:
        | ((res: {
            action: 'answered' | 'declined';
            answers: Record<string, string | string[]>;
          }) => void)
        | null;
      completion: Promise<ManagedTurnCompletion>;
    }

    const activeRuns = new Map<string, HookActiveRun>();

    const runLoop = async (
      sessionId: string,
      initial: {
        turnId: string;
        messageId: string;
        text: string;
        images?: readonly ManagedInputImage[];
        mode: 'prompt' | 'followup';
        resolve: (result: ManagedTurnCompletion) => void;
        reject: (error: unknown) => void;
      },
      initialRun: HookActiveRun,
    ): Promise<void> => {
      let current = initial;
      let run = initialRun;

      while (true) {
        const { turnId, messageId } = current;
        const providerCfg = resolveSessionProviderConfig(sessionId);
        let assistantText = '';
        let assistantThought = '';

        handleDriverEvent(sessionId, {
          type: 'turn.started',
          turnId,
          messageId,
          mode: current.mode,
          provider: providerCfg.providerId,
          model: providerCfg.model,
        });

        const turnTools: FxAgentHostTool[] = factoryCtx.tools.map((tool) => ({
          ...tool,
          execute: async (toolInput: unknown, toolCtx: FxToolContext) => {
            const callId = toolCtx?.executionId || `call_${randomBytes(6).toString('hex')}`;
            const startedAt = Date.now();
            const inputPreview = JSON.stringify(toolInput ?? {}).slice(0, 240);
            handleDriverEvent(sessionId, {
              type: 'tool.started',
              turnId,
              callId,
              toolName: tool.name,
              inputPreview,
            });
            try {
              const out = await tool.execute(toolInput, toolCtx);
              const isErr = Boolean(
                out && typeof out === 'object' && (out as FxToolResult).isError === true,
              );
              const preview =
                typeof out === 'string'
                  ? out.slice(0, 240)
                  : out && typeof out === 'object' && 'text' in out
                    ? String((out as FxToolResult).text).slice(0, 240)
                    : JSON.stringify(out).slice(0, 240);
              const endedAt = Date.now();
              const rawImages =
                out &&
                typeof out === 'object' &&
                Array.isArray((out as FxToolResult).images) &&
                (out as FxToolResult).images!.length > 0
                  ? (out as FxToolResult).images!
                  : null;
              if (rawImages) {
                const savedShots = ensureScreenshotStore().saveStepScreenshots(
                  sessionId,
                  callId,
                  rawImages,
                  endedAt,
                );
                if (savedShots.length > 0) {
                  pendingScreenshotsByCallId.set(callId, {
                    sessionId,
                    screenshots: savedShots,
                  });
                }
              }
              handleDriverEvent(sessionId, {
                type: 'tool.completed',
                turnId,
                callId,
                toolName: tool.name,
                isError: isErr,
                outputPreview: preview,
                durationMs: Math.max(0, endedAt - startedAt),
              });
              return out;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              handleDriverEvent(sessionId, {
                type: 'tool.completed',
                turnId,
                callId,
                toolName: tool.name,
                isError: true,
                outputPreview: msg.slice(0, 240),
                durationMs: Math.max(0, Date.now() - startedAt),
              });
              throw err;
            }
          },
        }));

        let nextFollowup: HookQueuedFollowup | undefined;
        let remainingFollowups: HookQueuedFollowup[] = [];

        try {
          const execOutcome = await turnExecutor({
            sessionId,
            text: current.text,
            ...(current.images ? { images: current.images } : {}),
            tools: turnTools,
            signal: run.abortController.signal,
            emitTextDelta: (delta) => {
              if (!delta) return;
              assistantText += delta;
              handleDriverEvent(sessionId, {
                type: 'text.delta',
                turnId,
                messageId,
                delta,
              });
            },
            emitThoughtDelta: (delta) => {
              if (!delta) return;
              assistantThought += delta;
              handleDriverEvent(sessionId, {
                type: 'thought.delta',
                turnId,
                messageId,
                delta,
              });
            },
            askQuestions: async (questions, allowPartialAnswers) => {
              const reqObj: ManagedQuestionRequest = {
                requestId: `qreq_${randomBytes(8).toString('hex')}`,
                sessionId,
                ...(allowPartialAnswers !== undefined ? { allowPartialAnswers } : {}),
                questions: [...questions],
                createdAt: Date.now(),
              };
              run.pendingQuestion = reqObj;
              handleDriverEvent(sessionId, {
                type: 'question.asked',
                turnId,
                request: reqObj,
              });

              return await new Promise((resolveQ, rejectQ) => {
                const onAbort = () => {
                  run.pendingQuestion = null;
                  run.pendingQuestionResolver = null;
                  rejectQ(new Error('Turn cancelled while awaiting user answer'));
                };
                if (run.abortController.signal.aborted) {
                  onAbort();
                  return;
                }
                run.abortController.signal.addEventListener('abort', onAbort, { once: true });
                run.pendingQuestionResolver = (answerPayload) => {
                  run.abortController.signal.removeEventListener('abort', onAbort);
                  run.pendingQuestion = null;
                  run.pendingQuestionResolver = null;
                  handleDriverEvent(sessionId, {
                    type: 'question.answered',
                    requestId: reqObj.requestId,
                    action: answerPayload.action,
                    answers: answerPayload.answers,
                  });
                  resolveQ(answerPayload);
                };
              });
            },
            consumeSteers: () => {
              const drained = [...run.steers];
              run.steers.length = 0;
              return drained;
            },
          });

          const turnUsage =
            execOutcome && 'usage' in execOutcome ? normalizeTurnUsage(execOutcome.usage) : undefined;
          if (
            execOutcome &&
            'estimatedCostUsd' in execOutcome &&
            typeof execOutcome.estimatedCostUsd === 'number' &&
            Number.isFinite(execOutcome.estimatedCostUsd) &&
            execOutcome.estimatedCostUsd >= 0
          ) {
            turnCostOverrides.set(turnId, execOutcome.estimatedCostUsd);
          }

          if (run.abortController.signal.aborted) {
            pendingHookFollowupSessions.delete(sessionId);
            handleDriverEvent(sessionId, {
              type: 'turn.completed',
              turnId,
              messageId,
              text: assistantText,
              ...(assistantThought ? { thought: assistantThought } : {}),
              stopReason: 'cancelled',
              ...(turnUsage ? { usage: turnUsage } : {}),
            });
            current.resolve({
              sessionId,
              turnId,
              messageId,
              text: assistantText,
              thought: assistantThought,
              stopReason: 'cancelled',
              ...(turnUsage ? { usage: turnUsage } : {}),
            });
          } else {
            if (execOutcome && typeof execOutcome.text === 'string' && !assistantText) {
              assistantText = execOutcome.text;
              if (assistantText) {
                handleDriverEvent(sessionId, {
                  type: 'text.delta',
                  turnId,
                  messageId,
                  delta: assistantText,
                });
              }
            }
            if (execOutcome && typeof execOutcome.thought === 'string' && !assistantThought) {
              assistantThought = execOutcome.thought;
            }
            const stopReason =
              (execOutcome && typeof execOutcome.stopReason === 'string'
                ? execOutcome.stopReason
                : undefined) || 'end_turn';
            if (stopReason === 'cancelled') {
              nonAbortedTurnCompletedIds.add(turnId);
            }

            if (run.followups.length > 0) {
              nextFollowup = run.followups.shift();
              remainingFollowups = [...run.followups];
              run.followups.length = 0;
              pendingHookFollowupSessions.add(sessionId);
            } else {
              pendingHookFollowupSessions.delete(sessionId);
            }

            handleDriverEvent(sessionId, {
              type: 'turn.completed',
              turnId,
              messageId,
              text: assistantText,
              ...(assistantThought ? { thought: assistantThought } : {}),
              stopReason,
              ...(turnUsage ? { usage: turnUsage } : {}),
            });

            current.resolve({
              sessionId,
              turnId,
              messageId,
              text: assistantText,
              thought: assistantThought,
              stopReason,
              ...(turnUsage ? { usage: turnUsage } : {}),
            });
          }
        } catch (err) {
          pendingHookFollowupSessions.delete(sessionId);
          const isAbort = run.abortController.signal.aborted;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (isAbort) {
            handleDriverEvent(sessionId, {
              type: 'turn.completed',
              turnId,
              messageId,
              text: assistantText,
              ...(assistantThought ? { thought: assistantThought } : {}),
              stopReason: 'cancelled',
            });
            current.resolve({
              sessionId,
              turnId,
              messageId,
              text: assistantText,
              thought: assistantThought,
              stopReason: 'cancelled',
            });
          } else {
            handleDriverEvent(sessionId, {
              type: 'turn.failed',
              turnId,
              messageId,
              error: errMsg,
              code: 'TURN_ERROR',
            });
            current.resolve({
              sessionId,
              turnId,
              messageId,
              text: assistantText,
              thought: assistantThought,
              stopReason: 'error',
              error: errMsg,
              errorCode: 'TURN_ERROR',
            });
          }
        }

        if (!nextFollowup) {
          if (activeRuns.get(sessionId) === run) {
            activeRuns.delete(sessionId);
          }
          pendingHookFollowupSessions.delete(sessionId);
          return;
        }

        const nextTurnId = `turn_${randomBytes(10).toString('hex')}`;
        const nextRun: HookActiveRun = {
          turnId: nextTurnId,
          messageId: nextFollowup.messageId,
          promptText: nextFollowup.text,
          startedAt: Date.now(),
          abortController: new AbortController(),
          steers: [],
          followups: remainingFollowups,
          pendingQuestion: null,
          pendingQuestionResolver: null,
          completion: Promise.resolve({
            sessionId,
            turnId: nextTurnId,
            messageId: nextFollowup.messageId,
            text: '',
            thought: '',
            stopReason: 'end_turn',
          }),
        };
        activeRuns.set(sessionId, nextRun);
        run = nextRun;
        current = {
          turnId: nextTurnId,
          messageId: nextFollowup.messageId,
          text: nextFollowup.text,
          images: nextFollowup.images,
          mode: 'followup',
          resolve: nextFollowup.resolve,
          reject: nextFollowup.reject,
        };
      }
    };

    return {
      isSessionRunning(sessionId) {
        return activeRuns.has(sessionId);
      },

      getPendingQuestion(sessionId) {
        return activeRuns.get(sessionId)?.pendingQuestion ?? null;
      },

      async getActiveTurnTelemetry(sessionId) {
        const run = activeRuns.get(sessionId);
        if (!run) return null;
        const acc = inflightTurns.get(run.turnId);
        const liveToolActivity =
          (await factoryCtx.getLiveToolActivity?.(sessionId, undefined, {
            includeRecentFiles: true,
          })) ?? null;
        return {
          sessionId,
          turnId: run.turnId,
          messageId: run.messageId,
          promptText: run.promptText,
          startedAt: run.startedAt,
          elapsedMs: Math.max(0, Date.now() - run.startedAt),
          phase: 'thinking',
          accumulatedThought: acc?.thought ?? '',
          accumulatedText: acc?.text ?? '',
          completedTools: [],
          liveToolActivity,
        };
      },

      async submitInput(sessionId, text, submitOpts) {
        const mode: ManagedInputMode = submitOpts?.mode ?? 'auto';
        const messageId = submitOpts?.messageId ?? `mmsg_${randomBytes(12).toString('hex')}`;
        const running = activeRuns.get(sessionId);

        if (running) {
          if (mode === 'followup') {
            let resolveFollowup!: (res: ManagedTurnCompletion) => void;
            let rejectFollowup!: (err: unknown) => void;
            const completion = new Promise<ManagedTurnCompletion>((res, rej) => {
              resolveFollowup = res;
              rejectFollowup = rej;
            });
            running.followups.push({
              text,
              ...(submitOpts?.images ? { images: submitOpts.images } : {}),
              messageId,
              resolve: resolveFollowup,
              reject: rejectFollowup,
            });
            handleDriverEvent(sessionId, {
              type: 'steer.accepted',
              messageId,
              text,
              mode: 'followup',
            });
            return {
              accepted: true,
              action: 'queued_followup',
              sessionId,
              messageId,
              completion,
            };
          }

          running.steers.push(text);
          handleDriverEvent(sessionId, {
            type: 'steer.accepted',
            messageId,
            text,
            mode: 'steer',
          });
          return {
            accepted: true,
            action: 'steered',
            sessionId,
            turnId: running.turnId,
            messageId,
            completion: running.completion,
          };
        }

        const turnId = `turn_${randomBytes(10).toString('hex')}`;
        let resolveTurn!: (res: ManagedTurnCompletion) => void;
        let rejectTurn!: (err: unknown) => void;
        const completion = new Promise<ManagedTurnCompletion>((res, rej) => {
          resolveTurn = res;
          rejectTurn = rej;
        });

        const run: HookActiveRun = {
          turnId,
          messageId,
          promptText: text,
          startedAt: Date.now(),
          abortController: new AbortController(),
          steers: [],
          followups: [],
          pendingQuestion: null,
          pendingQuestionResolver: null,
          completion,
        };
        activeRuns.set(sessionId, run);

        void runLoop(
          sessionId,
          {
            turnId,
            messageId,
            text,
            ...(submitOpts?.images ? { images: submitOpts.images } : {}),
            mode: mode === 'followup' ? 'followup' : 'prompt',
            resolve: resolveTurn,
            reject: rejectTurn,
          },
          run,
        );

        return {
          accepted: true,
          action: 'started',
          sessionId,
          turnId,
          messageId,
          completion,
        };
      },

      async cancelSession(sessionId) {
        const running = activeRuns.get(sessionId);
        if (!running) return false;
        const dropped = running.followups.splice(0, running.followups.length);
        for (const f of dropped) {
          f.resolve({
            sessionId,
            turnId: running.turnId,
            messageId: f.messageId,
            text: '',
            thought: '',
            stopReason: 'cancelled',
          });
        }
        pendingHookFollowupSessions.delete(sessionId);
        running.abortController.abort(new Error('Cancelled by user'));
        return true;
      },

      async answerQuestion(sessionId, requestId, payload) {
        const running = activeRuns.get(sessionId);
        if (
          !running?.pendingQuestion ||
          running.pendingQuestion.requestId !== requestId ||
          !running.pendingQuestionResolver
        ) {
          return { ok: false };
        }
        running.pendingQuestionResolver({
          action: payload.action,
          answers: payload.answers,
        });
        return { ok: true };
      },

      async close() {
        for (const [sid, running] of activeRuns.entries()) {
          const dropped = running.followups.splice(0, running.followups.length);
          for (const f of dropped) {
            f.resolve({
              sessionId: sid,
              turnId: running.turnId,
              messageId: f.messageId,
              text: '',
              thought: '',
              stopReason: 'cancelled',
            });
          }
          running.abortController.abort(new Error('ManagedAgentHost closing'));
        }
        activeRuns.clear();
        pendingHookFollowupSessions.clear();
      },
    };
  };

  turnDriver = hooks?.turnExecutor
    ? createHookTurnDriver(hooks.turnExecutor)
    : new ManagedFxDriver({
        durability,
        agentName: 'hi0-managed',
        tools: wrappedDriverTools,
        effortPolicy,
        fetchImpl: options.fetchImpl,
        ...(options.heartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
          : {}),
        getLiveToolActivity: (sessionId, activeToolName, activityOptions) =>
          factoryCtx.getLiveToolActivity?.(sessionId, activeToolName, activityOptions) ?? null,
        getSessionBudgetState: (sessionId) => {
          const sess = store.getSession(sessionId);
          if (!sess) return null;
          return {
            maxSteps: sess.budget?.maxSteps ?? null,
            maxSpendUsd: sess.budget?.maxSpendUsd ?? null,
            currentSteps: sess.stepCount ?? 0,
            currentSpendUsd: sess.estimatedCostUsd ?? null,
          };
        },
        onSessionBudgetUpdated: (sessionId, budget) => {
          store.updateSessionBudget(sessionId, budget, true);
        },
        resolveProviderConfig: resolveSessionProviderConfig,
        oauthCoordinator,
        onOAuthCredentialsRefreshed: persistRefreshedOAuth,
        instructions: ({ sessionId }) => {
          const sess = store.getSession(sessionId);
          const blueprint = sess ? store.getAgent(sess.agentId) : store.getAgent();
          const linked = factoryCtx.getLinkedProjectPaths?.() ?? [];
          let pinnedUserContext = pinnedUserContextBySession.get(sessionId);
          if (pinnedUserContext === undefined) {
            pinnedUserContext = buildCurrentUserContextBlock();
            pinnedUserContextBySession.set(sessionId, pinnedUserContext);
          }
          return composeManagedAgentInstructions({
            workspaceRoot: '/workspace',
            linkedProjectPaths: linked,
            ...(pinnedUserContext ? { userContextBlock: pinnedUserContext } : {}),
            ...(blueprint && !blueprint.isBuiltin && blueprint.systemPrompt.trim()
              ? { extraInstructions: blueprint.systemPrompt }
              : {}),
          });
        },
        emitEvent: (sessionId, payload) => {
          handleDriverEvent(sessionId, payload);
        },
      });

  const buildLiveSnapshotMetadata = async (
    sessionId: string,
    snapOpts?: { includeRecentMessages?: boolean },
  ): Promise<ManagedLiveExecutionSnapshot> => {
    const sess = store.getSession(sessionId);
    const recentMessages =
      snapOpts?.includeRecentMessages !== false ? store.listRecentMessages(sessionId, 6) : [];
    const isRunning = turnDriver.isSessionRunning(sessionId);
    const activeTurn = await turnDriver.getActiveTurnTelemetry(sessionId);
    return {
      sessionId,
      ...(sess?.title ? { sessionTitle: sess.title } : {}),
      isRunning,
      recentMessages,
      activeTurn,
      stageFrame: null,
    };
  };

  const captureStageFrame = async (sessionId: string) => {
    return (
      (await hooks?.captureStageFrame?.(sessionId)) ??
      (await factoryCtx.captureStageFrame?.(sessionId)) ??
      null
    );
  };

  const buildLiveSnapshot = async (
    sessionId: string,
    snapOpts?: { includeStageFrame?: boolean; includeRecentMessages?: boolean },
  ): Promise<ManagedLiveExecutionSnapshot> => {
    const metadata = await buildLiveSnapshotMetadata(sessionId, snapOpts);
    if (snapOpts?.includeStageFrame === false) {
      return metadata;
    }
    const stageFrame = await captureStageFrame(sessionId);
    return {
      ...metadata,
      stageFrame,
    };
  };

  const sidecarPersistQueues = new Map<string, Promise<void>>();

  const enqueueSidecarPersistence = (
    sessionId: string,
    task: () => void,
  ): Promise<void> => {
    const prev = sidecarPersistQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => {
        if (storeClosed) return;
        task();
      });
    sidecarPersistQueues.set(sessionId, next);
    void next.finally(() => {
      if (sidecarPersistQueues.get(sessionId) === next) {
        sidecarPersistQueues.delete(sessionId);
      }
    });
    return next;
  };

  const duplexSidecar = new ManagedDuplexSidecar({
    fetchImpl: options.fetchImpl,
    resolveProviderConfig: resolveSessionProviderConfig,
    oauthCoordinator,
    onOAuthCredentialsRefreshed: persistRefreshedOAuth,
    buildSnapshot: buildLiveSnapshot,
    captureStageFrame,
    emitEvent: (sessionId, payload) => {
      handleDriverEvent(sessionId, payload);
    },
    onCompleted: (outcome) =>
      enqueueSidecarPersistence(outcome.sessionId, () => {
        if (!store.getSession(outcome.sessionId)) return;
        const workerBusy = turnDriver.isSessionRunning(outcome.sessionId);
        store.appendMessages([
          {
            id: `mmsg_ask_u_${outcome.queryId}`,
            sessionId: outcome.sessionId,
            role: 'user',
            text: outcome.question,
            mode: 'ask',
            sidecar: true,
            queryId: outcome.queryId,
            updateSessionPreview: !workerBusy,
          },
          {
            id: `mmsg_ask_a_${outcome.queryId}`,
            sessionId: outcome.sessionId,
            role: 'assistant',
            text: outcome.answer,
            mode: 'ask',
            sidecar: true,
            queryId: outcome.queryId,
            stopReason: 'sidecar',
            updateSessionPreview: !workerBusy,
          },
        ]);
      }),
  });

  const maybeSyncCatalogInBackground = (force = false): Promise<void> => {
    const cached = store.loadExternalCatalogCache();
    const freshEnough =
      !force &&
      cached &&
      Date.now() - cached.updatedAt < EXTERNAL_CATALOG_CACHE_TTL_MS &&
      cached.models.length > 0;
    if (freshEnough || closed) {
      return Promise.resolve();
    }
    return syncExternalModelCatalog({
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      timeoutMs: 4_000,
      force,
    })
      .then((synced) => {
        if (synced && !closed) {
          try {
            store.saveExternalCatalogCache(synced);
          } catch {
            // Ignore write if store closed mid-flight
          }
        }
      })
      .catch(() => undefined);
  };

  const sharedProviderOps = createSharedManagedProviderOps({
    presets: MANAGED_PROVIDER_PRESETS,
    hooks,
    fetchImpl: options.fetchImpl,
    oauthCoordinator,
    getActiveProvider: () => store.getPublicConfig().activeProvider,
    getPublicConfig: () => store.getPublicConfig(),
    syncCatalog: async (refresh) => {
      if (refresh) {
        await maybeSyncCatalogInBackground(true);
      } else {
        void maybeSyncCatalogInBackground(false);
      }
    },
    getProviderProbeState: (targetProvider) => {
      const saved = store.getProviderCredentials(targetProvider);
      return {
        preset: getManagedProviderPreset(targetProvider),
        protocol: saved.protocol,
        model: saved.model,
        baseUrl: saved.baseUrl,
        apiKey: saved.apiKey,
        oauthConnected: Boolean(saved.oauth?.accessToken),
        oauthCredentials: saved.oauth
          ? {
              accessToken: saved.oauth.accessToken,
              ...(saved.oauth.refreshToken ? { refreshToken: saved.oauth.refreshToken } : {}),
              ...(saved.oauth.accountLabel ? { accountId: saved.oauth.accountLabel } : {}),
              ...(saved.oauth.expiresAt !== undefined ? { expiresAt: saved.oauth.expiresAt } : {}),
            }
          : null,
      };
    },
    saveRefreshedOAuthCredentials: (targetProvider, refreshed) => {
      if (targetProvider === 'codex' || targetProvider === 'grok') {
        persistRefreshedOAuth(targetProvider, refreshed);
        return;
      }
      const saved = store.getProviderCredentials(targetProvider);
      store.setOAuthCredentials(targetProvider, {
        accessToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.accountId || saved.oauth?.accountLabel
          ? { accountLabel: refreshed.accountId ?? saved.oauth?.accountLabel }
          : {}),
        ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
        setActive: false,
        source: 'refresh',
      });
    },
    recordProbeResult: (targetProvider, result) => {
      if (result.fromHook && !result.ok) {
        return store.getPublicConfig();
      }
      return store.recordProviderProbe(targetProvider, {
        ...(result.models && result.models.length > 0 && result.modelInfos
          ? { models: result.models, modelInfos: result.modelInfos }
          : {}),
        ...(result.ok && result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
      });
    },
    startNativeOAuth: async (providerId, mode) => {
      const started = await oauthManager.start(providerId, mode ? { mode } : {});
      return formatOAuthStartResult(providerId, started);
    },
    saveHookOAuthAuthorized: (providerId, accountLabel) => {
      const accessToken = `oauth_hook_token_${randomBytes(8).toString('hex')}`;
      const label = accountLabel ?? `${providerId}-plan`;
      store.setOAuthCredentials(providerId, {
        accessToken,
        accountLabel: label,
        setActive: true,
        source: 'sign_in',
      });
      oauthCoordinator.setCredentials(
        providerId,
        { accessToken, accountId: label },
        { source: 'sign_in' },
      );
    },
    completeNativeOAuth: async (input) => {
      const completed = await oauthManager.complete(input.flowId, {
        ...(input.callbackUrl ? { callbackAddress: input.callbackUrl } : {}),
      });
      return {
        ok: true,
        status: completed.status,
        provider: completed.providerId,
        providerId: completed.providerId,
        accountLabel:
          completed.accountId ??
          (completed.status === 'authorized' ? `${completed.providerId}-plan` : null),
        config: store.getPublicConfig(),
      };
    },
    clearOAuth: async (providerId) => {
      await oauthManager.disconnect(providerId);
    },
  });

  return {
    getPresets: () => MANAGED_PROVIDER_PRESETS,
    getPublicConfig: () => store.getPublicConfig(),
    isConfigured: () => Boolean(hooks?.turnExecutor) || store.isProviderConfigured(),

    async updateProviderConfig(patch) {
      let targetProvider: ManagedProviderId;
      if (patch.profileId && patch.profileId.trim()) {
        const rawPid = patch.profileId.trim();
        targetProvider = isValidManagedProviderId(rawPid)
          ? rawPid
          : mintCustomProfileId(rawPid, patch.label);
      } else {
        targetProvider =
          patch.provider ?? patch.activeProvider ?? store.getPublicConfig().activeProvider;
      }
      if (!isValidManagedProviderId(targetProvider)) {
        throw new Error(`Unsupported managed provider: ${String(targetProvider)}`);
      }
      if (patch.effortMode !== undefined && !isValidManagedEffortMode(patch.effortMode)) {
        throw new Error(`Invalid effortMode: ${String(patch.effortMode)}`);
      }
      const nextActive =
        patch.activeProvider ??
        (patch.setActive !== false &&
        (patch.provider !== undefined || patch.profileId !== undefined)
          ? targetProvider
          : undefined);

      return store.updateProviderConfig({
        provider: targetProvider,
        ...(nextActive !== undefined ? { activeProvider: nextActive } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.protocol !== undefined
          ? { protocol: normalizeRelayProtocol(patch.protocol, targetProvider) }
          : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.apiKey !== undefined ? { apiKey: patch.apiKey } : {}),
        ...(patch.clearApiKey === true ? { clearApiKey: true } : {}),
        ...(patch.effortMode !== undefined ? { effortMode: patch.effortMode } : {}),
      });
    },

    async upsertCustomProfile(input) {
      return store.upsertCustomProfile(input);
    },

    async deleteProvider(providerId) {
      if (!isValidManagedProviderId(providerId)) {
        throw new Error(`Unsupported managed provider: ${String(providerId)}`);
      }
      if (providerId === 'codex' || providerId === 'grok') {
        await oauthManager.disconnect(providerId).catch(() => undefined);
      }
      return store.deleteProvider(providerId);
    },

    ...sharedProviderOps,

    listSessions(limit = 50) {
      return store.listSessions({ limit });
    },

    getActiveSession() {
      return store.getActiveSession();
    },

    createSession(input) {
      const provider =
        input?.provider && isValidManagedProviderId(input.provider) ? input.provider : undefined;
      const created = store.createSession({
        ...(input?.title ? { title: input.title } : {}),
        ...(input?.agentId ? { agentId: input.agentId } : {}),
        ...(provider ? { provider } : {}),
        ...(input?.model ? { model: input.model } : {}),
        ...(input?.budget ? { budget: input.budget } : {}),
      });
      existingSessionIds.add(created.id);
      return store.getSessionDetail(created.id)!;
    },

    getSession(sessionId) {
      return store.getSessionDetail(sessionId);
    },

    renameSession(sessionId, title) {
      return store.renameSession(sessionId, title);
    },

    updateSessionBudget(sessionId, budget) {
      return store.updateSessionBudget(sessionId, budget, true);
    },

    async deleteSession(sessionId) {
      if (!store.getSession(sessionId)) {
        existingSessionIds.delete(sessionId);
        clearPendingScreenshotsForSession(sessionId);
        return false;
      }
      existingSessionIds.delete(sessionId);
      pinnedUserContextBySession.delete(sessionId);
      clearPendingScreenshotsForSession(sessionId);
      await turnDriver.cancelSession(sessionId);
      if (tempScreenshotsRootDir && screenshotStore) {
        screenshotStore.deleteSessionScreenshots(sessionId);
      }
      const deleted = store.deleteSession(sessionId);
      existingSessionIds.delete(sessionId);
      return deleted;
    },

    readStepScreenshot(sessionId, filename) {
      return screenshotStore?.readStepScreenshot(sessionId, filename) ?? null;
    },

    async askSession(sessionId, question, askOptions): Promise<ManagedAskResponse> {
      const existing = store.getSession(sessionId);
      if (!existing) {
        const err = new Error(`Session not found: ${sessionId}`) as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      }
      const cleanQuestion = question.trim();
      if (!cleanQuestion) {
        const err = new Error('Non-empty text or question is required for ask.') as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }

      if (hooks?.sidecarExecutor) {
        const startedAt = Date.now();
        const queryId = `ask_${randomBytes(10).toString('hex')}`;
        const isRunning = turnDriver.isSessionRunning(sessionId);
        const activeTurn = await turnDriver.getActiveTurnTelemetry(sessionId);
        const liveToolActivity =
          (await factoryCtx.getLiveToolActivity?.(sessionId, undefined, {
            includeRecentFiles: true,
          })) ?? null;
        const stageFrame =
          askOptions?.includeStageFrame !== false ? await captureStageFrame(sessionId) : null;

        handleDriverEvent(sessionId, {
          type: 'sidecar.started',
          queryId,
          question: cleanQuestion,
          ...(activeTurn?.turnId ? { activeTurnId: activeTurn.turnId } : {}),
        });

        const abortController = new AbortController();
        const onParentAbort = () => abortController.abort();
        if (askOptions?.signal) {
          if (askOptions.signal.aborted) abortController.abort();
          else askOptions.signal.addEventListener('abort', onParentAbort, { once: true });
        }

        let answer = '';
        try {
          const out = await hooks.sidecarExecutor({
            sessionId,
            queryId,
            question: cleanQuestion,
            isRunning,
            recentMessages: store.listRecentMessages(sessionId, 6),
            liveToolActivity,
            stageFrame,
            ...(askOptions?.images ? { images: askOptions.images } : {}),
            signal: abortController.signal,
            emitDelta: (delta) => {
              if (!delta) return;
              answer += delta;
              handleDriverEvent(sessionId, {
                type: 'sidecar.delta',
                queryId,
                delta,
              });
            },
          });
          const returnedText =
            typeof out === 'string'
              ? out
              : out && typeof out.answer === 'string'
                ? out.answer
                : '';
          if (returnedText && !answer) {
            answer = returnedText;
            handleDriverEvent(sessionId, {
              type: 'sidecar.delta',
              queryId,
              delta: returnedText,
            });
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          handleDriverEvent(sessionId, {
            type: 'sidecar.failed',
            queryId,
            error: errMsg,
          });
          throw err;
        } finally {
          if (askOptions?.signal) {
            askOptions.signal.removeEventListener('abort', onParentAbort);
          }
        }

        const durationMs = Math.max(1, Date.now() - startedAt);
        await enqueueSidecarPersistence(sessionId, () => {
          if (!store.getSession(sessionId)) return;
          const workerBusy = turnDriver.isSessionRunning(sessionId);
          store.appendMessages([
            {
              id: `mmsg_ask_u_${queryId}`,
              sessionId,
              role: 'user',
              text: cleanQuestion,
              mode: 'ask',
              sidecar: true,
              queryId,
              updateSessionPreview: !workerBusy,
            },
            {
              id: `mmsg_ask_a_${queryId}`,
              sessionId,
              role: 'assistant',
              text: answer,
              mode: 'ask',
              sidecar: true,
              queryId,
              stopReason: 'sidecar',
              updateSessionPreview: !workerBusy,
            },
          ]);
        });

        handleDriverEvent(sessionId, {
          type: 'sidecar.completed',
          queryId,
          question: cleanQuestion,
          answer,
          durationMs,
        });

        return {
          ok: true,
          accepted: true,
          mode: 'ask',
          queryId,
          question: cleanQuestion,
          answer,
          durationMs,
          ...(activeTurn?.turnId ? { activeTurnId: activeTurn.turnId } : {}),
          session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId) ?? existing,
        };
      }

      const driverImages: ManagedInputImage[] | undefined = askOptions?.images?.map((img) => ({
        mimeType: img.mimeType,
        data: img.data,
      }));

      const outcome = await duplexSidecar.askWhileRunning({
        sessionId,
        question: cleanQuestion,
        ...(driverImages ? { images: driverImages } : {}),
        ...(askOptions?.includeStageFrame !== undefined
          ? { includeStageFrame: askOptions.includeStageFrame }
          : {}),
        ...(askOptions?.signal ? { signal: askOptions.signal } : {}),
      });

      return {
        ok: true,
        accepted: true,
        mode: 'ask',
        queryId: outcome.queryId,
        question: outcome.question,
        answer: outcome.answer,
        durationMs: outcome.durationMs,
        ...(outcome.activeTurnId ? { activeTurnId: outcome.activeTurnId } : {}),
        session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId) ?? existing,
      };
    },

    async submitInput(sessionId, text, submitOptions) {
      const existing = store.getSession(sessionId);
      if (!existing) {
        const err = new Error(`Session not found: ${sessionId}`) as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      }

      const requestedMode: ManagedInputMode = submitOptions?.mode ?? 'auto';
      const isRunning = turnDriver.isSessionRunning(sessionId);

      const shouldRouteToSidecarAsk =
        requestedMode === 'ask' ||
        (requestedMode === 'auto' &&
          submitOptions?.autoRouteAsk === true &&
          isRunning &&
          classifyRunningInputIntent(text) === 'ask');

      if (shouldRouteToSidecarAsk) {
        const asked = await this.askSession(sessionId, text, {
          ...(submitOptions?.images ? { images: submitOptions.images } : {}),
          ...(submitOptions?.includeStageFrame !== undefined
            ? { includeStageFrame: submitOptions.includeStageFrame }
            : {}),
        });
        return {
          accepted: true,
          mode: 'ask',
          queryId: asked.queryId,
          question: asked.question,
          answer: asked.answer,
          durationMs: asked.durationMs,
          ...(asked.activeTurnId ? { activeTurnId: asked.activeTurnId } : {}),
          session: asked.session,
        };
      }

      store.setActiveSessionId(sessionId);

      const anyRunning = activeTurnIds.size > 0 || activeTurnSessions.size > 0 || isRunning;
      const isFutureScheduled =
        typeof submitOptions?.scheduledFor === 'number' &&
        Number.isFinite(submitOptions.scheduledFor) &&
        submitOptions.scheduledFor > Date.now();

      const shouldEnqueue =
        isFutureScheduled ||
        (anyRunning && requestedMode === 'prompt') ||
        (anyRunning && !isRunning && requestedMode === 'auto');

      const driverImages: ManagedInputImage[] | undefined = submitOptions?.images?.map((img) => ({
        mimeType: img.mimeType,
        data: img.data,
      }));

      if (shouldEnqueue) {
        const task = store.enqueueTask({
          sessionId,
          prompt: text,
          priority: submitOptions?.priority,
          scheduledFor: submitOptions?.scheduledFor ?? null,
        });
        if (driverImages && driverImages.length > 0) {
          if (queuedTaskImagesById.size >= 32) {
            const oldestKey = queuedTaskImagesById.keys().next().value;
            if (oldestKey) queuedTaskImagesById.delete(oldestKey);
          }
          queuedTaskImagesById.set(task.id, driverImages);
        }
        return {
          accepted: true,
          mode: 'queued',
          queued: true,
          task,
          session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId) ?? existing,
        };
      }
      const messageId = `mmsg_${randomBytes(12).toString('hex')}`;

      if (!isRunning) {
        activeTurnSessions.add(sessionId);
        const userMsg = store.appendMessage({
          id: messageId,
          sessionId,
          role: 'user',
          text,
          mode: requestedMode === 'followup' ? 'followup' : requestedMode === 'steer' ? 'steer' : 'prompt',
        });
        persistedUserMessages.set(messageId, userMsg);

        const activeCreds = store.getProviderCredentials();
        store.updateSession(sessionId, {
          status: 'running',
          provider: activeCreds.provider,
          model: activeCreds.model,
          pendingQuestion: null,
          emitEvent: false,
        });
      }

      let submitted;
      try {
        submitted = await turnDriver.submitInput(sessionId, text, {
          mode: requestedMode,
          ...(driverImages ? { images: driverImages } : {}),
          messageId,
        });
      } catch (err) {
        if (!isRunning) {
          activeTurnSessions.delete(sessionId);
          store.updateSession(sessionId, {
            status: 'error',
            pendingQuestion: null,
            emitEvent: true,
          });
        }
        throw err;
      }

      if (submitted.action === 'started' || submitted.action === 'queued_followup') {
        void submitted.completion
          .catch((err) => {
            const errorMsg = err instanceof Error ? err.message : String(err);
            try {
              if (submitted.turnId) {
                activeTurnIds.delete(submitted.turnId);
                inflightTurns.delete(submitted.turnId);
              }
              persistedUserMessages.delete(submitted.messageId);
              activeTurnSessions.delete(sessionId);
              const current = store.getSession(sessionId);
              if (
                current &&
                (current.status === 'running' ||
                  current.status === 'waiting_question' ||
                  current.status === 'waiting_human')
              ) {
                store.updateSession(sessionId, {
                  status: 'error',
                  pendingQuestion: null,
                  lastMessagePreview: errorMsg,
                  emitEvent: true,
                });
              }
              factoryCtx.onTurnFinished({
                sessionId,
                hasRemainingActiveTurns: activeTurnIds.size > 0,
              });
            } catch {
              // Best-effort cleanup on unexpected completion rejection
            }
          })
          .finally(() => {
            persistedUserMessages.delete(submitted.messageId);
          });
      }

      if (submitted.action === 'steered') {
        store.appendMessage({
          id: submitted.messageId,
          sessionId,
          role: 'user',
          text,
          mode: 'steer',
        });
        return {
          accepted: true,
          mode: 'steer',
          session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId)!,
        };
      }

      if (submitted.action === 'queued_followup') {
        const queuedMsg = store.appendMessage({
          id: submitted.messageId,
          sessionId,
          role: 'user',
          text,
          mode: 'followup',
        });
        persistedUserMessages.set(submitted.messageId, queuedMsg);
        return {
          accepted: true,
          mode: 'followup',
          session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId)!,
        };
      }

      return {
        accepted: true,
        mode: 'prompt',
        session: store.getSessionDetail(sessionId) ?? store.getSession(sessionId)!,
      };
    },

    async steerSession(sessionId, text) {
      return await this.submitInput(sessionId, text, { mode: 'steer' });
    },

    async cancelSession(sessionId) {
      const existing = store.getSession(sessionId);
      if (!existing) return null;
      const wasRunning = await turnDriver.cancelSession(sessionId);
      if (wasRunning) {
        return store.updateSession(sessionId, {
          status: 'cancelled',
          pendingQuestion: null,
          emitEvent: false,
        });
      }
      if (
        existing.status === 'running' ||
        existing.status === 'waiting_question' ||
        existing.status === 'waiting_human'
      ) {
        return store.updateSession(sessionId, {
          status: 'cancelled',
          pendingQuestion: null,
          emitEvent: true,
        });
      }
      return existing;
    },

    async answerQuestion(sessionId, input) {
      const existing = store.getSession(sessionId);
      if (!existing) {
        return { resolved: false, session: null };
      }
      const res = await turnDriver.answerQuestion(sessionId, input.requestId, {
        action: input.action === 'declined' ? 'declined' : 'answered',
        answers: input.answers ?? {},
      });
      if (!res.ok) {
        return { resolved: false, session: existing };
      }
      return { resolved: true, session: store.getSession(sessionId) };
    },

    listEventsAfter(afterSeq, sessionId) {
      return store.listEventsAfter(afterSeq, sessionId);
    },

    subscribeEvents(listener) {
      return store.subscribe(listener);
    },

    notifyWaitingHuman(sessionId, waiting) {
      const cur = store.getSession(sessionId);
      if (!cur) return;
      const nextStatus: ManagedSessionStatus = waiting
        ? 'waiting_human'
        : turnDriver.isSessionRunning(sessionId)
          ? 'running'
          : 'idle';
      if (cur.status !== nextStatus) {
        store.updateSession(sessionId, {
          status: nextStatus,
          emitEvent: true,
        });
      }
    },

    resolveLiveVoiceCredentials(sessionId) {
      if (sessionId) {
        const sess = store.getSession(sessionId);
        if (sess) {
          const sessCreds = store.getProviderCredentials(sess.provider);
          if (
            (sess.provider === 'gemini' || isNativeGoogleGeminiUrl(sessCreds.baseUrl)) &&
            sessCreds.apiKey?.trim()
          ) {
            return {
              apiKey: sessCreds.apiKey.trim(),
              baseUrl: sessCreds.baseUrl,
            };
          }
        }
      }
      const geminiCreds = store.getProviderCredentials('gemini');
      if (geminiCreds.apiKey?.trim()) {
        return {
          apiKey: geminiCreds.apiKey.trim(),
          baseUrl: geminiCreds.baseUrl,
        };
      }
      const pub = store.getPublicConfig();
      for (const profile of pub.customProfiles ?? []) {
        const pid = (profile.id || profile.profileId) as ManagedProviderId;
        if (!pid || !isValidManagedProviderId(pid)) continue;
        const c = store.getProviderCredentials(pid);
        if (isNativeGoogleGeminiUrl(c.baseUrl) && c.apiKey?.trim()) {
          return {
            apiKey: c.apiKey.trim(),
            baseUrl: c.baseUrl,
          };
        }
      }
      const envKey =
        process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || '';
      if (envKey) {
        return { apiKey: envKey };
      }
      return null;
    },

    async getLiveExecutionSnapshot(sessionId, snapOpts) {
      return await buildLiveSnapshot(sessionId, snapOpts);
    },

    async synthesizeIntelligentUi(sessionId, synthOpts) {
      const providerConfigOverride = resolveSynthesisProviderConfig(sessionId);
      if (!providerConfigOverride) {
        throw new Error('No frontier model provider is configured for Intelligent UI synthesis.');
      }
      return await duplexSidecar.synthesizeIntelligentUi({
        ...synthOpts,
        sessionId,
        providerConfigOverride,
      });
    },

    appendLiveMessage(sessionId, input) {
      const existing = store.getSession(sessionId);
      if (!existing) return;
      const cleanText = redactSecretText(input.text).trim();
      if (!cleanText) return;
      const workerBusy = turnDriver.isSessionRunning(sessionId);
      store.appendMessage({
        id: `mmsg_live_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        role: input.role,
        text: cleanText,
        updateSessionPreview: !workerBusy,
      });
      const rawTitleHint =
        (input.titleHint || (input.role === 'user' ? cleanText : ''))
          .replace(/```[\s\S]*?```/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      const candidateTitle = redactSecretText(rawTitleHint).trim().slice(0, 64);
      if (
        candidateTitle &&
        (existing.title === 'Live Voice' || existing.title === 'New Session' || !existing.title.trim())
      ) {
        store.renameSession(sessionId, candidateTitle);
      } else {
        store.updateSession(sessionId, {
          status: existing.status,
          emitEvent: true,
        });
      }
    },

    getUserContextBlock(fallbackLocale?: string | null): string {
      return buildCurrentUserContextBlock(fallbackLocale);
    },

    searchHistory(searchOpts?: {
      query?: string;
      days?: number;
      limit?: number;
      excludeSessionId?: string;
    }): ManagedHistoryRecallItem[] {
      return store.searchMessageHistory(searchOpts);
    },

    updateUserProfile(input: {
      action: 'remember' | 'forget';
      fact: string;
    }): RememberUserProfileResult | ForgetUserProfileResult {
      const profileDir = resolvePrivateProfileDir();
      if (!profileDir) {
        return {
          ok: false,
          ...(input.action === 'forget' ? { removed: [] } : { added: false }),
          entries: [],
          path: '',
        };
      }
      return input.action === 'forget'
        ? forgetUserProfileFact(profileDir, input.fact)
        : rememberUserProfileFact(profileDir, input.fact);
    },

    listQueuedTasks(listOpts) {
      return store.listQueuedTasks(listOpts);
    },

    getQueuedTask(taskId) {
      return store.getQueuedTask(taskId);
    },

    enqueueTask(input) {
      return store.enqueueTask(input);
    },

    updateQueuedTask(taskId, patch) {
      return store.updateQueuedTask(taskId, patch);
    },

    deleteQueuedTask(taskId) {
      queuedTaskImagesById.delete(taskId);
      return store.deleteQueuedTask(taskId);
    },

    claimNextReadyTask(now) {
      return store.claimNextReadyTask(now);
    },

    hasPendingTaskForSchedule(scheduleId) {
      return store.hasPendingTaskForSchedule(scheduleId);
    },

    listSchedules(listOpts) {
      return store.listSchedules(listOpts);
    },

    getSchedule(scheduleId) {
      return store.getSchedule(scheduleId);
    },

    listDueSchedules(now) {
      return store.listDueSchedules(now);
    },

    createSchedule(input) {
      return store.createSchedule(input);
    },

    updateSchedule(scheduleId, patch) {
      return store.updateSchedule(scheduleId, patch);
    },

    markScheduleDispatched(scheduleId, info) {
      return store.markScheduleDispatched(scheduleId, info);
    },

    promoteSchedule(scheduleId, input) {
      return store.promoteSchedule(scheduleId, input);
    },

    deleteSchedule(scheduleId) {
      return store.deleteSchedule(scheduleId);
    },

    hasActiveTurn() {
      return activeTurnIds.size > 0 || activeTurnSessions.size > 0;
    },

    getRunningSessionId() {
      for (const sid of activeTurnSessions) {
        return sid;
      }
      return null;
    },

    async startQueuedTaskTurn(sessionId, prompt, taskId) {
      const existing = store.getSession(sessionId);
      if (!existing) {
        if (taskId) queuedTaskImagesById.delete(taskId);
        throw new Error(`Session not found: ${sessionId}`);
      }
      const queuedImages = taskId ? queuedTaskImagesById.get(taskId) : undefined;
      if (taskId) queuedTaskImagesById.delete(taskId);
      store.setActiveSessionId(sessionId);
      const messageId = `mmsg_${randomBytes(12).toString('hex')}`;
      activeTurnSessions.add(sessionId);
      try {
        const userMsg = store.appendMessage({
          id: messageId,
          sessionId,
          role: 'user',
          text: prompt,
          mode: 'prompt',
        });
        persistedUserMessages.set(messageId, userMsg);
        const activeCreds = store.getProviderCredentials();
        store.updateSession(sessionId, {
          status: 'running',
          provider: activeCreds.provider,
          model: activeCreds.model,
          pendingQuestion: null,
          emitEvent: false,
        });
        const submitted = await turnDriver.submitInput(sessionId, prompt, {
          mode: 'prompt',
          ...(queuedImages ? { images: queuedImages } : {}),
          messageId,
        });
        if (submitted.action === 'started' || submitted.action === 'queued_followup') {
          void submitted.completion
            .catch((err) => {
              const errorMsg = err instanceof Error ? err.message : String(err);
              try {
                if (submitted.turnId) {
                  activeTurnIds.delete(submitted.turnId);
                  inflightTurns.delete(submitted.turnId);
                }
                persistedUserMessages.delete(submitted.messageId);
                activeTurnSessions.delete(sessionId);
                const current = store.getSession(sessionId);
                if (
                  current &&
                  (current.status === 'running' ||
                    current.status === 'waiting_question' ||
                    current.status === 'waiting_human')
                ) {
                  store.updateSession(sessionId, {
                    status: 'error',
                    pendingQuestion: null,
                    lastMessagePreview: errorMsg,
                    emitEvent: true,
                  });
                }
                factoryCtx.onTurnFinished({
                  sessionId,
                  hasRemainingActiveTurns: activeTurnIds.size > 0,
                });
              } catch {
                // Best-effort cleanup on unexpected completion rejection
              }
            })
            .finally(() => {
              persistedUserMessages.delete(submitted.messageId);
            });
        }
      } catch (err) {
        activeTurnSessions.delete(sessionId);
        persistedUserMessages.delete(messageId);
        try {
          store.updateSession(sessionId, {
            status: 'error',
            pendingQuestion: null,
            emitEvent: true,
          });
        } catch {
          // Session may have been deleted concurrently or store may be unavailable
        }
        throw err;
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      activeTurnSessions.clear();
      pendingHookFollowupSessions.clear();
      existingSessionIds.clear();
      await duplexSidecar.close();
      await Promise.allSettled(Array.from(sidecarPersistQueues.values()));
      sidecarPersistQueues.clear();
      await turnDriver.close();
      await worldInstance.close();
      storeClosed = true;
      store.close();
      if (tempScreenshotsRootDir) {
        try {
          rmSync(tempScreenshotsRootDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of temp screenshot dir
        }
        tempScreenshotsRootDir = null;
      }
      try {
        db.close();
      } catch {
        // Already closed
      }
    },
  };
}
