import type { FxFetch } from 'libfx';
import {
  BUILTIN_DEC_2026_CATALOG_MODELS,
  canonicalModelKey,
  enrichModelInfo,
  getExternalCatalogSnapshot,
  hydrateExternalCatalogCache,
  inferModelCapabilities,
  type ExternalCatalogCachePayload,
  type ManagedModelInfo,
} from '@hi0/protocol';

export {
  BUILTIN_DEC_2026_CATALOG_MODELS,
  canonicalModelKey,
  enrichModelInfo,
  getExternalCatalogSnapshot,
  hydrateExternalCatalogCache,
  inferModelCapabilities,
  type ExternalCatalogCachePayload,
};

export const FX_CODING_AGENT_MODELS_URL =
  'https://ai-gateway.vercel.sh/coding-agent/v1/models';
export const MODELS_DEV_CATALOG_URL = 'https://models.dev/api.json';
export const EXTERNAL_CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const CHAT_MODEL_TYPES = new Set(['language', 'router', 'chat', 'llm']);

/**
 * Parses `https://ai-gateway.vercel.sh/coding-agent/v1/models` (`fx` catalog) into `ManagedModelInfo[]`.
 */
export function parseFxCodingAgentCatalog(payload: unknown): ManagedModelInfo[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const results: ManagedModelInfo[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    if (typeof rec.type === 'string' && !CHAT_MODEL_TYPES.has(rec.type.toLowerCase())) {
      continue;
    }
    const tags = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase())
      : [];
    const params = Array.isArray(rec.supported_parameters)
      ? rec.supported_parameters
          .filter((p): p is string => typeof p === 'string')
          .map((p) => p.toLowerCase())
      : [];
    const modalities =
      rec.modalities && typeof rec.modalities === 'object'
        ? (rec.modalities as { input?: unknown })
        : undefined;
    const inputModalities = Array.isArray(modalities?.input)
      ? modalities!.input
          .filter((m): m is string => typeof m === 'string')
          .map((m) => m.toLowerCase())
      : [];

    const contextWindow =
      typeof rec.context_window === 'number' && rec.context_window > 0
        ? Math.floor(rec.context_window)
        : undefined;
    const maxOutputTokens =
      typeof rec.max_tokens === 'number' && rec.max_tokens > 0
        ? Math.floor(rec.max_tokens)
        : undefined;
    const hasMeta = tags.length > 0 || params.length > 0 || inputModalities.length > 0;
    const reasoning = hasMeta
      ? tags.includes('reasoning') ||
        params.includes('reasoning') ||
        (Array.isArray(rec.reasoning_options) && rec.reasoning_options.length > 0)
      : undefined;
    const vision = hasMeta
      ? tags.includes('vision') || inputModalities.includes('image')
      : undefined;
    const toolUse = hasMeta
      ? tags.includes('tool-use') || params.includes('tools')
      : undefined;

    results.push(
      enrichModelInfo(
        {
          id,
          ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
          ...(typeof rec.owned_by === 'string' && rec.owned_by.trim()
            ? { provider: rec.owned_by.trim() }
            : {}),
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(vision !== undefined ? { vision } : {}),
          ...(toolUse !== undefined ? { toolUse } : {}),
          source: 'catalog',
        },
        'gateway',
        undefined,
        'catalog',
      ),
    );
  }
  return results;
}

/**
 * Parses `https://models.dev/api.json` provider/model map into `ManagedModelInfo[]`.
 */
export function parseModelsDevCatalog(payload: unknown): ManagedModelInfo[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const results: ManagedModelInfo[] = [];

  for (const [providerKey, providerVal] of Object.entries(payload as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== 'object') continue;
    const modelsObj = (providerVal as { models?: unknown }).models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;

    for (const [modelKey, rawModel] of Object.entries(modelsObj as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object') continue;
      const m = rawModel as Record<string, unknown>;
      const id =
        typeof m.id === 'string' && m.id.trim() ? m.id.trim() : modelKey.trim();
      if (!id) continue;

      const limit =
        m.limit && typeof m.limit === 'object'
          ? (m.limit as { context?: unknown; output?: unknown })
          : undefined;
      const modalities =
        m.modalities && typeof m.modalities === 'object'
          ? (m.modalities as { input?: unknown })
          : undefined;
      const inputMods = Array.isArray(modalities?.input)
        ? modalities!.input
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.toLowerCase())
        : [];

      const contextWindow =
        typeof limit?.context === 'number' && limit.context > 0
          ? Math.floor(limit.context)
          : undefined;
      const maxOutputTokens =
        typeof limit?.output === 'number' && limit.output > 0
          ? Math.floor(limit.output)
          : undefined;

      results.push({
        id,
        ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name.trim() } : {}),
        provider: providerKey,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
        ...(inputMods.length > 0 ? { vision: inputMods.includes('image') } : {}),
        ...(typeof m.tool_call === 'boolean' ? { toolUse: m.tool_call } : {}),
        source: 'catalog',
      });
    }
  }
  return results;
}

export interface SyncExternalModelCatalogOptions {
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
  force?: boolean;
}

let inflightSyncPromise: Promise<ExternalCatalogCachePayload | null> | null = null;

/**
 * Non-blocking external catalog enrichment from `ai-gateway.vercel.sh/coding-agent/v1/models`
 * and `models.dev/api.json` with short 4s timeout. Never throws when offline.
 */
export async function syncExternalModelCatalog(
  options: SyncExternalModelCatalogOptions = {},
): Promise<ExternalCatalogCachePayload | null> {
  const now = Date.now();
  const cached = getExternalCatalogSnapshot();
  if (
    !options.force &&
    cached.hasSyncedData &&
    now - cached.updatedAt < EXTERNAL_CATALOG_CACHE_TTL_MS
  ) {
    return {
      updatedAt: cached.updatedAt,
      models: cached.models,
    };
  }

  if (inflightSyncPromise && !options.force) {
    return inflightSyncPromise;
  }

  const fetchFn: FxFetch = options.fetchImpl
    ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const timeoutMs = Math.max(500, Math.min(8_000, options.timeoutMs ?? 4_000));

  const run = (async (): Promise<ExternalCatalogCachePayload | null> => {
    const fetchJsonSafe = async (url: string): Promise<unknown | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
          redirect: 'manual',
        });
        if (!res.ok) return null;
        return await res.json().catch(() => null);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const [fxJson, modelsDevJson] = await Promise.all([
      fetchJsonSafe(FX_CODING_AGENT_MODELS_URL),
      fetchJsonSafe(MODELS_DEV_CATALOG_URL),
    ]);

    const merged = new Map<string, ManagedModelInfo>();
    // Load models.dev first, then fx coding-agent catalog (primary coding agent authority)
    for (const entry of parseModelsDevCatalog(modelsDevJson)) {
      merged.set(entry.id.toLowerCase(), entry);
    }
    for (const entry of parseFxCodingAgentCatalog(fxJson)) {
      merged.set(entry.id.toLowerCase(), entry);
    }

    if (merged.size === 0) {
      return null;
    }

    const payload: ExternalCatalogCachePayload = {
      updatedAt: Date.now(),
      models: [...merged.values()],
    };
    hydrateExternalCatalogCache(payload);
    return payload;
  })();

  inflightSyncPromise = run;
  try {
    return await run;
  } finally {
    if (inflightSyncPromise === run) {
      inflightSyncPromise = null;
    }
  }
}
