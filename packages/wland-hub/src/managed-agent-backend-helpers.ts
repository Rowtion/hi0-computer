import {
  BUILTIN_DEC_2026_CATALOG_MODELS,
  fetchProviderModels as fetchUpstreamProviderModels,
  getExternalCatalogSnapshot,
  inferModelCapabilities,
  isValidManagedProviderId,
  normalizeRelayProtocol,
  probeProviderConnection,
  type ManagedOAuthRefreshCoordinator,
} from '@hi0/managed-agent';
import {
  MANAGED_EFFORT_MODES,
  type ManagedCatalogResponse,
  type ManagedEffortMode,
  type ManagedModelInfo,
  type ManagedProviderId,
  type ManagedProviderModelsResponse,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedRelayProtocol,
} from '@hi0/protocol';
import type {
  DefaultManagedBackendHooks,
  ManagedOAuthCompleteInput,
  ManagedOAuthCompleteResult,
  ManagedOAuthProviderId,
  ManagedOAuthStartResult,
  ManagedProviderModelsInput,
  ManagedProviderTestInput,
  ManagedProviderTestResult,
} from './managed-agent-host.js';

const VALID_EFFORT_MODE_SET = new Set<string>(MANAGED_EFFORT_MODES);

export function isValidManagedEffortMode(value: unknown): value is ManagedEffortMode {
  return typeof value === 'string' && VALID_EFFORT_MODE_SET.has(value);
}

export function formatManagedTurnTitle(
  rawText: string,
  fallback: string,
  scrubText?: (text: string) => string,
): string {
  const clean = (scrubText ? scrubText(rawText) : rawText).replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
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

export function resolveProbeCredentialsForBaseUrl(input: {
  requestedBaseUrl?: string;
  savedBaseUrl: string;
  requestedApiKey?: string;
  savedApiKey?: string;
}): { baseUrl: string; apiKey?: string; baseUrlOverridden: boolean } {
  const trimmedReqUrl =
    typeof input.requestedBaseUrl === 'string' ? input.requestedBaseUrl.trim() : '';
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

export type OAuthStartPayload =
  | {
      flowId: string;
      mode: 'device';
      verificationUrl: string;
      userCode: string;
      intervalMs: number;
      expiresAt: number;
    }
  | { flowId: string; mode: 'pkce'; url: string };

export function formatOAuthStartResult(
  providerId: ManagedOAuthProviderId,
  started: OAuthStartPayload,
): ManagedOAuthStartResult {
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
}

export interface HookOAuthFlowRecord {
  flowId: string;
  providerId: ManagedOAuthProviderId;
  mode: 'pkce' | 'device';
}

export interface ProviderProbeState {
  preset: ManagedProviderPreset;
  protocol?: ManagedRelayProtocol;
  model: string;
  baseUrl: string;
  apiKey?: string;
  oauthConnected: boolean;
  oauthCredentials: {
    accessToken: string;
    refreshToken?: string;
    accountId?: string;
    expiresAt?: number;
  } | null;
}

export interface SharedManagedProviderAdapter {
  presets: readonly ManagedProviderPreset[];
  hooks?: DefaultManagedBackendHooks;
  fetchImpl?: typeof fetch;
  oauthCoordinator?: ManagedOAuthRefreshCoordinator;
  getActiveProvider: () => ManagedProviderId;
  getPublicConfig: () => ManagedProviderPublicConfig;
  syncCatalog: (refresh: boolean) => Promise<void> | void;
  getProviderProbeState: (
    providerId: ManagedProviderId,
    createIfMissing: boolean,
  ) => ProviderProbeState;
  recordProbeResult: (
    providerId: ManagedProviderId,
    result: {
      ok: boolean;
      models?: string[];
      modelInfos?: ManagedModelInfo[];
      latencyMs?: number;
      fromHook?: boolean;
    },
  ) => ManagedProviderPublicConfig;
  saveRefreshedOAuthCredentials?: (
    providerId: ManagedProviderId,
    refreshed: {
      accessToken: string;
      refreshToken?: string;
      accountId?: string;
      expiresAt?: number;
    },
  ) => void;
  startNativeOAuth: (
    providerId: ManagedOAuthProviderId,
    mode?: 'pkce' | 'device',
  ) => Promise<ManagedOAuthStartResult>;
  saveHookOAuthAuthorized: (providerId: ManagedOAuthProviderId, accountLabel: string | null) => void;
  completeNativeOAuth: (
    input: ManagedOAuthCompleteInput,
    hookFlow?: HookOAuthFlowRecord,
    clearHookFlow?: () => void,
  ) => Promise<ManagedOAuthCompleteResult>;
  clearOAuth: (providerId: ManagedOAuthProviderId) => Promise<void> | void;
}

export function createSharedManagedProviderOps(adapter: SharedManagedProviderAdapter) {
  const hookOAuthFlows = new Map<string, HookOAuthFlowRecord>();

  return {
    async fetchProviderModels(
      input: ManagedProviderModelsInput,
    ): Promise<ManagedProviderModelsResponse> {
      const fallbackActive = adapter.getActiveProvider();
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
      const saved = adapter.getProviderProbeState(targetProvider, false);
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
        ...(adapter.fetchImpl ? { fetchImpl: adapter.fetchImpl } : {}),
      });
      const config = fetched.ok
        ? adapter.recordProbeResult(targetProvider, {
            ok: true,
            models: fetched.models,
            modelInfos: fetched.modelInfos,
          })
        : adapter.getPublicConfig();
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

    async getCatalog(options?: { refresh?: boolean }): Promise<ManagedCatalogResponse> {
      await adapter.syncCatalog(Boolean(options?.refresh));
      const ext = getExternalCatalogSnapshot();
      const modelsByProvider: ManagedCatalogResponse['modelsByProvider'] = {};
      for (const preset of adapter.presets) {
        modelsByProvider[preset.id] =
          preset.modelInfos ??
          preset.suggestedModels.map((m) =>
            inferModelCapabilities(m, preset.id, preset.protocol, 'preset'),
          );
      }
      return {
        ok: true,
        updatedAt: ext.updatedAt || Date.now(),
        source: ext.hasSyncedData ? 'synced' : 'builtin',
        presets: adapter.presets,
        modelsByProvider,
        catalogModels:
          ext.models.length > 0 ? ext.models : [...BUILTIN_DEC_2026_CATALOG_MODELS],
      };
    },

    async testProviderConnection(
      input: ManagedProviderTestInput,
    ): Promise<ManagedProviderTestResult> {
      const started = Date.now();
      const fallbackActive = adapter.getActiveProvider();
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

      const saved = adapter.getProviderProbeState(targetProvider, true);
      const preset = saved.preset;
      const protocol =
        input.protocol !== undefined
          ? normalizeRelayProtocol(input.protocol, targetProvider)
          : (saved.protocol ?? preset.protocol);
      const model =
        typeof input.model === 'string' && input.model.trim() ? input.model.trim() : saved.model;
      const { baseUrl, apiKey, baseUrlOverridden } = resolveProbeCredentialsForBaseUrl({
        requestedBaseUrl: input.baseUrl,
        savedBaseUrl: saved.baseUrl,
        requestedApiKey: input.apiKey,
        savedApiKey: saved.apiKey,
      });

      if (adapter.hooks?.probeProvider) {
        const probeRes = await adapter.hooks.probeProvider({
          provider: targetProvider,
          model,
          baseUrl,
          apiKey,
          oauthConnected: !baseUrlOverridden && saved.oauthConnected,
        });
        const latencyMs = Math.max(1, Date.now() - started);
        const fallbackInfos =
          preset.modelInfos ??
          preset.suggestedModels.map((m) =>
            inferModelCapabilities(m, targetProvider, protocol, 'preset'),
          );
        const config = adapter.recordProbeResult(targetProvider, {
          ok: probeRes.ok,
          models: fallbackInfos.map((m) => m.id),
          modelInfos: fallbackInfos,
          latencyMs,
          fromHook: true,
        });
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
        oauthCredentials: !baseUrlOverridden ? saved.oauthCredentials : null,
        ...(adapter.oauthCoordinator ? { oauthCoordinator: adapter.oauthCoordinator } : {}),
        ...(adapter.fetchImpl ? { fetchImpl: adapter.fetchImpl } : {}),
      });

      if (probe.refreshedCredentials) {
        adapter.saveRefreshedOAuthCredentials?.(targetProvider, probe.refreshedCredentials);
      }

      const config = adapter.recordProbeResult(targetProvider, {
        ok: probe.ok,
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

    async startOAuth(
      providerId: ManagedOAuthProviderId,
      mode?: 'pkce' | 'device',
    ): Promise<ManagedOAuthStartResult> {
      if (providerId !== 'codex' && providerId !== 'grok') {
        throw new Error(`Provider "${String(providerId)}" does not use OAuth sign-in.`);
      }
      if (adapter.hooks?.oauthDriver?.start) {
        const custom = await adapter.hooks.oauthDriver.start(providerId, mode);
        hookOAuthFlows.set(custom.flowId, { flowId: custom.flowId, providerId, mode: custom.mode });
        return {
          ok: true,
          provider: providerId,
          providerId,
          ...custom,
        } as ManagedOAuthStartResult;
      }
      return await adapter.startNativeOAuth(providerId, mode);
    },

    async completeOAuth(input: ManagedOAuthCompleteInput): Promise<ManagedOAuthCompleteResult> {
      const hookFlow = hookOAuthFlows.get(input.flowId);
      if (hookFlow && adapter.hooks?.oauthDriver?.complete) {
        if (hookFlow.mode === 'pkce' && (!input.callbackUrl || !input.callbackUrl.trim())) {
          throw new Error('callbackUrl is required to complete PKCE OAuth sign-in.');
        }
        const res = await adapter.hooks.oauthDriver.complete({
          flowId: hookFlow.flowId,
          providerId: hookFlow.providerId,
          mode: hookFlow.mode,
          callbackUrl: input.callbackUrl,
        });
        if (res.status === 'authorized') {
          hookOAuthFlows.delete(hookFlow.flowId);
          adapter.saveHookOAuthAuthorized(hookFlow.providerId, res.accountLabel ?? null);
        }
        return {
          ok: true,
          status: res.status,
          provider: hookFlow.providerId,
          providerId: hookFlow.providerId,
          accountLabel: res.accountLabel ?? null,
          config: adapter.getPublicConfig(),
        };
      }
      return await adapter.completeNativeOAuth(
        input,
        hookFlow,
        hookFlow ? () => hookOAuthFlows.delete(hookFlow.flowId) : undefined,
      );
    },

    async logoutOAuth(providerId: ManagedOAuthProviderId): Promise<ManagedProviderPublicConfig> {
      if (providerId !== 'codex' && providerId !== 'grok') {
        throw new Error(`Provider "${String(providerId)}" is not an OAuth provider.`);
      }
      await adapter.clearOAuth(providerId);
      return adapter.getPublicConfig();
    },
  };
}
