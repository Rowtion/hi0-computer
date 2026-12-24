import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  AdaptiveEffortPolicy,
  BUILTIN_DEC_2026_CATALOG_MODELS,
  classifyRunningInputIntent,
  composeManagedAgentInstructions,
  createSqliteDurability,
  EXTERNAL_CATALOG_CACHE_TTL_MS,
  fetchProviderModels as fetchUpstreamProviderModels,
  forgetUserProfileFact,
  formatUserMemoryContextBlock,
  getExternalCatalogSnapshot,
  getManagedProviderPreset,
  inferModelCapabilities,
  inferPrimarySpokenLanguage,
  isGoogleAutoModelAlias,
  isNativeGoogleGeminiUrl,
  isValidManagedProviderId,
  MANAGED_PROVIDER_PRESETS,
  ManagedDuplexSidecar,
  ManagedFxDriver,
  ManagedOAuthSessionManager,
  ManagedSessionStore,
  mintCustomProfileId,
  normalizeRelayProtocol,
  openManagedSqliteDb,
  probeProviderConnection,
  readUserProfileEntries,
  rememberUserProfileFact,
  SqliteDurableWorld,
  syncExternalModelCatalog,
  type ForgetUserProfileResult,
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
  MANAGED_EFFORT_MODES,
  type ManagedAskResponse,
  type ManagedCatalogResponse,
  type ManagedEffortMode,
  type ManagedInputMode,
  type ManagedMessage,
  type ManagedProviderId,
  type ManagedSessionStatus,
  type ManagedToolTrace,
} from '@hi0/protocol';
import { redactSecretText } from './redaction.js';
import type {
  DefaultManagedBackendHooks,
  ManagedAgentBackend,
  ManagedAgentBackendFactoryContext,
  ManagedOAuthProviderId,
  ManagedOAuthStartResult,
} from './managed-agent-host.js';

const VALID_EFFORT_MODE_SET = new Set<string>(MANAGED_EFFORT_MODES);

function isValidEffortMode(val: unknown): val is ManagedEffortMode {
  return typeof val === 'string' && VALID_EFFORT_MODE_SET.has(val);
}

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
}

interface InflightTurnAccumulator {
  assistantMsgId: string;
  text: string;
  thought: string;
  toolTraces: ManagedToolTrace[];
  toolByCallId: Map<string, ManagedToolTrace>;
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

function normalizeComparableProviderUrl(raw: string | null | undefined): string {
  const cleaned = (raw ?? '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return cleaned.toLowerCase();
  }
}

function resolveProbeCredentialsForBaseUrl(input: {
  requestedBaseUrl?: string;
  savedBaseUrl: string;
  requestedApiKey?: string;
  savedApiKey?: string;
}): { baseUrl: string; apiKey?: string; baseUrlOverridden: boolean } {
  const trimmedReqUrl = typeof input.requestedBaseUrl === 'string' ? input.requestedBaseUrl.trim() : '';
  const baseUrl = trimmedReqUrl || input.savedBaseUrl;
  const baseUrlOverridden =
    Boolean(trimmedReqUrl) &&
    normalizeComparableProviderUrl(trimmedReqUrl) !==
      normalizeComparableProviderUrl(input.savedBaseUrl);
  const explicitKey = typeof input.requestedApiKey === 'string' ? input.requestedApiKey.trim() : '';
  // Security Gate (P1-S1): Never attach saved secrets when probing an overridden/untrusted baseUrl
  const apiKey = explicitKey || (baseUrlOverridden ? undefined : input.savedApiKey);
  return { baseUrl, ...(apiKey ? { apiKey } : {}), baseUrlOverridden };
}

function deriveTurnTitle(rawText: string): string {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Managed Turn';
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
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

  const hookOAuthFlows = new Map<
    string,
    { flowId: string; providerId: ManagedOAuthProviderId; mode: 'pkce' | 'device' }
  >();

  const oauthManager = new ManagedOAuthSessionManager({
    fetchImpl: options.fetchImpl,
    sink: {
      saveOAuthCredentials: (providerId, creds) => {
        store.setOAuthCredentials(providerId, {
          accessToken: creds.accessToken,
          ...(creds.refreshToken ? { refreshToken: creds.refreshToken } : {}),
          accountLabel: creds.accountId ?? `${providerId}-plan`,
          ...(creds.expiresAt !== undefined ? { expiresAt: creds.expiresAt } : {}),
          setActive: true,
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
  const existingSessionIds = new Set<string>();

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
        activeTurnIds.add(payload.turnId);
        const assistantMsgId = `asst_${payload.turnId}`;
        inflightTurns.set(payload.turnId, {
          assistantMsgId,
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
          turnTitle: userMsg?.text ? deriveTurnTitle(userMsg.text) : updated?.title || 'Managed Turn',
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
        activeTurnIds.delete(payload.turnId);
        const acc = inflightTurns.get(payload.turnId);
        inflightTurns.delete(payload.turnId);

        const finalText = payload.text || acc?.text || '';
        const finalThought = payload.thought || acc?.thought || undefined;
        const toolTraces =
          acc && acc.toolTraces.length > 0 ? acc.toolTraces.map((t) => ({ ...t })) : undefined;
        const isCancelled = payload.stopReason === 'cancelled';

        const assistantMsg =
          finalText || finalThought || toolTraces
            ? store.appendMessage({
                id: acc?.assistantMsgId ?? `asst_${payload.turnId}`,
                sessionId,
                role: 'assistant',
                text: finalText,
                ...(finalThought ? { thought: finalThought } : {}),
                ...(toolTraces ? { toolTraces } : {}),
                stopReason: payload.stopReason,
              })
            : undefined;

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
          });
        } else {
          store.appendEvent({
            type: 'turn.completed',
            sessionId,
            turnId: payload.turnId,
            stopReason: payload.stopReason,
            ...(assistantMsg ? { message: assistantMsg } : {}),
            status: 'idle',
          });
        }

        factoryCtx.onTurnFinished({
          sessionId,
          hasRemainingActiveTurns: activeTurnIds.size > 0,
        });
        return;
      }

      case 'turn.failed': {
        if (payload.turnId) {
          activeTurnIds.delete(payload.turnId);
          inflightTurns.delete(payload.turnId);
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
    });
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

  fxDriver = new ManagedFxDriver({
    durability,
    agentName: 'hi0-managed',
    tools: factoryCtx.tools,
    effortPolicy,
    fetchImpl: options.fetchImpl,
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
    getLiveToolActivity: (sessionId, activeToolName) =>
      factoryCtx.getLiveToolActivity?.(sessionId, activeToolName) ?? null,
    resolveProviderConfig: resolveSessionProviderConfig,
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

  const buildLiveSnapshot = async (
    sessionId: string,
    snapOpts?: { includeStageFrame?: boolean },
  ): Promise<ManagedLiveExecutionSnapshot> => {
    const sess = store.getSession(sessionId);
    const recentMessages = store.listMessages(sessionId).slice(-6);
    const isRunning = fxDriver.isSessionRunning(sessionId);
    const activeTurn = fxDriver.getActiveTurnTelemetry(sessionId);
    const stageFrame =
      snapOpts?.includeStageFrame !== false
        ? ((await hooks?.captureStageFrame?.(sessionId)) ??
            (await factoryCtx.captureStageFrame?.(sessionId)) ??
            null)
        : null;
    return {
      sessionId,
      ...(sess?.title ? { sessionTitle: sess.title } : {}),
      isRunning,
      recentMessages,
      activeTurn,
      stageFrame,
    };
  };

  const duplexSidecar = new ManagedDuplexSidecar({
    fetchImpl: options.fetchImpl,
    resolveProviderConfig: resolveSessionProviderConfig,
    onOAuthCredentialsRefreshed: persistRefreshedOAuth,
    buildSnapshot: buildLiveSnapshot,
    emitEvent: (sessionId, payload) => {
      handleDriverEvent(sessionId, payload);
    },
    onCompleted: (outcome) => {
      if (!store.getSession(outcome.sessionId)) return;
      const workerBusy = fxDriver.isSessionRunning(outcome.sessionId);
      store.appendMessage({
        id: `mmsg_ask_u_${outcome.queryId}`,
        sessionId: outcome.sessionId,
        role: 'user',
        text: outcome.question,
        mode: 'ask',
        sidecar: true,
        queryId: outcome.queryId,
        updateSessionPreview: !workerBusy,
      });
      store.appendMessage({
        id: `mmsg_ask_a_${outcome.queryId}`,
        sessionId: outcome.sessionId,
        role: 'assistant',
        text: outcome.answer,
        mode: 'ask',
        sidecar: true,
        queryId: outcome.queryId,
        stopReason: 'sidecar',
        updateSessionPreview: !workerBusy,
      });
    },
  });

  let closed = false;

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
      if (patch.effortMode !== undefined && !isValidEffortMode(patch.effortMode)) {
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

    async fetchProviderModels(input) {
      const fallbackActive = store.getPublicConfig().activeProvider;
      const targetProvider =
        input.provider ?? input.providerId ?? input.activeProvider ?? fallbackActive;
      if (!isValidManagedProviderId(targetProvider)) {
        return {
          ok: false,
          provider: fallbackActive,
          providerId: fallbackActive,
          models: [],
          modelInfos: [],
          latencyMs: 0,
          source: 'preset',
          error: `Unsupported provider: ${String(targetProvider)}`,
        };
      }

      const saved = store.getProviderCredentials(targetProvider);
      const protocol =
        input.protocol !== undefined
          ? normalizeRelayProtocol(input.protocol, targetProvider)
          : saved.protocol;
      const { baseUrl, apiKey } = resolveProbeCredentialsForBaseUrl({
        requestedBaseUrl: input.baseUrl,
        savedBaseUrl: saved.baseUrl,
        requestedApiKey: input.apiKey,
        savedApiKey: saved.apiKey,
      });

      const fetched = await fetchUpstreamProviderModels({
        providerId: targetProvider,
        ...(protocol ? { protocol } : {}),
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: options.fetchImpl,
      });

      const config = fetched.ok
        ? store.recordProviderProbe(targetProvider, {
            models: fetched.models,
            modelInfos: fetched.modelInfos,
          })
        : store.getPublicConfig();

      return {
        ok: fetched.ok,
        provider: targetProvider,
        providerId: targetProvider,
        models: fetched.models,
        modelInfos: fetched.modelInfos,
        latencyMs: fetched.latencyMs,
        source: fetched.source,
        config,
        ...(fetched.error ? { error: fetched.error } : {}),
      };
    },

    async getCatalog(catalogOpts) {
      if (catalogOpts?.refresh) {
        await maybeSyncCatalogInBackground(true);
      } else {
        void maybeSyncCatalogInBackground(false);
      }

      const ext = getExternalCatalogSnapshot();
      const modelsByProvider: ManagedCatalogResponse['modelsByProvider'] = {};
      for (const preset of MANAGED_PROVIDER_PRESETS) {
        modelsByProvider[preset.id] = preset.suggestedModels.map((m) =>
          inferModelCapabilities(m, preset.id, preset.protocol, 'preset'),
        );
      }
      return {
        ok: true,
        updatedAt: ext.updatedAt || Date.now(),
        source: ext.hasSyncedData ? 'synced' : 'builtin',
        presets: MANAGED_PROVIDER_PRESETS,
        modelsByProvider,
        catalogModels:
          ext.models.length > 0 ? ext.models : [...BUILTIN_DEC_2026_CATALOG_MODELS],
      };
    },

    async testProviderConnection(input) {
      const started = Date.now();
      const fallbackActive = store.getPublicConfig().activeProvider;
      const targetProvider =
        input.provider ?? input.providerId ?? input.activeProvider ?? fallbackActive;
      if (!isValidManagedProviderId(targetProvider)) {
        return {
          ok: false,
          provider: fallbackActive,
          providerId: fallbackActive,
          model: '',
          verifiedModel: '',
          latencyMs: Math.max(0, Date.now() - started),
          models: [],
          modelInfos: [],
          stage: 'models',
          error: `Unsupported provider: ${String(targetProvider)}`,
        };
      }

      const saved = store.getProviderCredentials(targetProvider);
      const preset = getManagedProviderPreset(targetProvider);
      const protocol =
        input.protocol !== undefined
          ? normalizeRelayProtocol(input.protocol, targetProvider)
          : saved.protocol ?? preset.protocol;
      const model =
        typeof input.model === 'string' && input.model.trim() ? input.model.trim() : saved.model;
      const { baseUrl, apiKey, baseUrlOverridden } = resolveProbeCredentialsForBaseUrl({
        requestedBaseUrl: input.baseUrl,
        savedBaseUrl: saved.baseUrl,
        requestedApiKey: input.apiKey,
        savedApiKey: saved.apiKey,
      });

      if (hooks?.probeProvider) {
        const probeRes = await hooks.probeProvider({
          provider: targetProvider,
          model,
          baseUrl,
          apiKey,
          oauthConnected: !baseUrlOverridden && Boolean(saved.oauth?.accessToken),
        });
        const latencyMs = Math.max(1, Date.now() - started);
        const fallbackInfos = preset.suggestedModels.map((m) =>
          inferModelCapabilities(m, targetProvider, protocol, 'preset'),
        );
        const config = probeRes.ok
          ? store.recordProviderProbe(targetProvider, {
              models: fallbackInfos.map((m) => m.id),
              modelInfos: fallbackInfos,
              latencyMs,
            })
          : store.getPublicConfig();
        return {
          ok: probeRes.ok,
          provider: targetProvider,
          providerId: targetProvider,
          model,
          verifiedModel: model,
          latencyMs,
          models: fallbackInfos.map((m) => m.id),
          modelInfos: fallbackInfos,
          stage: preset.authKind === 'oauth' ? 'oauth' : 'inference',
          config,
          ...(probeRes.message ? { message: probeRes.message } : {}),
          ...(probeRes.error ? { error: probeRes.error } : {}),
        };
      }

      const probe = await probeProviderConnection({
        providerId: targetProvider,
        ...(protocol ? { protocol } : {}),
        model,
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(typeof input.verifyInference === 'boolean'
          ? { verifyInference: input.verifyInference }
          : {}),
        oauthCredentials:
          !baseUrlOverridden && saved.oauth
            ? {
                accessToken: saved.oauth.accessToken,
                ...(saved.oauth.refreshToken ? { refreshToken: saved.oauth.refreshToken } : {}),
                ...(saved.oauth.accountLabel ? { accountId: saved.oauth.accountLabel } : {}),
                ...(saved.oauth.expiresAt !== undefined ? { expiresAt: saved.oauth.expiresAt } : {}),
              }
            : null,
        fetchImpl: options.fetchImpl,
      });

      if (probe.refreshedCredentials) {
        const refreshed = probe.refreshedCredentials;
        store.setOAuthCredentials(targetProvider, {
          accessToken: refreshed.accessToken,
          ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
          ...(refreshed.accountId || saved.oauth?.accountLabel
            ? { accountLabel: refreshed.accountId ?? saved.oauth?.accountLabel }
            : {}),
          ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
          setActive: false,
        });
      }

      const config = store.recordProviderProbe(targetProvider, {
        ...(probe.models.length > 0 ? { models: probe.models, modelInfos: probe.modelInfos } : {}),
        ...(probe.ok ? { latencyMs: Math.max(1, probe.latencyMs) } : {}),
      });

      return {
        ok: probe.ok,
        provider: targetProvider,
        providerId: targetProvider,
        model: probe.verifiedModel || model,
        verifiedModel: probe.verifiedModel || model,
        latencyMs: Math.max(1, probe.latencyMs),
        models: probe.models,
        modelInfos: probe.modelInfos,
        stage: probe.stage,
        config,
        ...(probe.ok ? { message: 'Connection verified.' } : {}),
        ...(probe.error ? { error: probe.error } : {}),
      };
    },

    async startOAuth(providerId, mode) {
      if (providerId !== 'codex' && providerId !== 'grok') {
        throw new Error(`Provider "${String(providerId)}" does not use OAuth sign-in.`);
      }
      if (hooks?.oauthDriver?.start) {
        const custom = await hooks.oauthDriver.start(providerId, mode);
        hookOAuthFlows.set(custom.flowId, {
          flowId: custom.flowId,
          providerId,
          mode: custom.mode,
        });
        return {
          ok: true,
          provider: providerId,
          providerId,
          ...custom,
        } as ManagedOAuthStartResult;
      }

      const started = await oauthManager.start(providerId, mode ? { mode } : {});
      if (started.mode === 'device') {
        return {
          ok: true,
          flowId: started.flowId,
          provider: providerId,
          providerId,
          mode: 'device',
          verificationUrl: started.verificationUrl,
          url: started.verificationUrl,
          authUrl: started.verificationUrl,
          userCode: started.userCode,
          intervalMs: started.intervalMs,
          expiresAt: started.expiresAt,
        };
      }
      return {
        ok: true,
        flowId: started.flowId,
        provider: providerId,
        providerId,
        mode: 'pkce',
        url: started.url,
        authUrl: started.url,
      };
    },

    async completeOAuth(input) {
      const hookFlow = hookOAuthFlows.get(input.flowId);
      if (hookFlow && hooks?.oauthDriver?.complete) {
        if (hookFlow.mode === 'pkce' && (!input.callbackUrl || !input.callbackUrl.trim())) {
          throw new Error('callbackUrl is required to complete PKCE OAuth sign-in.');
        }
        const res = await hooks.oauthDriver.complete({
          flowId: hookFlow.flowId,
          providerId: hookFlow.providerId,
          mode: hookFlow.mode,
          callbackUrl: input.callbackUrl,
        });
        if (res.status === 'authorized') {
          hookOAuthFlows.delete(hookFlow.flowId);
          store.setOAuthCredentials(hookFlow.providerId, {
            accessToken: `oauth_hook_token_${randomBytes(8).toString('hex')}`,
            accountLabel: res.accountLabel ?? `${hookFlow.providerId}-plan`,
            setActive: true,
          });
        }
        return {
          ok: true,
          status: res.status,
          provider: hookFlow.providerId,
          providerId: hookFlow.providerId,
          accountLabel: res.accountLabel ?? null,
          config: store.getPublicConfig(),
        };
      }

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

    async logoutOAuth(providerId) {
      if (providerId !== 'codex' && providerId !== 'grok') {
        throw new Error(`Provider "${String(providerId)}" is not an OAuth provider.`);
      }
      await oauthManager.disconnect(providerId);
      return store.getPublicConfig();
    },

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

    async deleteSession(sessionId) {
      if (!store.getSession(sessionId)) {
        existingSessionIds.delete(sessionId);
        return false;
      }
      existingSessionIds.delete(sessionId);
      pinnedUserContextBySession.delete(sessionId);
      await fxDriver.cancelSession(sessionId);
      const deleted = store.deleteSession(sessionId);
      existingSessionIds.delete(sessionId);
      return deleted;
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

      store.setActiveSessionId(sessionId);

      if (isRunning && requestedMode === 'prompt') {
        const err = new Error(
          'A turn is already running on this session; use mode="steer" or mode="followup".',
        ) as Error & { statusCode?: number };
        err.statusCode = 409;
        throw err;
      }

      const driverImages: ManagedInputImage[] | undefined = submitOptions?.images?.map((img) => ({
        mimeType: img.mimeType,
        data: img.data,
      }));
      const messageId = `mmsg_${randomBytes(12).toString('hex')}`;

      if (!isRunning) {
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

      const submitted = await fxDriver.submitInput(sessionId, text, {
        mode: requestedMode,
        ...(driverImages ? { images: driverImages } : {}),
        messageId,
      });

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
          session: store.getSession(sessionId)!,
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
          session: store.getSession(sessionId)!,
        };
      }

      return {
        accepted: true,
        mode: 'prompt',
        session: store.getSession(sessionId)!,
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
      const workerBusy = fxDriver.isSessionRunning(sessionId);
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

    async close() {
      if (closed) return;
      closed = true;
      existingSessionIds.clear();
      await duplexSidecar.close();
      await fxDriver.close();
      worldInstance.close();
      store.close();
      try {
        db.close();
      } catch {
        // Already closed
      }
    },
  };
}
