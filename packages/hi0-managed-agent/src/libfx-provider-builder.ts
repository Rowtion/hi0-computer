import type {
  Durability,
  FxAgentHostTool,
  FxFetch,
  FxNodeAgentOptions,
  FxProviderCredentials,
} from 'libfx/node';
import { createAnthropicMessagesFetch } from './anthropic-messages-fetch.js';
import {
  GOOGLE_ROUTED_FAST_MODEL,
  resolveEffectiveGoogleFallbackModel,
} from './gemini-decision-router.js';
import {
  createGoogleInteractionsFetch,
  type CapturedGoogleProviderError,
  type GoogleToolImageRegistry,
  resolveLibfxGoogleModelId,
} from './google-interactions-fetch.js';
import {
  buildCustomProviderModelsMap,
  getManagedProviderPreset,
  inferCustomModelMetadata,
  isLoopbackUrl,
  isNativeGoogleGeminiUrl,
} from './providers.js';
import {
  ensureResilientFetch,
  type ResilientFetchOptions,
} from './resilient-fetch.js';
import { createScreenshotRetentionFetch } from './screenshot-retention-fetch.js';
import type { ManagedOAuthRefreshCoordinator } from './oauth.js';
import type { ManagedResolvedProviderConfig } from './types.js';

const MAX_CUSTOM_PROVIDER_NAME_LENGTH = 60;

interface BuildLibfxAgentOptionsParams {
  config: ManagedResolvedProviderConfig;
  agentName: string;
  durability: Durability;
  tools: readonly FxAgentHostTool[];
  fetchImpl?: typeof fetch | FxFetch;
  resilientFetch?: ResilientFetchOptions;
  getLatestConfig: () => ManagedResolvedProviderConfig | null;
  oauthCoordinator?: ManagedOAuthRefreshCoordinator;
  onOAuthCredentialsRefreshed?: (
    providerId: 'codex' | 'grok',
    credentials: FxProviderCredentials,
  ) => void | Promise<void>;
  googleToolImages: GoogleToolImageRegistry;
  resolveGoogleRequestedModel: (effectiveDefaultModel: string) => string;
  onGoogleProviderError?: (error: CapturedGoogleProviderError) => void;
  signaturePrefix?: string;
  includeToolKeyInSignature: boolean;
  customProviderNamePrefix: string;
}

/**
 * Package-internal builder for `libfx` `FxNodeAgentOptions` and cache signatures shared across
 * `ManagedFxDriver` and `ManagedDuplexSidecar`.
 */
export function buildLibfxAgentOptionsAndSignature(
  params: BuildLibfxAgentOptionsParams,
): { signature: string; agentOptions: FxNodeAgentOptions } {
  const {
    config,
    agentName,
    durability,
    tools,
    fetchImpl,
    resilientFetch,
    getLatestConfig,
    oauthCoordinator,
    onOAuthCredentialsRefreshed,
    googleToolImages,
    resolveGoogleRequestedModel,
    onGoogleProviderError,
    signaturePrefix,
    includeToolKeyInSignature,
    customProviderNamePrefix,
  } = params;

  const preset = getManagedProviderPreset(config.providerId);
  const model = config.model.trim() || preset.defaultModel;
  const rawBaseUrl = (config.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
  const upstreamFetch: FxFetch = ensureResilientFetch(fetchImpl, resilientFetch);
  const retainedUpstreamFetch: FxFetch = createScreenshotRetentionFetch({ upstreamFetch });

  const normalizedPrefix = signaturePrefix
    ? signaturePrefix.endsWith('::')
      ? signaturePrefix
      : `${signaturePrefix}::`
    : '';
  const toolKey = includeToolKeyInSignature
    ? tools.map((t) => `${t.name}:${t.idempotent ? '1' : '0'}`).join(',')
    : '';
  const formatSignature = (core: string): string => {
    const prefixed = `${normalizedPrefix}${core}`;
    return includeToolKeyInSignature ? `${prefixed}::${toolKey}` : prefixed;
  };

  // 1. Native Vercel AI Gateway
  if (config.providerId === 'gateway') {
    const apiKey = (config.apiKey ?? '').trim();
    if (!apiKey) {
      throw new Error('AI Gateway API key is not configured.');
    }
    return {
      signature: formatSignature(`gateway::${apiKey}`),
      agentOptions: {
        name: agentName,
        durability,
        provider: 'gateway',
        apiKey,
        model,
        tools,
        fetch: retainedUpstreamFetch,
        handOffOnSigterm: false,
      },
    };
  }

  // 2. Native ChatGPT Plan (`codex`) or xAI Grok Plan (`grok`) OAuth
  if (config.providerId === 'codex' || config.providerId === 'grok') {
    const oauthProvider = config.providerId;
    if (!config.oauth?.accessToken) {
      throw new Error(`OAuth sign-in is required for provider "${oauthProvider}".`);
    }
    const loadCreds = async () => {
      const latestConfig = getLatestConfig();
      const latest =
        latestConfig?.providerId === oauthProvider ? latestConfig.oauth : config.oauth;
      if (oauthCoordinator) {
        const { credentials } = await oauthCoordinator.resolveCredentials(oauthProvider, latest, {
          ...(fetchImpl ? { fetchImpl } : {}),
        });
        return credentials;
      }
      if (!latest?.accessToken) {
        throw new Error(`Missing OAuth credentials for provider "${oauthProvider}".`);
      }
      return latest;
    };
    const handleRefreshed = async (refreshed: FxProviderCredentials) => {
      if (
        oauthCoordinator &&
        !oauthCoordinator.setCredentials(oauthProvider, refreshed, { source: 'refresh' })
      ) {
        return;
      }
      await onOAuthCredentialsRefreshed?.(oauthProvider, refreshed);
    };
    return {
      signature: formatSignature(`oauth::${oauthProvider}`),
      agentOptions:
        oauthProvider === 'codex'
          ? {
              name: agentName,
              durability,
              provider: 'codex',
              credentials: loadCreds,
              onCredentials: handleRefreshed,
              model,
              tools,
              fetch: retainedUpstreamFetch,
              handOffOnSigterm: false,
            }
          : {
              name: agentName,
              durability,
              provider: 'grok',
              credentials: loadCreds,
              onCredentials: handleRefreshed,
              model,
              tools,
              fetch: retainedUpstreamFetch,
              handOffOnSigterm: false,
            },
    };
  }

  // 3. Native Google Gemini (`/v1beta/interactions`) when using official Gemini base URL
  if (config.providerId === 'gemini' && isNativeGoogleGeminiUrl(rawBaseUrl)) {
    const apiKey = (config.apiKey ?? '').trim();
    if (!apiKey) {
      throw new Error('Google Gemini API key is not configured.');
    }
    const effectiveDefaultModel = resolveEffectiveGoogleFallbackModel(
      model,
      GOOGLE_ROUTED_FAST_MODEL,
      config.discoveredModels,
    );
    const libfxModel = resolveLibfxGoogleModelId(effectiveDefaultModel);
    const googleFetch = createGoogleInteractionsFetch({
      registry: googleToolImages,
      upstreamFetch,
      resolveRequestedModel: () => resolveGoogleRequestedModel(effectiveDefaultModel),
      ...(onGoogleProviderError ? { onProviderError: onGoogleProviderError } : {}),
    });
    return {
      signature: formatSignature('google::native'),
      agentOptions: {
        name: agentName,
        durability,
        provider: 'google',
        credentials: async () => {
          const latestConfig = getLatestConfig();
          return {
            apiKey:
              (latestConfig?.providerId === 'gemini' ? latestConfig.apiKey : config.apiKey) ??
              apiKey,
          };
        },
        model: libfxModel,
        tools,
        fetch: googleFetch,
        handOffOnSigterm: false,
      },
    };
  }

  // 4. Custom provider (Anthropic via fidelity `/v1/messages` bridge, OpenAI, OpenRouter, DeepSeek, Ollama, LM Studio, Custom)
  if (!rawBaseUrl) {
    throw new Error(`Base URL is required for provider "${config.providerId}".`);
  }
  const apiKey = (config.apiKey ?? '').trim();
  const requiresApiKey = preset.authKind !== 'optional_key' && !isLoopbackUrl(rawBaseUrl);
  if (requiresApiKey && !apiKey) {
    throw new Error(`API key is not configured for provider "${config.providerId}".`);
  }

  const hasApiKey = Boolean(apiKey);
  const effectiveProtocol = config.protocol ?? preset.protocol;
  const modelsMap = buildCustomProviderModelsMap(
    config.providerId,
    model,
    effectiveProtocol,
    config.discoveredModels,
  );
  const modelKeysSig = Object.keys(modelsMap).sort().join('|');
  const useAnthropicBridge =
    config.providerId === 'anthropic' || effectiveProtocol === 'anthropic-messages';
  const fetchForProvider = useAnthropicBridge
    ? createAnthropicMessagesFetch({
        baseUrl: rawBaseUrl,
        apiKey: () => {
          const latestConfig = getLatestConfig();
          return latestConfig?.providerId === config.providerId
            ? latestConfig.apiKey
            : config.apiKey;
        },
        upstreamFetch,
        sendBearerAuthorization: config.providerId !== 'anthropic',
      })
    : retainedUpstreamFetch;

  const maxSlugLength = Math.max(
    1,
    MAX_CUSTOM_PROVIDER_NAME_LENGTH - customProviderNamePrefix.length,
  );
  const safeProviderSlug = config.providerId
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, maxSlugLength);
  const providerName = `${customProviderNamePrefix}${safeProviderSlug}`;
  return {
    signature: formatSignature(
      `custom::${config.providerId}::${effectiveProtocol ?? 'default'}::${rawBaseUrl}::key=${hasApiKey ? '1' : '0'}::models=${modelKeysSig}`,
    ),
    agentOptions: {
      name: agentName,
      durability,
      provider: {
        name: providerName,
        baseUrl: rawBaseUrl,
        models: modelsMap,
        modelDefaults: inferCustomModelMetadata(config.providerId, model, effectiveProtocol),
      },
      ...(hasApiKey
        ? {
            credentials: async () => {
              const latestConfig = getLatestConfig();
              return {
                apiKey: (
                  (latestConfig?.providerId === config.providerId
                    ? latestConfig.apiKey
                    : config.apiKey) ?? apiKey
                ).trim(),
              };
            },
          }
        : {}),
      model,
      tools,
      fetch: fetchForProvider,
      handOffOnSigterm: false,
    },
  };
}
