import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { runPhasedTeardown } from './lifecycle.js';
import {
  AdaptiveEffortPolicy,
  buildStructuredCompactionSummary,
  classifyRunningInputIntent,
  composeManagedAgentInstructions,
  createSqliteDurability,
  estimateUsageCostUsd,
  EXTERNAL_CATALOG_CACHE_TTL_MS,
  forgetUserProfileFact,
  formatCompactionHandoffBlock,
  formatUserMemoryContextBlock,
  getManagedProviderPreset,
  hasModernGoogleStackModels,
  inferPrimarySpokenLanguage,
  isGoogleAutoModelAlias,
  isNativeGoogleGeminiUrl,
  isValidManagedProviderId,
  BackgroundPreCompactor,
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
  resolveAuxiliaryGeminiModels,
  shouldProactivelyRotateEpoch,
  shouldScheduleBackgroundPreCompaction,
  SqliteDurableWorld,
  startWorldOrphanSweepScheduler,
  syncExternalModelCatalog,
  tokenizeForCjkFts,
  type FxAgentHostTool,
  type FxToolContext,
  type FxToolResult,
  type ForgetUserProfileResult,
  type GeminiAuxiliaryModelCandidate,
  type ManagedHistoryRecallItem,
  type ManagedInputImage,
  type ManagedLiveExecutionSnapshot,
  type ManagedResolvedProviderConfig,
  type ManagedSessionEventPayload,
  type ProviderSecretStore,
  type RememberUserProfileResult,
  type ResolvedProviderCredentials,
} from '@hi0/managed-agent';
import {
  MAX_CONCURRENT_TASK_DESKTOPS,
  type ManagedAskResponse,
  type ManagedInputMode,
  type ManagedMessage,
  type ManagedProviderId,
  type ManagedSessionKind,
  type ManagedSessionStatus,
  type ManagedToolTrace,
} from '@hi0/protocol';
import {
  createSharedManagedProviderOps,
  formatManagedTurnTitle,
  formatOAuthStartResult,
  isValidManagedEffortMode,
} from './managed-agent-backend-helpers.js';
import { ManagedTurnStateRegistry } from './managed-turn-state-registry.js';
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
  /** Optional hooks for partial test overrides (`probeProvider`, `oauthDriver`). */
  hooks?: DefaultManagedBackendHooks;
  /** Optional external OS-vault secret store for provider API keys (e.g. GeminiKeyVault). */
  secretStore?: ProviderSecretStore;
  /** Optional delta coalescing flush window in ms (defaults to 40ms). */
  deltaCoalesceWindowMs?: number;
  /** Optional delta coalescing max buffered bytes per session (defaults to 2048). */
  deltaCoalesceMaxBytes?: number;
  /** Optional turn-state registry instance (primarily for testing and inspection). */
  turnStateRegistry?: ManagedTurnStateRegistry;
  /** Maximum number of task virtual desktops permitted to execute concurrently (default: 3). */
  maxConcurrentTaskDesktops?: number;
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
  const maxConcurrentTaskDesktops = Math.max(
    1,
    Math.floor(options.maxConcurrentTaskDesktops ?? MAX_CONCURRENT_TASK_DESKTOPS),
  );
  const getActiveTaskSessionCount = (): number => {
    let count = 0;
    for (const sid of turnState.listActiveSessionIds()) {
      const sess = store.getSession(sid);
      if (sess?.sessionKind !== 'main') {
        count += 1;
      }
    }
    return count;
  };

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

  const turnState = options.turnStateRegistry ?? new ManagedTurnStateRegistry();
  const existingSessionIds = new Set<string>();
  const screenshotStore = store.screenshotsDir
    ? new ManagedStepScreenshotStore({ rootDir: store.screenshotsDir })
    : null;

  const sessionExists = (sessionId: string): boolean => {
    if (existingSessionIds.has(sessionId)) {
      return true;
    }
    if (store.getSession(sessionId)) {
      existingSessionIds.add(sessionId);
      return true;
    }
    return false;
  };

  let fxDriver!: ManagedFxDriver;
  const preCompactor = new BackgroundPreCompactor({
    maxAgeMs: 60 * 60 * 1_000,
    guardTimeoutMs: 80,
    takeReadyTimeoutMs: 150,
  });

  const handleDriverEvent = (sessionId: string, payload: ManagedSessionEventPayload): void => {
    if (!sessionExists(sessionId)) {
      return;
    }

    switch (payload.type) {
      case 'session.updated': {
        const pendingQ =
          payload.status === 'waiting_question'
            ? (fxDriver?.getPendingQuestion(sessionId) ?? store.getSession(sessionId)?.pendingQuestion ?? null)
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
        const assistantMsgId = `asst_${payload.turnId}`;
        turnState.startTurn(sessionId, payload.turnId, {
          assistantMsgId,
          provider: payload.provider,
          model: payload.model,
        });

        const userMsg = turnState.consumeUserMessage(payload.messageId);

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
        const acc = turnState.getInflightTurn(payload.turnId);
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
        const acc = turnState.getInflightTurn(payload.turnId);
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
        const acc = turnState.getInflightTurn(payload.turnId);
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
        const acc = turnState.getInflightTurn(payload.turnId);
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
        const savedShots = turnState.takeScreenshots(sessionId, payload.callId);
        if (savedShots && savedShots.length > 0) {
          trace.screenshots = savedShots;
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
          status: fxDriver.isSessionRunning(sessionId) ? 'running' : 'idle',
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
        const { accumulator: acc, hasRemainingActiveTurns } = turnState.finishTurn(
          sessionId,
          payload.turnId,
        );

        const finalText = payload.text || acc?.text || '';
        const finalThought = payload.thought || acc?.thought || undefined;
        const toolTraces =
          acc && acc.toolTraces.length > 0 ? acc.toolTraces.map((t) => ({ ...t })) : undefined;
        const isCancelled = payload.stopReason === 'cancelled';

        const currentSession = store.getSession(sessionId);
        const turnProvider = acc?.provider ?? currentSession?.provider ?? 'anthropic';
        const turnModel = acc?.model ?? currentSession?.model ?? '';
        const turnUsage = normalizeTurnUsage(payload.usage);
        const estimatedCostUsd = turnUsage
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

        const nextStatus: ManagedSessionStatus = isCancelled ? 'cancelled' : 'idle';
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
            status: 'idle',
          });
        }

        factoryCtx.onTurnFinished({
          sessionId,
          hasRemainingActiveTurns,
        });

        // Tier-3 async background pre-compaction between turns when approaching any proactive rotation trigger
        if (!isCancelled && !hasRemainingActiveTurns) {
          const fxCtxNow = store.getFxSessionContext(sessionId);
          if (
            fxCtxNow &&
            shouldScheduleBackgroundPreCompaction({
              epochTurnCount: fxCtxNow.epochTurnCount,
              lastTurnPromptTokens: fxCtxNow.lastTurnPromptTokens,
              epochImageStepCount: fxCtxNow.epochImageStepCount,
            }).schedule
          ) {
            const rawEpochMsgs = store.listMessagesWithSeqAfter(
              sessionId,
              fxCtxNow.compactedThroughSeq,
              240,
            );
            const eligible = rawEpochMsgs.filter((entry) => !entry.message.sidecar);
            if (eligible.length >= 2) {
              void preCompactor.schedule(sessionId, {
                mode: 'standard',
                previousSummary: fxCtxNow.compactionSummary,
                messages: eligible,
                llmSummarize: (prompt) => runAuxiliaryGoogleCompactionSummary(sessionId, prompt),
              });
            }
          }
        }
        return;
      }

      case 'turn.failed': {
        const { accumulator: acc, hasRemainingActiveTurns } = turnState.finishTurn(
          sessionId,
          payload.turnId,
        );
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
          hasRemainingActiveTurns,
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
      if (cfg.providerId === 'gemini') {
        const isLiveModel = /\blive\b/i.test(cfg.model);
        const hasPublicOnlyDiscovered =
          Boolean(cfg.discoveredModels?.length) &&
          !hasModernGoogleStackModels(cfg.discoveredModels);
        const isStaleInternalModel =
          hasPublicOnlyDiscovered && hasModernGoogleStackModels([cfg.model]);
        if (isLiveModel || isStaleInternalModel) {
          const resolved = resolveAuxiliaryGeminiModels({
            role: 'ui_synthesis',
            discoveredModels: cfg.discoveredModels,
          });
          return { ...cfg, model: resolved.primary.model };
        }
        return cfg;
      }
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
      const resolved = resolveAuxiliaryGeminiModels({
        role: 'ui_synthesis',
      });
      return {
        providerId: 'gemini',
        model: resolved.primary.model,
        baseUrl: geminiPreset.defaultBaseUrl,
        effortMode: 'low',
        apiKey: envGeminiKey,
        oauth: null,
      };
    }

    return null;
  };

  // Epoch-pinned user context snapshots so multi-turn libfx epochs never invalidate Prompt Prefix Caching,
  // while cleanly refreshing whenever `fxSessionId` rotates after compaction.
  const pinnedUserContextBySession = new Map<string, { fxSessionId: string; block: string }>();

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

  const composeSessionInstructions = (
    sessionId: string,
    overrideFxContext?: { fxSessionId: string; compactionSummary: string | null },
  ): string => {
    const sess = store.getSession(sessionId);
    const blueprint = sess ? store.getAgent(sess.agentId) : store.getAgent();
    const linked = factoryCtx.getLinkedProjectPaths?.() ?? [];
    const fxCtx = overrideFxContext ?? store.getFxSessionMetadata(sessionId);
    const epochKey = fxCtx?.fxSessionId ?? sessionId;
    let cached = pinnedUserContextBySession.get(sessionId);
    if (!cached || cached.fxSessionId !== epochKey) {
      cached = { fxSessionId: epochKey, block: buildCurrentUserContextBlock() };
      pinnedUserContextBySession.set(sessionId, cached);
    }
    const compactionHandoffBlock = formatCompactionHandoffBlock(fxCtx?.compactionSummary);
    const customPrompt =
      blueprint && !blueprint.isBuiltin && blueprint.systemPrompt.trim()
        ? blueprint.systemPrompt
        : '';
    return composeManagedAgentInstructions({
      workspaceRoot: '/workspace',
      linkedProjectPaths: linked,
      ...(cached.block ? { userContextBlock: cached.block } : {}),
      ...(compactionHandoffBlock ? { compactionHandoffBlock } : {}),
      ...(customPrompt ? { extraInstructions: customPrompt } : {}),
    });
  };

  const composeDynamicTurnContext = (sessionId: string): string | undefined => {
    const sess = store.getSession(sessionId);
    const activeDesktops =
      sess?.sessionKind === 'main' ? (factoryCtx.getActiveDesktopDigests?.() ?? []) : [];
    if (activeDesktops.length === 0) return undefined;
    return [
      'Current active Virtual Desktops you are coordinating right now (speak as one unified Hi0, never mention "subagents"):',
      ...activeDesktops.slice(0, 8).map((d) => {
        const tag =
          d.desktopKind === 'external_agent'
            ? `[External ${d.client ?? d.title}]`
            : `[Desktop ${d.desktopSlot ?? '?'}]`;
        const detail = [d.status, d.phase, d.artifactTitle ? `Artifact: ${d.artifactTitle}` : '']
          .filter(Boolean)
          .join(' · ');
        return `- ${tag} ${d.title}: ${detail}`;
      }),
    ].join('\n');
  };

  const runAuxiliaryGoogleCompactionSummary = async (
    sessionId: string,
    summaryPrompt: string,
  ): Promise<string | null> => {
    const cfg = resolveSessionProviderConfig(sessionId);
    const preset = getManagedProviderPreset(cfg.providerId);
    const rawBaseUrl = (cfg.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
    if (cfg.providerId !== 'gemini' || !isNativeGoogleGeminiUrl(rawBaseUrl) || !cfg.apiKey?.trim()) {
      return null;
    }
    const restBase = rawBaseUrl.endsWith('/v1beta') ? rawBaseUrl : `${rawBaseUrl}/v1beta`;
    const interactionsEndpoint = `${restBase}/interactions`;
    const resolved = resolveAuxiliaryGeminiModels({
      role: 'compaction',
      discoveredModels: cfg.discoveredModels,
    });
    const signal = AbortSignal.timeout(8_000);
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const apiKey = cfg.apiKey.trim();

    const tryGenerateContent = async (
      candidate: GeminiAuxiliaryModelCandidate,
    ): Promise<string | null> => {
      const res = await fetchFn(
        `${restBase}/models/${encodeURIComponent(candidate.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: summaryPrompt }] }],
            generationConfig: {
              temperature: 0.2,
              ...(candidate.supportsThinkingLevel && candidate.thinkingLevel
                ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
                : {}),
            },
          }),
          signal,
        },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        }>;
      };
      const text = (json.candidates?.[0]?.content?.parts ?? [])
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text!.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
      return text || null;
    };

    const tryCandidate = async (
      candidate: GeminiAuxiliaryModelCandidate,
    ): Promise<{ summary: string | null; status?: number }> => {
      const interactionBody: Record<string, unknown> = {
        model: candidate.model,
        store: false,
        input: [{ type: 'user_input', content: [{ type: 'text', text: summaryPrompt }] }],
        ...(candidate.supportsThinkingLevel
          ? {
              generation_config: {
                thinking_level: (candidate.thinkingLevel ?? 'LOW').toLowerCase(),
              },
            }
          : {}),
      };
      const res = await fetchFn(interactionsEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(interactionBody),
        signal,
      });
      if (!res.ok) {
        if (
          !candidate.isInternalGoogleStack &&
          (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 501) &&
          !signal.aborted
        ) {
          const fallbackSummary = await tryGenerateContent(candidate);
          return { summary: fallbackSummary, status: res.status };
        }
        return { summary: null, status: res.status };
      }
      const json = (await res.json()) as {
        outputs?: Array<{ type?: string; text?: string; content?: Array<{ type?: string; text?: string }> }>;
      };
      const parts: string[] = [];
      for (const out of json?.outputs ?? []) {
        if (typeof out.text === 'string' && out.text.trim()) {
          parts.push(out.text.trim());
        } else if (Array.isArray(out.content)) {
          for (const p of out.content) {
            if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
              parts.push(p.text.trim());
            }
          }
        }
      }
      return { summary: parts.join('\n').trim() || null, status: res.status };
    };

    try {
      const primaryAttempt = await tryCandidate(resolved.primary);
      if (primaryAttempt.summary) {
        return primaryAttempt.summary;
      }
      if (
        primaryAttempt.status === 404 &&
        resolved.fallbackOnNotFound &&
        resolved.fallbackOnNotFound.model.toLowerCase() !== resolved.primary.model.toLowerCase() &&
        !signal.aborted
      ) {
        const fallbackAttempt = await tryCandidate(resolved.fallbackOnNotFound);
        return fallbackAttempt.summary;
      }
      return null;
    } catch {
      return null;
    }
  };

  const wrappedDriverTools: FxAgentHostTool[] = factoryCtx.tools.map((tool) => ({
    ...tool,
    execute: async (toolInput: unknown, toolCtx: FxToolContext) => {
      const out = await tool.execute(toolInput, toolCtx);
      if (
        screenshotStore &&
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
          const scheduled = screenshotStore.scheduleStepScreenshots(
            ctxSessionId,
            callId,
            (out as FxToolResult).images!,
            Date.now(),
          );
          if (scheduled.length > 0) {
            turnState.stageScreenshots(ctxSessionId, callId, scheduled);
          }
        }
      }
      return out;
    },
  }));

  fxDriver = new ManagedFxDriver({
    durability,
    sqliteWorld: worldInstance,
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
    resolveFxSessionId: (sessionId) => store.getFxSessionMetadata(sessionId)?.fxSessionId ?? sessionId,
    saveFxSessionId: (sessionId, fxSessionId) => {
      store.setFxSessionId(sessionId, fxSessionId);
    },
    maybePrepareCleanEpoch: async (sessionId, reason, ctx) => {
      const fxCtx = store.getFxSessionContext(sessionId);
      if (!fxCtx) return null;

      const priorStats = store.getPriorEpochMessageStats(
        sessionId,
        fxCtx.compactedThroughSeq,
        ctx.currentMessageId,
      );
      if (!priorStats.hasPriorMessages) {
        return { rotated: false };
      }

      if (reason === 'proactive') {
        const priorUserTurns = Math.max(
          0,
          fxCtx.epochTurnCount - (priorStats.excludedIsUserMessage ? 1 : 0),
        );
        const lastPriorCreatedAt = priorStats.lastPriorCreatedAt ?? 0;
        const idleMs = Math.max(0, Date.now() - lastPriorCreatedAt);
        const decision = shouldProactivelyRotateEpoch({
          epochTurnCount: priorUserTurns,
          lastTurnPromptTokens: fxCtx.lastTurnPromptTokens,
          epochImageStepCount: fxCtx.epochImageStepCount,
          idleMs,
        });
        if (!decision.rotate) {
          return { rotated: false };
        }
      }

      const rawEpochMessages = store.listMessagesWithSeqAfter(
        sessionId,
        fxCtx.compactedThroughSeq,
        240,
      );
      const priorMessages = rawEpochMessages.filter(
        (entry) => entry.message.id !== ctx.currentMessageId && !entry.message.sidecar,
      );
      if (priorMessages.length === 0) {
        return { rotated: false };
      }

      const compactionMode =
        reason === 'content_blocked' ? 'sanitized_content_blocked' : 'standard';
      const latestPriorSeq = priorMessages[priorMessages.length - 1]!.seq;
      if (compactionMode !== 'standard') {
        preCompactor.invalidate(sessionId);
      }
      let summaryResult =
        compactionMode === 'standard'
          ? (await preCompactor.takeReady(sessionId, latestPriorSeq)).result
          : undefined;
      if (!summaryResult) {
        summaryResult = await buildStructuredCompactionSummary({
          mode: compactionMode,
          previousSummary: fxCtx.compactionSummary,
          messages: priorMessages,
          ...(compactionMode === 'standard' && reason !== 'proactive'
            ? {
                llmSummarize: (prompt) => runAuxiliaryGoogleCompactionSummary(sessionId, prompt),
              }
            : {}),
        });
      }

      const previousFxSessionId = fxCtx.fxSessionId;
      const nextFxSessionId = await ctx.mintNewFxSessionId();
      const rotatedCtx = store.rotateFxSessionContext(sessionId, {
        fxSessionId: nextFxSessionId,
        compactionSummary: summaryResult.summary,
        compactedThroughSeq: summaryResult.compactedThroughSeq,
      });
      if (rotatedCtx && previousFxSessionId && previousFxSessionId !== nextFxSessionId) {
        try { worldInstance.deleteRun(previousFxSessionId); } catch (err) {
          console.warn(`[wland-hub] failed to prune superseded fx run "${previousFxSessionId}":`, err);
        }
      }
      preCompactor.invalidate(sessionId);
      const effectiveSummary = rotatedCtx?.compactionSummary ?? summaryResult.summary;
      const refreshedInstructions = composeSessionInstructions(sessionId, {
        fxSessionId: nextFxSessionId,
        compactionSummary: effectiveSummary,
      });

      return {
        rotated: true,
        fxSessionId: nextFxSessionId,
        instructions: refreshedInstructions,
      };
    },
    instructions: ({ sessionId }) => composeSessionInstructions(sessionId),
    getTurnContextOverlay: (sessionId) => composeDynamicTurnContext(sessionId),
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
    const isRunning = fxDriver.isSessionRunning(sessionId);
    const activeTurn = await fxDriver.getActiveTurnTelemetry(sessionId);
    const activeDesktops = factoryCtx.getActiveDesktopDigests?.() ?? [];
    return {
      sessionId,
      ...(sess?.title ? { sessionTitle: sess.title } : {}),
      isRunning,
      recentMessages,
      activeTurn,
      stageFrame: null,
      ...(activeDesktops.length > 0 ? { activeDesktops } : {}),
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

  let storeClosed = false;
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
        const workerBusy = fxDriver.isSessionRunning(outcome.sessionId);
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

  let closed = false;
  let restoreQuiesceDepth = 0;
  const stopOrphanSweep = startWorldOrphanSweepScheduler({
    runSweep: () => { worldInstance.pruneOrphanedWorldData({ maxBatches: 4 }); },
    shouldSkip: () => closed || storeClosed || restoreQuiesceDepth > 0,
  });
  let runtimeClosePromise: Promise<void> | null = null;
  let persistenceClosed = false;

  const assertNotRestoring = (): void => {
    if (restoreQuiesceDepth > 0) {
      const err = new Error(
        'A workspace restore is in progress. Please retry once restore completes.',
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'RESTORE_IN_PROGRESS';
      throw err;
    }
  };

  const beginRestoreQuiesce = async (): Promise<void> => {
    if (closed || storeClosed) {
      throw new Error('Managed agent durable database is closed');
    }
    const isOuter = restoreQuiesceDepth === 0;
    restoreQuiesceDepth += 1;
    try {
      if (turnState.hasActiveTurn() || fxDriver.hasActiveRuns()) {
        const err = new Error(
          'Stop active agent tasks before restoring a workspace backup.',
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 409;
        err.code = 'ACTIVE_AGENT_RUN';
        throw err;
      }
      if (isOuter) {
        const hasRunningSessionInDb = store
          .listSessions({ limit: 1000 })
          .some((s) => s.status === 'running');
        if (hasRunningSessionInDb) {
          const err = new Error(
            'Stop active agent tasks before restoring a workspace backup.',
          ) as Error & { statusCode?: number; code?: string };
          err.statusCode = 409;
          err.code = 'ACTIVE_AGENT_RUN';
          throw err;
        }
      }
      try {
        store.flushPendingDeltas();
      } catch {
        // Ignore flush failures while quiescing
      }
      await worldInstance.quiesceForRestore();
      if (sidecarPersistQueues.size > 0) {
        await Promise.allSettled(Array.from(sidecarPersistQueues.values()));
        sidecarPersistQueues.clear();
      }
      if (turnState.hasActiveTurn() || fxDriver.hasActiveRuns()) {
        const err = new Error(
          'Stop active agent tasks before restoring a workspace backup.',
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 409;
        err.code = 'ACTIVE_AGENT_RUN';
        throw err;
      }
    } catch (err) {
      restoreQuiesceDepth = Math.max(0, restoreQuiesceDepth - 1);
      if (restoreQuiesceDepth === 0 && !closed && !storeClosed) {
        worldInstance.resumeAfterRestore();
      }
      throw err;
    }
  };

  const endRestoreQuiesce = (): void => {
    if (restoreQuiesceDepth <= 0) return;
    restoreQuiesceDepth -= 1;
    if (restoreQuiesceDepth === 0 && !closed && !storeClosed) {
      worldInstance.resumeAfterRestore();
    }
  };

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

  const attachCompletionCleanup = (
    sessionId: string,
    submitted: { turnId?: string; messageId: string; completion: Promise<unknown> },
  ): void => {
    void submitted.completion
      .catch((err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        try {
          const { hasRemainingActiveTurns } = turnState.finishTurn(sessionId, submitted.turnId);
          turnState.deleteUserMessage(submitted.messageId);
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
            hasRemainingActiveTurns,
          });
        } catch {
          // Best-effort cleanup on unexpected completion rejection
        }
      })
      .finally(() => {
        turnState.deleteUserMessage(submitted.messageId);
      });
  };

  return {
    getPresets: () => MANAGED_PROVIDER_PRESETS,
    getPublicConfig: () => store.getPublicConfig(),
    isConfigured: () => store.isProviderConfigured(),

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

      const updated = store.updateProviderConfig({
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
      if (patch.discoveredModels && patch.discoveredModels.length > 0) {
        return store.recordProviderProbe(targetProvider, {
          models: patch.discoveredModels,
          ...(patch.discoveredModelInfos && patch.discoveredModelInfos.length > 0
            ? { modelInfos: patch.discoveredModelInfos }
            : {}),
          ...(typeof patch.latencyMs === 'number' && patch.latencyMs > 0
            ? { latencyMs: patch.latencyMs }
            : {}),
        });
      }
      return updated;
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

    getOrCreateMainSession() {
      const main = store.getOrCreateMainSession();
      existingSessionIds.add(main.id);
      return main;
    },

    listOpenTaskDesktops(limit) {
      return store.listOpenTaskDesktops(limit);
    },

    closeDesktopSession(sessionId) {
      return store.closeDesktopSession(sessionId);
    },

    reopenDesktopSession(sessionId) {
      return store.reopenDesktopSession(sessionId);
    },

    createSession(input) {
      const provider =
        input?.provider && isValidManagedProviderId(input.provider) ? input.provider : undefined;
      const created = store.createSession({
        ...(input?.title ? { title: input.title } : {}),
        ...(input?.agentId ? { agentId: input.agentId } : {}),
        ...(provider ? { provider } : {}),
        ...(input?.model ? { model: input.model } : {}),
        ...(input?.sessionKind ? { sessionKind: input.sessionKind as ManagedSessionKind } : {}),
        ...(input?.desktopSlot !== undefined ? { desktopSlot: input.desktopSlot } : {}),
        ...(input?.parentSessionId !== undefined
          ? { parentSessionId: input.parentSessionId }
          : {}),
        ...(input?.budget ? { budget: input.budget } : {}),
      });
      existingSessionIds.add(created.id);
      return store.getSessionDetail(created.id)!;
    },

    getSession(sessionId) {
      return store.getSessionDetail(sessionId);
    },

    getSessionSummary(sessionId) {
      return store.getSession(sessionId);
    },

    listRecentMessages(sessionId, limit) {
      return store.listRecentMessages(sessionId, limit);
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
        pinnedUserContextBySession.delete(sessionId);
        preCompactor.invalidate(sessionId);
        await screenshotStore?.deleteSessionScreenshots(sessionId);
        const released = turnState.releaseSession(sessionId);
        if (released.wasActive) {
          factoryCtx.onTurnFinished({
            sessionId,
            hasRemainingActiveTurns: released.hasRemainingActiveTurns,
          });
        }
        return false;
      }
      existingSessionIds.delete(sessionId);
      pinnedUserContextBySession.delete(sessionId);
      preCompactor.invalidate(sessionId);
      await fxDriver.cancelSession(sessionId);
      const released = turnState.releaseSession(sessionId);
      const fxMeta = store.getFxSessionMetadata(sessionId);
      const deleted = store.deleteSession(sessionId);
      if (deleted) {
        if (fxMeta?.fxSessionId) worldInstance.deleteRun(fxMeta.fxSessionId);
        if (fxMeta?.fxSessionId !== sessionId) worldInstance.deleteRun(sessionId);
        worldInstance.deleteSideEffectsForSession(sessionId);
      }
      await screenshotStore?.deleteSessionScreenshots(sessionId);
      existingSessionIds.delete(sessionId);
      preCompactor.invalidate(sessionId);
      if (released.wasActive) {
        factoryCtx.onTurnFinished({
          sessionId,
          hasRemainingActiveTurns: released.hasRemainingActiveTurns,
        });
      }
      return deleted;
    },

    async readStepScreenshot(sessionId, filename) {
      return (await screenshotStore?.readStepScreenshot(sessionId, filename)) ?? null;
    },

    async askSession(sessionId, question, askOptions): Promise<ManagedAskResponse> {
      assertNotRestoring();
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
        session: store.getSession(sessionId) ?? existing,
      };
    },

    async submitInput(sessionId, text, submitOptions) {
      assertNotRestoring();
      const existing = store.getSession(sessionId);
      if (!existing) {
        const err = new Error(`Session not found: ${sessionId}`) as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      }

      const requestedMode: ManagedInputMode = submitOptions?.mode ?? 'auto';
      const isRunning = fxDriver.isSessionRunning(sessionId);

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

      if (existing.sessionKind !== 'main') {
        store.setActiveSessionId(sessionId);
      }

      const sessionAlreadyBusy = isRunning || turnState.isSessionActive(sessionId);
      const isMainSession = existing.sessionKind === 'main';
      const atTaskConcurrencyCap =
        !isMainSession && !sessionAlreadyBusy && getActiveTaskSessionCount() >= maxConcurrentTaskDesktops;
      const isFutureScheduled =
        typeof submitOptions?.scheduledFor === 'number' &&
        Number.isFinite(submitOptions.scheduledFor) &&
        submitOptions.scheduledFor > Date.now();

      const shouldEnqueue =
        isFutureScheduled ||
        (sessionAlreadyBusy && requestedMode === 'prompt') ||
        (atTaskConcurrencyCap && (requestedMode === 'prompt' || requestedMode === 'auto'));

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
          turnState.stageQueuedTaskImages(task.id, driverImages);
        }
        return {
          accepted: true,
          mode: 'queued',
          queued: true,
          task,
          session: store.getSession(sessionId) ?? existing,
        };
      }
      const messageId = `mmsg_${randomBytes(12).toString('hex')}`;

      if (!isRunning) {
        turnState.beginSessionTurn(sessionId);
      }

      let submitted;
      let appendedUserMsg: ManagedMessage | undefined;
      try {
        if (!isRunning) {
          const userMsg = store.appendMessage({
            id: messageId,
            sessionId,
            role: 'user',
            text,
            mode: requestedMode === 'followup' ? 'followup' : requestedMode === 'steer' ? 'steer' : 'prompt',
            ...(driverImages && driverImages.length > 0 ? { imageCount: driverImages.length } : {}),
          });
          appendedUserMsg = userMsg;
          turnState.rememberUserMessage(sessionId, messageId, userMsg);

          const activeCreds = store.getProviderCredentials();
          store.updateSession(sessionId, {
            status: 'running',
            provider: activeCreds.provider,
            model: activeCreds.model,
            pendingQuestion: null,
            emitEvent: false,
          });
        }

        submitted = await fxDriver.submitInput(sessionId, text, {
          mode: requestedMode,
          ...(driverImages ? { images: driverImages } : {}),
          messageId,
        });
      } catch (err) {
        if (!isRunning) {
          turnState.rollbackSubmission(sessionId, messageId);
          try {
            store.updateSession(sessionId, {
              status: 'error',
              pendingQuestion: null,
              emitEvent: true,
            });
          } catch {
            // Session may have been deleted concurrently or store may be unavailable
          }
        }
        throw err;
      }

      if (submitted.action === 'started' || submitted.action === 'queued_followup') {
        attachCompletionCleanup(sessionId, submitted);
      }

      if (submitted.action === 'steered') {
        const steerMsg = store.appendMessage({
          id: submitted.messageId,
          sessionId,
          role: 'user',
          text,
          mode: 'steer',
          ...(driverImages && driverImages.length > 0 ? { imageCount: driverImages.length } : {}),
        });
        return {
          accepted: true,
          mode: 'steer',
          session: store.getSession(sessionId) ?? existing,
          userMessage: steerMsg,
        };
      }

      if (submitted.action === 'queued_followup') {
        const queuedMsg = store.appendMessage({
          id: submitted.messageId,
          sessionId,
          role: 'user',
          text,
          mode: 'followup',
          ...(driverImages && driverImages.length > 0 ? { imageCount: driverImages.length } : {}),
        });
        turnState.rememberUserMessage(sessionId, submitted.messageId, queuedMsg);
        return {
          accepted: true,
          mode: 'followup',
          session: store.getSession(sessionId) ?? existing,
          userMessage: queuedMsg,
        };
      }

      return {
        accepted: true,
        mode: 'prompt',
        session: store.getSession(sessionId) ?? existing,
        ...(appendedUserMsg ? { userMessage: appendedUserMsg } : {}),
      };
    },

    async steerSession(sessionId, text) {
      return await this.submitInput(sessionId, text, { mode: 'steer' });
    },

    async cancelSession(sessionId) {
      const existing = store.getSession(sessionId);
      if (!existing) return null;
      const wasRunning = await fxDriver.cancelSession(sessionId);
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
        const released = turnState.releaseSession(sessionId);
        const updated = store.updateSession(sessionId, {
          status: 'cancelled',
          pendingQuestion: null,
          emitEvent: true,
        });
        if (released.wasActive) {
          factoryCtx.onTurnFinished({
            sessionId,
            hasRemainingActiveTurns: released.hasRemainingActiveTurns,
          });
        }
        return updated;
      }
      return existing;
    },

    async answerQuestion(sessionId, input) {
      const existing = store.getSession(sessionId);
      if (!existing) {
        return { resolved: false, session: null };
      }
      const res = await fxDriver.answerQuestion(sessionId, input.requestId, {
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
        : fxDriver.isSessionRunning(sessionId)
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
              ...(sessCreds.discoveredModels?.length
                ? { discoveredModels: [...sessCreds.discoveredModels] }
                : {}),
            };
          }
        }
      }
      const geminiCreds = store.getProviderCredentials('gemini');
      if (geminiCreds.apiKey?.trim()) {
        return {
          apiKey: geminiCreds.apiKey.trim(),
          baseUrl: geminiCreds.baseUrl,
          ...(geminiCreds.discoveredModels?.length
            ? { discoveredModels: [...geminiCreds.discoveredModels] }
            : {}),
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
            ...(c.discoveredModels?.length ? { discoveredModels: [...c.discoveredModels] } : {}),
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

    async sampleArtifactText(sampleOpts) {
      const providerConfigOverride = resolveSynthesisProviderConfig(sampleOpts.sessionId);
      if (!providerConfigOverride) {
        throw new Error('No AI model provider is configured in Hi0 Settings for Artifact sampling.');
      }
      return await duplexSidecar.sampleText({
        ...sampleOpts,
        providerConfigOverride,
      });
    },

    appendLiveMessage(sessionId, input) {
      const existing = store.getSession(sessionId);
      if (!existing) return;
      const cleanText = redactSecretText(input.text).trim();
      const imageCount =
        typeof input.imageCount === 'number' && Number.isFinite(input.imageCount) && input.imageCount > 0
          ? Math.floor(input.imageCount)
          : undefined;
      if (!cleanText && !imageCount) return;
      const workerBusy = fxDriver.isSessionRunning(sessionId);
      const appended = store.appendMessage({
        id: `mmsg_live_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        role: input.role,
        text: cleanText,
        ...(input.linkedSessionId ? { linkedSessionId: input.linkedSessionId } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        ...(imageCount ? { imageCount } : {}),
        updateSessionPreview: !workerBusy,
      });
      const rawTitleHint =
        (input.titleHint || (input.role === 'user' ? cleanText : ''))
          .replace(/```[\s\S]*?```/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      const candidateTitle = redactSecretText(rawTitleHint).trim().slice(0, 64);
      const isTrivialVoiceTitle =
        candidateTitle.replace(/[。，,！？!?、.…~～\s]+/g, '').length <= 2 ||
        /^(?:what|huh|hmm|mhm|uh|um|oh|ah|eh|hi|hey|hello|ok|okay|yes|no|yeah|yep|nope|wait|test|嗯|嗯嗯|啊|呃|哦|啥|喂|嗨|嘿|你好|在吗)[。，,！？!?、.…~～\s]*$/i.test(
          candidateTitle,
        );
      let updatedSummary = store.getSession(sessionId) ?? existing;
      if (
        candidateTitle &&
        !isTrivialVoiceTitle &&
        existing.sessionKind !== 'main' &&
        (existing.title === 'Live Voice' || existing.title === 'New Session' || !existing.title.trim())
      ) {
        updatedSummary = store.renameSession(sessionId, candidateTitle) ?? updatedSummary;
      }
      store.appendEvent({
        type: 'session.updated',
        sessionId,
        session: updatedSummary,
        appendedMessage: appended,
        timestamp: appended.createdAt,
      });
    },

    getUserContextBlock(fallbackLocale?: string | null): string {
      return buildCurrentUserContextBlock(fallbackLocale);
    },

    searchHistory(searchOpts?: {
      query?: string;
      days?: number;
      limit?: number;
      excludeSessionId?: string;
      probeOverflow?: boolean;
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
      turnState.deleteQueuedTaskImages(taskId);
      return store.deleteQueuedTask(taskId);
    },

    claimNextReadyTask(now, claimOpts) {
      return store.claimNextReadyTask(now, claimOpts);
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
      return turnState.hasActiveTurn();
    },

    getActiveTaskSessionCount() {
      return getActiveTaskSessionCount();
    },

    getMaxConcurrentTaskDesktops() {
      return maxConcurrentTaskDesktops;
    },

    isSessionActive(sessionId) {
      return turnState.isSessionActive(sessionId) || fxDriver.isSessionRunning(sessionId);
    },

    listActiveSessionIds() {
      return turnState.listActiveSessionIds();
    },

    getRunningSessionId() {
      return turnState.getRunningSessionId();
    },

    async startQueuedTaskTurn(sessionId, prompt, taskId) {
      assertNotRestoring();
      const existing = store.getSession(sessionId);
      if (!existing) {
        if (taskId) turnState.deleteQueuedTaskImages(taskId);
        throw new Error(`Session not found: ${sessionId}`);
      }
      const queuedImages = taskId ? turnState.takeQueuedTaskImages(taskId) : undefined;
      store.setActiveSessionId(sessionId);
      const messageId = `mmsg_${randomBytes(12).toString('hex')}`;
      turnState.beginSessionTurn(sessionId);
      try {
        const userMsg = store.appendMessage({
          id: messageId,
          sessionId,
          role: 'user',
          text: prompt,
          mode: 'prompt',
        });
        turnState.rememberUserMessage(sessionId, messageId, userMsg);
        const activeCreds = store.getProviderCredentials();
        store.updateSession(sessionId, {
          status: 'running',
          provider: activeCreds.provider,
          model: activeCreds.model,
          pendingQuestion: null,
          emitEvent: false,
        });
        const submitted = await fxDriver.submitInput(sessionId, prompt, {
          mode: 'prompt',
          ...(queuedImages ? { images: queuedImages } : {}),
          messageId,
        });
        if (submitted.action === 'started' || submitted.action === 'queued_followup') {
          attachCompletionCleanup(sessionId, submitted);
        }
      } catch (err) {
        turnState.rollbackSubmission(sessionId, messageId);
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

    migrateLegacyPlaintextSecrets() {
      if (closed || storeClosed) return;
      store.migrateLegacyPlaintextSecrets();
    },

    exportSqliteSnapshot(destPath: string) {
      if (closed || storeClosed) {
        throw new Error('Managed agent durable database is closed');
      }
      try { worldInstance.pruneOrphanedWorldData({ maxBatches: 20 }); } catch {}
      const escaped = resolve(destPath).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    },

    beginRestoreQuiesce() {
      return beginRestoreQuiesce();
    },

    endRestoreQuiesce() {
      endRestoreQuiesce();
    },

    async restoreSqliteSnapshot(
      srcPath: string,
      restoreOptions?: { preserveCredentials?: boolean },
    ): Promise<{ conversations: number; providerProfiles: number }> {
      if (closed || storeClosed) {
        throw new Error('Managed agent durable database is closed');
      }
      const preserveCredentials = restoreOptions?.preserveCredentials === true;
      await beginRestoreQuiesce();
      try {
        const escaped = resolve(srcPath).replace(/'/g, "''");
        const restoreTables = [
          'agents',
          'managed_settings',
          'provider_credentials',
          'managed_sessions',
          'managed_messages',
          'managed_events',
          'managed_task_schedules',
          'managed_task_queue',
          'fx_world_runs',
          'fx_world_events',
          'fx_world_streams',
          'fx_world_stream_chunks',
          'fx_world_queue',
          'fx_side_effect_ledger',
        ] as const;

        const listTableColumns = (schema: 'main' | 'backup_src', table: string): string[] => {
          try {
            const rows = db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all() as Array<{
              name?: string;
            }>;
            return rows
              .map((r) => (typeof r.name === 'string' ? r.name : ''))
              .filter(Boolean);
          } catch {
            return [];
          }
        };

        const hasMainTable = (table: string): boolean => listTableColumns('main', table).length > 0;

        db.exec(`ATTACH DATABASE '${escaped}' AS backup_src`);
        let inTx = false;
        try {
          db.exec('PRAGMA foreign_keys = OFF');
          db.exec('BEGIN IMMEDIATE');
          inTx = true;

          for (const table of restoreTables) {
            if (!hasMainTable(table)) continue;
            const mainCols = listTableColumns('main', table);
            const srcCols = new Set(listTableColumns('backup_src', table));
            db.exec(`DELETE FROM main."${table}"`);
            if (srcCols.size === 0) continue;
            const commonCols = mainCols.filter((c) => srcCols.has(c));
            if (commonCols.length === 0) continue;
            const quotedCols = commonCols.map((c) => `"${c}"`).join(', ');
            db.exec(
              `INSERT INTO main."${table}" (${quotedCols}) SELECT ${quotedCols} FROM backup_src."${table}"`,
            );
          }

          // Guarantee untrusted backup imports never import plaintext API keys or OAuth tokens
          if (!preserveCredentials && hasMainTable('provider_credentials')) {
            db.exec(
              `UPDATE main.provider_credentials
               SET api_key = NULL,
                   oauth_access_token = NULL,
                   oauth_refresh_token = NULL`,
            );
          }

          // Rebuild FTS5 index if present
          const ftsExists = Boolean(
            db
              .prepare(
                `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name = 'managed_messages_fts'`,
              )
              .get(),
          );
          if (ftsExists) {
            db.exec('DELETE FROM main.managed_messages_fts');
            const messages = db
              .prepare(
                `SELECT seq, session_id, role, text, created_at
                 FROM main.managed_messages
                 WHERE is_sidecar = 0
                 ORDER BY seq ASC`,
              )
              .all() as Array<{
              seq: number;
              session_id: string;
              role: string;
              text: string;
              created_at: number;
            }>;
            const insertFts = db.prepare(
              `INSERT INTO main.managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            );
            for (const msg of messages) {
              const indexed = tokenizeForCjkFts(msg.text ?? '');
              if (indexed) {
                insertFts.run(
                  msg.seq,
                  indexed,
                  msg.seq,
                  msg.session_id,
                  msg.role,
                  msg.created_at,
                );
              }
            }
          }

          db.exec('COMMIT');
          inTx = false;
        } catch (err) {
          if (inTx) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // Ignore rollback error
            }
          }
          throw err;
        } finally {
          try {
            db.exec('PRAGMA foreign_keys = ON');
          } catch {
            // Ignore
          }
          try {
            db.exec('DETACH DATABASE backup_src');
          } catch {
            // Ignore
          }
        }

        turnState.clearAll();
        fxDriver.resetForRestore();
        pinnedUserContextBySession.clear();
        existingSessionIds.clear();
        for (const s of store.listSessions({ limit: 10_000 })) {
          existingSessionIds.add(s.id);
        }

        const convRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM main.managed_sessions')
          .get() as { cnt?: number } | undefined;
        const provRow = db
          .prepare('SELECT COUNT(*) AS cnt FROM main.provider_credentials')
          .get() as { cnt?: number } | undefined;
        return {
          conversations: Number(convRow?.cnt ?? 0),
          providerProfiles: Number(provRow?.cnt ?? 0),
        };
      } finally {
        endRestoreQuiesce();
      }
    },

    closeRuntime(closeOptions) {
      if (!runtimeClosePromise) {
        closed = true;
        stopOrphanSweep();
        turnState.clearAll();
        existingSessionIds.clear();
        pinnedUserContextBySession.clear();
        const runtimeTimeoutMs =
          typeof closeOptions?.timeoutMs === 'number' &&
          Number.isFinite(closeOptions.timeoutMs) &&
          closeOptions.timeoutMs > 0
            ? closeOptions.timeoutMs
            : 1_500;
        runtimeClosePromise = runPhasedTeardown([
          {
            name: 'managed-agent-runtime-stop',
            timeoutMs: runtimeTimeoutMs,
            steps: [
              {
                name: 'duplexSidecar.close',
                run: async () => {
                  try {
                    await duplexSidecar.close();
                  } finally {
                    await Promise.allSettled(Array.from(sidecarPersistQueues.values()));
                    sidecarPersistQueues.clear();
                  }
                },
              },
              {
                name: 'fxDriver.close+worldInstance.close',
                run: async () => {
                  let firstErr: unknown = null;
                  try {
                    await fxDriver.close();
                  } catch (err) {
                    firstErr = err;
                  }
                  try {
                    await screenshotStore?.flush();
                  } catch (err) {
                    if (!firstErr) firstErr = err;
                  }
                  try {
                    await worldInstance.close();
                  } catch (err) {
                    if (!firstErr) firstErr = err;
                  }
                  if (firstErr) throw firstErr;
                },
              },
            ],
          },
        ]).finally(() => {
          turnState.clearAll();
        });
      }
      return runtimeClosePromise;
    },

    closePersistence() {
      if (persistenceClosed) return;
      persistenceClosed = true;
      closed = true;
      storeClosed = true;
      stopOrphanSweep();
      try {
        store.close();
      } catch {
        // Already closed
      }
      try {
        db.close();
      } catch {
        // Already closed
      }
    },

    async close() {
      let runtimeErr: unknown = null;
      try {
        await this.closeRuntime?.();
      } catch (err) {
        runtimeErr = err;
      } finally {
        this.closePersistence?.();
      }
      if (runtimeErr) {
        throw runtimeErr;
      }
    },
  };
}
