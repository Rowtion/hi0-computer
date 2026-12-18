import { listModels, type FxCustomProviderModel, type FxFetch } from 'libfx';
import { refreshCredentials as refreshChatgptCredentials } from 'libfx/chatgpt';
import { refreshCredentials as refreshGrokCredentials } from 'libfx/grok';
import {
  ANTHROPIC_API_VERSION,
  supportsAnthropicExtendedThinking,
} from './anthropic-messages-fetch.js';
import type {
  ManagedOAuthCredentials,
  ManagedProviderId,
  ManagedProviderPreset,
} from './types.js';

export const MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    suggestedModels: [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-haiku-4-5',
      'claude-3-7-sonnet-latest',
    ],
    editableBaseUrl: true,
    envVars: ['ANTHROPIC_API_KEY'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    suggestedModels: ['gpt-5', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
    editableBaseUrl: true,
    envVars: ['OPENAI_API_KEY'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    authKind: 'api_key',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    editableBaseUrl: true,
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  },
  {
    id: 'gateway',
    label: 'Vercel AI Gateway',
    authKind: 'api_key',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1',
    defaultModel: 'anthropic/claude-sonnet-4.5',
    suggestedModels: [
      'anthropic/claude-sonnet-4.5',
      'anthropic/claude-haiku-4.5',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
    ],
    editableBaseUrl: false,
    envVars: ['AI_GATEWAY_API_KEY'],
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
    editableBaseUrl: true,
    envVars: ['OPENROUTER_API_KEY'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    editableBaseUrl: true,
    envVars: ['DEEPSEEK_API_KEY'],
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    suggestedModels: ['qwen2.5-coder:14b', 'llama3.3:70b', 'deepseek-r1:14b'],
    isLocal: true,
    editableBaseUrl: true,
    envVars: ['OLLAMA_API_KEY'],
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (Local)',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'default',
    suggestedModels: ['default'],
    isLocal: true,
    editableBaseUrl: true,
    envVars: ['LMSTUDIO_API_KEY'],
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    authKind: 'api_key',
    defaultBaseUrl: '',
    defaultModel: 'gpt-4.1-mini',
    suggestedModels: [],
    editableBaseUrl: true,
    envVars: ['OPENAI_API_KEY'],
  },
  {
    id: 'codex',
    label: 'ChatGPT Plan (Codex OAuth)',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-5-codex', 'o4-mini'],
    supportsOAuth: true,
    editableBaseUrl: false,
    envVars: [],
  },
  {
    id: 'grok',
    label: 'Grok Plan (xAI OAuth)',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'grok-4',
    suggestedModels: ['grok-4', 'grok-3'],
    supportsOAuth: true,
    editableBaseUrl: false,
    envVars: [],
  },
];

const PRESET_MAP = new Map<ManagedProviderId, ManagedProviderPreset>(
  MANAGED_PROVIDER_PRESETS.map((p) => [p.id, p]),
);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isValidManagedProviderId(value: string): value is ManagedProviderId {
  return PRESET_MAP.has(value as ManagedProviderId);
}

export function getManagedProviderPreset(id: ManagedProviderId): ManagedProviderPreset {
  const preset = PRESET_MAP.get(id);
  if (!preset) {
    throw new TypeError(`Unknown ManagedProviderId: ${String(id)}`);
  }
  return preset;
}

export function maskApiKey(apiKey: string | undefined | null): string | undefined {
  if (typeof apiKey !== 'string') return undefined;
  const trimmed = apiKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 10) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export function isNativeGoogleGeminiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== 'generativelanguage.googleapis.com') {
      return false;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return cleanPath === '' || cleanPath === '/v1beta';
  } catch {
    return false;
  }
}

export function validateProviderBaseUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const cleaned = rawUrl.trim().replace(/\/+$/, '');
  if (!cleaned) {
    return { ok: false, error: 'Base URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      ok: false,
      error: 'Base URL must be an absolute URL (https://... or http://127.0.0.1:...).',
    };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      ok: false,
      error: 'Base URL must not contain credentials, query parameters, or fragments.',
    };
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
  ) {
    return {
      ok: false,
      error: 'Remote endpoints must use https:// (http:// is allowed only on localhost / 127.0.0.1).',
    };
  }
  return { ok: true, url: cleaned };
}

const STANDARD_REASONING_EFFORTS: Record<string, Record<string, unknown>> = {
  low: { reasoning_effort: 'low' },
  medium: { reasoning_effort: 'medium' },
  high: { reasoning_effort: 'high' },
};

export function modelSupportsCustomReasoningEffort(
  providerId: ManagedProviderId,
  modelId: string,
): boolean {
  const low = modelId.trim().toLowerCase();
  if (!low) return false;
  if (providerId === 'anthropic' || low.includes('claude')) {
    return supportsAnthropicExtendedThinking(low);
  }
  if (
    /(?:^|\/)(?:gpt-5|o1|o3|o4)(?:$|[-.:])/.test(low) ||
    low.includes('gemini-2.5') ||
    low.includes('gemini-3')
  ) {
    return true;
  }
  return false;
}

export function inferCustomModelMetadata(
  providerId: ManagedProviderId,
  modelId: string,
): FxCustomProviderModel {
  const low = modelId.trim().toLowerCase();
  const supportsEffort = modelSupportsCustomReasoningEffort(providerId, low);
  const effortFields = supportsEffort ? { reasoningEfforts: STANDARD_REASONING_EFFORTS } : {};

  if (providerId === 'anthropic' || low.includes('claude')) {
    return {
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      supportsToolUse: true,
      supportsVision: true,
      ...effortFields,
    };
  }
  if (providerId === 'gemini' || low.includes('gemini')) {
    return {
      contextWindow: 1_000_000,
      maxOutputTokens: 16_384,
      supportsToolUse: true,
      supportsVision: true,
      ...effortFields,
    };
  }
  if (/(?:^|\/)(?:gpt-5|gpt-4\.1|o3|o4)(?:$|[-.:])/.test(low)) {
    return {
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      supportsToolUse: true,
      supportsVision: true,
      ...(/(?:^|\/)(?:gpt-5|o1|o3|o4)(?:$|[-.:])/.test(low)
        ? { outputLimitField: 'max_completion_tokens' as const }
        : {}),
      ...effortFields,
    };
  }
  if (providerId === 'deepseek' || low.includes('deepseek')) {
    return {
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsToolUse: true,
      supportsVision: false,
    };
  }
  if (providerId === 'ollama' || providerId === 'lmstudio') {
    return {
      contextWindow: 65_536,
      maxOutputTokens: 8_192,
      supportsToolUse: true,
      supportsVision: true,
    };
  }
  return {
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsToolUse: true,
    supportsVision: true,
    ...effortFields,
  };
}

export function buildCustomProviderModelsMap(
  providerId: ManagedProviderId,
  activeModel: string,
): Record<string, FxCustomProviderModel> {
  const preset = getManagedProviderPreset(providerId);
  const ids = new Set<string>();
  const trimmedActive = activeModel.trim();
  if (trimmedActive) ids.add(trimmedActive);
  for (const suggested of preset.suggestedModels) {
    if (suggested.trim()) ids.add(suggested.trim());
  }
  const models: Record<string, FxCustomProviderModel> = {};
  for (const id of ids) {
    models[id] = inferCustomModelMetadata(providerId, id);
  }
  return models;
}

function mapHttpProbeError(status: number, bodyText: string): string {
  const detail = bodyText.trim().slice(0, 180);
  if (status === 401 || status === 403) {
    return 'Invalid API key or unauthorized access (HTTP 401/403).';
  }
  if (status === 402) {
    return 'Insufficient account balance or quota (HTTP 402).';
  }
  if (status === 429) {
    return 'Rate limited by provider (HTTP 429). Please try again shortly.';
  }
  return detail ? `Provider returned HTTP ${status}: ${detail}` : `Provider returned HTTP ${status}.`;
}

function extractModelsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const rec = payload as {
    data?: Array<{ id?: string }>;
    models?: Array<{ id?: string; name?: string; supportedGenerationMethods?: string[] }>;
  };
  const discovered = new Set<string>();
  if (Array.isArray(rec.data)) {
    for (const item of rec.data) {
      if (typeof item?.id === 'string' && item.id.trim()) {
        discovered.add(item.id.trim());
      }
    }
  } else if (Array.isArray(rec.models)) {
    for (const item of rec.models) {
      if (
        Array.isArray(item?.supportedGenerationMethods) &&
        item.supportedGenerationMethods.length > 0 &&
        !item.supportedGenerationMethods.includes('generateContent')
      ) {
        continue;
      }
      const rawId = item?.id ?? item?.name;
      if (typeof rawId === 'string' && rawId.trim()) {
        const cleanId = rawId.trim().replace(/^models\//, '');
        if (cleanId) discovered.add(cleanId);
      }
    }
  }
  return [...discovered].sort((a, b) => a.localeCompare(b));
}

export interface ProbeProviderConnectionOptions {
  providerId: ManagedProviderId;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  oauthCredentials?: ManagedOAuthCredentials | null;
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
}

export interface ProbeProviderConnectionResult {
  ok: boolean;
  providerId: ManagedProviderId;
  models: string[];
  latencyMs: number;
  error?: string;
  refreshedCredentials?: ManagedOAuthCredentials;
}

export async function probeProviderConnection(
  options: ProbeProviderConnectionOptions,
): Promise<ProbeProviderConnectionResult> {
  const startedAt = Date.now();
  const preset = getManagedProviderPreset(options.providerId);
  const fetchFn: FxFetch = options.fetchImpl
    ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const timeoutMs = Math.max(500, options.timeoutMs ?? 8_000);

  // 1. Vercel AI Gateway
  if (options.providerId === 'gateway') {
    const apiKey = (options.apiKey ?? '').trim();
    if (!apiKey) {
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: 'AI Gateway API key is required.',
      };
    }
    try {
      const models = await listModels({
        apiKey,
        ...(options.fetchImpl ? { fetch: fetchFn } : {}),
      });
      return {
        ok: true,
        providerId: options.providerId,
        models: models.length > 0 ? models : [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: /401|403|unauthorized/i.test(msg)
          ? 'Invalid AI Gateway API key or unauthorized access.'
          : msg,
      };
    }
  }

  // 2. OAuth subscription providers (ChatGPT Codex & xAI Grok)
  if (options.providerId === 'codex' || options.providerId === 'grok') {
    const oauth = options.oauthCredentials;
    if (!oauth?.accessToken) {
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: 'Not signed in. Complete OAuth sign-in first.',
      };
    }
    try {
      const shouldRefresh =
        Boolean(oauth.refreshToken) &&
        typeof oauth.expiresAt === 'number' &&
        oauth.expiresAt - Date.now() <= 5 * 60_000;
      const refreshed = shouldRefresh
        ? options.providerId === 'codex'
          ? await refreshChatgptCredentials(oauth, options.fetchImpl ? { fetch: fetchFn } : {})
          : await refreshGrokCredentials(oauth, options.fetchImpl ? { fetch: fetchFn } : {})
        : undefined;
      return {
        ok: true,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        ...(refreshed ? { refreshedCredentials: refreshed } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : 'OAuth credential refresh failed. Please sign in again.',
      };
    }
  }

  // 3. Validate Base URL & API key requirements
  const rawBaseUrl = (options.baseUrl ?? '').trim() || preset.defaultBaseUrl;
  const validated = validateProviderBaseUrl(rawBaseUrl);
  if (!validated.ok) {
    return {
      ok: false,
      providerId: options.providerId,
      models: [...preset.suggestedModels],
      latencyMs: Date.now() - startedAt,
      error: validated.error,
    };
  }

  const apiKey = (options.apiKey ?? '').trim();
  if (preset.authKind !== 'optional_key' && !apiKey && !isLoopbackUrl(validated.url)) {
    return {
      ok: false,
      providerId: options.providerId,
      models: [...preset.suggestedModels],
      latencyMs: Date.now() - startedAt,
      error: 'API key is required.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // 4. Native Google Gemini (`/v1beta/models` with `x-goog-api-key`)
    if (
      options.providerId === 'gemini' &&
      !validated.url.toLowerCase().endsWith('/openai')
    ) {
      const geminiBase = validated.url.endsWith('/v1beta')
        ? validated.url
        : `${validated.url}/v1beta`;
      const geminiHeaders: Record<string, string> = {
        Accept: 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      };
      const modelsRes = await fetchFn(`${geminiBase}/models`, {
        method: 'GET',
        headers: geminiHeaders,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (modelsRes.ok) {
        const payload = await modelsRes.json().catch(() => ({}));
        const models = extractModelsFromPayload(payload);
        return {
          ok: true,
          providerId: options.providerId,
          models: models.length > 0 ? models : [...preset.suggestedModels],
          latencyMs: Date.now() - startedAt,
        };
      }
      const errText = await modelsRes.text().catch(() => '');
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: mapHttpProbeError(modelsRes.status, errText),
      };
    }

    // 5. Native Anthropic (`/v1/models` + `/v1/messages` fallback for relays)
    if (options.providerId === 'anthropic') {
      const anthropicHeaders: Record<string, string> = {
        Accept: 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      };
      const modelsRes = await fetchFn(`${validated.url}/models`, {
        method: 'GET',
        headers: anthropicHeaders,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (modelsRes.ok) {
        const payload = await modelsRes.json().catch(() => ({}));
        const models = extractModelsFromPayload(payload);
        return {
          ok: true,
          providerId: options.providerId,
          models: models.length > 0 ? models : [...preset.suggestedModels],
          latencyMs: Date.now() - startedAt,
        };
      }

      const modelsErrText = await modelsRes.text().catch(() => '');
      if (modelsRes.status === 404 || modelsRes.status === 405) {
        const probeModel = (options.model ?? '').trim() || preset.defaultModel;
        const msgRes = await fetchFn(`${validated.url}/messages`, {
          method: 'POST',
          headers: {
            ...anthropicHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
            stream: false,
          }),
          signal: controller.signal,
          redirect: 'manual',
        });
        if (msgRes.ok) {
          return {
            ok: true,
            providerId: options.providerId,
            models: preset.suggestedModels.includes(probeModel)
              ? [...preset.suggestedModels]
              : [probeModel, ...preset.suggestedModels],
            latencyMs: Date.now() - startedAt,
          };
        }
        const msgErrText = await msgRes.text().catch(() => '');
        return {
          ok: false,
          providerId: options.providerId,
          models: [...preset.suggestedModels],
          latencyMs: Date.now() - startedAt,
          error: mapHttpProbeError(msgRes.status, msgErrText),
        };
      }

      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: mapHttpProbeError(modelsRes.status, modelsErrText),
      };
    }

    // 6. OpenAI-compatible (`/models` + `/chat/completions` fallback)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const modelsRes = await fetchFn(`${validated.url}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    });

    if (modelsRes.ok) {
      const payload = await modelsRes.json().catch(() => ({}));
      const models = extractModelsFromPayload(payload);
      return {
        ok: true,
        providerId: options.providerId,
        models: models.length > 0 ? models : [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
      };
    }

    const modelsErrText = await modelsRes.text().catch(() => '');
    if (modelsRes.status === 404 || modelsRes.status === 405) {
      const probeModel = (options.model ?? '').trim() || preset.defaultModel || 'gpt-4.1-mini';
      const chatRes = await fetchFn(`${validated.url}/chat/completions`, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: probeModel,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
        signal: controller.signal,
        redirect: 'manual',
      });
      if (chatRes.ok) {
        return {
          ok: true,
          providerId: options.providerId,
          models: preset.suggestedModels.includes(probeModel)
            ? [...preset.suggestedModels]
            : [probeModel, ...preset.suggestedModels],
          latencyMs: Date.now() - startedAt,
        };
      }
      const chatErrText = await chatRes.text().catch(() => '');
      return {
        ok: false,
        providerId: options.providerId,
        models: [...preset.suggestedModels],
        latencyMs: Date.now() - startedAt,
        error: mapHttpProbeError(chatRes.status, chatErrText),
      };
    }

    return {
      ok: false,
      providerId: options.providerId,
      models: [...preset.suggestedModels],
      latencyMs: Date.now() - startedAt,
      error: mapHttpProbeError(modelsRes.status, modelsErrText),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      providerId: options.providerId,
      models: [...preset.suggestedModels],
      latencyMs: Date.now() - startedAt,
      error: isAbort
        ? 'Connection timed out. Check your network or proxy configuration.'
        : 'Unable to reach endpoint. Verify network connectivity or that your local server is running.',
    };
  } finally {
    clearTimeout(timer);
  }
}
