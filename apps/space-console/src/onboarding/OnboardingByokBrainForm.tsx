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
import { useI18n, type MessageKey } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  isCustomRelayProviderId,
  mergeProviderPresets,
  normalizeRelayProtocol,
  slugifyRelayProfileId,
  type ManagedBuiltinProviderId,
  type ManagedModelInfo,
  type ManagedOAuthCompleteResponse,
  type ManagedOAuthStartResponse,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedRelayProtocol,
} from '../managed-agent/types';
import { ProviderBrandIcon } from '../managed-agent/ProviderBrandIcon';
import {
  fetchManagedProviderModels,
  listConnectedManagedProviders,
  refreshManagedProviders,
  refreshManagedStatus,
  removeManagedProvider,
  useManagedAgent,
} from '../managed-agent/useManagedAgent';
import { resolveGeminiModelFromDiscovered } from './gemini-model-resolver';

const PROVIDER_I18N_KEYS: Partial<Record<ManagedBuiltinProviderId, MessageKey>> = {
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

const PROVIDER_KEY_URLS: Partial<Record<string, string>> = {
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  openrouter: 'https://openrouter.ai/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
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
  /** Disables form submission (both button click and Enter-key submit) when true. */
  submitDisabled?: boolean;
  /** Displays the pending engine-check status row above the primary submit button when true. */
  engineCheckPending?: boolean;
}

function chooseAutoRecommendedModel(params: {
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

export function OnboardingByokBrainForm({
  active,
  onSavedBrain,
  renderGeminiPanel,
  submitDisabled,
  engineCheckPending,
}: OnboardingByokBrainFormProps) {
  const { t } = useI18n();
  const managed = useManagedAgent(active);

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

  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthFlow, setOauthFlow] = useState<ManagedOAuthStartResponse | null>(null);
  const [oauthCallbackDraft, setOauthCallbackDraft] = useState('');
  const [oauthError, setOauthError] = useState<string | null>(null);
  const { copied: copiedDeviceCode, copy: copyDeviceCode } = useCopyFeedback(1600);

  const autoFetchedDraftSigRef = useRef<string>('');
  const didSyncInitialRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

  const resolvePreset = useCallback(
    (id: ManagedProviderId): ManagedProviderPreset => {
      const exact = presets.find((p) => p.id === id);
      if (exact) return exact;
      if (isCustomRelayProviderId(id)) {
        return (
          presets.find((p) => p.id === 'custom') ??
          DEFAULT_MANAGED_PROVIDER_PRESETS[DEFAULT_MANAGED_PROVIDER_PRESETS.length - 1]!
        );
      }
      return presets[0] ?? DEFAULT_MANAGED_PROVIDER_PRESETS[0]!;
    },
    [presets],
  );

  const resolveProviderLabel = useCallback(
    (id: ManagedProviderId, customLabel?: string): string => {
      if (id === 'gemini') return 'Gemini';
      if (id === 'codex') return 'ChatGPT';
      if (customLabel && customLabel.trim() && isCustomRelayProviderId(id)) {
        return customLabel.trim();
      }
      const key = PROVIDER_I18N_KEYS[id as ManagedBuiltinProviderId];
      if (key) return t(key);
      const preset = presets.find((p) => p.id === id);
      return preset?.label || customLabel || id;
    },
    [presets, t],
  );

  const hydrateForProvider = useCallback(
    (targetId: ManagedProviderId) => {
      const preset = resolvePreset(targetId);
      const existingCard = connectedById.get(targetId);
      const savedEntry = managed.config.configuredProviders?.[targetId];
      const isActiveSaved = managed.config.activeProvider === targetId && managed.configured;
      const isRelay = targetId === 'custom' || isCustomRelayProviderId(targetId);

      const nextProtocol = normalizeRelayProtocol(
        existingCard?.protocol ??
          savedEntry?.protocol ??
          (isActiveSaved ? managed.config.protocol : undefined) ??
          preset.protocol ??
          (targetId === 'anthropic' || isRelay
            ? 'anthropic-messages'
            : 'openai-chat-completions'),
      );

      setRelayLabelDraft(
        isCustomRelayProviderId(targetId)
          ? existingCard?.label ||
              savedEntry?.label ||
              (targetId.startsWith('custom:') ? targetId.slice(7) : '')
          : '',
      );
      setProtocolDraft(nextProtocol);
      const resolvedBaseUrl =
        existingCard?.baseUrl ||
        (isActiveSaved ? managed.config.baseUrl : savedEntry?.baseUrl) ||
        preset.defaultBaseUrl ||
        '';
      setBaseUrlDraft(targetId === 'custom' ? '' : resolvedBaseUrl);
      setShowCustomBaseUrl(
        Boolean(
          !isRelay &&
            targetId !== 'ollama' &&
            targetId !== 'lmstudio' &&
            resolvedBaseUrl &&
            preset.defaultBaseUrl &&
            resolvedBaseUrl !== preset.defaultBaseUrl,
        ),
      );
      setApiKeyDraft('');
      autoFetchedDraftSigRef.current = '';
      setSaveError(null);
      setOauthFlow(null);
      setOauthCallbackDraft('');
      setOauthError(null);
    },
    [connectedById, managed.config, managed.configured, resolvePreset],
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
    () => resolvePreset(selectedProviderId),
    [resolvePreset, selectedProviderId],
  );
  const isNewRelay = selectedProviderId === 'custom';
  const isRelay = isNewRelay || isCustomRelayProviderId(selectedProviderId);
  const isLocal = selectedProviderId === 'ollama' || selectedProviderId === 'lmstudio';
  const currentSavedCard = connectedById.get(selectedProviderId);
  const currentSavedEntry = managed.config.configuredProviders?.[selectedProviderId];
  const isCurrentActiveSaved =
    managed.configured && managed.config.activeProvider === selectedProviderId;

  const savedHasApiKey = Boolean(
    !isNewRelay &&
      ((isCurrentActiveSaved && managed.config.hasApiKey) ||
        currentSavedCard?.hasApiKey ||
        currentSavedEntry?.hasApiKey),
  );
  const savedMaskedKey =
    (isCurrentActiveSaved ? managed.config.maskedApiKey : undefined) ||
    currentSavedCard?.maskedApiKey ||
    currentSavedEntry?.maskedApiKey ||
    (savedHasApiKey ? '••••••••' : '');

  const savedOauthConnected = Boolean(
    (isCurrentActiveSaved && managed.config.oauthConnected) ||
      currentSavedCard?.oauthConnected ||
      currentSavedEntry?.oauthConnected,
  );
  const savedOauthAccount =
    (isCurrentActiveSaved ? managed.config.oauthAccountLabel : undefined) ||
    currentSavedCard?.oauthAccountLabel ||
    currentSavedEntry?.oauthAccountLabel ||
    '';

  const handleStartOAuth = async () => {
    if (oauthBusy || (selectedProviderId !== 'codex' && selectedProviderId !== 'grok')) return;
    setOauthBusy(true);
    setOauthError(null);
    setOauthCallbackDraft('');
    try {
      const res = await hubFetch('/api/managed/oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: selectedProviderId,
          provider: selectedProviderId,
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as ManagedOAuthStartResponse;
      if (!res.ok || !data.ok) {
        setOauthError(data.error || t('settings.agent.oauthFailed'));
        return;
      }
      setOauthFlow(data);
      const targetUrl = data.verificationUrl || data.url || data.authUrl;
      if (targetUrl) {
        void openUpdateExternalUrl(targetUrl);
      }
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : t('settings.agent.oauthFailed'));
    } finally {
      setOauthBusy(false);
    }
  };

  const handleCompleteOAuth = useCallback(
    async (silentPoll = false) => {
      if (
        !oauthFlow?.flowId ||
        (selectedProviderId !== 'codex' && selectedProviderId !== 'grok')
      ) {
        return;
      }
      if (!silentPoll) {
        setOauthBusy(true);
        setOauthError(null);
      }
      try {
        const cb = oauthCallbackDraft.trim();
        const res = await hubFetch('/api/managed/oauth/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            flowId: oauthFlow.flowId,
            providerId: selectedProviderId,
            provider: selectedProviderId,
            ...(cb ? { callbackUrl: cb, callbackAddress: cb } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as ManagedOAuthCompleteResponse;
        if (!res.ok || !data.ok) {
          if (!silentPoll) {
            setOauthError(data.error || t('settings.agent.oauthFailed'));
          }
          return;
        }
        if (data.status === 'pending') return;
        setOauthFlow(null);
        setOauthCallbackDraft('');
        setOauthError(null);
        await refreshManagedStatus();
      } catch (err) {
        if (!silentPoll) {
          setOauthError(err instanceof Error ? err.message : t('settings.agent.oauthFailed'));
        }
      } finally {
        if (!silentPoll) {
          setOauthBusy(false);
        }
      }
    },
    [oauthCallbackDraft, oauthFlow, selectedProviderId, t],
  );

  useEffect(() => {
    if (!active || !oauthFlow?.flowId) return;
    const isDevice = oauthFlow.mode === 'device' || Boolean(oauthFlow.userCode);
    if (!isDevice) return;
    const interval = Math.max(2500, oauthFlow.intervalMs ?? 3500);
    const timer = window.setInterval(() => {
      void handleCompleteOAuth(true);
    }, interval);
    return () => window.clearInterval(timer);
  }, [active, handleCompleteOAuth, oauthFlow]);

  const handleDisconnectOAuth = async () => {
    if (oauthBusy || (selectedProviderId !== 'codex' && selectedProviderId !== 'grok')) return;
    setOauthBusy(true);
    setOauthError(null);
    try {
      const res = await removeManagedProvider(selectedProviderId, { authKind: 'oauth' });
      if (res.ok) {
        setOauthFlow(null);
      } else {
        setOauthError(res.error || t('settings.agent.oauthFailed'));
      }
    } finally {
      setOauthBusy(false);
    }
  };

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

      const { model: targetModel, supportsFullGoogleStack } = chooseAutoRecommendedModel({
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
        const profileRes = await hubFetch('/api/managed/providers/profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: targetId,
            profileId: targetId,
            label: targetLabel,
            name: targetLabel,
            protocol: protocolDraft,
            baseUrl: targetBaseUrl,
            model: targetModel,
            effortMode: currentEffort,
            setActive: true,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
          }),
        });
        if (!profileRes.ok) {
          const errPayload = (await profileRes.json().catch(() => ({}))) as { error?: string };
          setSaveError(errPayload.error || t('settings.agent.saveFailed'));
          return;
        }
        const profileData = (await profileRes.json().catch(() => ({ ok: true }))) as {
          ok?: boolean;
          error?: string;
        };
        if (profileData.ok === false) {
          setSaveError(profileData.error || t('settings.agent.saveFailed'));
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

      const res = await hubFetch('/api/managed/providers/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeProvider: targetId,
          provider: targetId,
          providerId: targetId,
          model: targetModel,
          baseUrl: targetBaseUrl,
          effortMode: currentEffort,
          setActive: true,
          ...(cleanKey ? { apiKey: cleanKey } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        setSaveError(data.error || t('settings.agent.saveFailed'));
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

  const oauthTargetUrl =
    oauthFlow?.verificationUrl || oauthFlow?.url || oauthFlow?.authUrl || '';
  const isDeviceOAuthFlow = oauthFlow?.mode === 'device' || Boolean(oauthFlow?.userCode);
  const keyPortalUrl = PROVIDER_KEY_URLS[selectedProviderId];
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
                loading={oauthBusy && !oauthFlow}
                onClick={() => void handleStartOAuth()}
              >
                <PlugZap size={13} aria-hidden="true" />
                <span>{t('settings.agent.oauthSignIn')}</span>
              </Button>

              {savedOauthConnected ? (
                <IconButton
                  size="sm"
                  variant="ghost"
                  disabled={oauthBusy}
                  aria-label={t('settings.agent.oauthDisconnectAria')}
                  onClick={() => void handleDisconnectOAuth()}
                >
                  <LogOut size={13} aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          </div>

          {oauthFlow ? (
            <div className="hi0-agset__oauth-flow">
              {oauthTargetUrl ? (
                <div className="hi0-agset__oauth-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void openUpdateExternalUrl(oauthTargetUrl)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('settings.agent.oauthOpenBrowser')}</span>
                  </Button>
                </div>
              ) : null}

              {isDeviceOAuthFlow && oauthFlow.userCode ? (
                <div className="hi0-agset__device-row">
                  <code className="hi0-agset__device-code">{oauthFlow.userCode}</code>
                  <div className="hi0-agset__oauth-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => handleCopyDeviceCode(oauthFlow.userCode!)}
                    >
                      {copiedDeviceCode ? <Check size={13} /> : <Copy size={13} />}
                      <span>
                        {copiedDeviceCode ? t('common.copied') : t('settings.agent.oauthCopyCode')}
                      </span>
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      loading={oauthBusy}
                      onClick={() => void handleCompleteOAuth(false)}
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
                    value={oauthCallbackDraft}
                    onChange={(ev) => setOauthCallbackDraft(ev.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    loading={oauthBusy}
                    disabled={!oauthCallbackDraft.trim()}
                    onClick={() => void handleCompleteOAuth(false)}
                  >
                    <span>{t('settings.agent.oauthCompleteAction')}</span>
                  </Button>
                </>
              )}
            </div>
          ) : null}

          {oauthError ? <Alert tone="danger" title={oauthError} /> : null}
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
        disabled={saving || Boolean(submitDisabled)}
        data-action="save-onboarding-brain"
      >
        {saving ? t('onboarding.os.authVerifying') : t('onboarding.os.authVerifyContinue')}
      </button>
    </form>
  );
}
