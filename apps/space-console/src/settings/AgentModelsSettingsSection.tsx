import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Trash2 } from 'lucide-react';
import { Alert, Badge, Button, Input, SegmentedControl, useLiveAnnouncer } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import type { OnboardingSetupStep } from '../onboarding/Hi0Onboarding';
import { StageModelPopover } from '../managed-agent/StageModelPopover';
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
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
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
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [cardFeedbackById, setCardFeedbackById] = useState<
    Record<string, { ok: boolean; error?: string }>
  >({});

  // Inline Gemini Live Duplex Voice key rotation / removal state
  const [voiceKeyEditorOpen, setVoiceKeyEditorOpen] = useState(false);
  const [voiceKeyDraft, setVoiceKeyDraft] = useState('');
  const [savingVoiceKey, setSavingVoiceKey] = useState(false);
  const [removingVoiceKey, setRemovingVoiceKey] = useState(false);
  const [confirmRemoveVoice, setConfirmRemoveVoice] = useState(false);
  const [voiceFeedbackError, setVoiceFeedbackError] = useState<string | null>(null);
  const [effortError, setEffortError] = useState<FormattedUserError | null>(null);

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
        setConfirmRemoveId(null);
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

  const handleRequestRemoveCard = (card: ConnectedManagedProviderCard) => {
    if (connectedCards.length <= 1) {
      setConfirmRemoveId((prev) => (prev === card.id ? null : card.id));
      return;
    }
    void handleRemoveCard(card);
  };

  const handleSaveVoiceKey = async () => {
    const trimmed = voiceKeyDraft.trim();
    if (!trimmed || savingVoiceKey) return;
    setSavingVoiceKey(true);
    setVoiceFeedbackError(null);
    try {
      const res = await hubFetch('/api/gemini/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: trimmed,
          validate: true,
          setActive: false,
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        code?: string;
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        if (data.code === 'INVALID_KEY') {
          setVoiceFeedbackError(t('onboarding.os.voiceErrInvalidKey'));
        } else if (data.code === 'QUOTA_EXCEEDED') {
          setVoiceFeedbackError(t('onboarding.os.voiceErrQuota'));
        } else if (data.code === 'NETWORK_ERROR') {
          setVoiceFeedbackError(t('onboarding.os.voiceErrNetwork'));
        } else {
          setVoiceFeedbackError(data.error || t('onboarding.os.voiceSaveError'));
        }
        return;
      }
      setVoiceKeyDraft('');
      setVoiceKeyEditorOpen(false);
      await refreshManagedProviders();
      await refreshManagedStatus();
      onChanged?.();
    } catch {
      setVoiceFeedbackError(t('onboarding.os.voiceErrNetwork'));
    } finally {
      setSavingVoiceKey(false);
    }
  };

  const handleRemoveVoiceKey = async () => {
    if (removingVoiceKey) return;
    setRemovingVoiceKey(true);
    setVoiceFeedbackError(null);
    try {
      const geminiCard = connectedById.get('gemini');
      const res = await hubFetch('/api/gemini/key', { method: 'DELETE' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || data.ok === false) {
        setVoiceFeedbackError(data.error || t('settings.agent.saveFailed'));
        return;
      }
      if (geminiCard) {
        await removeManagedProvider('gemini', { authKind: geminiCard.authKind });
      }
      setConfirmRemoveVoice(false);
      setVoiceKeyEditorOpen(false);
      setVoiceKeyDraft('');
      await refreshManagedProviders();
      await refreshManagedStatus();
      onChanged?.();
    } catch {
      setVoiceFeedbackError(t('onboarding.os.voiceErrNetwork'));
    } finally {
      setRemovingVoiceKey(false);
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
        {/* Row 1: Primary Brain Model + Inline Model Picker & Effort Controls */}
        <div className="hi0-macset__row-block">
          <div className="hi0-macset__row">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title-line">
                <span className="hi0-macset__row-title">{activeBrainLabel}</span>
                <span className="hi0-macset__inline-pill hi0-macset__inline-pill--live">
                  <span className="hi0-macset__status-dot" aria-hidden="true" />
                  <span>{t('settings.agent.activeBadge')}</span>
                </span>
              </span>
              <div className="hi0-agset-compact__model-row">
                <StageModelPopover
                  compact
                  placement="bottom"
                  modelLabel={isGoogleAutoRoute ? activeBrainModel : undefined}
                  onChanged={onChanged}
                />
              </div>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.agent.effortLabel')}
                options={effortOptions}
                value={effortValue}
                onValueChange={(val) => {
                  const fallbackError = t('settings.agent.effortSwitchError');
                  setEffortError(null);
                  void quickSwitchManagedModel({
                    effortMode: val as 'auto_fast' | 'medium' | 'high',
                  }).then((res) => {
                    if (res.ok) {
                      onChanged?.();
                      return;
                    }
                    const formatted = formatUserError(res.error || fallbackError, {
                      fallbackMessage: fallbackError,
                      locale,
                    });
                    setEffortError(formatted);
                    announce(formatted.message, {
                      politeness: 'assertive',
                      dedupeKey: 'agent-models:effort-switch-error',
                    });
                  });
                }}
              />
              <Button
                size="sm"
                variant="secondary"
                data-action="open-onboarding-byok"
                onClick={() => onOpenOnboarding?.('byok-brain')}
              >
                <span>{t('settings.agent.addProviderAction')}</span>
              </Button>
            </div>
          </div>
          {effortError ? (
            <Alert
              tone="danger"
              open
              title={effortError.summary}
              onDismiss={() => setEffortError(null)}
            >
              {effortError.hint}
            </Alert>
          ) : null}
        </div>

        {/* Row 2: Live Duplex Voice */}
        <div className="hi0-macset__row-block">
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
                <>
                  <span className="hi0-macset__inline-pill hi0-macset__inline-pill--live">
                    <span className="hi0-macset__status-dot" aria-hidden="true" />
                    <span>{t('settings.agent.voiceReadyBadge')}</span>
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-action="update-gemini-voice-key"
                    onClick={() => {
                      setConfirmRemoveVoice(false);
                      setVoiceFeedbackError(null);
                      setVoiceKeyEditorOpen((prev) => !prev);
                    }}
                  >
                    <span>{t('settings.agent.voiceUpdateKeyAction')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="hi0-agset-compact__remove-btn"
                    data-action="remove-gemini-voice-key"
                    loading={removingVoiceKey}
                    onClick={() => {
                      setVoiceKeyEditorOpen(false);
                      setVoiceFeedbackError(null);
                      if (connectedById.has('gemini')) {
                        setConfirmRemoveVoice((prev) => !prev);
                      } else {
                        void handleRemoveVoiceKey();
                      }
                    }}
                  >
                    <span>{t('settings.agent.removeAction')}</span>
                  </Button>
                </>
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

          {geminiVoiceReady && voiceKeyEditorOpen ? (
            <div className="hi0-agset-compact__voice-editor" data-voice-key-editor="true">
              <div className="hi0-agset-compact__voice-editor-bar">
                <div className="hi0-agset-compact__voice-input">
                  <Input
                    type="password"
                    label={t('settings.agent.voiceUpdateKeyAction')}
                    hideLabel
                    value={voiceKeyDraft}
                    placeholder={t('settings.agent.voiceKeyPlaceholder')}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(ev) => setVoiceKeyDraft(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter' && voiceKeyDraft.trim()) {
                        ev.preventDefault();
                        void handleSaveVoiceKey();
                      } else if (ev.key === 'Escape') {
                        ev.preventDefault();
                        setVoiceKeyEditorOpen(false);
                        setVoiceKeyDraft('');
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  data-action="save-gemini-voice-key"
                  disabled={!voiceKeyDraft.trim()}
                  loading={savingVoiceKey}
                  onClick={() => void handleSaveVoiceKey()}
                >
                  <span>{t('settings.agent.voiceSaveKeyAction')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingVoiceKey}
                  onClick={() => {
                    setVoiceKeyEditorOpen(false);
                    setVoiceKeyDraft('');
                    setVoiceFeedbackError(null);
                  }}
                >
                  <span>{t('common.cancel')}</span>
                </Button>
              </div>
              {voiceFeedbackError ? <Alert tone="danger" title={voiceFeedbackError} /> : null}
            </div>
          ) : null}

          {geminiVoiceReady && confirmRemoveVoice ? (
            <div
              className="hi0-macset__inline-confirm-wrap"
              role="alertdialog"
              aria-label={t('settings.agent.voiceRemoveConfirmTitle')}
              data-confirm-remove-voice="true"
            >
              <div className="hi0-macset__inline-confirm">
                <div className="hi0-macset__inline-confirm-head">
                  <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
                    <AlertTriangle size={15} />
                  </span>
                  <div className="hi0-macset__inline-confirm-copy">
                    <strong className="hi0-macset__inline-confirm-title">
                      {t('settings.agent.voiceRemoveConfirmTitle')}
                    </strong>
                    <p className="hi0-macset__inline-confirm-desc">
                      {connectedCards.length <= 1 && connectedCards[0]?.id === 'gemini'
                        ? `${t('settings.agent.voiceRemoveConfirmDesc')} ${t('settings.agent.removeLastConfirmDesc')}`
                        : t('settings.agent.voiceRemoveConfirmDesc')}
                    </p>
                  </div>
                </div>
                <div className="hi0-macset__inline-confirm-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={removingVoiceKey}
                    onClick={() => setConfirmRemoveVoice(false)}
                  >
                    <span>{t('common.cancel')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    data-action="confirm-remove-gemini-voice-key"
                    loading={removingVoiceKey}
                    onClick={() => void handleRemoveVoiceKey()}
                  >
                    <span>{t('settings.agent.removeAction')}</span>
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {!voiceKeyEditorOpen && voiceFeedbackError ? (
            <div style={{ padding: '0 16px 12px' }}>
              <Alert tone="danger" title={voiceFeedbackError} />
            </div>
          ) : null}
        </div>
      </div>

      {/* Connected Provider Rows (rendered for single- and multi-provider setups) */}
      {connectedCards.length > 0 ? (
        <div className="hi0-macset__group">
          {connectedCards.map((card) => {
            const cardErr = cardFeedbackById[card.id]?.error;
            const displayName = resolveProviderLabel(card.id, card.label);
            const isConfirmingRemove = confirmRemoveId === card.id;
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
                      className="hi0-agset-compact__remove-btn"
                      data-action="remove-provider"
                      aria-label={t('settings.agent.removeProviderAria', { name: displayName })}
                      loading={removingId === card.id}
                      onClick={() => handleRequestRemoveCard(card)}
                    >
                      <Trash2 size={12.5} aria-hidden="true" />
                      <span>{t('settings.agent.removeAction')}</span>
                    </Button>
                  </div>
                </div>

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
                            {t('settings.agent.removeLastConfirmDesc')}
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
