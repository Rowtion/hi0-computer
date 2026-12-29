import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  ExternalLink,
  Plus,
  Route,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  IconButton,
  Input,
  PasswordField,
  SegmentedControl,
  Select,
  Switch,
} from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { formatUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import type { OnboardingSetupStep } from '../onboarding/Hi0Onboarding';
import { resolveGeminiModelFromDiscovered } from '../onboarding/gemini-model-resolver';
import { ProviderBrandIcon } from '../managed-agent/ProviderBrandIcon';
import { StageModelPopover } from '../managed-agent/StageModelPopover';
import {
  classifyLatencyTone,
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
  type ManagedProviderTestResponse,
  type ManagedRelayProtocol,
} from '../managed-agent/types';
import {
  fetchManagedProviderModels,
  listConnectedManagedProviders,
  quickSwitchManagedModel,
  recordDiscoveredManagedModels,
  recordManagedProviderLatency,
  refreshManagedProviders,
  refreshManagedStatus,
  removeManagedProvider,
  useManagedAgent,
  type ConnectedManagedProviderCard,
} from '../managed-agent/useManagedAgent';
import './agent-models.css';

export interface AgentModelsSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
  onOpenOnboarding?: (step: OnboardingSetupStep) => void;
}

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

// v0.4.0 focuses built-in Personal Agent on Google Gemini so voice, vision, and desktop control stay unified.
const CATALOG_PROVIDER_ORDER: readonly ManagedBuiltinProviderId[] = ['gemini'];

const PROVIDER_KEY_URLS: Partial<Record<string, string>> = {
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  openrouter: 'https://openrouter.ai/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
};

function chooseRecommendedProviderModel(params: {
  providerId: ManagedProviderId;
  isRelay: boolean;
  protocol: ManagedRelayProtocol;
  preset: ManagedProviderPreset;
  discovered: readonly ManagedModelInfo[];
  existingSavedModel?: string;
}): string {
  const cleanDiscovered = params.discovered.filter((m) => m.id.trim() && m.id.trim() !== 'auto');

  if (params.providerId === 'gemini') {
    return resolveGeminiModelFromDiscovered(cleanDiscovered).model;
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
    return saved;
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
    return presetDefault;
  }

  return cleanDiscovered[0]?.id || presetDefault;
}

export function AgentModelsSettingsSection({
  active,
  onChanged,
}: AgentModelsSettingsSectionProps) {
  const { t, locale } = useI18n();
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

  const connectedById = useMemo(() => {
    const map = new Map<string, ConnectedManagedProviderCard>();
    for (const card of connectedCards) {
      map.set(card.id, card);
    }
    return map;
  }, [connectedCards]);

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

  const localizeError = useCallback(
    (err: unknown, fallbackMessage: string): string => {
      const formatted = formatUserError(err, {
        fallbackMessage,
        locale,
        context: 'connection',
      });
      return formatted.summary;
    },
    [locale],
  );

  const [testingId, setTestingId] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [cardFeedbackById, setCardFeedbackById] = useState<
    Record<string, { ok: boolean; error?: string }>
  >({});

  // Inline provider form state (`null` when collapsed, `'add'` when adding new, or `card.id` when editing existing)
  const [editorTarget, setEditorTarget] = useState<string | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<ManagedProviderId>('gemini');
  const [relayLabelDraft, setRelayLabelDraft] = useState('');
  const [protocolDraft, setProtocolDraft] = useState<ManagedRelayProtocol>('openai-chat-completions');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [savingForm, setSavingForm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);

  // Inline OAuth state for ChatGPT / Grok subscription providers
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthFlow, setOauthFlow] = useState<ManagedOAuthStartResponse | null>(null);
  const [oauthCallbackDraft, setOauthCallbackDraft] = useState('');
  const { copied: copiedDeviceCode, copy: copyDeviceCode } = useCopyFeedback(1600);

  const effortValue: 'auto_fast' | 'medium' | 'high' =
    managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
      ? managed.config.effortMode
      : 'auto_fast';

  const effortOptions = useMemo(
    () => [
      { value: 'auto_fast', label: t('settings.agent.effort.auto_fast') },
      { value: 'medium', label: t('settings.agent.effort.medium') },
      { value: 'high', label: t('settings.agent.effort.high') },
    ],
    [t],
  );

  const protocolOptions = useMemo(
    () => [
      { value: 'openai-chat-completions', label: t('settings.agent.protocol.openai') },
      { value: 'anthropic-messages', label: t('settings.agent.protocol.anthropic') },
    ],
    [t],
  );

  const providerSelectOptions = useMemo(
    () =>
      CATALOG_PROVIDER_ORDER.map((id) => ({
        value: id,
        label: resolveProviderLabel(id),
      })),
    [resolveProviderLabel],
  );

  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

  const hydrateDraftForProvider = useCallback(
    (targetId: ManagedProviderId) => {
      const preset = resolvePreset(targetId);
      const existingCard = connectedById.get(targetId);
      const savedEntry = managed.config.configuredProviders?.[targetId];
      const isActiveSaved = managed.config.activeProvider === targetId && managed.configured;

      const nextProtocol = normalizeRelayProtocol(
        existingCard?.protocol ??
          savedEntry?.protocol ??
          (isActiveSaved ? managed.config.protocol : undefined) ??
          preset.protocol ??
          (targetId === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions'),
      );

      setSelectedProviderId(targetId);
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
      setApiKeyDraft('');
      setFormError(null);
      setOauthFlow(null);
      setOauthCallbackDraft('');
    },
    [connectedById, managed.config, managed.configured, resolvePreset],
  );

  const openAddProviderForm = () => {
    if (editorTarget === 'add') {
      setEditorTarget(null);
      setFormError(null);
      return;
    }
    setConfirmRemoveId(null);
    hydrateDraftForProvider('gemini');
    setEditorTarget('add');
  };

  const toggleEditCard = (card: ConnectedManagedProviderCard) => {
    if (editorTarget === card.id) {
      setEditorTarget(null);
      setFormError(null);
      return;
    }
    setConfirmRemoveId(null);
    hydrateDraftForProvider(card.id);
    setEditorTarget(card.id);
  };

  const handleTestCard = async (card: ConnectedManagedProviderCard) => {
    if (testingId) return;
    setTestingId(card.id);
    setCardFeedbackById((prev) => {
      const next = { ...prev };
      delete next[card.id];
      return next;
    });
    try {
      const res = await hubFetch('/api/managed/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: card.id,
          providerId: card.id,
          activeProvider: card.id,
          ...(card.isCustomRelay
            ? {
                profileId: card.id,
                protocol: card.protocol,
              }
            : {}),
          model: card.model,
          baseUrl: card.baseUrl,
          verifyInference: true,
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as ManagedProviderTestResponse;
      recordDiscoveredManagedModels(card.id, data.models, data.modelInfos);
      if (res.ok && data.ok) {
        const ms =
          typeof data.latencyMs === 'number' ? Math.max(1, Math.round(data.latencyMs)) : 1;
        recordManagedProviderLatency(card.id, ms);
        await refreshManagedStatus();
      } else {
        setCardFeedbackById((prev) => ({
          ...prev,
          [card.id]: {
            ok: false,
            error: localizeError(data.error, t('settings.agent.testFailed')),
          },
        }));
      }
    } catch (err) {
      setCardFeedbackById((prev) => ({
        ...prev,
        [card.id]: {
          ok: false,
          error: localizeError(err, t('settings.agent.testFailed')),
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const handleQuickUseCard = async (card: ConnectedManagedProviderCard) => {
    if (switchingId || card.isActive) return;
    setSwitchingId(card.id);
    try {
      const res = await quickSwitchManagedModel({
        providerId: card.id,
        model: card.model,
        baseUrl: card.baseUrl,
        ...(card.isCustomRelay ? { protocol: card.protocol } : {}),
      });
      if (res.ok) {
        onChanged?.();
      } else if (res.error) {
        setCardFeedbackById((prev) => ({
          ...prev,
          [card.id]: {
            ok: false,
            error: localizeError(res.error, t('settings.agent.saveFailed')),
          },
        }));
      }
    } finally {
      setSwitchingId(null);
    }
  };

  const handleRemoveCard = async (card: ConnectedManagedProviderCard) => {
    if (removingId) return;
    setRemovingId(card.id);
    try {
      if (card.id === 'gemini') {
        await hubFetch('/api/gemini/key', { method: 'DELETE' }).catch(() => null);
      }
      const res = await removeManagedProvider(card.id, { authKind: card.authKind });
      if (res.ok) {
        setConfirmRemoveId(null);
        if (editorTarget === card.id) {
          setEditorTarget(null);
        }
        await refreshManagedProviders();
        await refreshManagedStatus();
        onChanged?.();
      } else if (res.error) {
        setCardFeedbackById((prev) => ({
          ...prev,
          [card.id]: {
            ok: false,
            error: localizeError(res.error, t('settings.agent.saveFailed')),
          },
        }));
      }
    } finally {
      setRemovingId(null);
    }
  };

  const handleRequestRemoveCard = (card: ConnectedManagedProviderCard) => {
    if (connectedCards.length <= 1 || card.id === 'gemini') {
      setEditorTarget(null);
      setConfirmRemoveId((prev) => (prev === card.id ? null : card.id));
      return;
    }
    void handleRemoveCard(card);
  };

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
    setFormError(null);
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
        setFormError(localizeError(data.error, t('settings.agent.oauthFailed')));
        return;
      }
      setOauthFlow(data);
      const targetUrl = data.verificationUrl || data.url || data.authUrl;
      if (targetUrl) {
        void openUpdateExternalUrl(targetUrl);
      }
    } catch (err) {
      setFormError(localizeError(err, t('settings.agent.oauthFailed')));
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
        setFormError(null);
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
            setFormError(localizeError(data.error, t('settings.agent.oauthFailed')));
          }
          return;
        }
        if (data.status === 'pending') return;
        setOauthFlow(null);
        setOauthCallbackDraft('');
        setFormError(null);
        await refreshManagedProviders();
        await refreshManagedStatus();
        onChanged?.();
      } catch (err) {
        if (!silentPoll) {
          setFormError(localizeError(err, t('settings.agent.oauthFailed')));
        }
      } finally {
        if (!silentPoll) {
          setOauthBusy(false);
        }
      }
    },
    [localizeError, oauthCallbackDraft, oauthFlow, onChanged, selectedProviderId, t],
  );

  useEffect(() => {
    if (!oauthFlow?.flowId) return;
    const isDevice = oauthFlow.mode === 'device' || Boolean(oauthFlow.userCode);
    if (!isDevice) return;
    const interval = Math.max(2500, oauthFlow.intervalMs ?? 3500);
    const timer = window.setInterval(() => {
      void handleCompleteOAuth(true);
    }, interval);
    return () => window.clearInterval(timer);
  }, [handleCompleteOAuth, oauthFlow]);

  const handleSaveProviderForm = async () => {
    if (savingForm) return;
    setFormError(null);

    if (currentPreset.authKind === 'oauth' && !isRelay) {
      if (!savedOauthConnected) {
        setFormError(t('onboarding.os.brainNeedAuthHint'));
        return;
      }
    } else if (
      currentPreset.authKind !== 'optional_key' &&
      !savedHasApiKey &&
      !apiKeyDraft.trim()
    ) {
      setFormError(
        selectedProviderId === 'gemini'
          ? t('settings.agent.voiceKeyRequired')
          : t('onboarding.os.brainNeedAuthHint'),
      );
      apiKeyInputRef.current?.focus();
      return;
    }

    setSavingForm(true);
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

      if (currentPreset.authKind !== 'oauth') {
        const probeRes = await fetchManagedProviderModels({
          providerId: isNewRelay ? 'custom' : targetId,
          baseUrl: targetBaseUrl,
          ...(cleanKey ? { apiKey: cleanKey } : {}),
          ...(isRelay ? { protocol: protocolDraft } : {}),
        });
        if (!probeRes.ok) {
          setFormError(localizeError(probeRes.error, t('settings.agent.testFailed')));
          apiKeyInputRef.current?.focus();
          return;
        }
        discoveredModels = probeRes.models;
      }

      const existingSavedModel =
        currentSavedCard?.model ||
        (isCurrentActiveSaved ? managed.config.model : currentSavedEntry?.model);

      const targetModel = chooseRecommendedProviderModel({
        providerId: targetId,
        isRelay,
        protocol: protocolDraft,
        preset: currentPreset,
        discovered: discoveredModels,
        existingSavedModel,
      });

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
            effortMode: effortValue,
            setActive: true,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
          }),
        });
        const profileData = (await profileRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          error?: string;
        };
        if (!profileRes.ok || profileData.ok === false) {
          setFormError(localizeError(profileData.error, t('settings.agent.saveFailed')));
          return;
        }
      } else {
        const res = await hubFetch('/api/managed/providers/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activeProvider: targetId,
            provider: targetId,
            providerId: targetId,
            model: targetModel,
            baseUrl: targetBaseUrl,
            effortMode: effortValue,
            setActive: true,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          setFormError(localizeError(data.error, t('settings.agent.saveFailed')));
          return;
        }
        if (targetId === 'gemini' && cleanKey) {
          await hubFetch('/api/gemini/key', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              apiKey: cleanKey,
              validate: false,
              setActive: false,
            }),
          }).catch(() => null);
        }
      }

      setApiKeyDraft('');
      setEditorTarget(null);
      setFormError(null);
      setCardFeedbackById((prev) => {
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      await refreshManagedProviders();
      await refreshManagedStatus();
      onChanged?.();
    } catch (err) {
      setFormError(localizeError(err, t('settings.agent.saveFailed')));
    } finally {
      setSavingForm(false);
    }
  };

  const isByokConfigured = managed.configured || connectedCards.length > 0;
  const activeBrainCard =
    connectedCards.find((c) => c.isActive) ?? connectedCards[0] ?? null;
  const geminiVoiceReady = Boolean(
    connectedById.get('gemini')?.hasApiKey ||
      managed.config.configuredProviders?.gemini?.hasApiKey ||
      (managed.config.activeProvider === 'gemini' && managed.config.hasApiKey),
  );

  const activeProviderId = activeBrainCard?.id ?? managed.config.activeProvider;
  const activeBrainLabel = activeBrainCard
    ? resolveProviderLabel(activeBrainCard.id, activeBrainCard.label)
    : resolveProviderLabel(managed.config.activeProvider);
  const rawBrainModel = (activeBrainCard?.model || managed.config.model || '').trim();
  const isGoogleAutoRoute =
    activeProviderId === 'gemini' &&
    ['auto', 'hi0-auto', 'hi0-google-auto', 'gemini-auto'].includes(
      rawBrainModel.toLowerCase(),
    );
  const concreteFallbackModel =
    activeBrainCard?.models.find(
      (m) =>
        !['auto', 'hi0-auto', 'hi0-google-auto', 'gemini-auto'].includes(
          m.id.trim().toLowerCase(),
        ),
    )?.id ?? rawBrainModel;
  const activeBrainModel = isGoogleAutoRoute
    ? concreteFallbackModel || t('settings.agent.effort.auto_fast')
    : rawBrainModel;

  const keyPortalUrl = PROVIDER_KEY_URLS[selectedProviderId];
  const oauthTargetUrl =
    oauthFlow?.verificationUrl || oauthFlow?.url || oauthFlow?.authUrl || '';
  const isDeviceOAuthFlow = oauthFlow?.mode === 'device' || Boolean(oauthFlow?.userCode);

  const isOAuthEditor = currentPreset.authKind === 'oauth' && !isRelay;
  const apiKeyRequired = currentPreset.authKind !== 'optional_key' && !savedHasApiKey;

  const renderInlineEditor = (mode: 'add' | 'edit') => (
    <form
      className="hi0-agset__editor"
      data-provider-editor={mode}
      noValidate
      onSubmit={(ev) => {
        ev.preventDefault();
        void handleSaveProviderForm();
      }}
    >
      {mode === 'add' && providerSelectOptions.length > 1 ? (
        <div className="hi0-agset__editor-field">
          <Select
            label={t('settings.agent.providerSelectLabel')}
            value={selectedProviderId}
            options={providerSelectOptions}
            disabled={savingForm}
            onValueChange={(next) => hydrateDraftForProvider(next as ManagedProviderId)}
          />
        </div>
      ) : null}

      {selectedProviderId === 'gemini' ? (
        <p className="hi0-agset__editor-hint">{t('settings.agent.geminiUnifiedHint')}</p>
      ) : null}

      {isRelay ? (
        <>
          <div className="hi0-agset__editor-field">
            <Input
              label={t('settings.agent.relayNameLabel')}
              value={relayLabelDraft}
              placeholder={t('settings.agent.relayNamePlaceholder')}
              disabled={savingForm}
              onChange={(ev) => setRelayLabelDraft(ev.currentTarget.value)}
            />
          </div>
          <div className="hi0-agset__editor-row">
            <span className="hi0-agset__editor-label">{t('settings.agent.protocolLabel')}</span>
            <SegmentedControl
              label={t('settings.agent.protocolLabel')}
              options={protocolOptions}
              value={protocolDraft}
              onValueChange={(val) => setProtocolDraft(val as ManagedRelayProtocol)}
            />
          </div>
        </>
      ) : null}

      {isOAuthEditor ? (
        <div className="hi0-agset__editor-oauth">
          <div className="hi0-agset__editor-row">
            <span className="hi0-agset__editor-label">
              {savedOauthConnected
                ? savedOauthAccount
                  ? t('settings.agent.oauthConnectedAs', { account: savedOauthAccount })
                  : t('settings.agent.oauthConnected')
                : t('settings.agent.oauthAccountLabel')}
            </span>
            <Button
              type="button"
              size="sm"
              variant={savedOauthConnected ? 'secondary' : 'primary'}
              loading={oauthBusy}
              data-action="start-provider-oauth"
              onClick={() => void handleStartOAuth()}
            >
              <span>{t('settings.agent.oauthSignIn')}</span>
            </Button>
          </div>

          {oauthFlow ? (
            <div className="hi0-agset__editor-oauth-flow">
              {isDeviceOAuthFlow && oauthFlow.userCode ? (
                <div className="hi0-agset__editor-row">
                  <Badge size="md" tone="info" className="hi0-macset__mono">
                    {oauthFlow.userCode}
                  </Badge>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void copyDeviceCode(oauthFlow.userCode!)}
                  >
                    {copiedDeviceCode ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Copy size={12} aria-hidden="true" />
                    )}
                    <span>
                      {copiedDeviceCode ? t('common.copied') : t('settings.agent.oauthCopyCode')}
                    </span>
                  </Button>
                  {oauthTargetUrl ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void openUpdateExternalUrl(oauthTargetUrl)}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      <span>{t('settings.agent.oauthOpenBrowser')}</span>
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="hi0-agset__editor-field">
                  <Input
                    label={t('settings.agent.oauthCallbackLabel')}
                    value={oauthCallbackDraft}
                    placeholder={t('settings.agent.oauthCallbackPlaceholder')}
                    disabled={oauthBusy}
                    onChange={(ev) => setOauthCallbackDraft(ev.currentTarget.value)}
                  />
                  <div className="hi0-agset__editor-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={oauthBusy}
                      disabled={!oauthCallbackDraft.trim()}
                      onClick={() => void handleCompleteOAuth(false)}
                    >
                      <span>{t('settings.agent.oauthCompleteAction')}</span>
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <div className="hi0-agset__editor-field">
            <PasswordField
              ref={apiKeyInputRef}
              label={
                currentPreset.authKind === 'optional_key'
                  ? t('settings.agent.apiKeyOptionalLabel')
                  : t('settings.agent.apiKeyLabel')
              }
              description={
                selectedProviderId === 'gemini' ? t('settings.agent.voiceKeyHint') : undefined
              }
              error={formError ?? undefined}
              required={apiKeyRequired}
              value={apiKeyDraft}
              placeholder={
                savedHasApiKey
                  ? t('settings.agent.apiKeySavedPlaceholder', { masked: savedMaskedKey })
                  : t('settings.agent.apiKeyPlaceholder')
              }
              revealAriaLabel={t('settings.agent.revealKeyAria')}
              concealAriaLabel={t('settings.agent.concealKeyAria')}
              autoComplete="off"
              spellCheck={false}
              disabled={savingForm}
              onChange={(ev) => {
                setApiKeyDraft(ev.currentTarget.value);
                if (formError) {
                  setFormError(null);
                }
              }}
            />
          </div>

          {isRelay || isLocal || currentPreset.editableBaseUrl ? (
            <div className="hi0-agset__editor-field">
              <Input
                label={t('settings.agent.baseUrlLabel')}
                value={baseUrlDraft}
                placeholder={currentPreset.defaultBaseUrl || t('settings.agent.baseUrlPlaceholder')}
                disabled={savingForm}
                onChange={(ev) => setBaseUrlDraft(ev.currentTarget.value)}
              />
            </div>
          ) : null}
        </>
      )}

      {isOAuthEditor && formError ? <Alert tone="danger" title={formError} /> : null}

      <div className="hi0-agset__editor-footer">
        <div>
          {keyPortalUrl ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void openUpdateExternalUrl(keyPortalUrl)}
            >
              <ExternalLink size={12.5} aria-hidden="true" />
              <span>{t('settings.agent.getKeyAction')}</span>
            </Button>
          ) : null}
        </div>
        <div className="hi0-agset__editor-actions">
          {editorTarget !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={savingForm}
              onClick={() => {
                setEditorTarget(null);
                setFormError(null);
              }}
            >
              <span>{t('common.cancel')}</span>
            </Button>
          ) : null}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            data-action="save-provider-inline"
            loading={savingForm}
          >
            <span>{t('settings.agent.saveAndUseAction')}</span>
          </Button>
        </div>
      </div>
    </form>
  );

  return (
    <div className="hi0-agset-compact">
      {isByokConfigured ? (
        <div className="hi0-macset__group">
          {/* Row 0 (Google Gemini): First-class independent Auto Model Routing switch (never disguised as a model option) */}
          {activeProviderId === 'gemini' ? (
            <div className="hi0-macset__row" data-setting-row="auto-model-routing">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Route size={18} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.agent.autoRoutingTitle')}
                  </span>
                  <span className="hi0-macset__row-sub">
                    {t('settings.agent.autoRoutingDesc')}
                  </span>
                </div>
              </div>
              <div className="hi0-macset__row-right">
                <Switch
                  aria-label={t('settings.agent.autoRoutingTitle')}
                  checked={isGoogleAutoRoute}
                  onCheckedChange={(enabled) => {
                    const nextModel = enabled
                      ? 'auto'
                      : concreteFallbackModel &&
                          !['auto', 'hi0-auto', 'hi0-google-auto', 'gemini-auto'].includes(
                            concreteFallbackModel.toLowerCase(),
                          )
                        ? concreteFallbackModel
                        : 'gemini-3.5-flash';
                    void quickSwitchManagedModel({
                      providerId: 'gemini',
                      model: nextModel,
                      baseUrl: activeBrainCard?.baseUrl,
                    }).then((res) => {
                      if (res.ok) onChanged?.();
                    });
                  }}
                />
              </div>
            </div>
          ) : null}

          {/* Row 1: Default Concrete Model (hidden while Gemini Auto Model Routing is enabled) */}
          {!isGoogleAutoRoute ? (
            <div className="hi0-macset__row" data-setting-row="default-model">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Bot size={18} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.agent.defaultModelTitle')}
                  </span>
                  <span className="hi0-macset__row-sub">
                    {activeBrainLabel}
                    {geminiVoiceReady ? ` · ${t('settings.agent.voiceInlineReady')}` : ''}
                  </span>
                </div>
              </div>
              <div className="hi0-macset__row-right">
                <StageModelPopover
                  showEffort={false}
                  placement="bottom"
                  modelLabel={activeBrainModel || undefined}
                  onChanged={onChanged}
                />
              </div>
            </div>
          ) : null}

          {/* Row 2: Reasoning Depth (appears once in Settings; suppressed in StageModelPopover above) */}
          <div className="hi0-macset__row" data-setting-row="effort-mode">
            <div className="hi0-macset__row-left">
              <span className="hi0-macset__row-icon" aria-hidden="true">
                <SlidersHorizontal size={18} />
              </span>
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">{t('settings.agent.effortLabel')}</span>
                <span className="hi0-macset__row-sub">{t('settings.agent.effortDesc')}</span>
              </div>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.agent.effortLabel')}
                options={effortOptions}
                value={effortValue}
                onValueChange={(val) =>
                  void quickSwitchManagedModel({
                    effortMode: val as 'auto_fast' | 'medium' | 'high',
                  }).then((res) => {
                    if (res.ok) onChanged?.();
                  })
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* Unified Provider List + Inline Add/Edit Form (Zero kick-out to Onboarding, Zero duplicate Gemini rows) */}
      <div className="hi0-agset__providers-wrap">
        <div className="hi0-macset__section-head">
          <h3 className="hi0-macset__section-label">
            {t('settings.agent.providersSectionTitle')}
          </h3>
          {isByokConfigured && !connectedById.has('gemini') ? (
            <Button
              size="sm"
              variant="secondary"
              data-action="toggle-add-provider"
              onClick={openAddProviderForm}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{t('settings.agent.addProviderAction')}</span>
            </Button>
          ) : null}
        </div>

        <div className="hi0-macset__group">
          {!isByokConfigured ? (
            <div className="hi0-macset__row-block">
              <div className="hi0-macset__row">
                <div className="hi0-macset__row-left">
                  <span className="hi0-macset__row-icon" aria-hidden="true">
                    <Bot size={18} />
                  </span>
                  <div className="hi0-macset__row-text">
                    <span className="hi0-macset__row-title-line">
                      <span className="hi0-macset__row-title">
                        {t('settings.agent.rowAccountTitle')}
                      </span>
                      <Badge size="sm" tone="neutral">
                        {t('settings.agent.accountModeInactivePill')}
                      </Badge>
                    </span>
                    <span className="hi0-macset__row-sub">
                      {t('settings.agent.rowAccountInactiveSub')}
                    </span>
                  </div>
                </div>
                {editorTarget !== 'add' ? (
                  <div className="hi0-macset__row-right">
                    <Button
                      size="sm"
                      variant="primary"
                      data-action="toggle-add-provider"
                      onClick={openAddProviderForm}
                    >
                      <span>{t('settings.agent.setupAction')}</span>
                    </Button>
                  </div>
                ) : null}
              </div>
              {editorTarget === 'add' ? renderInlineEditor('add') : null}
            </div>
          ) : null}

          {isByokConfigured && editorTarget === 'add' ? (
            <div className="hi0-macset__row-block">{renderInlineEditor('add')}</div>
          ) : null}

          {connectedCards.length > 0 ? (
            <ul className="hi0-macset__group" role="list">
              {connectedCards.map((card) => {
                const cardErr = cardFeedbackById[card.id]?.error;
                const displayName = resolveProviderLabel(card.id, card.label);
                const providerContext = t('settings.actionContextSuffix', { name: displayName });
                const isConfirmingRemove = confirmRemoveId === card.id;
                const isEditingCard = editorTarget === card.id;

                return (
                  <li key={card.id} className="hi0-macset__row-block" data-provider-id={card.id}>
                <div className="hi0-macset__row">
                  <div className="hi0-macset__row-left">
                    <span className="hi0-macset__row-icon" aria-hidden="true">
                      <ProviderBrandIcon
                        providerId={card.id}
                        protocol={card.protocol}
                        size={18}
                      />
                    </span>
                    <div className="hi0-macset__row-text">
                      <span className="hi0-macset__row-title-line">
                        <span className="hi0-macset__row-title">{displayName}</span>
                        {card.isActive ? (
                          <Badge size="sm" tone="info">
                            {t('settings.agent.activeBadge')}
                          </Badge>
                        ) : null}
                        {card.id === 'gemini' && card.hasApiKey ? (
                          <Badge size="sm" tone="success">
                            {t('settings.agent.voiceCapBadge')}
                          </Badge>
                        ) : null}
                        {typeof card.lastLatencyMs === 'number' ? (
                          <Badge
                            size="sm"
                            tone={classifyLatencyTone(card.lastLatencyMs)}
                            className="hi0-agset__tabular"
                          >
                            {t('settings.agent.latencyPill', { ms: card.lastLatencyMs })}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="hi0-macset__row-sub hi0-macset__mono">
                        {card.endpointHost}
                        {card.isCustomRelay ? ` · ${card.protocol}` : ''}
                      </span>
                    </div>
                  </div>

                  <div className="hi0-macset__row-right">
                    {!card.isActive ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        accessibleContext={providerContext}
                        data-action="use-provider"
                        loading={switchingId === card.id}
                        onClick={() => void handleQuickUseCard(card)}
                      >
                        <span>{t('settings.agent.useAction')}</span>
                      </Button>
                    ) : null}

                    <Button
                      size="sm"
                      variant="secondary"
                      accessibleContext={providerContext}
                      data-action="edit-provider"
                      onClick={() => toggleEditCard(card)}
                    >
                      <span>
                        {isEditingCard
                          ? t('common.close')
                          : t('settings.agent.configureAction')}
                      </span>
                    </Button>

                    <Button
                      size="sm"
                      variant="secondary"
                      accessibleContext={providerContext}
                      data-action="test-provider"
                      loading={testingId === card.id}
                      onClick={() => void handleTestCard(card)}
                    >
                      <span>{t('settings.agent.cardTestAction')}</span>
                    </Button>

                    <IconButton
                      size="sm"
                      variant="ghost"
                      data-action="remove-provider"
                      aria-label={t('settings.agent.removeProviderAria', { name: displayName })}
                      disabled={removingId === card.id}
                      onClick={() => handleRequestRemoveCard(card)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>

                {isEditingCard ? renderInlineEditor('edit') : null}

                {isConfirmingRemove ? (
                  <div
                    className="hi0-macset__inline-confirm-wrap"
                    role="alertdialog"
                    aria-label={t('settings.agent.removeLastConfirmTitle', {
                      provider: displayName,
                    })}
                    data-confirm-remove-provider={card.id}
                  >
                    <div className="hi0-macset__inline-confirm">
                      <div className="hi0-macset__inline-confirm-head">
                        <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
                          <AlertTriangle size={15} />
                        </span>
                        <div className="hi0-macset__inline-confirm-copy">
                          <strong className="hi0-macset__inline-confirm-title">
                            {t('settings.agent.removeLastConfirmTitle', {
                              provider: displayName,
                            })}
                          </strong>
                          <p className="hi0-macset__inline-confirm-desc">
                            {card.id === 'gemini' && connectedCards.length > 1
                              ? t('settings.agent.voiceRemoveConfirmDesc')
                              : t('settings.agent.removeLastConfirmDesc')}
                          </p>
                        </div>
                      </div>
                      <div className="hi0-macset__inline-confirm-actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={removingId === card.id}
                          onClick={() => setConfirmRemoveId(null)}
                        >
                          <span>{t('common.cancel')}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          data-action="confirm-remove-provider"
                          loading={removingId === card.id}
                          onClick={() => void handleRemoveCard(card)}
                        >
                          <span>{t('settings.agent.removeLastConfirmAction')}</span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}

                {cardErr ? (
                  <div className="hi0-agset__row-alert">
                    <Alert
                      tone="danger"
                      title={cardErr}
                      onDismiss={() =>
                        setCardFeedbackById((prev) => {
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        })
                      }
                    />
                  </div>
                ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}
