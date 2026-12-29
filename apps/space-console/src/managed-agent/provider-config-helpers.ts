import type { MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { resolveGeminiModelFromDiscovered } from '../onboarding/gemini-model-resolver';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  isCustomRelayProviderId,
  normalizeRelayProtocol,
  type ManagedBuiltinProviderId,
  type ManagedEffortMode,
  type ManagedModelInfo,
  type ManagedOAuthCompleteResponse,
  type ManagedOAuthStartResponse,
  type ManagedProviderEntrySummary,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedRelayProtocol,
} from './types';
import type { ConnectedManagedProviderCard } from './useManagedAgent';

export const MANAGED_PROVIDER_I18N_KEYS: Partial<Record<ManagedBuiltinProviderId, MessageKey>> = {
  anthropic: 'settings.agent.provider.anthropic',
  openai: 'settings.agent.provider.openai',
  gemini: 'settings.agent.provider.gemini',
  gateway: 'settings.agent.provider.gateway',
  openrouter: 'settings.agent.provider.openrouter',
  deepseek: 'settings.agent.provider.deepseek',
  zai: 'settings.agent.provider.zai',
  moonshot: 'settings.agent.provider.moonshot',
  qwen: 'settings.agent.provider.qwen',
  ollama: 'settings.agent.provider.ollama',
  lmstudio: 'settings.agent.provider.lmstudio',
  custom: 'settings.agent.provider.custom',
  codex: 'settings.agent.provider.codex',
  grok: 'settings.agent.provider.grok',
};

export const MANAGED_PROVIDER_KEY_URLS: Partial<Record<string, string>> = {
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  openrouter: 'https://openrouter.ai/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
};

export type FormatProviderError = (err: unknown, fallbackMessage: string) => string;

type ManagedProviderFetcher = (input: string, init?: RequestInit) => Promise<Response>;

interface ManagedProviderAuthState {
  isNewRelay: boolean;
  isRelay: boolean;
  isLocal: boolean;
  currentSavedCard: ConnectedManagedProviderCard | undefined;
  currentSavedEntry: ManagedProviderEntrySummary | undefined;
  isCurrentActiveSaved: boolean;
  savedHasApiKey: boolean;
  savedMaskedKey: string;
  savedOauthConnected: boolean;
  savedOauthAccount: string;
}

interface ManagedProviderDraft {
  relayLabelDraft: string;
  protocolDraft: ManagedRelayProtocol;
  baseUrlDraft: string;
  showCustomBaseUrl: boolean;
}

function defaultFormatProviderError(err: unknown, fallbackMessage: string): string {
  if (typeof err === 'string' && err) return err;
  if (err instanceof Error) return err.message;
  return fallbackMessage;
}

export function resolveManagedProviderPreset(
  presets: readonly ManagedProviderPreset[],
  id: ManagedProviderId,
): ManagedProviderPreset {
  const exact = presets.find((p) => p.id === id);
  if (exact) return exact;
  if (isCustomRelayProviderId(id)) {
    return (
      presets.find((p) => p.id === 'custom') ??
      DEFAULT_MANAGED_PROVIDER_PRESETS[DEFAULT_MANAGED_PROVIDER_PRESETS.length - 1]!
    );
  }
  return presets[0] ?? DEFAULT_MANAGED_PROVIDER_PRESETS[0]!;
}

export function resolveManagedProviderLabel(params: {
  id: ManagedProviderId;
  presets?: readonly ManagedProviderPreset[];
  t: (key: MessageKey) => string;
  customLabel?: string;
  labelOverrides?: Partial<Record<ManagedProviderId, string>>;
}): string {
  const override = params.labelOverrides?.[params.id];
  if (override) return override;
  if (params.customLabel && params.customLabel.trim() && isCustomRelayProviderId(params.id)) {
    return params.customLabel.trim();
  }
  const key = MANAGED_PROVIDER_I18N_KEYS[params.id as ManagedBuiltinProviderId];
  if (key) return params.t(key);
  const preset = params.presets?.find((p) => p.id === params.id);
  return preset?.label || params.customLabel || params.id;
}

export function deriveManagedProviderAuthState(params: {
  providerId: ManagedProviderId;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  connectedById: ReadonlyMap<string, ConnectedManagedProviderCard>;
}): ManagedProviderAuthState {
  const { providerId, configured, config, connectedById } = params;
  const isNewRelay = providerId === 'custom';
  const isRelay = isNewRelay || isCustomRelayProviderId(providerId);
  const isLocal = providerId === 'ollama' || providerId === 'lmstudio';
  const currentSavedCard = connectedById.get(providerId);
  const currentSavedEntry = config.configuredProviders?.[providerId];
  const isCurrentActiveSaved = configured && config.activeProvider === providerId;

  const savedHasApiKey = Boolean(
    !isNewRelay &&
      ((isCurrentActiveSaved && config.hasApiKey) ||
        currentSavedCard?.hasApiKey ||
        currentSavedEntry?.hasApiKey),
  );
  const savedMaskedKey =
    (isCurrentActiveSaved ? config.maskedApiKey : undefined) ||
    currentSavedCard?.maskedApiKey ||
    currentSavedEntry?.maskedApiKey ||
    (savedHasApiKey ? '••••••••' : '');

  const savedOauthConnected = Boolean(
    (isCurrentActiveSaved && config.oauthConnected) ||
      currentSavedCard?.oauthConnected ||
      currentSavedEntry?.oauthConnected,
  );
  const savedOauthAccount =
    (isCurrentActiveSaved ? config.oauthAccountLabel : undefined) ||
    currentSavedCard?.oauthAccountLabel ||
    currentSavedEntry?.oauthAccountLabel ||
    '';

  return {
    isNewRelay,
    isRelay,
    isLocal,
    currentSavedCard,
    currentSavedEntry,
    isCurrentActiveSaved,
    savedHasApiKey,
    savedMaskedKey,
    savedOauthConnected,
    savedOauthAccount,
  };
}

export function deriveManagedProviderDraft(params: {
  targetId: ManagedProviderId;
  preset: ManagedProviderPreset;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  connectedById: ReadonlyMap<string, ConnectedManagedProviderCard>;
  defaultRelayProtocol?: ManagedRelayProtocol;
}): ManagedProviderDraft {
  const { targetId, preset, configured, config, connectedById } = params;
  const existingCard = connectedById.get(targetId);
  const savedEntry = config.configuredProviders?.[targetId];
  const isActiveSaved = config.activeProvider === targetId && configured;
  const isRelay = targetId === 'custom' || isCustomRelayProviderId(targetId);
  const fallbackRelayProtocol = params.defaultRelayProtocol ?? 'openai-chat-completions';

  const protocolDraft = normalizeRelayProtocol(
    existingCard?.protocol ??
      savedEntry?.protocol ??
      (isActiveSaved ? config.protocol : undefined) ??
      preset.protocol ??
      (targetId === 'anthropic'
        ? 'anthropic-messages'
        : isRelay
          ? fallbackRelayProtocol
          : 'openai-chat-completions'),
  );

  const relayLabelDraft = isCustomRelayProviderId(targetId)
    ? existingCard?.label ||
      savedEntry?.label ||
      (targetId.startsWith('custom:') ? targetId.slice(7) : '')
    : '';

  const resolvedBaseUrl =
    existingCard?.baseUrl ||
    (isActiveSaved ? config.baseUrl : savedEntry?.baseUrl) ||
    preset.defaultBaseUrl ||
    '';

  const baseUrlDraft = targetId === 'custom' ? '' : resolvedBaseUrl;
  const showCustomBaseUrl = Boolean(
    !isRelay &&
      targetId !== 'ollama' &&
      targetId !== 'lmstudio' &&
      resolvedBaseUrl &&
      preset.defaultBaseUrl &&
      resolvedBaseUrl !== preset.defaultBaseUrl,
  );

  return {
    relayLabelDraft,
    protocolDraft,
    baseUrlDraft,
    showCustomBaseUrl,
  };
}

export function chooseRecommendedManagedModel(params: {
  providerId: ManagedProviderId;
  isRelay: boolean;
  protocol: ManagedRelayProtocol;
  preset: ManagedProviderPreset;
  discovered: readonly ManagedModelInfo[];
  existingSavedModel?: string;
}): { model: string; supportsFullGoogleStack: boolean } {
  const cleanDiscovered = params.discovered.filter((m) => m.id.trim() && m.id.trim() !== 'auto');

  if (params.providerId === 'gemini') {
    return resolveGeminiModelFromDiscovered(cleanDiscovered);
  }

  const saved = (params.existingSavedModel ?? '').trim();
  const isSuspiciousSaved =
    !saved ||
    saved === 'auto' ||
    /^(?:antigravity-|deep-research-|text-embedding|embedding|imagen|veo)/i.test(saved) ||
    /(?:^|[-/:])(?:image|computer-use|robotics|live|tts|transcribe)(?:$|[-/:])/i.test(saved);

  if (
    !isSuspiciousSaved &&
    (cleanDiscovered.length === 0 || cleanDiscovered.some((m) => m.id === saved))
  ) {
    return { model: saved, supportsFullGoogleStack: false };
  }

  const presetDefault =
    params.preset.defaultModel ||
    (params.isRelay && params.protocol === 'anthropic-messages'
      ? 'claude-sonnet-5-5'
      : 'gpt-6.3-astra');

  if (
    cleanDiscovered.length === 0 ||
    cleanDiscovered.some((m) => m.id === presetDefault)
  ) {
    return { model: presetDefault, supportsFullGoogleStack: false };
  }

  return {
    model: cleanDiscovered[0]?.id || presetDefault,
    supportsFullGoogleStack: false,
  };
}

export async function startManagedProviderOAuth(params: {
  providerId: 'codex' | 'grok';
  fallbackError: string;
  formatError?: FormatProviderError;
  fetcher?: ManagedProviderFetcher;
}): Promise<{ ok: true; flow: ManagedOAuthStartResponse } | { ok: false; error: string }> {
  const formatError = params.formatError ?? defaultFormatProviderError;
  const fetcher = params.fetcher ?? hubFetch;
  try {
    const res = await fetcher('/api/managed/oauth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: params.providerId,
        provider: params.providerId,
      }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as ManagedOAuthStartResponse;
    if (!res.ok || !data.ok) {
      return { ok: false, error: formatError(data.error, params.fallbackError) };
    }
    return { ok: true, flow: data };
  } catch (err) {
    return { ok: false, error: formatError(err, params.fallbackError) };
  }
}

export async function completeManagedProviderOAuth(params: {
  flowId: string;
  providerId: 'codex' | 'grok';
  callbackUrl?: string;
  fallbackError: string;
  formatError?: FormatProviderError;
  fetcher?: ManagedProviderFetcher;
}): Promise<{ ok: true; pending: boolean } | { ok: false; error: string }> {
  const formatError = params.formatError ?? defaultFormatProviderError;
  const fetcher = params.fetcher ?? hubFetch;
  try {
    const cb = (params.callbackUrl ?? '').trim();
    const res = await fetcher('/api/managed/oauth/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flowId: params.flowId,
        providerId: params.providerId,
        provider: params.providerId,
        ...(cb ? { callbackUrl: cb, callbackAddress: cb } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as ManagedOAuthCompleteResponse;
    if (!res.ok || !data.ok) {
      return { ok: false, error: formatError(data.error, params.fallbackError) };
    }
    return { ok: true, pending: data.status === 'pending' };
  } catch (err) {
    return { ok: false, error: formatError(err, params.fallbackError) };
  }
}

export async function saveManagedRelayProfile(params: {
  id: ManagedProviderId;
  label: string;
  protocol: ManagedRelayProtocol;
  baseUrl: string;
  model: string;
  effortMode: ManagedEffortMode;
  apiKey?: string;
  setActive?: boolean;
  fallbackError: string;
  formatError?: FormatProviderError;
  fetcher?: ManagedProviderFetcher;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const formatError = params.formatError ?? defaultFormatProviderError;
  const fetcher = params.fetcher ?? hubFetch;
  const cleanKey = (params.apiKey ?? '').trim();
  const res = await fetcher('/api/managed/providers/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: params.id,
      profileId: params.id,
      label: params.label,
      name: params.label,
      protocol: params.protocol,
      baseUrl: params.baseUrl,
      model: params.model,
      effortMode: params.effortMode,
      setActive: params.setActive ?? true,
      ...(cleanKey ? { apiKey: cleanKey } : {}),
    }),
  });
  const data = (await res.json().catch(() => (res.ok ? { ok: true } : { ok: false }))) as {
    ok?: boolean;
    error?: string;
  };
  if (!res.ok || data.ok === false) {
    return { ok: false, error: formatError(data.error, params.fallbackError) };
  }
  return { ok: true };
}

export async function saveManagedProviderConfig(params: {
  providerId: ManagedProviderId;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  apiKey?: string;
  setActive?: boolean;
  syncGeminiKey?: boolean;
  fallbackError: string;
  formatError?: FormatProviderError;
  fetcher?: ManagedProviderFetcher;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const formatError = params.formatError ?? defaultFormatProviderError;
  const fetcher = params.fetcher ?? hubFetch;
  const cleanKey = (params.apiKey ?? '').trim();
  const res = await fetcher('/api/managed/providers/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProvider: params.providerId,
      provider: params.providerId,
      providerId: params.providerId,
      model: params.model,
      baseUrl: params.baseUrl,
      effortMode: params.effortMode,
      setActive: params.setActive ?? true,
      ...(cleanKey ? { apiKey: cleanKey } : {}),
    }),
  });
  const data = (await res.json().catch(() => ({ ok: false }))) as {
    ok?: boolean;
    error?: string;
  };
  if (!res.ok || data.ok === false) {
    return { ok: false, error: formatError(data.error, params.fallbackError) };
  }
  if (params.syncGeminiKey && params.providerId === 'gemini' && cleanKey) {
    await fetcher('/api/gemini/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: cleanKey,
        validate: false,
        setActive: false,
      }),
    }).catch(() => null);
  }
  return { ok: true };
}
