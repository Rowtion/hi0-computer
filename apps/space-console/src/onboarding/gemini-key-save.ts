import type { ManagedModelInfo } from '../managed-agent/types';
import { resolveGeminiModelFromDiscovered } from './gemini-model-resolver';

interface OnboardingGeminiKeySaveResponse {
  ok: boolean;
  json: () => Promise<unknown>;
}

type OnboardingGeminiKeyFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<OnboardingGeminiKeySaveResponse>;

type OnboardingGeminiKeySaveResult =
  | { ok: true }
  | { ok: false; error: string };

interface DirectWakeModelProbeResult {
  ok: boolean;
  models: readonly Pick<ManagedModelInfo, 'id'>[];
  error?: string;
}

interface RunDirectWakeWithGeminiActivationOptions {
  silent: boolean;
  reconfigureMode: boolean;
  geminiVoiceAlreadyReady: boolean;
  activeProviderConfigured: boolean;
  spaceInitialized?: boolean;
  ensureSpaceInitialized?: () => Promise<boolean>;
  canProceed?: () => boolean;
  onPrepareVoiceBootstrap?: (opts?: { silent?: boolean }) => void;
  onCancelVoiceBootstrapPrep?: () => void;
  onStartSaving: () => void;
  onFinishSaving: () => void;
  onError: (error: string, code?: string | null) => void;
  fetchModels: () => Promise<DirectWakeModelProbeResult>;
  fetchFn: OnboardingGeminiKeyFetch;
  fallbackError: string;
  networkError: string;
  onActivated: (resolvedModel: string) => Promise<void> | void;
  onProceed: () => void;
}

/**
 * Resolves the Gemini model for Act 0 wake using `discoveredModels` returned by
 * `POST /api/gemini/key`, falling back to `fallbackFetchModels` only when the
 * validation response did not include any discovered models.
 */
export async function resolveOnboardingGeminiModel(
  discoveredModels: readonly string[] | undefined,
  fallbackFetchModels: () => Promise<DirectWakeModelProbeResult>,
): Promise<string> {
  const fromResponse = Array.isArray(discoveredModels)
    ? discoveredModels
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => ({ id: id.trim() }))
    : [];
  if (fromResponse.length > 0) {
    return resolveGeminiModelFromDiscovered(fromResponse).model;
  }
  const probeRes = await fallbackFetchModels();
  return resolveGeminiModelFromDiscovered(probeRes.ok ? probeRes.models : []).model;
}

/**
 * Activates Gemini with the resolved model during Act 0 onboarding via a single
 * `/api/managed/providers/config` request without re-sending `apiKey` (the secret
 * is already persisted once by the preceding `POST /api/gemini/key` validation call).
 */
export async function saveOnboardingGeminiKey(
  model: string,
  fetchFn: OnboardingGeminiKeyFetch,
  fallbackError: string,
): Promise<OnboardingGeminiKeySaveResult> {
  const saveRes = await fetchFn('/api/managed/providers/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProvider: 'gemini',
      provider: 'gemini',
      providerId: 'gemini',
      model,
      effortMode: 'auto_fast',
      setActive: true,
    }),
  });
  const saveData = (await saveRes.json().catch(() => ({ ok: false }))) as {
    ok?: boolean;
    error?: string;
  };
  if (!saveRes.ok || saveData?.ok === false) {
    return {
      ok: false,
      error: saveData?.error || fallbackError,
    };
  }
  return { ok: true };
}

/**
 * Runs the Act 0 direct-wake flow when Gemini is already present in the vault.
 * If the active managed provider is already configured, proceeds immediately
 * without overwriting `active_provider`. Otherwise, unlocks audio/mic
 * synchronously before the first await, discovers a public-compatible Gemini
 * model using the Hub's stored key (never sending a raw `apiKey`), activates
 * Gemini, refreshes state, and proceeds to wake or desktop.
 */
export async function runDirectWakeWithGeminiActivation(
  options: RunDirectWakeWithGeminiActivationOptions,
): Promise<boolean> {
  const {
    silent,
    reconfigureMode,
    geminiVoiceAlreadyReady,
    activeProviderConfigured,
    spaceInitialized,
    ensureSpaceInitialized,
    canProceed,
    onPrepareVoiceBootstrap,
    onCancelVoiceBootstrapPrep,
    onStartSaving,
    onFinishSaving,
    onError,
    fetchModels,
    fetchFn,
    fallbackError,
    networkError,
    onActivated,
    onProceed,
  } = options;

  const needsGeminiActivation = geminiVoiceAlreadyReady && !activeProviderConfigured;
  const needsSpaceInit = !reconfigureMode && !spaceInitialized && Boolean(ensureSpaceInitialized);

  if (!needsGeminiActivation && !needsSpaceInit) {
    if (canProceed && !canProceed()) {
      return false;
    }
    onProceed();
    return true;
  }

  // Synchronously unlock WebAudio & kick off mic prewarm inside the live user click gesture BEFORE any await!
  if (!reconfigureMode) {
    onPrepareVoiceBootstrap?.({ silent });
  }

  onStartSaving();
  try {
    if (needsGeminiActivation) {
      const probeRes = await fetchModels();
      if (!probeRes.ok) {
        if (!reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        onError(probeRes.error?.trim() || fallbackError, null);
        return false;
      }
      const { model: resolvedModel } = resolveGeminiModelFromDiscovered(probeRes.models);

      const saveResult = await saveOnboardingGeminiKey(
        resolvedModel,
        fetchFn,
        fallbackError,
      );
      if (!saveResult.ok) {
        if (!reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        onError(saveResult.error, null);
        return false;
      }

      await onActivated(resolvedModel);
    }

    if (canProceed && !canProceed()) {
      if (!reconfigureMode) {
        onCancelVoiceBootstrapPrep?.();
      }
      return false;
    }

    if (needsSpaceInit && ensureSpaceInitialized) {
      const spaceReady = await ensureSpaceInitialized();
      if (!spaceReady || (canProceed && !canProceed())) {
        if (!reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        return false;
      }
    }

    onProceed();
    return true;
  } catch {
    if (!reconfigureMode) {
      onCancelVoiceBootstrapPrep?.();
    }
    onError(networkError, 'NETWORK_ERROR');
    return false;
  } finally {
    onFinishSaving();
  }
}
