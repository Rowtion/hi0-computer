import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Gauge,
  LogOut,
  PlugZap,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Input,
  PasswordField,
  SegmentedControl,
} from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  classifyLatencyTone,
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  isCustomRelayProviderId,
  mergeProviderModelInfos,
  mergeProviderPresets,
  normalizeRelayProtocol,
  slugifyRelayProfileId,
  type ManagedBuiltinProviderId,
  type ManagedEffortMode,
  type ManagedOAuthCompleteResponse,
  type ManagedOAuthStartResponse,
  type ManagedProviderCategory,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderTestResponse,
  type ManagedRelayProtocol,
} from '../managed-agent/types';
import { ProviderBrandIcon } from '../managed-agent/ProviderBrandIcon';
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
import { ModelPickerCombobox } from './ModelPickerCombobox';
import './agent-models.css';

export interface AgentModelsSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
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

type DrawerTarget =
  | { mode: 'relay-new' }
  | { mode: 'card'; providerId: ManagedProviderId }
  | { mode: 'catalog'; providerId: ManagedProviderId }
  | null;

const CATALOG_GROUPS: ReadonlyArray<{
  category: Exclude<ManagedProviderCategory, 'relay' | 'custom'>;
  titleKey: MessageKey;
}> = [
  { category: 'oauth', titleKey: 'settings.agent.group.oauth' },
  { category: 'cloud', titleKey: 'settings.agent.group.cloud' },
  { category: 'local', titleKey: 'settings.agent.group.local' },
];

export function AgentModelsSettingsSection({
  active,
  onChanged,
}: AgentModelsSettingsSectionProps) {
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
          DEFAULT_MANAGED_PROVIDER_PRESETS[DEFAULT_MANAGED_PROVIDER_PRESETS.length - 1]
        );
      }
      return presets[0] ?? DEFAULT_MANAGED_PROVIDER_PRESETS[0];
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

  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget>(() =>
    connectedCards.length > 0
      ? null
      : {
          mode: 'catalog',
          providerId: isCustomRelayProviderId(managed.config.activeProvider)
            ? 'anthropic'
            : managed.config.activeProvider,
        },
  );

  const [catalogQuery, setCatalogQuery] = useState('');
  const [relayLabelDraft, setRelayLabelDraft] = useState('');
  const [protocolDraft, setProtocolDraft] = useState<ManagedRelayProtocol>('anthropic-messages');
  const [baseUrlDraft, setBaseUrlDraft] = useState<string>(managed.config.baseUrl);
  const [modelDraft, setModelDraft] = useState<string>(managed.config.model);
  const [apiKeyDraft, setApiKeyDraft] = useState<string>('');
  const [effortMode, setEffortMode] = useState<'auto_fast' | 'medium' | 'high'>(() =>
    managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
      ? managed.config.effortMode
      : 'auto_fast',
  );

  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelsError, setFetchModelsError] = useState<string | null>(null);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [drawerTestResult, setDrawerTestResult] = useState<{
    ok: boolean;
    latencyMs?: number;
    verifiedModel?: string;
    modelCount?: number;
    error?: string;
  } | null>(null);
  const [cardFeedbackById, setCardFeedbackById] = useState<
    Record<string, { ok: boolean; error?: string }>
  >({});

  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthFlow, setOauthFlow] = useState<ManagedOAuthStartResponse | null>(null);
  const [oauthCallbackDraft, setOauthCallbackDraft] = useState('');
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [copiedDeviceCode, setCopiedDeviceCode] = useState(false);

  const autoFetchedKeyRef = useRef<string>('');
  const autoFetchedDraftSigRef = useRef<string>('');
  const fetchingModelsRef = useRef(false);
  const didHydrateInitialRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

  useEffect(() => {
    setEffortMode(
      managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
        ? managed.config.effortMode
        : 'auto_fast',
    );
  }, [managed.config.effortMode]);

  const hydrateDraftsForProvider = useCallback(
    (targetId: ManagedProviderId, existingCard?: ConnectedManagedProviderCard) => {
      const preset = resolvePreset(targetId);
      const savedEntry = managed.config.configuredProviders?.[targetId];
      const isActiveSaved = managed.config.activeProvider === targetId;
      const isRelay = isCustomRelayProviderId(targetId);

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
        isRelay
          ? existingCard?.label ||
              savedEntry?.label ||
              (targetId.startsWith('custom:') ? targetId.slice(7) : '')
          : '',
      );
      setProtocolDraft(nextProtocol);
      setBaseUrlDraft(
        existingCard?.baseUrl ||
          (isActiveSaved ? managed.config.baseUrl : savedEntry?.baseUrl) ||
          preset.defaultBaseUrl ||
          '',
      );
      setModelDraft(
        existingCard?.model ||
          (isActiveSaved ? managed.config.model : savedEntry?.model) ||
          preset.defaultModel ||
          (nextProtocol === 'anthropic-messages' ? 'claude-sonnet-5-5' : 'gpt-6.3-astra'),
      );
      setApiKeyDraft('');
      autoFetchedDraftSigRef.current = '';
      setFetchModelsError(null);
      setDrawerTestResult(null);
      setSaveFeedback('idle');
      setSaveError(null);
      setOauthFlow(null);
      setOauthCallbackDraft('');
      setOauthError(null);
    },
    [managed.config, resolvePreset],
  );

  // Sync initial default drawer once server status loads
  useEffect(() => {
    if (!managed.loaded || didHydrateInitialRef.current) return;
    didHydrateInitialRef.current = true;
    if (connectedCards.length > 0) {
      setDrawerTarget(null);
    } else {
      const initialId = isCustomRelayProviderId(managed.config.activeProvider)
        ? 'anthropic'
        : managed.config.activeProvider;
      setDrawerTarget({ mode: 'catalog', providerId: initialId });
      hydrateDraftsForProvider(initialId);
    }
  }, [managed.loaded, connectedCards.length, managed.config.activeProvider, hydrateDraftsForProvider]);

  const activeDrawerProviderId: ManagedProviderId | null =
    drawerTarget?.mode === 'relay-new'
      ? 'custom'
      : drawerTarget?.providerId ?? null;

  const currentPreset = useMemo(
    () => resolvePreset(activeDrawerProviderId ?? 'anthropic'),
    [activeDrawerProviderId, resolvePreset],
  );

  const currentSavedCard = activeDrawerProviderId
    ? connectedById.get(activeDrawerProviderId)
    : undefined;
  const currentSavedEntry = activeDrawerProviderId
    ? managed.config.configuredProviders?.[activeDrawerProviderId]
    : undefined;
  const isCurrentActiveSaved =
    Boolean(activeDrawerProviderId) && managed.config.activeProvider === activeDrawerProviderId;

  const savedHasApiKey = Boolean(
    drawerTarget?.mode !== 'relay-new' &&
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

  const openAddRelayDrawer = () => {
    if (drawerTarget?.mode === 'relay-new') {
      setDrawerTarget(null);
      return;
    }
    setDrawerTarget({ mode: 'relay-new' });
    setRelayLabelDraft('');
    setProtocolDraft('anthropic-messages');
    setBaseUrlDraft('');
    setModelDraft('claude-sonnet-5-5');
    setApiKeyDraft('');
    autoFetchedDraftSigRef.current = '';
    setFetchModelsError(null);
    setDrawerTestResult(null);
    setSaveFeedback('idle');
    setSaveError(null);
  };

  const toggleCardDrawer = (card: ConnectedManagedProviderCard) => {
    if (drawerTarget?.mode === 'card' && drawerTarget.providerId === card.id) {
      setDrawerTarget(null);
      return;
    }
    setDrawerTarget({ mode: 'card', providerId: card.id });
    hydrateDraftsForProvider(card.id, card);
  };

  const toggleCatalogDrawer = (providerId: ManagedProviderId) => {
    if (drawerTarget?.mode === 'catalog' && drawerTarget.providerId === providerId) {
      setDrawerTarget(null);
      return;
    }
    setDrawerTarget({ mode: 'catalog', providerId });
    hydrateDraftsForProvider(providerId, connectedById.get(providerId));
  };

  const drawerModels = useMemo(() => {
    if (!activeDrawerProviderId) return [];
    const relayFallbackPresets =
      isCustomRelayProviderId(activeDrawerProviderId) || drawerTarget?.mode === 'relay-new'
        ? protocolDraft === 'anthropic-messages'
          ? [
              'claude-sonnet-5-5',
              'claude-opus-5-5',
              'claude-haiku-5-5',
              'claude-fable-5-2',
            ]
          : ['gpt-6.3-astra', 'gpt-6.2-sol', 'deepseek-v4-pro', 'glm-5.4', 'qwen4-max']
        : currentPreset.suggestedModels;

    return mergeProviderModelInfos({
      currentModel: modelDraft,
      liveInfos: managed.discoveredModelsByProvider[activeDrawerProviderId],
      entryInfos: currentSavedCard?.models ?? currentSavedEntry?.modelInfos,
      entryIds: currentSavedEntry?.models,
      presetInfos: currentPreset.modelInfos,
      presetIds: relayFallbackPresets,
    });
  }, [
    activeDrawerProviderId,
    drawerTarget?.mode,
    protocolDraft,
    currentPreset,
    modelDraft,
    managed.discoveredModelsByProvider,
    currentSavedCard,
    currentSavedEntry,
  ]);

  const handleFetchModels = useCallback(
    async (overrideKey?: string) => {
      if (!activeDrawerProviderId || fetchingModelsRef.current) return;
      if (currentPreset.authKind === 'oauth') return;
      fetchingModelsRef.current = true;
      setFetchingModels(true);
      setFetchModelsError(null);
      try {
        const keyToUse = (overrideKey ?? apiKeyDraft).trim();
        const isRelay =
          drawerTarget?.mode === 'relay-new' || isCustomRelayProviderId(activeDrawerProviderId);
        const result = await fetchManagedProviderModels({
          providerId: activeDrawerProviderId,
          baseUrl: baseUrlDraft.trim() || currentPreset.defaultBaseUrl,
          ...(keyToUse ? { apiKey: keyToUse } : {}),
          ...(isRelay ? { protocol: protocolDraft } : {}),
        });
        if (!result.ok && result.error) {
          setFetchModelsError(result.error);
        } else if (result.ok && result.models.length > 0 && !modelDraft.trim()) {
          setModelDraft(result.models[0].id);
        }
      } finally {
        fetchingModelsRef.current = false;
        setFetchingModels(false);
      }
    },
    [
      activeDrawerProviderId,
      currentPreset,
      apiKeyDraft,
      drawerTarget?.mode,
      baseUrlDraft,
      protocolDraft,
      modelDraft,
    ],
  );

  const handleFetchModelsRef = useRef(handleFetchModels);
  handleFetchModelsRef.current = handleFetchModels;

  // Auto-fetch live models once per unique drawer open for OpenRouter / AI Gateway / Ollama / LM Studio or saved keys
  useEffect(() => {
    if (!active || !activeDrawerProviderId || currentPreset.authKind === 'oauth') return;
    if (apiKeyDraft.trim().length > 0) return;
    const isRelayNew = drawerTarget?.mode === 'relay-new';
    const shouldAutoFetch =
      !isRelayNew && (Boolean(currentPreset.autoFetchModels) || savedHasApiKey);
    if (!shouldAutoFetch) return;
    const sig = `${drawerTarget?.mode}:${activeDrawerProviderId}:${baseUrlDraft.trim()}:${protocolDraft}`;
    if (autoFetchedKeyRef.current === sig) return;
    autoFetchedKeyRef.current = sig;
    void handleFetchModelsRef.current();
  }, [
    active,
    activeDrawerProviderId,
    apiKeyDraft,
    currentPreset.authKind,
    currentPreset.autoFetchModels,
    savedHasApiKey,
    drawerTarget?.mode,
    baseUrlDraft,
    protocolDraft,
  ]);

  // Auto-fetch live models once per unique pasted/typed API key (never re-triggering on fetchingModels state flip)
  useEffect(() => {
    const cleanKey = apiKeyDraft.trim();
    if (!active || !activeDrawerProviderId || cleanKey.length < 10) return;
    if (
      (drawerTarget?.mode === 'relay-new' || isCustomRelayProviderId(activeDrawerProviderId)) &&
      !baseUrlDraft.trim()
    ) {
      return;
    }
    const draftSig = `${drawerTarget?.mode}:${activeDrawerProviderId}:${baseUrlDraft.trim()}:${protocolDraft}:${cleanKey}`;
    if (autoFetchedDraftSigRef.current === draftSig) return;
    const timer = window.setTimeout(() => {
      autoFetchedDraftSigRef.current = draftSig;
      void handleFetchModelsRef.current(cleanKey);
    }, 650);
    return () => window.clearTimeout(timer);
  }, [active, activeDrawerProviderId, apiKeyDraft, baseUrlDraft, protocolDraft, drawerTarget?.mode]);

  const handleTestDrawerConnection = async () => {
    if (!activeDrawerProviderId || testingId) return;
    const targetKey = `drawer:${activeDrawerProviderId}`;
    setTestingId(targetKey);
    setDrawerTestResult(null);
    try {
      const isRelay =
        drawerTarget?.mode === 'relay-new' || isCustomRelayProviderId(activeDrawerProviderId);
      const targetModel =
        modelDraft.trim() ||
        currentPreset.defaultModel ||
        (protocolDraft === 'anthropic-messages' ? 'claude-sonnet-5-5' : 'gpt-6.3-astra');
      const res = await hubFetch('/api/managed/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: activeDrawerProviderId,
          providerId: activeDrawerProviderId,
          activeProvider: activeDrawerProviderId,
          ...(isRelay
            ? {
                profileId: activeDrawerProviderId,
                protocol: protocolDraft,
              }
            : {}),
          model: targetModel,
          baseUrl: baseUrlDraft.trim() || currentPreset.defaultBaseUrl,
          verifyInference: true,
          ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as ManagedProviderTestResponse;
      const recorded = recordDiscoveredManagedModels(
        activeDrawerProviderId,
        data.models,
        data.modelInfos,
      );
      if (res.ok && data.ok) {
        const ms =
          typeof data.latencyMs === 'number' ? Math.max(1, Math.round(data.latencyMs)) : 1;
        if (drawerTarget?.mode !== 'relay-new') {
          recordManagedProviderLatency(activeDrawerProviderId, ms);
        }
        setDrawerTestResult({
          ok: true,
          latencyMs: ms,
          verifiedModel: data.verifiedModel || targetModel,
          modelCount: data.models?.length ?? recorded.length,
        });
      } else {
        setDrawerTestResult({
          ok: false,
          error: data.error || t('settings.agent.testFailed'),
        });
      }
    } catch (err) {
      setDrawerTestResult({
        ok: false,
        error: err instanceof Error ? err.message : t('settings.agent.testFailed'),
      });
    } finally {
      setTestingId(null);
    }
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
          [card.id]: { ok: false, error: data.error || t('settings.agent.testFailed') },
        }));
      }
    } catch (err) {
      setCardFeedbackById((prev) => ({
        ...prev,
        [card.id]: {
          ok: false,
          error: err instanceof Error ? err.message : t('settings.agent.testFailed'),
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
          [card.id]: { ok: false, error: res.error },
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
      const res = await removeManagedProvider(card.id, { authKind: card.authKind });
      if (res.ok) {
        if (
          (drawerTarget?.mode === 'card' || drawerTarget?.mode === 'catalog') &&
          drawerTarget.providerId === card.id
        ) {
          setDrawerTarget(null);
        }
        onChanged?.();
      } else if (res.error) {
        setCardFeedbackById((prev) => ({
          ...prev,
          [card.id]: { ok: false, error: res.error },
        }));
      }
    } finally {
      setRemovingId(null);
    }
  };

  const handleSaveDrawer = async () => {
    if (!activeDrawerProviderId || saving) return;
    setSaving(true);
    setSaveFeedback('idle');
    setSaveError(null);

    try {
      const isNewRelay = drawerTarget?.mode === 'relay-new';
      const isRelay = isNewRelay || isCustomRelayProviderId(activeDrawerProviderId);
      const existingIds = connectedCards.map((c) => c.id);
      const targetId: ManagedProviderId = isNewRelay
        ? slugifyRelayProfileId(relayLabelDraft || 'Custom Relay', existingIds)
        : activeDrawerProviderId;
      const targetLabel = isRelay
        ? relayLabelDraft.trim() || t('settings.agent.relayDefaultName')
        : undefined;
      const targetModel =
        modelDraft.trim() ||
        currentPreset.defaultModel ||
        (protocolDraft === 'anthropic-messages' ? 'claude-sonnet-5-5' : 'gpt-6.3-astra');
      const targetBaseUrl = baseUrlDraft.trim() || currentPreset.defaultBaseUrl;

      if (isRelay) {
        // Try dedicated CC Switch profile endpoint first; gracefully fall back to unified /config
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
            effortMode,
            setActive: true,
            ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
          }),
        });

        if (profileRes.ok) {
          const profileData = (await profileRes.json().catch(() => ({ ok: true }))) as {
            ok?: boolean;
            error?: string;
            config?: { activeProvider?: string; effortMode?: string };
          };
          if (profileData.ok === false) {
            setSaveFeedback('error');
            setSaveError(profileData.error || t('settings.agent.saveFailed'));
            return;
          }
          // Ensure activeProvider and effortMode are synced if profile route only saved the profile record
          if (
            profileData.config?.activeProvider !== targetId ||
            profileData.config?.effortMode !== effortMode
          ) {
            await hubFetch('/api/managed/providers/config', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                activeProvider: targetId,
                provider: targetId,
                providerId: targetId,
                profileId: targetId,
                label: targetLabel,
                protocol: protocolDraft,
                model: targetModel,
                baseUrl: targetBaseUrl,
                effortMode,
                setActive: true,
              }),
            }).catch(() => undefined);
          }

          const preFetchedCustomModels = isNewRelay
            ? managed.discoveredModelsByProvider.custom
            : undefined;
          if (isNewRelay && preFetchedCustomModels && preFetchedCustomModels.length > 0) {
            recordDiscoveredManagedModels(targetId, undefined, preFetchedCustomModels);
          }
          if (isNewRelay && drawerTestResult?.ok && drawerTestResult.latencyMs) {
            recordManagedProviderLatency(targetId, drawerTestResult.latencyMs);
          }
          setApiKeyDraft('');
          setSaveFeedback('saved');
          await refreshManagedProviders();
          await refreshManagedStatus();
          setDrawerTarget(null);
          onChanged?.();
          return;
        }
      }

      const payload: Record<string, unknown> = {
        activeProvider: targetId,
        provider: targetId,
        providerId: targetId,
        ...(isRelay
          ? {
              profileId: targetId,
              label: targetLabel,
              protocol: protocolDraft,
            }
          : {}),
        model: targetModel,
        baseUrl: targetBaseUrl,
        effortMode,
        setActive: true,
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      };

      const res = await hubFetch('/api/managed/providers/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        setSaveFeedback('error');
        setSaveError(data.error || t('settings.agent.saveFailed'));
        return;
      }

      setApiKeyDraft('');
      setSaveFeedback('saved');
      await refreshManagedProviders();
      await refreshManagedStatus();
      if (isNewRelay) {
        setDrawerTarget(null);
      }
      onChanged?.();
      window.setTimeout(() => {
        setSaveFeedback((cur) => (cur === 'saved' ? 'idle' : cur));
      }, 2000);
    } catch (err) {
      setSaveFeedback('error');
      setSaveError(err instanceof Error ? err.message : t('settings.agent.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleStartOAuth = async () => {
    if (
      oauthBusy ||
      (activeDrawerProviderId !== 'codex' && activeDrawerProviderId !== 'grok')
    ) {
      return;
    }
    setOauthBusy(true);
    setOauthError(null);
    setOauthCallbackDraft('');
    try {
      const res = await hubFetch('/api/managed/oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: activeDrawerProviderId,
          provider: activeDrawerProviderId,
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
        (activeDrawerProviderId !== 'codex' && activeDrawerProviderId !== 'grok')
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
            providerId: activeDrawerProviderId,
            provider: activeDrawerProviderId,
            ...(cb ? { callbackUrl: cb, callbackAddress: cb } : {}),
          }),
        });
        const data = (await res
          .json()
          .catch(() => ({ ok: false }))) as ManagedOAuthCompleteResponse;
        if (!res.ok || !data.ok) {
          if (!silentPoll) {
            setOauthError(data.error || t('settings.agent.oauthFailed'));
          }
          return;
        }
        if (data.status === 'pending') {
          return;
        }
        setOauthFlow(null);
        setOauthCallbackDraft('');
        setOauthError(null);
        await refreshManagedStatus();
        onChanged?.();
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
    [oauthFlow, oauthCallbackDraft, activeDrawerProviderId, onChanged, t],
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
  }, [active, oauthFlow, handleCompleteOAuth]);

  const handleDisconnectOAuth = async () => {
    if (
      oauthBusy ||
      (activeDrawerProviderId !== 'codex' && activeDrawerProviderId !== 'grok')
    ) {
      return;
    }
    setOauthBusy(true);
    setOauthError(null);
    try {
      const res = await removeManagedProvider(activeDrawerProviderId, { authKind: 'oauth' });
      if (res.ok) {
        setOauthFlow(null);
        onChanged?.();
      } else {
        setOauthError(res.error || t('settings.agent.oauthFailed'));
      }
    } finally {
      setOauthBusy(false);
    }
  };

  const handleCopyDeviceCode = (code: string) => {
    void navigator.clipboard?.writeText(code).catch(() => null);
    setCopiedDeviceCode(true);
    window.setTimeout(() => setCopiedDeviceCode(false), 1600);
  };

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
      { value: 'anthropic-messages', label: t('settings.agent.protocol.anthropic') },
      { value: 'openai-chat-completions', label: t('settings.agent.protocol.openai') },
    ],
    [t],
  );

  const catalogGroups = useMemo(() => {
    const needle = catalogQuery.trim().toLowerCase();
    return CATALOG_GROUPS.map((grp) => {
      const items = presets.filter((p) => {
        const cat =
          p.category ??
          (isCustomRelayProviderId(p.id)
            ? 'relay'
            : p.isLocal
              ? 'local'
              : p.authKind === 'oauth'
                ? 'oauth'
                : 'cloud');
        if (cat !== grp.category) return false;
        if (!needle) return true;
        const localized = resolveProviderLabel(p.id).toLowerCase();
        return (
          localized.includes(needle) ||
          p.label.toLowerCase().includes(needle) ||
          p.id.toLowerCase().includes(needle) ||
          p.defaultModel.toLowerCase().includes(needle) ||
          p.suggestedModels.some((m) => m.toLowerCase().includes(needle))
        );
      });
      return { ...grp, items };
    }).filter((grp) => grp.items.length > 0);
  }, [catalogQuery, presets, resolveProviderLabel]);

  const oauthTargetUrl =
    oauthFlow?.verificationUrl || oauthFlow?.url || oauthFlow?.authUrl || '';
  const isDeviceOAuthFlow = oauthFlow?.mode === 'device' || Boolean(oauthFlow?.userCode);

  const renderInlineDrawer = () => {
    if (!activeDrawerProviderId) return null;
    const isNewRelay = drawerTarget?.mode === 'relay-new';
    const isRelay = isNewRelay || isCustomRelayProviderId(activeDrawerProviderId);
    const isTestingDrawer = testingId === `drawer:${activeDrawerProviderId}`;

    return (
      <div className="hi0-agdrawer" data-drawer-provider={activeDrawerProviderId}>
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
              <span className="hi0-agset__field-label">
                {t('settings.agent.protocolLabel')}
              </span>
              <SegmentedControl
                label={t('settings.agent.protocolLabel')}
                options={protocolOptions}
                value={protocolDraft}
                onValueChange={(val) => {
                  const nextProto = val as ManagedRelayProtocol;
                  setProtocolDraft(nextProto);
                  if (
                    isNewRelay &&
                    (modelDraft === 'claude-sonnet-5-5' || modelDraft === 'gpt-6.3-astra')
                  ) {
                    setModelDraft(
                      nextProto === 'anthropic-messages'
                        ? 'claude-sonnet-5-5'
                        : 'gpt-6.3-astra',
                    );
                  }
                }}
              />
            </div>
          </div>
        ) : null}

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
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={oauthBusy}
                    onClick={() => void handleDisconnectOAuth()}
                  >
                    <LogOut size={13} aria-hidden="true" />
                    <span>{t('settings.agent.oauthDisconnect')}</span>
                  </Button>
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
                  <>
                    <div className="hi0-agset__device-row">
                      <span className="hi0-agset__field-label">
                        {t('settings.agent.oauthDeviceCodeLabel')}
                      </span>
                      <div className="hi0-agset__oauth-actions">
                        <code className="hi0-agset__device-code">{oauthFlow.userCode}</code>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => handleCopyDeviceCode(oauthFlow.userCode!)}
                        >
                          {copiedDeviceCode ? (
                            <Check size={13} aria-hidden="true" />
                          ) : (
                            <Copy size={13} aria-hidden="true" />
                          )}
                          <span>
                            {copiedDeviceCode
                              ? t('common.copied')
                              : t('settings.agent.oauthCopyCode')}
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
                    <span className="hi0-agset__device-hint">
                      {t('settings.agent.oauthWaitingDevice')}
                    </span>
                  </>
                ) : (
                  <>
                    <Input
                      label={t('settings.agent.oauthCallbackLabel')}
                      placeholder={t('settings.agent.oauthCallbackPlaceholder')}
                      value={oauthCallbackDraft}
                      onChange={(ev) => setOauthCallbackDraft(ev.target.value)}
                    />
                    <div className="hi0-agset__footer">
                      <Button
                        size="sm"
                        variant="primary"
                        loading={oauthBusy}
                        disabled={!oauthCallbackDraft.trim()}
                        onClick={() => void handleCompleteOAuth(false)}
                      >
                        <Check size={13} aria-hidden="true" />
                        <span>{t('settings.agent.oauthCompleteAction')}</span>
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {oauthError ? <Alert tone="danger" title={oauthError} /> : null}
          </div>
        ) : (
          <div className="hi0-agset__grid-two">
            <PasswordField
              label={
                currentPreset.authKind === 'optional_key'
                  ? t('settings.agent.apiKeyOptionalLabel')
                  : t('settings.agent.apiKeyLabel')
              }
              placeholder={
                savedHasApiKey
                  ? t('settings.agent.apiKeySavedPlaceholder', { masked: savedMaskedKey })
                  : t('settings.agent.apiKeyPlaceholder')
              }
              revealAriaLabel={t('settings.agent.revealKeyAria')}
              concealAriaLabel={t('settings.agent.concealKeyAria')}
              value={apiKeyDraft}
              onChange={(ev) => setApiKeyDraft(ev.target.value)}
            />

            <Input
              label={t('settings.agent.baseUrlLabel')}
              placeholder={currentPreset.defaultBaseUrl || t('settings.agent.baseUrlPlaceholder')}
              value={baseUrlDraft}
              onChange={(ev) => setBaseUrlDraft(ev.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        )}

        <ModelPickerCombobox
          label={t('settings.agent.modelLabel')}
          value={modelDraft}
          onChange={setModelDraft}
          models={drawerModels}
          placeholder={
            currentPreset.defaultModel ||
            (protocolDraft === 'anthropic-messages' ? 'claude-sonnet-5-5' : 'gpt-6.3-astra')
          }
          fetching={fetchingModels}
          fetchError={fetchModelsError}
          onFetchModels={
            currentPreset.authKind === 'oauth' ? undefined : () => handleFetchModels()
          }
        />

        {drawerTestResult ? (
          <Alert
            tone={drawerTestResult.ok ? 'success' : 'danger'}
            title={
              drawerTestResult.ok
                ? drawerTestResult.modelCount && drawerTestResult.modelCount > 0
                  ? t('settings.agent.testSuccessWithModels', {
                      model: drawerTestResult.verifiedModel || modelDraft,
                      ms: drawerTestResult.latencyMs ?? 1,
                      count: drawerTestResult.modelCount,
                    })
                  : t('settings.agent.testSuccess', { ms: drawerTestResult.latencyMs ?? 1 })
                : drawerTestResult.error || t('settings.agent.testFailed')
            }
            className="hi0-agset__tabular"
          />
        ) : null}

        {saveFeedback === 'error' && saveError ? (
          <Alert tone="danger" title={saveError} />
        ) : null}

        <div className="hi0-agdrawer__footer">
          <div className="hi0-agdrawer__effort">
            <span className="hi0-agset__field-label">{t('settings.agent.effortLabel')}</span>
            <SegmentedControl
              label={t('settings.agent.effortLabel')}
              options={effortOptions}
              value={effortMode}
              onValueChange={(val) => setEffortMode(val as 'auto_fast' | 'medium' | 'high')}
            />
          </div>

          <div className="hi0-agdrawer__actions">
            {isNewRelay ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => setDrawerTarget(null)}
              >
                <span>{t('common.cancel')}</span>
              </Button>
            ) : null}

            <Button
              size="sm"
              variant="secondary"
              loading={isTestingDrawer}
              disabled={saving}
              data-action="test-drawer"
              onClick={() => void handleTestDrawerConnection()}
            >
              <Gauge size={13} aria-hidden="true" />
              <span>
                {isTestingDrawer ? t('settings.agent.testing') : t('settings.agent.testAction')}
              </span>
            </Button>

            <Button
              size="sm"
              variant="primary"
              loading={saving}
              disabled={isTestingDrawer}
              data-action="save-provider"
              onClick={() => void handleSaveDrawer()}
            >
              {saveFeedback === 'saved' ? <Check size={13} aria-hidden="true" /> : null}
              <span>
                {saving
                  ? t('settings.agent.saving')
                  : saveFeedback === 'saved'
                    ? t('settings.agent.saved')
                    : t('settings.agent.saveAndUseAction')}
              </span>
            </Button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="hi0-agset">
      {/* 1. Top Zone — Connected Providers & Custom Relays (CC Switch Architecture) */}
      <section className="hi0-agset__zone" aria-label={t('settings.agent.connectedZoneTitle')}>
        <div className="hi0-agset__zone-head">
          <div className="hi0-agset__zone-title-wrap">
            <h3 className="hi0-agset__zone-title">{t('settings.agent.connectedZoneTitle')}</h3>
            {connectedCards.length > 0 ? (
              <Badge size="sm" tone="neutral" className="hi0-agset__tabular">
                {connectedCards.length}
              </Badge>
            ) : null}
          </div>

          <Button
            size="sm"
            variant="secondary"
            data-action="add-relay"
            onClick={openAddRelayDrawer}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('settings.agent.addRelayAction')}</span>
          </Button>
        </div>

        {drawerTarget?.mode === 'relay-new' ? (
          <div className="hi0-agcard hi0-agcard--editing">{renderInlineDrawer()}</div>
        ) : null}

        {connectedCards.length > 0 ? (
          <div className="hi0-agset__cards">
            {connectedCards.map((card) => {
              const isCardEditing =
                drawerTarget?.mode === 'card' && drawerTarget.providerId === card.id;
              const cardErr = cardFeedbackById[card.id]?.error;
              const displayName = resolveProviderLabel(card.id, card.label);

              return (
                <div
                  key={card.id}
                  className="hi0-agcard"
                  data-provider-id={card.id}
                  data-active={card.isActive ? 'true' : 'false'}
                  data-editing={isCardEditing ? 'true' : 'false'}
                >
                  <div className="hi0-agcard__bar">
                    <div className="hi0-agcard__top">
                      <div className="hi0-agcard__info">
                        <span
                          className="hi0-agcard__mono"
                          data-active={card.isActive ? 'true' : 'false'}
                          aria-hidden="true"
                        >
                          <ProviderBrandIcon
                            providerId={card.id}
                            protocol={card.protocol}
                            size={17}
                          />
                        </span>

                        <div className="hi0-agcard__meta">
                          <div className="hi0-agcard__title-row">
                            <span className="hi0-agcard__name">{displayName}</span>
                            {card.model ? (
                              <Badge size="sm" tone="neutral" className="hi0-agcard__model-pill">
                                {card.model}
                              </Badge>
                            ) : null}
                            {card.isCustomRelay ? (
                              <Badge size="sm" tone="info">
                                {card.protocol === 'anthropic-messages'
                                  ? 'anthropic-messages'
                                  : 'openai'}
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
                          </div>
                        </div>
                      </div>

                      <div className="hi0-agcard__status">
                        {card.isActive ? (
                          <Badge
                            size="sm"
                            tone="success"
                            icon={<Check size={11.5} strokeWidth={2.4} />}
                          >
                            {t('settings.agent.activeBadge')}
                          </Badge>
                        ) : (
                          <Button
                            size="sm"
                            variant="primary"
                            data-action="use-provider"
                            loading={switchingId === card.id}
                            onClick={() => void handleQuickUseCard(card)}
                          >
                            <span>{t('settings.agent.useAction')}</span>
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="hi0-agcard__bottom">
                      <span
                        className="hi0-agcard__host"
                        title={
                          card.authKind === 'oauth'
                            ? card.oauthAccountLabel || t('settings.agent.oauthConnected')
                            : card.endpointHost
                        }
                      >
                        {card.authKind === 'oauth'
                          ? card.oauthAccountLabel || t('settings.agent.oauthConnected')
                          : card.endpointHost}
                      </span>

                      <div className="hi0-agcard__actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          data-action="test-provider"
                          loading={testingId === card.id}
                          onClick={() => void handleTestCard(card)}
                        >
                          <span>{t('settings.agent.cardTestAction')}</span>
                        </Button>

                        <Button
                          size="sm"
                          variant="ghost"
                          data-action="configure-provider"
                          aria-expanded={isCardEditing}
                          onClick={() => toggleCardDrawer(card)}
                        >
                          <SlidersHorizontal size={12.5} aria-hidden="true" />
                          <span>{t('settings.agent.configureAction')}</span>
                        </Button>

                        <Button
                          size="sm"
                          variant="ghost"
                          data-action="remove-provider"
                          loading={removingId === card.id}
                          onClick={() => void handleRemoveCard(card)}
                        >
                          <Trash2 size={12.5} aria-hidden="true" />
                          <span>{t('settings.agent.removeAction')}</span>
                        </Button>
                      </div>
                    </div>
                  </div>

                  {cardErr ? (
                    <div className="hi0-agcard__alert">
                      <Alert tone="danger" title={cardErr} />
                    </div>
                  ) : null}

                  {isCardEditing ? renderInlineDrawer() : null}
                </div>
              );
            })}
          </div>
        ) : drawerTarget?.mode !== 'relay-new' ? (
          <div className="hi0-agset__empty-bar">
            <span>{t('settings.agent.noConnectedHint')}</span>
          </div>
        ) : null}
      </section>

      {/* 2. Directory Zone — Connect Provider Catalog (OpenCode /connect Architecture) */}
      <section className="hi0-agset__zone" aria-label={t('settings.agent.catalogZoneTitle')}>
        <div className="hi0-agset__zone-head">
          <h3 className="hi0-agset__zone-title">{t('settings.agent.catalogZoneTitle')}</h3>

          <div className="hi0-agcat__search">
            <Search size={13.5} className="hi0-agcat__search-ico" aria-hidden="true" />
            <input
              type="text"
              className="hi0-agcat__search-input"
              value={catalogQuery}
              placeholder={t('settings.agent.catalogSearchPlaceholder')}
              aria-label={t('settings.agent.catalogSearchPlaceholder')}
              spellCheck={false}
              onChange={(ev) => setCatalogQuery(ev.target.value)}
            />
            {catalogQuery ? (
              <button
                type="button"
                className="hi0-mpick__clear"
                aria-label={t('desktop.launcher.clearSearchAria')}
                onClick={() => setCatalogQuery('')}
              >
                <X size={12.5} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="hi0-agcat__groups">
          {catalogGroups.map((group) => (
            <div key={group.category} className="hi0-agcat__group">
              <div className="hi0-agcat__group-label">{t(group.titleKey)}</div>
              <div className="hi0-agcat__list">
                {group.items.map((preset) => {
                  const isExpanded =
                    drawerTarget?.mode === 'catalog' && drawerTarget.providerId === preset.id;
                  const savedCard = connectedById.get(preset.id);
                  const displayName = resolveProviderLabel(preset.id);
                  const previewModel = savedCard?.model || preset.defaultModel;

                  return (
                    <div
                      key={preset.id}
                      className="hi0-agcat__item"
                      data-provider-id={preset.id}
                      data-expanded={isExpanded ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        className="hi0-agcat__row"
                        aria-expanded={isExpanded}
                        onClick={() => toggleCatalogDrawer(preset.id)}
                      >
                        <span className="hi0-agcat__row-left">
                          <span className="hi0-agcat__mono" aria-hidden="true">
                            <ProviderBrandIcon providerId={preset.id} size={15.5} />
                          </span>
                          <span className="hi0-agcat__name">{displayName}</span>
                          {previewModel ? (
                            <span className="hi0-agcat__model-hint">{previewModel}</span>
                          ) : null}
                        </span>

                        <span className="hi0-agcat__row-right">
                          {savedCard ? (
                            <Badge size="sm" tone="success">
                              {t('settings.agent.statusConfigured')}
                            </Badge>
                          ) : (
                            <span className="hi0-agcat__connect-label">
                              {t('settings.agent.connectAction')}
                            </span>
                          )}
                          {isExpanded ? (
                            <ChevronDown size={14} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={14} aria-hidden="true" />
                          )}
                        </span>
                      </button>

                      {isExpanded ? renderInlineDrawer() : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
