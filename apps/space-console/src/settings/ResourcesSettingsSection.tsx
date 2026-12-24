import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { X } from 'lucide-react';
import { Alert, Badge, Button, Input, SegmentedControl } from '../ui';
import { useI18n, type LocaleId } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { setHubEgressMode, type NetworkEgressMode } from '../stores/hub-status-store';
import type { RuntimeGpuInfo, RuntimeResourcesInfo } from './SettingsModal';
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
    resourceQuota: {
      cpuCores: number;
      memoryGb: number;
    };
    network?: {
      mode?: NetworkEgressMode | 'standard' | 'offline';
      allowedDomains?: string[];
      followHostProxy?: boolean;
      cnMirror?: boolean;
    };
  };
  egressStatus?: NetworkEgressStatus;
  limits?: {
    maxCpuCores: number;
    maxMemoryGb: number;
    hostCpuCores: number;
    hostMemoryGb: number;
  };
  restartRequired?: boolean;
}

function normalizeClientEgressMode(raw: string | undefined): NetworkEgressMode {
  if (raw === 'allowlist') return 'allowlist';
  if (raw === 'none' || raw === 'offline') return 'none';
  return 'all';
}

export interface ResourcesSettingsSectionProps {
  active: boolean;
  resources?: RuntimeResourcesInfo | null;
  gpu?: RuntimeGpuInfo | null;
  resetting?: boolean;
  onResetVm?: () => void;
}

export function ResourcesSettingsSection({
  active,
  resources = null,
  gpu = null,
  resetting = false,
  onResetVm,
}: ResourcesSettingsSectionProps) {
  const { t, locale } = useI18n();
  const [quotaCpu, setQuotaCpu] = useState(4);
  const [quotaMemGb, setQuotaMemGb] = useState(4);
  const [egressMode, setEgressMode] = useState<NetworkEgressMode>('all');
  const [allowedDomains, setAllowedDomains] = useState<string[]>([]);
  const [domainDraft, setDomainDraft] = useState('');
  const [egressError, setEgressError] = useState<string | null>(null);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [limits, setLimits] = useState({
    maxCpuCores: 8,
    maxMemoryGb: 16,
    hostCpuCores: 8,
    hostMemoryGb: 16,
  });
  const [restartRequired, setRestartRequired] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);

  const loadPreferences = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/preferences');
      if (!res.ok) return;
      const data = (await res.json()) as PreferencesResponse;
      if (data.ok && data.preferences) {
        setQuotaCpu(data.preferences.resourceQuota.cpuCores);
        setQuotaMemGb(data.preferences.resourceQuota.memoryGb);
        const mode = normalizeClientEgressMode(data.preferences.network?.mode);
        setEgressMode(mode);
        setHubEgressMode(mode);
        setAllowedDomains(
          Array.isArray(data.preferences.network?.allowedDomains)
            ? data.preferences.network.allowedDomains
            : [],
        );
        setEgressError(data.egressStatus?.error ?? null);
        setRestartRequired(Boolean(data.restartRequired));
      }
      if (data.limits) setLimits(data.limits);
    } catch {
      // Ignore while booting
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadPreferences();
  }, [active, loadPreferences]);

  const saveQuota = async (next: { cpuCores?: number; memoryGb?: number }) => {
    setSavingPrefs(true);
    try {
      const res = await hubFetch('/api/system/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: locale,
          resourceQuota: {
            cpuCores: next.cpuCores ?? quotaCpu,
            memoryGb: next.memoryGb ?? quotaMemGb,
          },
        }),
      });
      const data = (await res.json().catch(() => ({}))) as PreferencesResponse;
      if (data.ok && data.preferences) {
        setQuotaCpu(data.preferences.resourceQuota.cpuCores);
        setQuotaMemGb(data.preferences.resourceQuota.memoryGb);
        setRestartRequired(Boolean(data.restartRequired));
      }
    } finally {
      setSavingPrefs(false);
    }
  };

  const saveNetworkPolicy = async (next: { mode?: NetworkEgressMode; allowedDomains?: string[] }) => {
    if (savingNetwork) return;
    const targetMode = next.mode ?? egressMode;
    const targetDomains = next.allowedDomains ?? allowedDomains;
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
      const data = (await res.json().catch(() => ({}))) as PreferencesResponse;
      if (data.ok && data.preferences?.network) {
        const applied = normalizeClientEgressMode(data.preferences.network.mode);
        setEgressMode(applied);
        setHubEgressMode(applied);
        setAllowedDomains(
          Array.isArray(data.preferences.network.allowedDomains)
            ? data.preferences.network.allowedDomains
            : [],
        );
        setEgressError(data.egressStatus?.error ?? null);
      } else {
        setEgressError(t('settings.network.applyError'));
      }
    } catch {
      setEgressError(t('settings.network.applyError'));
    } finally {
      setSavingNetwork(false);
    }
  };

  const handleAddDomains = () => {
    if (savingNetwork) return;
    const rawTokens = domainDraft
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (rawTokens.length === 0) return;
    const merged = Array.from(new Set([...allowedDomains, ...rawTokens]));
    setDomainDraft('');
    void saveNetworkPolicy({ mode: 'allowlist', allowedDomains: merged });
  };

  const handleRemoveDomain = (domain: string) => {
    if (savingNetwork) return;
    const next = allowedDomains.filter((d) => d !== domain);
    void saveNetworkPolicy({ mode: 'allowlist', allowedDomains: next });
  };

  const memUsedMb = resources ? Math.max(0, resources.memoryTotalMb - resources.memoryAvailableMb) : 0;
  const memRatio =
    resources && resources.memoryTotalMb > 0
      ? Math.min(100, Math.round((memUsedMb / resources.memoryTotalMb) * 100))
      : 0;
  const diskUsedGb = resources
    ? Math.max(0, Number((resources.diskTotalGb - resources.diskFreeGb).toFixed(1)))
    : 0;
  const diskRatio =
    resources && resources.diskTotalGb > 0
      ? Math.min(100, Math.round((diskUsedGb / resources.diskTotalGb) * 100))
      : 0;

  const cpuOptions = useMemo(() => {
    const opts = [2, 4, 6, 8, 12, 16].filter((n) => n <= limits.maxCpuCores);
    if (!opts.includes(quotaCpu) && quotaCpu <= limits.maxCpuCores) opts.push(quotaCpu);
    return opts.sort((a, b) => a - b);
  }, [limits.maxCpuCores, quotaCpu]);

  const memOptions = useMemo(() => {
    const opts = [2, 4, 8, 16, 24, 32].filter((n) => n <= limits.maxMemoryGb);
    if (!opts.includes(quotaMemGb) && quotaMemGb <= limits.maxMemoryGb) opts.push(quotaMemGb);
    return opts.sort((a, b) => a - b);
  }, [limits.maxMemoryGb, quotaMemGb]);

  const cpuIdx = Math.max(0, cpuOptions.indexOf(quotaCpu));
  const cpuPct = cpuOptions.length > 1 ? (cpuIdx / (cpuOptions.length - 1)) * 100 : 100;
  const memIdx = Math.max(0, memOptions.indexOf(quotaMemGb));
  const memPct = memOptions.length > 1 ? (memIdx / (memOptions.length - 1)) * 100 : 100;

  return (
    <div className="hi0-macset__stack">
      <div>
        <div className="hi0-macset__section-label">{t('settings.resources.liveSection')}</div>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row">
            <span className="hi0-macset__row-title">{t('settings.resources.containerVcpu')}</span>
            <span className="hi0-macset__row-right hi0-macset__mono">
              {resources ? t('settings.resources.coresValue', { count: resources.cpuCores }) : '—'}
            </span>
          </div>

          <div
            className="hi0-macset__row"
            style={{ flexDirection: 'column', alignItems: 'stretch' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="hi0-macset__row-title">{t('settings.resources.memoryUsage')}</span>
              <span className="hi0-macset__row-right hi0-macset__mono">
                {resources
                  ? `${(memUsedMb / 1024).toFixed(2)} / ${(resources.memoryTotalMb / 1024).toFixed(2)} GB (${memRatio}%)`
                  : '—'}
              </span>
            </div>
            <div className="hi0-macset__meter">
              <div
                className="hi0-macset__meter-fill"
                data-warn={memRatio >= 82}
                style={{ width: `${memRatio}%` }}
              />
            </div>
          </div>

          <div
            className="hi0-macset__row"
            style={{ flexDirection: 'column', alignItems: 'stretch' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="hi0-macset__row-title">{t('settings.resources.workspaceDisk')}</span>
              <span className="hi0-macset__row-right hi0-macset__mono">
                {resources
                  ? t('settings.resources.diskFreeOfTotal', {
                      free: resources.diskFreeGb,
                      total: resources.diskTotalGb,
                    })
                  : '—'}
              </span>
            </div>
            <div className="hi0-macset__meter">
              <div
                className="hi0-macset__meter-fill"
                data-warn={diskRatio >= 88}
                style={{ width: `${diskRatio}%` }}
              />
            </div>
          </div>

          {gpu?.active ? (
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">GPU</span>
              <span className="hi0-macset__row-right hi0-macset__mono">
                {`${gpu.adapter || 'DirectX 12 (WSL2)'}${gpu.cudaAvailable ? ' · CUDA' : ''}`}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      <div>
        <div
          className="hi0-macset__section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <span>
            {t('settings.resources.quotaSection', {
              cores: limits.hostCpuCores,
              mem: limits.hostMemoryGb,
            })}
          </span>
        </div>

        <div className="hi0-macset__group">
          <div className="hi0-macset__row hi0-macset__row--col">
            <div className="hi0-macset__slider-head">
              <label className="hi0-macset__row-title" htmlFor="hi0-act-quota-cpu-slider">
                {t('settings.resources.cpuCores')}
              </label>
              <span className="hi0-macset__slider-badge hi0-macset__mono">
                {t('settings.resources.coreOption', { count: quotaCpu })}
              </span>
            </div>
            <div className="hi0-macset__discrete-slider">
              <input
                id="hi0-act-quota-cpu-slider"
                type="range"
                className="hi0-macset__range"
                min={0}
                max={Math.max(0, cpuOptions.length - 1)}
                step={1}
                disabled={savingPrefs || cpuOptions.length <= 1}
                value={cpuIdx}
                aria-valuetext={t('settings.resources.coresValue', { count: quotaCpu })}
                style={{ '--hi0-range-pct': `${cpuPct}%` } as CSSProperties}
                onChange={(ev) => {
                  const nextVal = cpuOptions[Number(ev.currentTarget.value)];
                  if (nextVal !== undefined && !savingPrefs) {
                    void saveQuota({ cpuCores: nextVal });
                  }
                }}
              />
              <div className="hi0-macset__range-ticks">
                {cpuOptions.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="hi0-macset__range-tick"
                    data-active={c === quotaCpu}
                    disabled={savingPrefs}
                    onClick={() => {
                      if (!savingPrefs && c !== quotaCpu) {
                        void saveQuota({ cpuCores: c });
                      }
                    }}
                  >
                    {t('settings.resources.coreOption', { count: c })}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="hi0-macset__row hi0-macset__row--col">
            <div className="hi0-macset__slider-head">
              <label className="hi0-macset__row-title" htmlFor="hi0-act-quota-mem-slider">
                {t('settings.resources.memoryLimit')}
              </label>
              <span className="hi0-macset__slider-badge hi0-macset__mono">{quotaMemGb} GB</span>
            </div>
            <div className="hi0-macset__discrete-slider">
              <input
                id="hi0-act-quota-mem-slider"
                type="range"
                className="hi0-macset__range"
                min={0}
                max={Math.max(0, memOptions.length - 1)}
                step={1}
                disabled={savingPrefs || memOptions.length <= 1}
                value={memIdx}
                aria-valuetext={`${quotaMemGb} GB`}
                style={{ '--hi0-range-pct': `${memPct}%` } as CSSProperties}
                onChange={(ev) => {
                  const nextVal = memOptions[Number(ev.currentTarget.value)];
                  if (nextVal !== undefined && !savingPrefs) {
                    void saveQuota({ memoryGb: nextVal });
                  }
                }}
              />
              <div className="hi0-macset__range-ticks">
                {memOptions.map((gb) => (
                  <button
                    key={gb}
                    type="button"
                    className="hi0-macset__range-tick"
                    data-active={gb === quotaMemGb}
                    disabled={savingPrefs}
                    onClick={() => {
                      if (!savingPrefs && gb !== quotaMemGb) {
                        void saveQuota({ memoryGb: gb });
                      }
                    }}
                  >
                    {gb}G
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div>
        <div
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
        </div>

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
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Input
                    label={t('settings.network.allowedDomainsAria')}
                    value={domainDraft}
                    disabled={savingNetwork}
                    placeholder={t('settings.network.domainPlaceholder')}
                    onChange={(ev) => setDomainDraft(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter') {
                        ev.preventDefault();
                        handleAddDomains();
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={savingNetwork || !domainDraft.trim()}
                  onClick={handleAddDomains}
                >
                  {t('settings.network.addDomain')}
                </Button>
              </div>
              {allowedDomains.length > 0 ? (
                <div className="hi0-mcp-caps__chips" style={{ marginTop: 8 }}>
                  {allowedDomains.map((domain) => (
                    <span
                      key={domain}
                      className="hi0-mcp-caps__chip hi0-macset__mono"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                    >
                      <span>{domain}</span>
                      <button
                        type="button"
                        aria-label={t('settings.network.removeDomainAria', { domain })}
                        disabled={savingNetwork}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: 0,
                          border: 'none',
                          background: 'transparent',
                          color: 'inherit',
                          cursor: 'pointer',
                          opacity: 0.7,
                        }}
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

          {egressError ? (
            <div className="hi0-macset__row">
              <Alert tone="danger" title={egressError} />
            </div>
          ) : null}
        </div>
      </div>

      {restartRequired && onResetVm ? (
        <div className="hi0-macset__notice">
          <span>{t('settings.resources.restartNotice')}</span>
          <Button
            size="sm"
            variant="primary"
            loading={resetting}
            onClick={() => {
              setRestartRequired(false);
              onResetVm();
            }}
          >
            {t('settings.resources.applyRestart')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
