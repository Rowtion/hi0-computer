import { lstatSync, readFileSync } from 'node:fs';
import { extname, posix, resolve, sep } from 'node:path';
import {
  BUILTIN_DEC_2026_CATALOG_MODELS,
  fetchProviderModels as fetchUpstreamProviderModels,
  getExternalCatalogSnapshot,
  inferModelCapabilities,
  isValidManagedProviderId,
  normalizeRelayProtocol,
  probeProviderConnection,
  type ManagedInputImage,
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
  type ManagedTaskAttachment,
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

const WORKSPACE_INPUT_PREFIX = '/workspace/input/';
const MAX_TASK_ATTACHMENTS = 6;
const MAX_DISPATCH_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

function normalizeSafeWorkspaceInputPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
    return null;
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '..')) {
    return null;
  }
  const normalized = posix.normalize(trimmed);
  if (
    !normalized.startsWith(WORKSPACE_INPUT_PREFIX) ||
    normalized.length <= WORKSPACE_INPUT_PREFIX.length ||
    normalized.endsWith('/')
  ) {
    return null;
  }
  return normalized;
}

export function validateTaskAttachmentsInput(
  raw: unknown,
):
  | { ok: true; attachments: ManagedTaskAttachment[] | undefined }
  | { ok: false; code: string; error: string } {
  if (raw === undefined) {
    return { ok: true, attachments: undefined };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_ATTACHMENTS',
      error: 'attachments must be an array of workspace input file descriptors.',
    };
  }
  if (raw.length > MAX_TASK_ATTACHMENTS) {
    return {
      ok: false,
      code: 'TOO_MANY_ATTACHMENTS',
      error: `At most ${MAX_TASK_ATTACHMENTS} attachments are allowed per task.`,
    };
  }
  const normalized: ManagedTaskAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENTS',
        error: 'Each attachment must be an object with a valid /workspace/input/ path.',
      };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== 'string') {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENT_PATH',
        error: 'Each attachment must include a string path inside /workspace/input/.',
      };
    }
    const safePath = normalizeSafeWorkspaceInputPath(rec.path);
    if (!safePath) {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENT_PATH',
        error: `Attachment path must stay inside /workspace/input/: ${rec.path}`,
      };
    }
    if (rec.name !== undefined && typeof rec.name !== 'string') {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENTS',
        error: 'Attachment name must be a string when provided.',
      };
    }
    if (rec.mimeType !== undefined && typeof rec.mimeType !== 'string') {
      return {
        ok: false,
        code: 'INVALID_ATTACHMENTS',
        error: 'Attachment mimeType must be a string when provided.',
      };
    }
    const fallbackName = posix.basename(safePath);
    const name = (typeof rec.name === 'string' ? rec.name.trim() : '') || fallbackName;
    const mimeType =
      typeof rec.mimeType === 'string' && rec.mimeType.trim()
        ? rec.mimeType.trim().slice(0, 128)
        : undefined;
    normalized.push({
      name: name.slice(0, 255),
      path: safePath,
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return { ok: true, attachments: normalized };
}

function inferImageMimeType(attachment: ManagedTaskAttachment): string | null {
  const explicit = attachment.mimeType?.trim().toLowerCase();
  if (explicit && explicit.startsWith('image/')) {
    return explicit;
  }
  const ext = extname(attachment.path).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

export function resolveQueuedTaskAttachmentsForTurn(
  prompt: string,
  attachments: readonly ManagedTaskAttachment[] | undefined,
  spaceDir: string | undefined,
): { prompt: string; images: ManagedInputImage[] } {
  if (!attachments || attachments.length === 0) {
    return { prompt, images: [] };
  }

  const validPaths: string[] = [];
  const missingPaths: string[] = [];
  const images: ManagedInputImage[] = [];
  const resolvedInputRoot = spaceDir?.trim() ? resolve(spaceDir, 'input') : null;

  for (const att of attachments.slice(0, MAX_TASK_ATTACHMENTS)) {
    const safePath = normalizeSafeWorkspaceInputPath(att.path);
    if (!safePath) continue;
    validPaths.push(safePath);

    if (!resolvedInputRoot) {
      continue;
    }

    const rel = safePath.slice(WORKSPACE_INPUT_PREFIX.length);
    const hostPath = resolve(resolvedInputRoot, rel);
    if (!hostPath.startsWith(`${resolvedInputRoot}${sep}`)) {
      missingPaths.push(safePath);
      continue;
    }

    try {
      const st = lstatSync(hostPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        missingPaths.push(safePath);
        continue;
      }
      const imgMime = inferImageMimeType(att);
      if (imgMime && st.size > 0 && st.size <= MAX_DISPATCH_IMAGE_BYTES) {
        const bytes = readFileSync(hostPath);
        images.push({
          mimeType: imgMime,
          data: bytes.toString('base64'),
        });
      }
    } catch {
      missingPaths.push(safePath);
    }
  }

  let finalPrompt = prompt;
  if (validPaths.length > 0) {
    const missingFromPrompt = validPaths.filter((p) => !finalPrompt.includes(p));
    if (missingFromPrompt.length > 0) {
      finalPrompt = `${finalPrompt}\n\n[Workspace input files: ${missingFromPrompt.join(', ')}]`;
    }
  }
  if (missingPaths.length > 0) {
    finalPrompt = `${finalPrompt}\n\n[Warning: Some attached workspace files were not found on disk at dispatch time: ${missingPaths.join(', ')}]`;
  }

  return { prompt: finalPrompt, images };
}
