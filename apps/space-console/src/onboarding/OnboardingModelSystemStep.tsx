import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, ExternalLink } from 'lucide-react';
import { Alert, Badge, PasswordField, RadioGroup } from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  isCustomRelayProviderId,
  mergeProviderModelInfos,
  mergeProviderPresets,
  type ManagedProviderId,
} from '../managed-agent/types';
import {
  fetchManagedProviderModels,
  listConnectedManagedProviders,
  refreshManagedProviders,
  refreshManagedStatus,
  useManagedAgentShell,
} from '../managed-agent/useManagedAgent';
import { ModelPickerCombobox } from '../settings/ModelPickerCombobox';
import { resolveSupportsModernGoogleStack } from './gemini-model-resolver';
import type { SavedBrainSummary } from './OnboardingByokBrainForm';

export interface OnboardingModelSystemStepProps {
  active: boolean;
  savedBrain: SavedBrainSummary | null;
  geminiVoiceConfigured: boolean;
  finishDisabled?: boolean;
  onFinish: () => void;
  onChanged?: () => void;
}

function isGoogleAutoAlias(model: string | undefined): boolean {
  const low = (model ?? '').trim().toLowerCase();
  return low === 'auto' || low === 'hi0-auto' || low === 'hi0-google-auto' || low === 'gemini-auto';
}

export function OnboardingModelSystemStep({
  active,
  savedBrain,
  geminiVoiceConfigured,
  finishDisabled = false,
  onFinish,
  onChanged,
}: OnboardingModelSystemStepProps) {
  const { t } = useI18n();
  const managed = useManagedAgentShell(active);

  const presets = useMemo(
    () => mergeProviderPresets(DEFAULT_MANAGED_PROVIDER_PRESETS, managed.presets),
    [managed.presets],
  );

  const connectedCards = useMemo(
    () =>
      listConnectedManagedProviders(
        managed.config,
        presets,
        managed.discoveredModelsByProvider,
        managed.latencyByProvider,
      ),
    [managed.config, presets, managed.discoveredModelsByProvider, managed.latencyByProvider],
  );

  const activeProviderId: ManagedProviderId =
    savedBrain?.providerId || managed.config.activeProvider || 'gemini';
  const activeCard = useMemo(
    () => connectedCards.find((c) => c.id === activeProviderId) ?? null,
    [activeProviderId, connectedCards],
  );
  const currentPreset = useMemo(
    () =>
      presets.find((p) => p.id === activeProviderId) ??
      presets.find((p) => p.id === 'custom') ??
      DEFAULT_MANAGED_PROVIDER_PRESETS[0]!,
    [activeProviderId, presets],
  );

  const isGemini = activeProviderId === 'gemini';
  const isRelay = Boolean(savedBrain?.isRelay || isCustomRelayProviderId(activeProviderId));
  const savedEntry = managed.config.configuredProviders?.[activeProviderId];

  const currentModelForList = useMemo(() => {
    for (const candidate of [savedBrain?.model, activeCard?.model, managed.config.model]) {
      const trimmed = candidate?.trim() ?? '';
      if (trimmed && !isGoogleAutoAlias(trimmed)) {
        return trimmed;
      }
    }
    return undefined;
  }, [activeCard?.model, managed.config.model, savedBrain?.model]);

  const availableModels = useMemo(() => {
    const presetIdsWithoutAuto = currentPreset.suggestedModels.filter(
      (id) => !isGoogleAutoAlias(id),
    );
    return mergeProviderModelInfos({
      liveInfos: managed.discoveredModelsByProvider[activeProviderId]?.filter(
        (m) => !isGoogleAutoAlias(m.id),
      ),
      entryInfos: (activeCard?.models ?? savedEntry?.modelInfos)?.filter(
        (m) => !isGoogleAutoAlias(m.id),
      ),
      entryIds: savedEntry?.models?.filter((id) => !isGoogleAutoAlias(id)),
      presetInfos: currentPreset.modelInfos?.filter((m) => !isGoogleAutoAlias(m.id)),
      presetIds: presetIdsWithoutAuto,
      currentModel: currentModelForList,
    });
  }, [
    activeCard?.models,
    activeProviderId,
    currentModelForList,
    currentPreset.modelInfos,
    currentPreset.suggestedModels,
    managed.discoveredModelsByProvider,
    savedEntry?.modelInfos,
    savedEntry?.models,
  ]);

  const discoveredLive = managed.discoveredModelsByProvider[activeProviderId];
  const supportsModernGoogleStack = useMemo(
    () =>
      resolveSupportsModernGoogleStack({
        isGemini,
        savedBrainSupportsFullGoogleStack: savedBrain?.supportsFullGoogleStack,
        discoveredLive,
        savedModelInfos: savedEntry?.modelInfos,
        savedModels: savedEntry?.models,
      }),
    [
      discoveredLive,
      isGemini,
      savedBrain?.supportsFullGoogleStack,
      savedEntry?.modelInfos,
      savedEntry?.models,
    ],
  );

  const initialModel =
    savedBrain?.model || activeCard?.model || managed.config.model || currentPreset.defaultModel;

  const [googleRoutingMode, setGoogleRoutingMode] = useState<'auto' | 'pinned'>(() =>
    isGemini && supportsModernGoogleStack && isGoogleAutoAlias(initialModel) ? 'auto' : 'pinned',
  );
  const [pinnedModelDraft, setPinnedModelDraft] = useState<string>(() => {
    if (!isGoogleAutoAlias(initialModel) && initialModel.trim()) {
      return initialModel.trim();
    }
    return (
      availableModels[0]?.id ||
      (isGemini
        ? supportsModernGoogleStack
          ? 'gemini-4-neon'
          : 'gemini-2.5-pro'
        : currentPreset.defaultModel)
    );
  });

  useEffect(() => {
    const target =
      savedBrain?.model || activeCard?.model || managed.config.model || currentPreset.defaultModel;
    if (isGemini) {
      setGoogleRoutingMode(
        supportsModernGoogleStack && isGoogleAutoAlias(target) ? 'auto' : 'pinned',
      );
    }
    if (!isGoogleAutoAlias(target) && target.trim()) {
      setPinnedModelDraft(target.trim());
    }
  }, [
    activeCard?.model,
    currentPreset.defaultModel,
    isGemini,
    managed.config.model,
    savedBrain?.model,
    supportsModernGoogleStack,
  ]);

  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const handleRefreshModels = useCallback(async () => {
    if (fetchingModels || currentPreset.authKind === 'oauth') return;
    setFetchingModels(true);
    setFetchError(null);
    try {
      const res = await fetchManagedProviderModels({
        providerId: activeProviderId,
        baseUrl: savedBrain?.baseUrl || activeCard?.baseUrl || currentPreset.defaultBaseUrl,
        ...(isRelay && (savedBrain?.protocol || activeCard?.protocol)
          ? { protocol: savedBrain?.protocol || activeCard?.protocol }
          : {}),
      });
      if (!res.ok && res.error) {
        setFetchError(res.error);
      }
    } finally {
      setFetchingModels(false);
    }
  }, [
    activeCard?.baseUrl,
    activeCard?.protocol,
    activeProviderId,
    currentPreset.authKind,
    currentPreset.defaultBaseUrl,
    fetchingModels,
    isRelay,
    savedBrain?.baseUrl,
    savedBrain?.protocol,
  ]);

  const hasGeminiVoice =
    isGemini ||
    geminiVoiceConfigured ||
    Boolean(managed.config.configuredProviders?.gemini?.hasApiKey);

  const [showVoiceInput, setShowVoiceInput] = useState(false);
  const [voiceKeyDraft, setVoiceKeyDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const handleFinish = async () => {
    if (submitting || finishDisabled) return;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const effectiveGoogleRoutingMode = supportsModernGoogleStack ? googleRoutingMode : 'pinned';
      const fallbackModel =
        isGemini && !supportsModernGoogleStack ? 'gemini-2.5-pro' : currentPreset.defaultModel;
      const desiredModel =
        isGemini && effectiveGoogleRoutingMode === 'auto'
          ? 'auto'
          : pinnedModelDraft.trim() || availableModels[0]?.id || fallbackModel;

      const currentSavedModel = savedBrain?.model || activeCard?.model || managed.config.model;
      if (desiredModel && desiredModel !== currentSavedModel) {
        const baseUrl =
          savedBrain?.baseUrl ||
          activeCard?.baseUrl ||
          managed.config.baseUrl ||
          currentPreset.defaultBaseUrl;
        const effortMode =
          managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
            ? managed.config.effortMode
            : 'auto_fast';

        const cfgRes = await hubFetch('/api/managed/providers/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activeProvider: activeProviderId,
            provider: activeProviderId,
            providerId: activeProviderId,
            ...(isRelay
              ? {
                  profileId: activeProviderId,
                  label: savedBrain?.providerLabel || activeCard?.label,
                  protocol: savedBrain?.protocol || activeCard?.protocol,
                }
              : {}),
            model: desiredModel,
            baseUrl,
            effortMode,
            setActive: true,
          }),
        });
        const cfgData = (await cfgRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          error?: string;
        };
        if (!cfgRes.ok || cfgData.ok === false) {
          setSubmitError(cfgData.error || t('settings.agent.saveFailed'));
          return;
        }
      }

      const cleanVoiceKey = voiceKeyDraft.trim();
      if (!isGemini && cleanVoiceKey) {
        const voiceRes = await hubFetch('/api/gemini/key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            apiKey: cleanVoiceKey,
            validate: true,
            setActive: false,
          }),
        });
        const voiceData = (await voiceRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          code?: string;
          error?: string;
        };
        if (!voiceRes.ok || voiceData.ok === false) {
          if (voiceData.code === 'INVALID_KEY') {
            setSubmitError(t('onboarding.os.voiceErrInvalidKey'));
          } else if (voiceData.code === 'QUOTA_EXCEEDED') {
            setSubmitError(t('onboarding.os.voiceErrQuota'));
          } else if (voiceData.code === 'NETWORK_ERROR') {
            setSubmitError(t('onboarding.os.voiceErrNetwork'));
          } else {
            setSubmitError(voiceData.error || t('onboarding.os.voiceSaveError'));
          }
          return;
        }
      }

      await refreshManagedProviders();
      await refreshManagedStatus();
      onChanged?.();
      onFinish();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : t('settings.agent.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="hi0-os-ob__msys"
      onSubmit={(ev) => {
        ev.preventDefault();
        void handleFinish();
      }}
    >
      <div className="hi0-os-ob__msys-list">
        {/* Layer 1: Decision & Routing */}
        <div className="hi0-os-ob__msys-row">
          <div className="hi0-os-ob__msys-head">
            <span className="hi0-os-ob__msys-role">{t('onboarding.os.modelSysRoleRouter')}</span>
            {isGemini ? (
              <RadioGroup.Root
                className="hi0-os-ob__msys-seg"
                aria-label={t('onboarding.os.modelSysRoleRouter')}
                orientation="horizontal"
                value={supportsModernGoogleStack ? googleRoutingMode : 'pinned'}
                onValueChange={(val) => {
                  if (val === 'auto' && !supportsModernGoogleStack) return;
                  if (val === 'auto' || val === 'pinned') {
                    setGoogleRoutingMode(val);
                  }
                }}
              >
                <RadioGroup.Item
                  value="auto"
                  disabled={!supportsModernGoogleStack}
                  className="hi0-os-ob__msys-seg-btn"
                  data-active={
                    (supportsModernGoogleStack && googleRoutingMode === 'auto') || undefined
                  }
                >
                  {t('onboarding.os.modelSysModeAuto')}
                </RadioGroup.Item>
                <RadioGroup.Item
                  value="pinned"
                  className="hi0-os-ob__msys-seg-btn"
                  data-active={
                    (!supportsModernGoogleStack || googleRoutingMode === 'pinned') || undefined
                  }
                >
                  {t('onboarding.os.modelSysModePinned')}
                </RadioGroup.Item>
              </RadioGroup.Root>
            ) : (
              <Badge size="sm" tone="neutral">
                {t('onboarding.os.modelSysRouterDirectTag')}
              </Badge>
            )}
          </div>
          <p className="hi0-os-ob__msys-desc">
            {isGemini && supportsModernGoogleStack && googleRoutingMode === 'auto'
              ? t('onboarding.os.modelSysRouterAutoDesc')
              : t('onboarding.os.modelSysRouterPinnedDesc')}
          </p>
          {isGemini && !supportsModernGoogleStack ? (
            <p className="hi0-os-ob__msys-desc" data-auto-unsupported="true">
              {t('onboarding.os.modelSysRouterAutoUnsupported')}
            </p>
          ) : null}
        </div>

        {/* Layer 2: Task Execution & Spatial Canvas */}
        <div className="hi0-os-ob__msys-row">
          <div className="hi0-os-ob__msys-head">
            <span className="hi0-os-ob__msys-role">{t('onboarding.os.modelSysRoleExec')}</span>
          </div>

          {isGemini && supportsModernGoogleStack && googleRoutingMode === 'auto' ? (
            <div className="hi0-os-ob__msys-tiers">
              <div className="hi0-os-ob__msys-tier">
                <span className="hi0-os-ob__msys-tier-label">
                  {t('onboarding.os.modelSysTierFast')}
                </span>
                <code className="hi0-os-ob__msys-model-code">gemini-helium</code>
              </div>
              <div className="hi0-os-ob__msys-tier">
                <span className="hi0-os-ob__msys-tier-label">
                  {t('onboarding.os.modelSysTierWorkhorse')}
                </span>
                <code className="hi0-os-ob__msys-model-code">gemini-4-neon</code>
              </div>
              <div className="hi0-os-ob__msys-tier">
                <span className="hi0-os-ob__msys-tier-label">
                  {t('onboarding.os.modelSysTierDeep')}
                </span>
                <code className="hi0-os-ob__msys-model-code">gemini-4-carbon</code>
              </div>
            </div>
          ) : (
            <div className="hi0-os-ob__msys-picker">
              <p className="hi0-os-ob__msys-desc">
                {isGemini && !supportsModernGoogleStack
                  ? t('onboarding.os.modelSysLegacyKeyNote')
                  : t('onboarding.os.modelSysPinnedHint')}
              </p>
              <ModelPickerCombobox
                label={t('onboarding.os.modelSysRoleExec')}
                hideLabel
                value={pinnedModelDraft}
                onChange={setPinnedModelDraft}
                models={availableModels}
                compactTrigger
                placeholder={
                  isGemini && !supportsModernGoogleStack
                    ? availableModels[0]?.id || 'gemini-2.5-pro'
                    : currentPreset.defaultModel
                }
                fetching={fetchingModels}
                fetchError={fetchError}
                onFetchModels={
                  currentPreset.authKind === 'oauth' ? undefined : () => handleRefreshModels()
                }
              />
            </div>
          )}
        </div>

        {/* Layer 3: Real-Time Duplex Voice */}
        <div className="hi0-os-ob__msys-row">
          <div className="hi0-os-ob__msys-head">
            <span className="hi0-os-ob__msys-role">{t('onboarding.os.modelSysRoleVoice')}</span>
            {hasGeminiVoice && !showVoiceInput ? (
              <span className="hi0-os-ob__msys-voice-actions">
                <Badge size="sm" tone="success" icon={<Check size={11} strokeWidth={2.4} />}>
                  {t('settings.agent.voiceReadyBadge')}
                </Badge>
                {!isGemini ? (
                  <button
                    type="button"
                    className="hi0-os-ob__quiet-link"
                    onClick={() => setShowVoiceInput(true)}
                  >
                    {t('onboarding.os.voiceChangeKey')}
                  </button>
                ) : null}
              </span>
            ) : !isGemini && !showVoiceInput ? (
              <button
                type="button"
                className="hi0-os-ob__quiet-link"
                onClick={() => setShowVoiceInput(true)}
              >
                {t('onboarding.os.modelSysVoiceAddBtn')}
              </button>
            ) : null}
          </div>

          <p className="hi0-os-ob__msys-desc">
            {hasGeminiVoice
              ? t('onboarding.os.modelSysVoiceGeminiDesc')
              : t('onboarding.os.modelSysVoiceOptionalDesc')}
          </p>

          {!isGemini && showVoiceInput ? (
            <div className="hi0-os-ob__msys-voice-box">
              <PasswordField
                label={t('onboarding.os.voiceKeyLabel', { provider: 'Gemini' })}
                labelAccessory={
                  <button
                    type="button"
                    className="hi0-os-ob__key-link"
                    onClick={() =>
                      void openUpdateExternalUrl('https://aistudio.google.com/apikey')
                    }
                  >
                    <span>{t('onboarding.os.voiceGetKey')}</span>
                    <ExternalLink size={11.5} strokeWidth={2} aria-hidden="true" />
                  </button>
                }
                className="hi0-os-ob__key-input"
                value={voiceKeyDraft}
                disabled={submitting}
                autoComplete="off"
                placeholder="AIzaSy…"
                revealAriaLabel={t('onboarding.os.voiceShowKeyAria')}
                concealAriaLabel={t('onboarding.os.voiceHideKeyAria')}
                error={submitError ?? undefined}
                onChange={(ev) => {
                  setVoiceKeyDraft(ev.target.value);
                  if (submitError) setSubmitError(null);
                }}
              />
            </div>
          ) : null}
        </div>
      </div>

      {submitError && !(!isGemini && showVoiceInput) ? (
        <Alert tone="danger" title={submitError} />
      ) : null}

      <button
        type="submit"
        className="hi0-os-ob__email-submit"
        disabled={submitting || finishDisabled}
        data-action="finish-model-system"
      >
        {submitting ? t('onboarding.os.ctaSavingKey') : t('onboarding.os.modelSysFinishCta')}
      </button>
    </form>
  );
}
