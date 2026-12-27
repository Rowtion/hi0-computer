import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { Alert, Badge, Button, Input, SegmentedControl, useLiveAnnouncer } from '../ui';
import { useI18n, type LocaleId } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { setHubEgressMode, type NetworkEgressMode } from '../stores/hub-status-store';
import './settings-macos.css';

interface NetworkEgressStatus {
  ok?: boolean;
  firewallActive?: boolean;
  mode?: NetworkEgressMode;
  allowedDomains?: string[];
  resolvedIpCount?: number;
  error?: string;
}

interface PreferencesResponse {
  ok?: boolean;
  preferences?: {
    language: LocaleId;
    network?: {
      mode?: NetworkEgressMode | 'standard' | 'offline';
      allowedDomains?: string[];
      followHostProxy?: boolean;
      cnMirror?: boolean;
    };
  };
  egressStatus?: NetworkEgressStatus;
  restartRequired?: boolean;
}

function normalizeClientEgressMode(raw: string | undefined): NetworkEgressMode {
  if (raw === 'allowlist') return 'allowlist';
  if (raw === 'none' || raw === 'offline') return 'none';
  return 'all';
}

export interface NetworkSettingsSectionProps {
  active: boolean;
  restarting?: boolean;
  onRestartVm?: () => void;
}

export function NetworkSettingsSection({
  active,
  restarting = false,
  onRestartVm,
}: NetworkSettingsSectionProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const { notifyWarning } = useActionFeedback();
  const [egressMode, setEgressMode] = useState<NetworkEgressMode>('all');
  const [allowedDomains, setAllowedDomains] = useState<string[]>([]);
  const [domainDraft, setDomainDraft] = useState('');
  const [egressError, setEgressError] = useState<FormattedUserError | null>(null);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const domainInputRef = useRef<HTMLInputElement>(null);
  const errorBoundToDomainField = egressMode === 'allowlist';
  const domainFieldError =
    errorBoundToDomainField && egressError
      ? egressError.hint
        ? `${egressError.summary} ${egressError.hint}`
        : egressError.summary
      : undefined;

  const loadPreferences = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/preferences');
      if (!res.ok) return;
      const data = (await res.json()) as PreferencesResponse;
      if (data.ok && data.preferences) {
        const mode = normalizeClientEgressMode(data.preferences.network?.mode);
        setEgressMode(mode);
        setHubEgressMode(mode);
        setAllowedDomains(
          Array.isArray(data.preferences.network?.allowedDomains)
            ? data.preferences.network.allowedDomains
            : [],
        );
        setEgressError(
          data.egressStatus?.error
            ? formatUserError(data.egressStatus.error, {
                fallbackMessage: t('settings.network.applyError'),
                locale,
                context: 'networkPolicy',
              })
            : null,
        );
        setRestartRequired(Boolean(data.restartRequired));
      }
    } catch {
      // Ignore while booting
    }
  }, [locale, t]);

  useEffect(() => {
    if (!active) return;
    void loadPreferences();
  }, [active, loadPreferences]);

  useEffect(() => {
    if (egressError && !errorBoundToDomainField) {
      const message = egressError.hint
        ? `${egressError.summary} ${egressError.hint}`
        : egressError.summary;
      announce(message, { politeness: 'assertive' });
    }
  }, [announce, egressError, errorBoundToDomainField]);

  useEffect(() => {
    if (restartRequired) {
      announce(t('settings.resources.restartNotice'), { politeness: 'polite' });
    }
  }, [announce, restartRequired, t]);

  const saveNetworkPolicy = async (next: {
    mode?: NetworkEgressMode;
    allowedDomains?: string[];
  }): Promise<boolean> => {
    if (savingNetwork) return false;
    const prevMode = egressMode;
    const prevDomains = allowedDomains;
    const targetMode = next.mode ?? egressMode;
    const targetDomains = next.allowedDomains ?? allowedDomains;
    const rollback = (rawError: unknown) => {
      const formatted = formatUserError(rawError, {
        fallbackMessage: t('settings.network.applyError'),
        locale,
        context: 'networkPolicy',
      });
      setEgressMode(prevMode);
      setHubEgressMode(prevMode);
      setAllowedDomains(prevDomains);
      setEgressError(formatted);
      notifyWarning(formatted.summary, formatted.hint || undefined);
    };
    setEgressMode(targetMode);
    setHubEgressMode(targetMode);
    setAllowedDomains(targetDomains);
    setEgressError(null);
    setSavingNetwork(true);
    try {
      const res = await hubFetch('/api/system/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: locale,
          network: {
            mode: targetMode,
            allowedDomains: targetDomains,
          },
        }),
      });
      if (!res.ok) {
        rollback(`HTTP ${res.status}`);
        return false;
      }
      const data = (await res.json().catch(() => ({}))) as PreferencesResponse & {
        error?: string;
      };
      if (data.ok && data.preferences?.network) {
        const applied = normalizeClientEgressMode(data.preferences.network.mode);
        setEgressMode(applied);
        setHubEgressMode(applied);
        setAllowedDomains(
          Array.isArray(data.preferences.network.allowedDomains)
            ? data.preferences.network.allowedDomains
            : [],
        );
        const statusErr = data.egressStatus?.error
          ? formatUserError(data.egressStatus.error, {
              fallbackMessage: t('settings.network.applyError'),
              locale,
              context: 'networkPolicy',
            })
          : null;
        setEgressError(statusErr);
        setRestartRequired(Boolean(data.restartRequired));
        if (statusErr) {
          notifyWarning(statusErr.summary, statusErr.hint || undefined);
        }
        return true;
      }
      rollback(data.egressStatus?.error ?? data.error ?? `HTTP ${res.status}`);
      return false;
    } catch (err) {
      rollback(err);
      return false;
    } finally {
      setSavingNetwork(false);
    }
  };

  const handleAddDomains = async () => {
    if (savingNetwork) return;
    const rawTokens = domainDraft
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (rawTokens.length === 0) {
      const validationMsg = t('settings.network.validationDomainRequired');
      setEgressError({
        summary: validationMsg,
        hint: '',
        message: validationMsg,
        technicalDetail: null,
      });
      domainInputRef.current?.focus();
      return;
    }
    const merged = Array.from(new Set([...allowedDomains, ...rawTokens]));
    const ok = await saveNetworkPolicy({ mode: 'allowlist', allowedDomains: merged });
    if (ok) {
      setDomainDraft('');
    } else {
      domainInputRef.current?.focus();
    }
  };

  const handleRemoveDomain = (domain: string) => {
    if (savingNetwork) return;
    const next = allowedDomains.filter((d) => d !== domain);
    void saveNetworkPolicy({ mode: 'allowlist', allowedDomains: next });
  };

  return (
    <section className="hi0-macset__section" data-section="network-egress">
      <h3
        className="hi0-macset__section-label"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
      >
        <span>{t('settings.network.section')}</span>
        <Badge
          size="sm"
          tone={
            egressMode === 'none'
              ? 'warning'
              : egressMode === 'allowlist'
                ? 'info'
                : 'success'
          }
        >
          {egressMode === 'none'
            ? t('settings.network.badgeOffline')
            : egressMode === 'allowlist'
              ? t('settings.network.badgeAllowlist', { count: allowedDomains.length })
              : t('settings.network.badgeAll')}
        </Badge>
      </h3>

      <div className="hi0-macset__group">
        <div className="hi0-macset__row">
          <span className="hi0-macset__row-title">{t('settings.network.egressLabel')}</span>
          <SegmentedControl
            label={t('settings.network.egressLabel')}
            value={egressMode}
            options={[
              { value: 'all', label: t('settings.network.modeAll') },
              { value: 'allowlist', label: t('settings.network.modeAllowlist') },
              { value: 'none', label: t('settings.network.modeNone') },
            ]}
            onValueChange={(next) => {
              const mode = next as NetworkEgressMode;
              if (!savingNetwork && mode !== egressMode) {
                void saveNetworkPolicy({ mode });
              }
            }}
          />
        </div>

        {egressMode === 'allowlist' ? (
          <div className="hi0-macset__row hi0-macset__row--col">
            <form
              noValidate
              style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}
              onSubmit={(ev) => {
                ev.preventDefault();
                void handleAddDomains();
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <Input
                  ref={domainInputRef}
                  label={t('settings.network.allowedDomainsAria')}
                  description={t('settings.network.domainDelimiterHint')}
                  error={domainFieldError}
                  value={domainDraft}
                  disabled={savingNetwork}
                  placeholder={t('settings.network.domainPlaceholder')}
                  onChange={(ev) => {
                    setDomainDraft(ev.currentTarget.value);
                    if (egressError) {
                      setEgressError(null);
                    }
                  }}
                />
              </div>
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={savingNetwork}
              >
                {t('settings.network.addDomain')}
              </Button>
            </form>
            {allowedDomains.length > 0 ? (
              <div className="hi0-mcp-caps__chips" style={{ marginTop: 8 }}>
                {allowedDomains.map((domain) => (
                  <span
                    key={domain}
                    className="hi0-mcp-caps__chip hi0-mcp-caps__chip--removable hi0-macset__mono"
                  >
                    <span>{domain}</span>
                    <button
                      type="button"
                      className="hi0-mcp-caps__chip-remove"
                      aria-label={t('settings.network.removeDomainAria', { domain })}
                      disabled={savingNetwork}
                      onClick={() => handleRemoveDomain(domain)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {restartRequired && onRestartVm ? (
          <div className="hi0-macset__row">
            <Alert tone="warning" role="" title={t('settings.resources.restartNotice')} />
            <div className="hi0-macset__row-right">
              <Button
                size="sm"
                variant="secondary"
                loading={restarting}
                disabled={restarting}
                onClick={() => onRestartVm()}
              >
                {restarting
                  ? t('settings.general.restarting')
                  : t('settings.resources.applyAndRestart')}
              </Button>
            </div>
          </div>
        ) : null}

        {egressError && !errorBoundToDomainField ? (
          <div className="hi0-macset__row hi0-macset__row--col">
            <Alert tone="danger" role="" title={egressError.summary}>
              {egressError.hint}
            </Alert>
            <TechnicalDetailsDisclosure compact details={egressError.technicalDetail} />
          </div>
        ) : egressError && egressError.technicalDetail ? (
          <div className="hi0-macset__row hi0-macset__row--col">
            <TechnicalDetailsDisclosure compact details={egressError.technicalDetail} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
