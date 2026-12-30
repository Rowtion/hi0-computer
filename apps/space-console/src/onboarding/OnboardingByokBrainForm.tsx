import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  LogOut,
  PlugZap,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  IconButton,
  Input,
  PasswordField,
  RadioGroup,
  SegmentedControl,
  Select,
} from '../ui';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  mergeProviderPresets,
  slugifyRelayProfileId,
  type ManagedBuiltinProviderId,
  type ManagedModelInfo,
  type ManagedProviderId,
  type ManagedRelayProtocol,
} from '../managed-agent/types';
import {
  chooseRecommendedManagedModel,
  deriveManagedProviderAuthState,
  deriveManagedProviderDraft,
  MANAGED_PROVIDER_KEY_URLS,
  resolveManagedProviderLabel,
  resolveManagedProviderPreset,
  saveManagedProviderConfig,
  saveManagedRelayProfile,
} from '../managed-agent/provider-config-helpers';
import { ProviderBrandIcon } from '../managed-agent/ProviderBrandIcon';
import { useManagedProviderOAuth } from '../managed-agent/useManagedProviderOAuth';
import {
  fetchManagedProviderModels,
  listConnectedManagedProviders,
  refreshManagedProviders,
  refreshManagedStatus,
  useManagedAgentShell,
} from '../managed-agent/useManagedAgent';

const ONBOARDING_PROVIDER_LABEL_OVERRIDES: Partial<Record<ManagedProviderId, string>> = {
  gemini: 'Gemini',
  codex: 'ChatGPT',
};

const PRIMARY_PROVIDERS: readonly ManagedBuiltinProviderId[] = [
  'gemini',
  'anthropic',
  'openai',
  'codex',
];

const MORE_PROVIDERS: readonly ManagedBuiltinProviderId[] = [
  'openrouter',
  'deepseek',
  'grok',
  'qwen',
  'moonshot',
  'zai',
  'gateway',
  'ollama',
  'lmstudio',
  'custom',
];

export interface SavedBrainSummary {
  providerId: ManagedProviderId;
  providerLabel: string;
  model: string;
  baseUrl?: string;
  protocol?: ManagedRelayProtocol;
  isRelay?: boolean;
  includesLiveVoice: boolean;
  supportsFullGoogleStack?: boolean;
}

export interface OnboardingByokBrainFormProps {
  active: boolean;
  onSavedBrain: (summary: SavedBrainSummary) => void;
  /** Optional custom panel rendered in place of the default auth fields when Gemini is selected. */
  renderGeminiPanel?: () => ReactNode;
  /** Disables form submission (e.g. while Act 0 initial engine checks are pending). */
  submitDisabled?: boolean;
  /** Displays the engine-checking status indicator above the submit action. */
  engineCheckPending?: boolean;
}

export function OnboardingByokBrainForm({
  active,
  onSavedBrain,
  renderGeminiPanel,
  submitDisabled = false,
  engineCheckPending = false,
}: OnboardingByokBrainFormProps) {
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
    [
      managed.config,
      presets,
      managed.discoveredModelsByProvider,
      managed.latencyByProvider,
    ],
  );

  const connectedById = useMemo(
    () => new Map(connectedCards.map((c) => [c.id, c])),
    [connectedCards],
  );

  const initialProvider: ManagedProviderId = useMemo(() => {
    if (managed.configured && managed.config.activeProvider) {
      return managed.config.activeProvider;
    }
    return 'gemini';
  }, [managed.configured, managed.config.activeProvider]);

  const [selectedProviderId, setSelectedProviderId] = useState<ManagedProviderId>(initialProvider);
  const [relayLabelDraft, setRelayLabelDraft] = useState('');
  const [protocolDraft, setProtocolDraft] = useState<ManagedRelayProtocol>('anthropic-messages');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [showCustomBaseUrl, setShowCustomBaseUrl] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const oauth = useManagedProviderOAuth({
    providerId: selectedProviderId,
    enabled: active,
    fallbackError: t('settings.agent.oauthFailed'),
    onCompleted: async () => {
      await refreshManagedStatus();
    },
  });
  const { reset: resetOAuth } = oauth;
  const { copied: copiedDeviceCode, copy: copyDeviceCode } = useCopyFeedback(1600);

  const autoFetchedDraftSigRef = useRef<string>('');
  const didSyncInitialRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

  const resolveProviderLabel = useCallback(
    (id: ManagedProviderId, customLabel?: string): string =>
      resolveManagedProviderLabel({
        id,
        presets,
        t,
        customLabel,
        labelOverrides: ONBOARDING_PROVIDER_LABEL_OVERRIDES,
      }),
    [presets, t],
  );

  const hydrateForProvider = useCallback(
    (targetId: ManagedProviderId) => {
      const preset = resolveManagedProviderPreset(presets, targetId);
      const draft = deriveManagedProviderDraft({
        targetId,
        preset,
        configured: managed.configured,
        config: managed.config,
        connectedById,
        defaultRelayProtocol: 'anthropic-messages',
      });
      setRelayLabelDraft(draft.relayLabelDraft);
      setProtocolDraft(draft.protocolDraft);
      setBaseUrlDraft(draft.baseUrlDraft);
      setShowCustomBaseUrl(draft.showCustomBaseUrl);
      setApiKeyDraft('');
      autoFetchedDraftSigRef.current = '';
      setSaveError(null);
      resetOAuth();
    },
    [connectedById, managed.config, managed.configured, presets, resetOAuth],
  );

  useEffect(() => {
    if (didSyncInitialRef.current) return;
    didSyncInitialRef.current = true;
    hydrateForProvider(selectedProviderId);
  }, [hydrateForProvider, selectedProviderId]);

  const selectProvider = useCallback(
    (nextId: ManagedProviderId) => {
      setSelectedProviderId(nextId);
      hydrateForProvider(nextId);
    },
    [hydrateForProvider],
  );

  const currentPreset = useMemo(
    () => resolveManagedProviderPreset(presets, selectedProviderId),
    [presets, selectedProviderId],
  );
  const {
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
  } = deriveManagedProviderAuthState({
    providerId: selectedProviderId,
    configured: managed.configured,
    config: managed.config,
    connectedById,
  });

  const handleCopyDeviceCode = (code: string) => {
    void copyDeviceCode(code);
  };

  const handleVerifyAndContinue = useCallback(async () => {
    if (saving || submitDisabled) return;
    setSaveError(null);

    if (currentPreset.authKind === 'oauth' && !isRelay) {
      if (!savedOauthConnected) {
        setSaveError(t('onboarding.os.brainNeedAuthHint'));
        return;
      }
    } else if (currentPreset.authKind !== 'optional_key' && !savedHasApiKey && !apiKeyDraft.trim()) {
      setSaveError(t('onboarding.os.brainNeedAuthHint'));
      return;
    }

    setSaving(true);
    try {
      const existingIds = connectedCards.map((c) => c.id);
      const targetId: ManagedProviderId = isNewRelay
        ? slugifyRelayProfileId(relayLabelDraft || 'Custom Relay', existingIds)
        : selectedProviderId;
      const targetLabel = isRelay
        ? relayLabelDraft.trim() || t('settings.agent.relayDefaultName')
        : undefined;
      const targetBaseUrl = baseUrlDraft.trim() || currentPreset.defaultBaseUrl;
      const cleanKey = apiKeyDraft.trim();

      let discoveredModels: readonly ManagedModelInfo[] =
        managed.discoveredModelsByProvider[targetId] ?? [];

      // Step 1: Verify API key / endpoint live and discover clean chat models before advancing
      if (currentPreset.authKind !== 'oauth') {
        const probeRes = await fetchManagedProviderModels({
          providerId: isNewRelay ? 'custom' : targetId,
          baseUrl: targetBaseUrl,
          ...(cleanKey ? { apiKey: cleanKey } : {}),
          ...(isRelay ? { protocol: protocolDraft } : {}),
        });
        if (!probeRes.ok) {
          setSaveError(probeRes.error || t('settings.agent.testFailed'));
          return;
        }
        discoveredModels = probeRes.models;
        autoFetchedDraftSigRef.current = `${targetId}:${targetBaseUrl}`;
      }

      const existingSavedModel =
        currentSavedCard?.model ||
        (isCurrentActiveSaved ? managed.config.model : currentSavedEntry?.model);

      const { model: targetModel, supportsFullGoogleStack } = chooseRecommendedManagedModel({
        providerId: targetId,
        isRelay,
        protocol: protocolDraft,
        preset: currentPreset,
        discovered: discoveredModels,
        existingSavedModel,
      });

      const currentEffort =
        managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
          ? managed.config.effortMode
          : 'auto_fast';

      if (isRelay) {
        const saveRes = await saveManagedRelayProfile({
          id: targetId,
          label: targetLabel ?? t('settings.agent.relayDefaultName'),
          protocol: protocolDraft,
          baseUrl: targetBaseUrl,
          model: targetModel,
          effortMode: currentEffort,
          apiKey: cleanKey,
          fallbackError: t('settings.agent.saveFailed'),
        });
        if (!saveRes.ok) {
          setSaveError(saveRes.error);
          return;
        }
        await refreshManagedProviders();
        await refreshManagedStatus();
        onSavedBrain({
          providerId: targetId,
          providerLabel: targetLabel || resolveProviderLabel(targetId),
          model: targetModel,
          baseUrl: targetBaseUrl,
          protocol: protocolDraft,
          isRelay: true,
          includesLiveVoice: false,
          supportsFullGoogleStack: false,
        });
        return;
      }

      // Persist built-in provider config via PUT /api/managed/providers/config
      const saveRes = await saveManagedProviderConfig({
        providerId: targetId,
        model: targetModel,
        baseUrl: targetBaseUrl,
        effortMode: currentEffort,
        apiKey: cleanKey,
        syncGeminiKey: false,
        fallbackError: t('settings.agent.saveFailed'),
      });
      if (!saveRes.ok) {
        setSaveError(saveRes.error);
        return;
      }

      await refreshManagedProviders();
      await refreshManagedStatus();
      onSavedBrain({
        providerId: targetId,
        providerLabel: resolveProviderLabel(targetId, targetLabel),
        model: targetModel,
        baseUrl: targetBaseUrl,
        includesLiveVoice: targetId === 'gemini',
        supportsFullGoogleStack,
      });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('settings.agent.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [
    apiKeyDraft,
    baseUrlDraft,
    connectedCards,
    currentPreset,
    currentSavedCard?.model,
    currentSavedEntry?.model,
    isCurrentActiveSaved,
    isNewRelay,
    isRelay,
    managed.config.effortMode,
    managed.config.model,
    managed.discoveredModelsByProvider,
    onSavedBrain,
    protocolDraft,
    relayLabelDraft,
    resolveProviderLabel,
    savedHasApiKey,
    savedOauthConnected,
    saving,
    selectedProviderId,
    submitDisabled,
    t,
  ]);

  const protocolOptions = useMemo(
    () => [
      { value: 'anthropic-messages', label: t('settings.agent.protocol.anthropic') },
      { value: 'openai-chat-completions', label: t('settings.agent.protocol.openai') },
    ],
    [t],
  );

  const isMoreSelected = !PRIMARY_PROVIDERS.includes(
    selectedProviderId as ManagedBuiltinProviderId,
  );
  const moreOptions = useMemo(() => {
    const customSaved = connectedCards
      .filter((c) => c.isCustomRelay)
      .map((c) => ({ id: c.id, label: resolveProviderLabel(c.id, c.label) }));
    const builtins = MORE_PROVIDERS.map((id) => ({
      id: id as ManagedProviderId,
      label: id === 'custom' ? t('onboarding.os.brainCatCustom') : resolveProviderLabel(id),
    }));
    return [...customSaved, ...builtins];
  }, [connectedCards, resolveProviderLabel, t]);

  const keyPortalUrl = MANAGED_PROVIDER_KEY_URLS[selectedProviderId];
  const alwaysShowBaseUrl = isRelay || isLocal;
  const useCustomGeminiPanel = selectedProviderId === 'gemini' && Boolean(renderGeminiPanel);

  const providerBar = (
    <div className="hi0-os-ob__prov-bar">
      <RadioGroup.Root
        className="hi0-os-ob__prov-radiogroup"
        aria-label={t('onboarding.os.brainCardTitle')}
        orientation="horizontal"
        value={isMoreSelected ? '' : selectedProviderId}
        onValueChange={(val) => {
          if (val) selectProvider(val as ManagedProviderId);
        }}
      >
        {PRIMARY_PROVIDERS.map((id) => {
          const isSelected = selectedProviderId === id;
          return (
            <RadioGroup.Item
              key={id}
              value={id}
              className="hi0-os-ob__prov-chip"
              data-active={isSelected || undefined}
            >
              <ProviderBrandIcon providerId={id} size={14} />
              <span>{resolveProviderLabel(id)}</span>
            </RadioGroup.Item>
          );
        })}
      </RadioGroup.Root>

      <div className="hi0-os-ob__more-wrap" data-active={isMoreSelected || undefined}>
        {isMoreSelected ? (
          <ProviderBrandIcon
            providerId={selectedProviderId}
            protocol={protocolDraft}
            size={13.5}
          />
        ) : null}
        <span className="hi0-os-ob__more-label">
          {isMoreSelected
            ? resolveProviderLabel(selectedProviderId, relayLabelDraft)
            : t('onboarding.os.moreProviders')}
        </span>
        <ChevronDown size={12} className="hi0-os-ob__more-chev" aria-hidden="true" />
        <Select
          hideLabel
          label={t('onboarding.os.moreProviders')}
          className="hi0-os-ob__more-select"
          value={isMoreSelected ? selectedProviderId : ''}
          options={[
            { value: '', label: t('onboarding.os.moreProviders'), disabled: true },
            ...moreOptions.map((opt) => ({ value: opt.id, label: opt.label })),
          ]}
          onValueChange={(value) => {
            const val = value as ManagedProviderId;
            if (val) selectProvider(val);
          }}
        />
      </div>
    </div>
  );

  if (useCustomGeminiPanel && renderGeminiPanel) {
    return (
      <div className="hi0-os-ob__brain-form">
        {providerBar}
        {renderGeminiPanel()}
      </div>
    );
  }

  return (
    <form
      className="hi0-os-ob__brain-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        void handleVerifyAndContinue();
      }}
    >
      {/* 1. Compact Single-Row Provider Bar */}
      {providerBar}

      {/* 2. Custom Relay Name & Protocol */}
      {isRelay ? (
        <div className="hi0-agset__grid-relay">
          <Input
            label={t('settings.agent.relayNameLabel')}
            placeholder={t('settings.agent.relayNamePlaceholder')}
            value={relayLabelDraft}
            onChange={(ev) => setRelayLabelDraft(ev.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="hi0-agdrawer__proto-field">
            <span className="hi0-agset__field-label">{t('settings.agent.protocolLabel')}</span>
            <SegmentedControl
              label={t('settings.agent.protocolLabel')}
              options={protocolOptions}
              value={protocolDraft}
              onValueChange={(val) => setProtocolDraft(val as ManagedRelayProtocol)}
            />
          </div>
        </div>
      ) : null}

      {/* 3. Dedicated Authentication Input Only (No Model Dropdown on Auth Step) */}
      {currentPreset.authKind === 'oauth' && !isRelay ? (
        <div className="hi0-agdrawer__oauth">
          <div className="hi0-agset__oauth-row">
            <div className="hi0-agset__oauth-meta">
              <span className="hi0-agset__field-label">
                {t('settings.agent.oauthAccountLabel')}
              </span>
              {savedOauthConnected ? (
                <Badge size="sm" tone="success">
                  {savedOauthAccount
                    ? t('settings.agent.oauthConnectedAs', { account: savedOauthAccount })
                    : t('settings.agent.oauthConnected')}
                </Badge>
              ) : null}
            </div>

            <div className="hi0-agset__oauth-actions">
              <Button
                size="sm"
                variant={savedOauthConnected ? 'secondary' : 'primary'}
                loading={oauth.busy && !oauth.flow}
                onClick={() => void oauth.start()}
              >
                <PlugZap size={13} aria-hidden="true" />
                <span>{t('settings.agent.oauthSignIn')}</span>
              </Button>

              {savedOauthConnected ? (
                <IconButton
                  size="sm"
                  variant="ghost"
                  disabled={oauth.busy}
                  aria-label={t('settings.agent.oauthDisconnectAria')}
                  onClick={() => void oauth.disconnect()}
                >
                  <LogOut size={13} aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          </div>

          {oauth.flow ? (
            <div className="hi0-agset__oauth-flow">
              {oauth.targetUrl ? (
                <div className="hi0-agset__oauth-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void openUpdateExternalUrl(oauth.targetUrl)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('settings.agent.oauthOpenBrowser')}</span>
                  </Button>
                </div>
              ) : null}

              {oauth.isDeviceFlow && oauth.flow.userCode ? (
                <div className="hi0-agset__device-row">
                  <code className="hi0-agset__device-code">{oauth.flow.userCode}</code>
                  <div className="hi0-agset__oauth-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => handleCopyDeviceCode(oauth.flow!.userCode!)}
                    >
                      {copiedDeviceCode ? <Check size={13} /> : <Copy size={13} />}
                      <span>
                        {copiedDeviceCode ? t('common.copied') : t('settings.agent.oauthCopyCode')}
                      </span>
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      loading={oauth.busy}
                      onClick={() => void oauth.complete(false)}
                    >
                      <span>{t('settings.agent.oauthCheckStatus')}</span>
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <Input
                    label={t('settings.agent.oauthCallbackLabel')}
                    placeholder={t('settings.agent.oauthCallbackPlaceholder')}
                    value={oauth.callbackDraft}
                    onChange={(ev) => oauth.setCallbackDraft(ev.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    loading={oauth.busy}
                    disabled={!oauth.callbackDraft.trim()}
                    onClick={() => void oauth.complete(false)}
                  >
                    <span>{t('settings.agent.oauthCompleteAction')}</span>
                  </Button>
                </>
              )}
            </div>
          ) : null}

          {oauth.error ? <Alert tone="danger" title={oauth.error} /> : null}
        </div>
      ) : (
        <div className="hi0-os-ob__field-stack">
          {currentPreset.authKind !== 'optional_key' ? (
            <div className="hi0-os-ob__field-group">
              <PasswordField
                key={selectedProviderId}
                label={t('settings.agent.apiKeyLabel')}
                labelAccessory={
                  keyPortalUrl ? (
                    <button
                      type="button"
                      className="hi0-os-ob__key-link"
                      onClick={() => void openUpdateExternalUrl(keyPortalUrl)}
                    >
                      <span>{t('onboarding.os.voiceGetKey')}</span>
                      <ExternalLink size={11.5} strokeWidth={2} aria-hidden="true" />
                    </button>
                  ) : undefined
                }
                className="hi0-os-ob__key-input"
                value={apiKeyDraft}
                disabled={saving}
                autoComplete="off"
                placeholder={
                  savedHasApiKey
                    ? t('settings.agent.apiKeySavedPlaceholder', { masked: savedMaskedKey })
                    : t('settings.agent.apiKeyPlaceholder')
                }
                revealAriaLabel={t('onboarding.os.voiceShowKeyAria')}
                concealAriaLabel={t('onboarding.os.voiceHideKeyAria')}
                error={saveError ?? undefined}
                onChange={(ev) => {
                  setApiKeyDraft(ev.target.value);
                  if (saveError) setSaveError(null);
                }}
              />
            </div>
          ) : null}

          {alwaysShowBaseUrl || showCustomBaseUrl ? (
            <Input
              label={t('settings.agent.baseUrlLabel')}
              placeholder={currentPreset.defaultBaseUrl || t('settings.agent.baseUrlPlaceholder')}
              value={baseUrlDraft}
              onChange={(ev) => setBaseUrlDraft(ev.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
          ) : null}

          {!alwaysShowBaseUrl ? (
            <div className="hi0-os-ob__endpoint-toggle-row">
              <button
                type="button"
                className="hi0-os-ob__quiet-link"
                onClick={() => setShowCustomBaseUrl((v) => !v)}
              >
                {showCustomBaseUrl
                  ? t('onboarding.os.brainHideCustomUrl')
                  : t('onboarding.os.brainCustomUrlToggle')}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {saveError && (currentPreset.authKind === 'oauth' && !isRelay || currentPreset.authKind === 'optional_key') ? (
        <Alert tone="danger" title={saveError} />
      ) : null}

      {engineCheckPending ? (
        <div
          className="hi0-os-ob__wake-checking"
          data-status="engine-checking"
          role="status"
          aria-live="polite"
        >
          <svg className="hi0-os-ob__spinner" viewBox="0 0 18 18" fill="none" aria-hidden="true">
            <circle cx="9" cy="9" r="6.5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2" />
            <path d="M9 2.5A6.5 6.5 0 0 1 15.5 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <span>{t('onboarding.os.subChecking')}</span>
        </div>
      ) : null}

      {/* 4. Primary Verify & Continue Action */}
      <button
        type="submit"
        className="hi0-os-ob__email-submit"
        disabled={saving || submitDisabled}
        data-action="save-onboarding-brain"
      >
        {saving ? t('onboarding.os.authVerifying') : t('onboarding.os.authVerifyContinue')}
      </button>
    </form>
  );
}
