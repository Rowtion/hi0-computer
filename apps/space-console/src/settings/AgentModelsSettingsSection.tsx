import { useCallback, useEffect, useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Alert, Badge, Button, IconButton } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import type { OnboardingSetupStep } from '../onboarding/Hi0Onboarding';
import {
  classifyLatencyTone,
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  isCustomRelayProviderId,
  mergeProviderPresets,
  type ManagedBuiltinProviderId,
  type ManagedProviderId,
  type ManagedProviderTestResponse,
} from '../managed-agent/types';
import {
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

export function AgentModelsSettingsSection({
  active,
  onChanged,
  onOpenOnboarding,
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

  const [testingId, setTestingId] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [cardFeedbackById, setCardFeedbackById] = useState<
    Record<string, { ok: boolean; error?: string }>
  >({});

  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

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

  const isByokConfigured = managed.configured || connectedCards.length > 0;
  const activeBrainCard =
    connectedCards.find((c) => c.isActive) ?? connectedCards[0] ?? null;
  const geminiVoiceReady = Boolean(
    connectedById.get('gemini')?.hasApiKey ||
      managed.config.configuredProviders?.gemini?.hasApiKey ||
      (managed.config.activeProvider === 'gemini' && managed.config.hasApiKey),
  );

  if (!isByokConfigured) {
    return (
      <div className="hi0-macset__group">
        <div className="hi0-macset__row">
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title-line">
              <span className="hi0-macset__row-title">
                {t('settings.agent.rowAccountTitle')}
              </span>
              <span className="hi0-macset__inline-pill">
                {t('settings.agent.accountModeInactivePill')}
              </span>
            </span>
            <span className="hi0-macset__row-sub">
              {t('settings.agent.rowAccountInactiveSub')}
            </span>
          </div>
          <div className="hi0-macset__row-right">
            <Button
              size="sm"
              variant="primary"
              data-action="open-onboarding-login"
              onClick={() => onOpenOnboarding?.('login')}
            >
              <span>{t('settings.agent.setupAction')}</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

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
  const activeBrainModel = isGoogleAutoRoute
    ? t('settings.agent.googleAutoRouteSummary')
    : rawBrainModel;

  return (
    <div className="hi0-agset-compact">
      <div className="hi0-macset__group">
        {/* Row 1: Primary Brain Model */}
        <div className="hi0-macset__row">
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title-line">
              <span className="hi0-macset__row-title">{activeBrainLabel}</span>
              <span className="hi0-macset__inline-pill hi0-macset__inline-pill--live">
                <span className="hi0-macset__status-dot" aria-hidden="true" />
                <span>{t('settings.agent.activeBadge')}</span>
              </span>
            </span>
            {activeBrainModel ? (
              <span
                className={
                  isGoogleAutoRoute
                    ? 'hi0-macset__row-sub'
                    : 'hi0-macset__row-sub hi0-macset__mono'
                }
              >
                {activeBrainModel}
              </span>
            ) : null}
          </div>
          <div className="hi0-macset__row-right">
            <Button
              size="sm"
              variant="secondary"
              data-action="open-onboarding-models"
              onClick={() => onOpenOnboarding?.('byok-models')}
            >
              <span>{t('settings.agent.modelSystemAction')}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-action="open-onboarding-byok"
              onClick={() => onOpenOnboarding?.('byok-brain')}
            >
              <span>{t('settings.agent.changeAction')}</span>
            </Button>
          </div>
        </div>

        {/* Row 2: Live Duplex Voice */}
        <div className="hi0-macset__row">
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title">{t('settings.agent.roleVoiceLabel')}</span>
            <span className="hi0-macset__row-sub">
              {geminiVoiceReady
                ? t('settings.agent.voiceReadySub')
                : t('settings.agent.voiceMissingMeta')}
            </span>
          </div>
          <div className="hi0-macset__row-right">
            {geminiVoiceReady ? (
              <span className="hi0-macset__status-text">
                <span className="hi0-macset__status-dot" aria-hidden="true" />
                <span>{t('settings.agent.voiceReadyBadge')}</span>
              </span>
            ) : (
              <>
                <span className="hi0-macset__inline-pill">
                  {t('settings.agent.accountModeInactivePill')}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  data-action="open-onboarding-voice"
                  onClick={() => onOpenOnboarding?.('byok-voice')}
                >
                  <span>{t('settings.agent.enableVoiceAction')}</span>
                </Button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Saved Multi-Provider Switcher Rows (only shown when > 1 credential saved) */}
      {connectedCards.length > 1 ? (
        <div className="hi0-macset__group">
          {connectedCards.map((card) => {
            const cardErr = cardFeedbackById[card.id]?.error;
            const displayName = resolveProviderLabel(card.id, card.label);
            return (
              <div key={card.id} className="hi0-macset__row-block" data-provider-id={card.id}>
                <div className="hi0-macset__row">
                  <div className="hi0-macset__row-text">
                    <span className="hi0-macset__row-title">{displayName}</span>
                    <span className="hi0-macset__row-sub hi0-macset__mono">
                      {card.endpointHost}
                      {card.isCustomRelay ? ` · ${card.protocol}` : ''}
                    </span>
                  </div>

                  <div className="hi0-macset__row-right">
                    {typeof card.lastLatencyMs === 'number' ? (
                      <Badge
                        size="sm"
                        tone={classifyLatencyTone(card.lastLatencyMs)}
                        className="hi0-agset__tabular"
                      >
                        {t('settings.agent.latencyPill', { ms: card.lastLatencyMs })}
                      </Badge>
                    ) : null}

                    {!card.isActive ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        data-action="use-provider"
                        loading={switchingId === card.id}
                        onClick={() => void handleQuickUseCard(card)}
                      >
                        <span>{t('settings.agent.useAction')}</span>
                      </Button>
                    ) : null}

                    <Button
                      size="sm"
                      variant="ghost"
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
                      loading={removingId === card.id}
                      aria-label={t('settings.agent.removeProviderAria', { name: displayName })}
                      onClick={() => void handleRemoveCard(card)}
                    >
                      <Trash2 size={12.5} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
                {cardErr ? (
                  <div style={{ padding: '0 16px 12px' }}>
                    <Alert tone="danger" title={cardErr} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
