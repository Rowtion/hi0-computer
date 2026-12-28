import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  extractEndpointHost,
  getProviderMonogram,
  isCustomRelayProviderId,
  mergeProviderModelInfos,
  mergeProviderPresets,
  normalizeRelayProtocol,
  type ManagedAuthKind,
  type ManagedCustomRelayProfile,
  type ManagedModelInfo,
  type ManagedProviderEntrySummary,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedRelayProtocol,
  type ManagedSessionEvent,
} from "./types";


export interface ConnectedManagedProviderCard {
  id: ManagedProviderId;
  label: string;
  monogram: string;
  authKind: ManagedAuthKind;
  isCustomRelay: boolean;
  isActive: boolean;
  protocol: ManagedRelayProtocol;
  model: string;
  baseUrl: string;
  endpointHost: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  lastLatencyMs?: number;
  lastTestedAt?: number;
  models: ManagedModelInfo[];
}


export function isManagedProviderConfigured(
  config: ManagedProviderPublicConfig,
  presets: readonly ManagedProviderPreset[] = DEFAULT_MANAGED_PROVIDER_PRESETS,
  providerId: ManagedProviderId = config.activeProvider,
): boolean {
  const preset = presets.find((p) => p.id === providerId);
  const entry = config.configuredProviders?.[providerId];
  const customList = config.customProfiles ?? [];
  const customProfile = customList.find((p) => (p.id || p.profileId) === providerId);
  const isActive = config.activeProvider === providerId;
  const authKind =
    preset?.authKind ??
    (providerId === 'codex' || providerId === 'grok'
      ? 'oauth'
      : providerId === 'ollama' || providerId === 'lmstudio'
        ? 'optional_key'
        : 'api_key');

  if (authKind === 'oauth') {
    return Boolean((isActive && config.oauthConnected) || entry?.oauthConnected);
  }
  if (authKind === 'optional_key') {
    if (isActive) {
      const baseUrl = config.baseUrl || entry?.baseUrl || preset?.defaultBaseUrl || '';
      const model = config.model || entry?.model || preset?.defaultModel || '';
      return Boolean(baseUrl.trim() && model.trim());
    }
    if (!entry) return false;
    const baseUrl = entry.baseUrl || preset?.defaultBaseUrl || '';
    const model = entry.model || preset?.defaultModel || '';
    return Boolean(baseUrl.trim() && model.trim());
  }
  if (customProfile) {
    return Boolean(
      customProfile.hasApiKey ||
        entry?.hasApiKey ||
        (isActive && config.hasApiKey) ||
        customProfile.baseUrl?.trim(),
    );
  }
  if (isCustomRelayProviderId(providerId)) {
    return Boolean(
      (isActive && config.hasApiKey) ||
        entry?.hasApiKey ||
        (entry?.baseUrl && entry.baseUrl.trim() && entry?.model && entry.model.trim()),
    );
  }
  return Boolean((isActive && config.hasApiKey) || entry?.hasApiKey);
}

export function listConnectedManagedProviders(
  config: ManagedProviderPublicConfig,
  presets: readonly ManagedProviderPreset[] = DEFAULT_MANAGED_PROVIDER_PRESETS,
  discoveredModelsByProvider: Readonly<Record<string, readonly ManagedModelInfo[]>> = {},
  latencyByProvider: Readonly<Record<string, number>> = {},
): ConnectedManagedProviderCard[] {
  const mergedPresets = mergeProviderPresets(DEFAULT_MANAGED_PROVIDER_PRESETS, presets);
  const presetMap = new Map<string, ManagedProviderPreset>();
  for (const p of mergedPresets) {
    presetMap.set(p.id, p);
  }

  const cardsById = new Map<string, ConnectedManagedProviderCard>();
  const activeKey = config.activeProvider;

  const addCard = (
    id: ManagedProviderId,
    entry?: ManagedProviderEntrySummary,
    profile?: ManagedCustomRelayProfile,
  ) => {
    const preset = presetMap.get(id);
    const isActive = activeKey === id;
    if (!isManagedProviderConfigured(config, mergedPresets, id)) return;

    const isRelay = Boolean(profile) || isCustomRelayProviderId(id);
    const label =
      profile?.label?.trim() ||
      entry?.label?.trim() ||
      preset?.label ||
      (id.startsWith('custom:') ? id.slice(7) : id);
    const authKind: ManagedAuthKind =
      preset?.authKind ??
      (id === 'codex' || id === 'grok'
        ? 'oauth'
        : id === 'ollama' || id === 'lmstudio'
          ? 'optional_key'
          : 'api_key');

    const protocol = normalizeRelayProtocol(
      profile?.protocol ??
        entry?.protocol ??
        (isActive ? config.protocol : undefined) ??
        preset?.protocol ??
        (id === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions'),
    );

    const baseUrl =
      (isActive ? config.baseUrl : undefined) ||
      profile?.baseUrl ||
      entry?.baseUrl ||
      preset?.defaultBaseUrl ||
      '';
    const model =
      (isActive ? config.model : undefined) ||
      profile?.model ||
      entry?.model ||
      preset?.defaultModel ||
      '';
    const hasApiKey = Boolean(
      (isActive && config.hasApiKey) || profile?.hasApiKey || entry?.hasApiKey,
    );
    const maskedApiKey =
      (isActive ? config.maskedApiKey : undefined) ||
      profile?.maskedApiKey ||
      entry?.maskedApiKey;
    const oauthConnected = Boolean(
      (isActive && config.oauthConnected) || entry?.oauthConnected,
    );
    const oauthAccountLabel =
      (isActive ? config.oauthAccountLabel : undefined) || entry?.oauthAccountLabel;
    const lastLatencyMs =
      latencyByProvider[id] ??
      profile?.lastLatencyMs ??
      entry?.lastLatencyMs ??
      (isActive ? config.lastLatencyMs : undefined);
    const lastTestedAt =
      profile?.lastTestedAt ??
      entry?.lastTestedAt ??
      (isActive ? config.lastTestedAt : undefined);

    const models = mergeProviderModelInfos({
      currentModel: model,
      liveInfos: discoveredModelsByProvider[id],
      entryInfos: profile?.modelInfos ?? entry?.modelInfos,
      entryIds: profile?.models ?? entry?.models,
      presetInfos: preset?.modelInfos,
      presetIds: preset?.suggestedModels,
    });

    cardsById.set(id, {
      id,
      label,
      monogram: getProviderMonogram(id, label),
      authKind,
      isCustomRelay: isRelay,
      isActive,
      protocol,
      model,
      baseUrl,
      endpointHost: extractEndpointHost(baseUrl, preset?.defaultBaseUrl),
      hasApiKey,
      ...(maskedApiKey ? { maskedApiKey } : {}),
      oauthConnected,
      ...(oauthAccountLabel ? { oauthAccountLabel } : {}),
      ...(typeof lastLatencyMs === 'number' ? { lastLatencyMs } : {}),
      ...(typeof lastTestedAt === 'number' ? { lastTestedAt } : {}),
      models,
    });
  };

  // 1. Custom Relay Profiles from explicit array
  for (const profile of config.customProfiles ?? []) {
    const pid = (profile.id || profile.profileId) as ManagedProviderId | undefined;
    if (!pid) continue;
    addCard(pid, config.configuredProviders?.[pid], profile);
  }

  // 2. Configured providers record (both built-ins and custom:* keys)
  for (const [rawId, entry] of Object.entries(config.configuredProviders ?? {})) {
    if (!entry || cardsById.has(rawId)) continue;
    addCard(rawId as ManagedProviderId, entry);
  }

  // 3. Built-in presets (in case activeProvider is configured directly on root config)
  for (const preset of mergedPresets) {
    if (cardsById.has(preset.id)) continue;
    addCard(preset.id, config.configuredProviders?.[preset.id]);
  }

  // 4. Active custom provider not yet in configuredProviders
  if (activeKey && !cardsById.has(activeKey)) {
    addCard(activeKey as ManagedProviderId, config.configuredProviders?.[activeKey]);
  }

  return Array.from(cardsById.values()).sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return 0;
  });
}

export interface ParsedSseBatch {
  events: ManagedSessionEvent[];
  remainder: string;
}

/**
 * Pure incremental SSE frame parser (`data: {...}\n\n`, ignoring `: ping` comments).
 * Handles both LF (`\n\n`) and CRLF (`\r\n\r\n`) frame delimiters across arbitrary chunk splits.
 */
export function parseManagedSseChunk(buffer: string): ParsedSseBatch {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const events: ManagedSessionEvent[] = [];
  let cursor = 0;

  while (true) {
    const sepIdx = normalized.indexOf('\n\n', cursor);
    if (sepIdx === -1) break;
    const rawFrame = normalized.slice(cursor, sepIdx);
    cursor = sepIdx + 2;

    if (!rawFrame.trim()) continue;
    const dataLines: string[] = [];
    for (const line of rawFrame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const jsonRaw = dataLines.join('\n').trim();
    if (!jsonRaw) continue;
    try {
      const parsed = JSON.parse(jsonRaw) as ManagedSessionEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string' && typeof parsed.sessionId === 'string') {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed frame
    }
  }

  return {
    events,
    remainder: normalized.slice(cursor),
  };
}


export function formatSessionTitlePreview(rawText: string): string {
  const clean = rawText.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New Session';
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
}


export interface ManagedSseEventBatcherScheduler {
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  isDocumentHidden?: () => boolean;
  fallbackDelayMs?: number;
  hiddenDelayMs?: number;
}

export interface ManagedSseEventBatcher {
  push: (events: readonly ManagedSessionEvent[]) => void;
  flush: () => void;
  dispose: () => void;
  pendingCount: () => number;
}

function isCoalesceableSseDelta(ev: ManagedSessionEvent): boolean {
  return ev.type === 'text.delta' || ev.type === 'thought.delta' || ev.type === 'sidecar.delta';
}

export function createManagedSseEventBatcher(
  onFlush: (events: readonly ManagedSessionEvent[]) => void,
  scheduler: ManagedSseEventBatcherScheduler = {},
): ManagedSseEventBatcher {
  const pendingDeltas: ManagedSessionEvent[] = [];
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const rafFn =
    scheduler.requestAnimationFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : undefined);
  const cancelRafFn =
    scheduler.cancelAnimationFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : undefined);
  const setTimeoutFn =
    scheduler.setTimeout ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn =
    scheduler.clearTimeout ??
    ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));
  const isHiddenFn =
    scheduler.isDocumentHidden ??
    (() => typeof document !== 'undefined' && Boolean(document.hidden));
  const fallbackDelayMs = scheduler.fallbackDelayMs ?? 50;
  const hiddenDelayMs = scheduler.hiddenDelayMs ?? 16;

  const cancelScheduled = () => {
    if (rafId !== null) {
      cancelRafFn?.(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeoutFn(timerId);
      timerId = null;
    }
  };

  const flush = () => {
    cancelScheduled();
    if (pendingDeltas.length === 0) return;
    const batch = pendingDeltas.splice(0, pendingDeltas.length);
    onFlush(batch);
  };

  const scheduleFlush = () => {
    if (disposed || rafId !== null || timerId !== null) return;
    const hidden = isHiddenFn();
    if (rafFn && !hidden) {
      rafId = rafFn(() => {
        rafId = null;
        flush();
      });
      timerId = setTimeoutFn(() => {
        timerId = null;
        flush();
      }, fallbackDelayMs);
    } else {
      timerId = setTimeoutFn(() => {
        timerId = null;
        flush();
      }, hiddenDelayMs);
    }
  };

  const push = (events: readonly ManagedSessionEvent[]) => {
    if (disposed || events.length === 0) return;
    const immediate: ManagedSessionEvent[] = [];
    for (const ev of events) {
      if (isCoalesceableSseDelta(ev)) {
        pendingDeltas.push(ev);
      } else {
        if (pendingDeltas.length > 0) {
          immediate.push(...pendingDeltas);
          pendingDeltas.length = 0;
        }
        immediate.push(ev);
      }
    }

    if (immediate.length > 0) {
      if (pendingDeltas.length === 0) {
        cancelScheduled();
      }
      onFlush(immediate);
    }

    if (pendingDeltas.length > 0) {
      scheduleFlush();
    }
  };

  const dispose = () => {
    disposed = true;
    cancelScheduled();
    pendingDeltas.length = 0;
  };

  return {
    push,
    flush,
    dispose,
    pendingCount: () => pendingDeltas.length,
  };
}

