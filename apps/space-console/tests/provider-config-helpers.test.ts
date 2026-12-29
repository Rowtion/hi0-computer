import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseRecommendedManagedModel,
  completeManagedProviderOAuth,
  deriveManagedProviderAuthState,
  deriveManagedProviderDraft,
  MANAGED_PROVIDER_I18N_KEYS,
  MANAGED_PROVIDER_KEY_URLS,
  resolveManagedProviderLabel,
  resolveManagedProviderPreset,
  saveManagedProviderConfig,
  saveManagedRelayProfile,
  startManagedProviderOAuth,
} from '../src/managed-agent/provider-config-helpers';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  DEFAULT_MANAGED_PUBLIC_CONFIG,
  type ManagedProviderPublicConfig,
} from '../src/managed-agent/types';
import type { ConnectedManagedProviderCard } from '../src/managed-agent/useManagedAgent';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('MANAGED_PROVIDER_I18N_KEYS and MANAGED_PROVIDER_KEY_URLS expose canonical metadata maps', () => {
  assert.equal(Object.keys(MANAGED_PROVIDER_I18N_KEYS).length, 14);
  assert.equal(MANAGED_PROVIDER_I18N_KEYS.gemini, 'settings.agent.provider.gemini');
  assert.equal(MANAGED_PROVIDER_I18N_KEYS.codex, 'settings.agent.provider.codex');
  assert.equal(MANAGED_PROVIDER_I18N_KEYS.custom, 'settings.agent.provider.custom');

  assert.equal(Object.keys(MANAGED_PROVIDER_KEY_URLS).length, 5);
  assert.equal(MANAGED_PROVIDER_KEY_URLS.gemini, 'https://aistudio.google.com/apikey');
  assert.equal(MANAGED_PROVIDER_KEY_URLS.openai, 'https://platform.openai.com/api-keys');
  assert.equal(MANAGED_PROVIDER_KEY_URLS.anthropic, 'https://console.anthropic.com/settings/keys');
  assert.equal(MANAGED_PROVIDER_KEY_URLS.openrouter, 'https://openrouter.ai/keys');
  assert.equal(MANAGED_PROVIDER_KEY_URLS.deepseek, 'https://platform.deepseek.com/api_keys');
});

test('resolveManagedProviderPreset resolves exact presets, custom relays, and fallbacks', () => {
  const presets = DEFAULT_MANAGED_PROVIDER_PRESETS;
  assert.equal(resolveManagedProviderPreset(presets, 'anthropic').id, 'anthropic');
  assert.equal(resolveManagedProviderPreset(presets, 'custom:my-relay').id, 'custom');
  assert.equal(resolveManagedProviderPreset(presets, 'unknown-provider' as never).id, presets[0]!.id);
});

test('resolveManagedProviderLabel handles overrides, custom relay labels, i18n keys, and fallbacks', () => {
  const t = (key: string) => `i18n:${key}`;
  assert.equal(
    resolveManagedProviderLabel({
      id: 'gemini',
      presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
      t,
      labelOverrides: { gemini: 'Gemini', codex: 'ChatGPT' },
    }),
    'Gemini',
  );
  assert.equal(
    resolveManagedProviderLabel({
      id: 'gemini',
      presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
      t,
    }),
    'i18n:settings.agent.provider.gemini',
  );
  assert.equal(
    resolveManagedProviderLabel({
      id: 'custom:packy',
      presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
      t,
      customLabel: '  Packy Relay  ',
    }),
    'Packy Relay',
  );
  assert.equal(
    resolveManagedProviderLabel({
      id: 'custom:packy',
      presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
      t,
    }),
    'custom:packy',
  );
});

test('deriveManagedProviderAuthState combines active config, connected cards, and configured entries', () => {
  const config: ManagedProviderPublicConfig = {
    ...DEFAULT_MANAGED_PUBLIC_CONFIG,
    activeProvider: 'openai',
    hasApiKey: true,
    maskedApiKey: 'sk-***123',
    configuredProviders: {
      codex: {
        model: 'gpt-5',
        baseUrl: 'https://api.openai.com/v1',
        hasApiKey: false,
        oauthConnected: true,
        oauthAccountLabel: 'user@example.com',
      },
    },
  };
  const connectedById = new Map<string, ConnectedManagedProviderCard>();

  const activeState = deriveManagedProviderAuthState({
    providerId: 'openai',
    configured: true,
    config,
    connectedById,
  });
  assert.equal(activeState.isCurrentActiveSaved, true);
  assert.equal(activeState.savedHasApiKey, true);
  assert.equal(activeState.savedMaskedKey, 'sk-***123');
  assert.equal(activeState.isRelay, false);
  assert.equal(activeState.isLocal, false);

  const oauthState = deriveManagedProviderAuthState({
    providerId: 'codex',
    configured: true,
    config,
    connectedById,
  });
  assert.equal(oauthState.savedOauthConnected, true);
  assert.equal(oauthState.savedOauthAccount, 'user@example.com');

  const newRelayState = deriveManagedProviderAuthState({
    providerId: 'custom',
    configured: true,
    config: { ...config, activeProvider: 'custom', hasApiKey: true },
    connectedById,
  });
  assert.equal(newRelayState.isNewRelay, true);
  assert.equal(newRelayState.isRelay, true);
  assert.equal(newRelayState.savedHasApiKey, false);
});

test('deriveManagedProviderDraft derives protocol defaults, relay label, and custom baseUrl flags', () => {
  const customPreset = {
    ...resolveManagedProviderPreset(DEFAULT_MANAGED_PROVIDER_PRESETS, 'custom'),
    protocol: undefined,
  };
  const anthropicPreset = resolveManagedProviderPreset(
    DEFAULT_MANAGED_PROVIDER_PRESETS,
    'anthropic',
  );
  const config: ManagedProviderPublicConfig = {
    ...DEFAULT_MANAGED_PUBLIC_CONFIG,
    activeProvider: 'anthropic',
    baseUrl: 'https://proxy.example.com/v1',
    configuredProviders: {
      'custom:my-relay': {
        label: 'My Relay',
        model: 'claude-sonnet-5-5',
        baseUrl: 'https://relay.example.com/v1',
        protocol: 'anthropic-messages',
        hasApiKey: true,
        oauthConnected: false,
      },
    },
  };
  const emptyCards = new Map<string, ConnectedManagedProviderCard>();

  const onboardingNewRelay = deriveManagedProviderDraft({
    targetId: 'custom',
    preset: customPreset,
    configured: false,
    config,
    connectedById: emptyCards,
    defaultRelayProtocol: 'anthropic-messages',
  });
  assert.equal(onboardingNewRelay.protocolDraft, 'anthropic-messages');
  assert.equal(onboardingNewRelay.baseUrlDraft, '');
  assert.equal(onboardingNewRelay.relayLabelDraft, '');

  const settingsNewRelay = deriveManagedProviderDraft({
    targetId: 'custom',
    preset: customPreset,
    configured: false,
    config,
    connectedById: emptyCards,
    defaultRelayProtocol: 'openai-chat-completions',
  });
  assert.equal(settingsNewRelay.protocolDraft, 'openai-chat-completions');

  const savedRelay = deriveManagedProviderDraft({
    targetId: 'custom:my-relay',
    preset: customPreset,
    configured: true,
    config,
    connectedById: emptyCards,
  });
  assert.equal(savedRelay.relayLabelDraft, 'My Relay');
  assert.equal(savedRelay.protocolDraft, 'anthropic-messages');
  assert.equal(savedRelay.baseUrlDraft, 'https://relay.example.com/v1');

  const customUrlAnthropic = deriveManagedProviderDraft({
    targetId: 'anthropic',
    preset: anthropicPreset,
    configured: true,
    config,
    connectedById: emptyCards,
  });
  assert.equal(customUrlAnthropic.baseUrlDraft, 'https://proxy.example.com/v1');
  assert.equal(customUrlAnthropic.showCustomBaseUrl, true);
});

test('chooseRecommendedManagedModel delegates Gemini, filters suspicious models, and applies fallbacks', () => {
  const geminiPreset = resolveManagedProviderPreset(DEFAULT_MANAGED_PROVIDER_PRESETS, 'gemini');
  const openaiPreset = resolveManagedProviderPreset(DEFAULT_MANAGED_PROVIDER_PRESETS, 'openai');
  const customPreset = {
    ...resolveManagedProviderPreset(DEFAULT_MANAGED_PROVIDER_PRESETS, 'custom'),
    defaultModel: '',
  };

  // Gemini delegates to resolveGeminiModelFromDiscovered
  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'gemini',
      isRelay: false,
      protocol: 'openai-chat-completions',
      preset: geminiPreset,
      discovered: [{ id: 'gemini-4-neon' }, { id: 'gemini-2.5-pro' }],
    }),
    { model: 'auto', supportsFullGoogleStack: true },
  );

  // Suspicious saved model (embedding/tts/image/auto) is rejected in favor of preset default or discovered
  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'openai',
      isRelay: false,
      protocol: 'openai-chat-completions',
      preset: openaiPreset,
      discovered: [{ id: 'gpt-4.1' }, { id: 'text-embedding-3-large' }],
      existingSavedModel: 'text-embedding-3-large',
    }),
    { model: 'gpt-4.1', supportsFullGoogleStack: false },
  );

  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'openai',
      isRelay: false,
      protocol: 'openai-chat-completions',
      preset: openaiPreset,
      discovered: [{ id: 'gpt-4.1' }, { id: 'gpt-4o-mini-tts' }],
      existingSavedModel: 'gpt-4o-mini-tts',
    }),
    { model: 'gpt-4.1', supportsFullGoogleStack: false },
  );

  // Valid saved model present in discovered list is preserved
  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'openai',
      isRelay: false,
      protocol: 'openai-chat-completions',
      preset: openaiPreset,
      discovered: [{ id: 'gpt-4.1' }, { id: 'o3-mini' }],
      existingSavedModel: 'o3-mini',
    }),
    { model: 'o3-mini', supportsFullGoogleStack: false },
  );

  // Relay fallback defaults depend on protocol when preset.defaultModel is empty
  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'custom:my-relay',
      isRelay: true,
      protocol: 'anthropic-messages',
      preset: customPreset,
      discovered: [],
    }),
    { model: 'claude-sonnet-5-5', supportsFullGoogleStack: false },
  );
  assert.deepEqual(
    chooseRecommendedManagedModel({
      providerId: 'custom:my-relay',
      isRelay: true,
      protocol: 'openai-chat-completions',
      preset: customPreset,
      discovered: [],
    }),
    { model: 'gpt-6.3-astra', supportsFullGoogleStack: false },
  );
});

test('OAuth async API helpers send expected payloads and apply caller error formatters', async () => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url === '/api/managed/oauth/start') {
      return jsonResponse({ ok: true, flowId: 'flow-1', mode: 'device', userCode: 'ABCD-1234' });
    }
    return jsonResponse({ ok: true, status: 'pending' });
  };

  const startRes = await startManagedProviderOAuth({
    providerId: 'codex',
    fallbackError: 'oauth failed',
    fetcher,
  });
  assert.equal(startRes.ok, true);
  if (startRes.ok) {
    assert.equal(startRes.flow.flowId, 'flow-1');
  }

  const completeRes = await completeManagedProviderOAuth({
    flowId: 'flow-1',
    providerId: 'codex',
    callbackUrl: '  http://localhost:1234/cb  ',
    fallbackError: 'oauth failed',
    fetcher,
  });
  assert.deepEqual(completeRes, { ok: true, pending: true });

  assert.deepEqual(calls, [
    {
      url: '/api/managed/oauth/start',
      method: 'POST',
      body: { providerId: 'codex', provider: 'codex' },
    },
    {
      url: '/api/managed/oauth/complete',
      method: 'POST',
      body: {
        flowId: 'flow-1',
        providerId: 'codex',
        provider: 'codex',
        callbackUrl: 'http://localhost:1234/cb',
        callbackAddress: 'http://localhost:1234/cb',
      },
    },
  ]);

  const errRes = await startManagedProviderOAuth({
    providerId: 'grok',
    fallbackError: 'fallback',
    formatError: (err, fallback) => `localized:${String(err || fallback)}`,
    fetcher: async () => jsonResponse({ ok: false, error: 'rate_limited' }, 429),
  });
  assert.deepEqual(errRes, { ok: false, error: 'localized:rate_limited' });
});

test('saveManagedRelayProfile and saveManagedProviderConfig build expected payloads and optional Gemini key sync', async () => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return jsonResponse({ ok: true });
  };

  const relayRes = await saveManagedRelayProfile({
    id: 'custom:team',
    label: 'Team Relay',
    protocol: 'anthropic-messages',
    baseUrl: 'https://relay.example.com/v1',
    model: 'claude-sonnet-5-5',
    effortMode: 'medium',
    apiKey: '  sk-relay  ',
    fallbackError: 'save failed',
    fetcher,
  });
  assert.deepEqual(relayRes, { ok: true });

  // Onboarding Gemini save (syncGeminiKey: false) does NOT hit /api/gemini/key
  const onboardingGeminiRes = await saveManagedProviderConfig({
    providerId: 'gemini',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    effortMode: 'auto_fast',
    apiKey: 'AIza-key',
    syncGeminiKey: false,
    fallbackError: 'save failed',
    fetcher,
  });
  assert.deepEqual(onboardingGeminiRes, { ok: true });

  // Settings Gemini save (syncGeminiKey: true) DOES sync /api/gemini/key
  const settingsGeminiRes = await saveManagedProviderConfig({
    providerId: 'gemini',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    effortMode: 'high',
    apiKey: 'AIza-key-2',
    syncGeminiKey: true,
    fallbackError: 'save failed',
    fetcher,
  });
  assert.deepEqual(settingsGeminiRes, { ok: true });

  assert.deepEqual(calls, [
    {
      url: '/api/managed/providers/profiles',
      method: 'POST',
      body: {
        id: 'custom:team',
        profileId: 'custom:team',
        label: 'Team Relay',
        name: 'Team Relay',
        protocol: 'anthropic-messages',
        baseUrl: 'https://relay.example.com/v1',
        model: 'claude-sonnet-5-5',
        effortMode: 'medium',
        setActive: true,
        apiKey: 'sk-relay',
      },
    },
    {
      url: '/api/managed/providers/config',
      method: 'PUT',
      body: {
        activeProvider: 'gemini',
        provider: 'gemini',
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        setActive: true,
        apiKey: 'AIza-key',
      },
    },
    {
      url: '/api/managed/providers/config',
      method: 'PUT',
      body: {
        activeProvider: 'gemini',
        provider: 'gemini',
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'high',
        setActive: true,
        apiKey: 'AIza-key-2',
      },
    },
    {
      url: '/api/gemini/key',
      method: 'POST',
      body: {
        apiKey: 'AIza-key-2',
        validate: false,
        setActive: false,
      },
    },
  ]);

  // Verify raw vs formatted error handling on save failure
  const rawErr = await saveManagedProviderConfig({
    providerId: 'openai',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    effortMode: 'auto_fast',
    fallbackError: 'save failed',
    fetcher: async () => jsonResponse({ ok: false, error: 'invalid_api_key' }, 401),
  });
  assert.deepEqual(rawErr, { ok: false, error: 'invalid_api_key' });
});
