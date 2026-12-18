import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, KeyRound, LogOut, PlugZap } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Input,
  PasswordField,
  SegmentedControl,
  Select,
} from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  type ManagedEffortMode,
  type ManagedOAuthCompleteResponse,
  type ManagedOAuthStartResponse,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderTestResponse,
} from '../managed-agent/types';
import {
  isManagedProviderConfigured,
  refreshManagedProviders,
  refreshManagedStatus,
  useManagedAgent,
} from '../managed-agent/useManagedAgent';
import './agent-models.css';

export interface AgentModelsSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
}

const CUSTOM_MODEL_SENTINEL = '__custom_model__';

const PROVIDER_I18N_KEYS: Record<ManagedProviderId, MessageKey> = {
  anthropic: 'settings.agent.provider.anthropic',
  openai: 'settings.agent.provider.openai',
  gemini: 'settings.agent.provider.gemini',
  gateway: 'settings.agent.provider.gateway',
  openrouter: 'settings.agent.provider.openrouter',
  deepseek: 'settings.agent.provider.deepseek',
  ollama: 'settings.agent.provider.ollama',
  lmstudio: 'settings.agent.provider.lmstudio',
  custom: 'settings.agent.provider.custom',
  codex: 'settings.agent.provider.codex',
  grok: 'settings.agent.provider.grok',
};

export function AgentModelsSettingsSection({
  active,
  onChanged,
}: AgentModelsSettingsSectionProps) {
  const { t } = useI18n();
  const managed = useManagedAgent(active);

  const presets: readonly ManagedProviderPreset[] =
    managed.presets.length > 0 ? managed.presets : DEFAULT_MANAGED_PROVIDER_PRESETS;

  const [providerId, setProviderId] = useState<ManagedProviderId>(managed.config.activeProvider);
  const [baseUrlDraft, setBaseUrlDraft] = useState<string>(managed.config.baseUrl);
  const [modelDraft, setModelDraft] = useState<string>(managed.config.model);
  const [apiKeyDraft, setApiKeyDraft] = useState<string>('');
  const [effortMode, setEffortMode] = useState<'auto_fast' | 'medium' | 'high'>(() =>
    managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
      ? managed.config.effortMode
      : 'auto_fast',
  );

  const [probedModelsByProvider, setProbedModelsByProvider] = useState<
    Partial<Record<ManagedProviderId, string[]>>
  >({});

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs?: number;
    error?: string;
  } | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<'idle' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);

  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthFlow, setOauthFlow] = useState<ManagedOAuthStartResponse | null>(null);
  const [oauthCallbackDraft, setOauthCallbackDraft] = useState('');
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [copiedDeviceCode, setCopiedDeviceCode] = useState(false);

  const hydratedConfigSigRef = useRef<string>('');

  const resolvePreset = useCallback(
    (id: ManagedProviderId): ManagedProviderPreset =>
      presets.find((p) => p.id === id) ?? DEFAULT_MANAGED_PROVIDER_PRESETS[0],
    [presets],
  );

  // Sync initial drafts when settings open or server config loads for the first time
  useEffect(() => {
    if (!active) return;
    void refreshManagedProviders();
    void refreshManagedStatus();
  }, [active]);

  useEffect(() => {
    if (!managed.loaded) return;
    const sig = `${managed.config.activeProvider}|${managed.config.model}|${managed.config.baseUrl}|${managed.config.effortMode}`;
    if (hydratedConfigSigRef.current === sig) return;
    hydratedConfigSigRef.current = sig;

    const activePreset = resolvePreset(managed.config.activeProvider);
    setProviderId(managed.config.activeProvider);
    setBaseUrlDraft(managed.config.baseUrl || activePreset.defaultBaseUrl);
    setModelDraft(managed.config.model || activePreset.defaultModel);
    setEffortMode(
      managed.config.effortMode === 'medium' || managed.config.effortMode === 'high'
        ? managed.config.effortMode
        : 'auto_fast',
    );
  }, [managed.loaded, managed.config, resolvePreset]);

  const currentPreset = useMemo(() => resolvePreset(providerId), [providerId, resolvePreset]);

  const providerEntry = managed.config.configuredProviders?.[providerId];
  const isActiveSavedProvider = managed.config.activeProvider === providerId;

  const savedHasApiKey = Boolean(
    (isActiveSavedProvider && managed.config.hasApiKey) || providerEntry?.hasApiKey,
  );
  const savedMaskedKey =
    (isActiveSavedProvider ? managed.config.maskedApiKey : providerEntry?.maskedApiKey) ||
    (savedHasApiKey ? '••••••••' : '');

  const savedOauthConnected = Boolean(
    (isActiveSavedProvider && managed.config.oauthConnected) || providerEntry?.oauthConnected,
  );
  const savedOauthAccount =
    (isActiveSavedProvider
      ? managed.config.oauthAccountLabel
      : providerEntry?.oauthAccountLabel) || '';

  const providerConfigured = useMemo(
    () => isManagedProviderConfigured(managed.config, presets, providerId),
    [managed.config, presets, providerId],
  );

  const handleSelectProvider = (rawValue: string) => {
    const nextId = rawValue as ManagedProviderId;
    const preset = resolvePreset(nextId);
    const saved = managed.config.configuredProviders?.[nextId];
    const isSavedActive = managed.config.activeProvider === nextId;

    setProviderId(nextId);
    setBaseUrlDraft(
      (isSavedActive ? managed.config.baseUrl : saved?.baseUrl) || preset.defaultBaseUrl || '',
    );
    setModelDraft(
      (isSavedActive ? managed.config.model : saved?.model) || preset.defaultModel || '',
    );
    setApiKeyDraft('');
    setTestResult(null);
    setSaveFeedback('idle');
    setSaveError(null);
    setOauthFlow(null);
    setOauthCallbackDraft('');
    setOauthError(null);
  };

  const suggestedModels = useMemo(() => {
    const set = new Set<string>();
    for (const m of currentPreset.suggestedModels) {
      if (m.trim()) set.add(m.trim());
    }
    for (const m of probedModelsByProvider[providerId] ?? []) {
      if (m.trim()) set.add(m.trim());
    }
    return Array.from(set);
  }, [currentPreset.suggestedModels, probedModelsByProvider, providerId]);

  const modelPresetOptions = useMemo(() => {
    const opts = suggestedModels.map((m) => ({ value: m, label: m }));
    opts.push({
      value: CUSTOM_MODEL_SENTINEL,
      label: t('settings.agent.modelCustomOption'),
    });
    return opts;
  }, [suggestedModels, t]);

  const selectedModelPreset = suggestedModels.includes(modelDraft.trim())
    ? modelDraft.trim()
    : CUSTOM_MODEL_SENTINEL;

  const providerOptions = useMemo(
    () =>
      presets.map((p) => ({
        value: p.id,
        label: PROVIDER_I18N_KEYS[p.id] ? t(PROVIDER_I18N_KEYS[p.id]) : p.label,
      })),
    [presets, t],
  );

  const effortOptions = useMemo(
    () => [
      { value: 'auto_fast', label: t('settings.agent.effort.auto_fast') },
      { value: 'medium', label: t('settings.agent.effort.medium') },
      { value: 'high', label: t('settings.agent.effort.high') },
    ],
    [t],
  );

  const showBaseUrlInput =
    currentPreset.authKind !== 'oauth' &&
    (currentPreset.id !== 'gateway' || Boolean(baseUrlDraft.trim()));

  const handleTestConnection = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await hubFetch('/api/managed/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: providerId,
          providerId,
          activeProvider: providerId,
          model: modelDraft.trim() || currentPreset.defaultModel,
          baseUrl: baseUrlDraft.trim(),
          ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as ManagedProviderTestResponse;
      if (Array.isArray(data.models) && data.models.length > 0) {
        setProbedModelsByProvider((prev) => ({
          ...prev,
          [providerId]: data.models,
        }));
      }
      if (res.ok && data.ok) {
        setTestResult({
          ok: true,
          latencyMs: typeof data.latencyMs === 'number' ? Math.max(1, Math.round(data.latencyMs)) : 1,
        });
      } else {
        setTestResult({
          ok: false,
          error: data.error || t('settings.agent.testFailed'),
        });
      }
    } catch (err) {
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : t('settings.agent.testFailed'),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveFeedback('idle');
    setSaveError(null);
    try {
      const payload: {
        activeProvider: ManagedProviderId;
        provider: ManagedProviderId;
        providerId: ManagedProviderId;
        model: string;
        baseUrl: string;
        effortMode: ManagedEffortMode;
        apiKey?: string;
      } = {
        activeProvider: providerId,
        provider: providerId,
        providerId,
        model: modelDraft.trim() || currentPreset.defaultModel,
        baseUrl: baseUrlDraft.trim(),
        effortMode,
      };
      if (apiKeyDraft.trim()) {
        payload.apiKey = apiKeyDraft.trim();
      }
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
      await refreshManagedStatus();
      onChanged?.();
      window.setTimeout(() => {
        setSaveFeedback((cur) => (cur === 'saved' ? 'idle' : cur));
      }, 2200);
    } catch (err) {
      setSaveFeedback('error');
      setSaveError(err instanceof Error ? err.message : t('settings.agent.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleStartOAuth = async () => {
    if (oauthBusy || (providerId !== 'codex' && providerId !== 'grok')) return;
    setOauthBusy(true);
    setOauthError(null);
    setOauthCallbackDraft('');
    try {
      const res = await hubFetch('/api/managed/oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId, provider: providerId }),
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
      if (!oauthFlow?.flowId || (providerId !== 'codex' && providerId !== 'grok')) return;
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
            providerId,
            provider: providerId,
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
    [oauthFlow, oauthCallbackDraft, providerId, onChanged, t],
  );

  // Auto-poll device code OAuth while device flow is open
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
    if (oauthBusy || (providerId !== 'codex' && providerId !== 'grok')) return;
    setOauthBusy(true);
    setOauthError(null);
    try {
      const res = await hubFetch('/api/managed/oauth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId, provider: providerId }),
      });
      if (res.ok) {
        setOauthFlow(null);
        await refreshManagedStatus();
        onChanged?.();
      } else {
        setOauthError(t('settings.agent.oauthFailed'));
      }
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : t('settings.agent.oauthFailed'));
    } finally {
      setOauthBusy(false);
    }
  };

  const handleCopyDeviceCode = (code: string) => {
    void navigator.clipboard?.writeText(code).catch(() => null);
    setCopiedDeviceCode(true);
    window.setTimeout(() => setCopiedDeviceCode(false), 1600);
  };

  const oauthTargetUrl =
    oauthFlow?.verificationUrl || oauthFlow?.url || oauthFlow?.authUrl || '';
  const isDeviceOAuthFlow = oauthFlow?.mode === 'device' || Boolean(oauthFlow?.userCode);

  return (
    <div className="hi0-agset">
      {/* 1. Provider & Credentials Card */}
      <div className="hi0-agset__card">
        <div className="hi0-agset__head-row">
          <div className="hi0-agset__provider-select">
            <Select
              label={t('settings.agent.providerLabel')}
              options={providerOptions}
              value={providerId}
              onValueChange={handleSelectProvider}
            />
          </div>
          <div className="hi0-agset__status-wrap">
            <Badge
              size="md"
              tone={providerConfigured ? 'success' : 'neutral'}
              icon={providerConfigured ? <Check size={12} strokeWidth={2.3} /> : <KeyRound size={12} />}
            >
              {providerConfigured
                ? t('settings.agent.statusConfigured')
                : t('settings.agent.statusUnconfigured')}
            </Badge>
          </div>
        </div>

        {/* OAuth Subscription Sign-In Flow (codex / grok) */}
        {currentPreset.authKind === 'oauth' ? (
          <>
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
          </>
        ) : (
          /* API-Key & Optional-Key Local Providers */
          <>
            {showBaseUrlInput ? (
              <Input
                label={t('settings.agent.baseUrlLabel')}
                placeholder={currentPreset.defaultBaseUrl || t('settings.agent.baseUrlPlaceholder')}
                value={baseUrlDraft}
                onChange={(ev) => setBaseUrlDraft(ev.target.value)}
                spellCheck={false}
                autoComplete="off"
              />
            ) : null}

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
              description={
                savedHasApiKey && !apiKeyDraft
                  ? t('settings.agent.apiKeySavedHint', { masked: savedMaskedKey })
                  : undefined
              }
              revealAriaLabel={t('settings.agent.revealKeyAria')}
              concealAriaLabel={t('settings.agent.concealKeyAria')}
              value={apiKeyDraft}
              onChange={(ev) => setApiKeyDraft(ev.target.value)}
            />
          </>
        )}

        {/* Model Preset Selector + Editable Model ID */}
        <div className={suggestedModels.length > 0 ? 'hi0-agset__grid-two' : undefined}>
          {suggestedModels.length > 0 ? (
            <Select
              label={t('settings.agent.modelPresetLabel')}
              options={modelPresetOptions}
              value={selectedModelPreset}
              onValueChange={(val) => {
                if (val !== CUSTOM_MODEL_SENTINEL) {
                  setModelDraft(val);
                }
              }}
            />
          ) : null}

          <Input
            label={t('settings.agent.modelIdLabel')}
            placeholder={currentPreset.defaultModel || t('settings.agent.modelIdPlaceholder')}
            value={modelDraft}
            onChange={(ev) => setModelDraft(ev.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
      </div>

      {/* 2. Reasoning Effort & Test / Save Actions */}
      <div className="hi0-agset__card">
        <div className="hi0-agset__effort-row">
          <span className="hi0-agset__field-label">{t('settings.agent.effortLabel')}</span>
          <SegmentedControl
            label={t('settings.agent.effortLabel')}
            options={effortOptions}
            value={effortMode}
            onValueChange={(val) => setEffortMode(val as 'auto_fast' | 'medium' | 'high')}
          />
        </div>

        {testResult ? (
          <Alert
            tone={testResult.ok ? 'success' : 'danger'}
            title={
              testResult.ok
                ? t('settings.agent.testSuccess', { ms: testResult.latencyMs ?? 1 })
                : testResult.error || t('settings.agent.testFailed')
            }
            className="hi0-agset__tabular"
          />
        ) : null}

        {saveFeedback === 'error' && saveError ? (
          <Alert tone="danger" title={saveError} />
        ) : null}

        <div className="hi0-agset__footer">
          <Button
            size="sm"
            variant="secondary"
            loading={testing}
            disabled={saving}
            onClick={() => void handleTestConnection()}
          >
            <span>{testing ? t('settings.agent.testing') : t('settings.agent.testAction')}</span>
          </Button>

          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={testing}
            onClick={() => void handleSave()}
          >
            {saveFeedback === 'saved' ? <Check size={13} aria-hidden="true" /> : null}
            <span>
              {saving
                ? t('settings.agent.saving')
                : saveFeedback === 'saved'
                  ? t('settings.agent.saved')
                  : t('settings.agent.saveAction')}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
