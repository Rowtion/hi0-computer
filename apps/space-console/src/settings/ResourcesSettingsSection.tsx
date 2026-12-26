import { useCallback, useEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { Slider } from 'radix-ui';
import { Badge, Button, SegmentedControl, useLiveAnnouncer } from '../ui';
import { useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { formatUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { NetworkSettingsSection } from './NetworkSettingsSection';
import './settings-macos.css';

export type ResourceQuotaMode = 'auto' | 'manual';
export type DisplayScalingMode = 'auto' | 'hidpi' | 'lodpi';

interface ResourceQuotaValue {
  cpuCores: number;
  memoryGb: number;
}

interface ResourceLimits {
  maxCpuCores: number;
  maxMemoryGb: number;
  hostCpuCores: number;
  hostMemoryGb: number;
}

interface SystemPreferencesResponse {
  ok?: boolean;
  error?: string;
  preferences?: {
    resourceQuotaMode?: ResourceQuotaMode;
    resourceQuota?: ResourceQuotaValue;
    displayScaling?: DisplayScalingMode;
  };
  appliedQuota?: ResourceQuotaValue;
  appliedDisplayScaling?: DisplayScalingMode;
  defaultQuota?: ResourceQuotaValue;
  displayScalingEnvOverride?: string | null;
  restartRequired?: boolean;
  limits?: ResourceLimits;
}

const DEFAULT_LIMITS: ResourceLimits = {
  maxCpuCores: 4,
  maxMemoryGb: 8,
  hostCpuCores: 4,
  hostMemoryGb: 16,
};

const DEFAULT_QUOTA: ResourceQuotaValue = {
  cpuCores: 2,
  memoryGb: 4,
};

export function isHighMemoryUsage(memoryGb: number, hostMemoryGb: number): boolean {
  if (!Number.isFinite(memoryGb) || !Number.isFinite(hostMemoryGb) || hostMemoryGb <= 0) {
    return false;
  }
  return memoryGb > hostMemoryGb * 0.7;
}

export interface ResourcesSettingsSectionProps {
  active: boolean;
  restarting?: boolean;
  onRestartVm?: () => void;
}

export function ResourcesSettingsSection({
  active,
  restarting = false,
  onRestartVm,
}: ResourcesSettingsSectionProps) {
  const { t, tp, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const { notifyWarning } = useActionFeedback();

  const [quotaMode, setQuotaMode] = useState<ResourceQuotaMode>('auto');
  const [cpuCores, setCpuCores] = useState<number>(DEFAULT_QUOTA.cpuCores);
  const [memoryGb, setMemoryGb] = useState<number>(DEFAULT_QUOTA.memoryGb);
  const [appliedQuota, setAppliedQuota] = useState<ResourceQuotaValue>(DEFAULT_QUOTA);
  const [limits, setLimits] = useState<ResourceLimits>(DEFAULT_LIMITS);
  const [displayScaling, setDisplayScaling] = useState<DisplayScalingMode>('auto');
  const [envOverride, setEnvOverride] = useState<string | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [saving, setSaving] = useState(false);
  const prevRestartingRef = useRef(restarting);

  const applyPreferencesPayload = useCallback((data: SystemPreferencesResponse) => {
    if (data.limits) {
      setLimits({
        maxCpuCores: Math.max(1, Math.round(data.limits.maxCpuCores || DEFAULT_LIMITS.maxCpuCores)),
        maxMemoryGb: Math.max(2, Math.round(data.limits.maxMemoryGb || DEFAULT_LIMITS.maxMemoryGb)),
        hostCpuCores: Math.max(1, Math.round(data.limits.hostCpuCores || DEFAULT_LIMITS.hostCpuCores)),
        hostMemoryGb: Math.max(2, Math.round(data.limits.hostMemoryGb || DEFAULT_LIMITS.hostMemoryGb)),
      });
    }
    if (data.preferences) {
      setQuotaMode(data.preferences.resourceQuotaMode === 'manual' ? 'manual' : 'auto');
      if (data.preferences.resourceQuota) {
        setCpuCores(Math.max(1, Math.round(data.preferences.resourceQuota.cpuCores)));
        setMemoryGb(Math.max(2, Math.round(data.preferences.resourceQuota.memoryGb)));
      }
      const nextScaling = data.preferences.displayScaling;
      setDisplayScaling(
        nextScaling === 'hidpi' || nextScaling === 'lodpi' ? nextScaling : 'auto',
      );
    }
    if (data.appliedQuota) {
      setAppliedQuota({
        cpuCores: Math.max(1, Math.round(data.appliedQuota.cpuCores)),
        memoryGb: Math.max(2, Math.round(data.appliedQuota.memoryGb)),
      });
    }
    setEnvOverride(
      typeof data.displayScalingEnvOverride === 'string' && data.displayScalingEnvOverride.trim()
        ? data.displayScalingEnvOverride.trim()
        : null,
    );
    setRestartRequired(Boolean(data.restartRequired));
  }, []);

  const loadPreferences = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/preferences');
      if (!res.ok) return;
      const data = (await res.json()) as SystemPreferencesResponse;
      if (data.ok) {
        applyPreferencesPayload(data);
      }
    } catch {
      // Ignore while booting
    }
  }, [applyPreferencesPayload]);

  useEffect(() => {
    if (!active) return;
    void loadPreferences();
  }, [active, loadPreferences]);

  useEffect(() => {
    const wasRestarting = prevRestartingRef.current;
    prevRestartingRef.current = restarting;
    if (active && wasRestarting && !restarting) {
      void loadPreferences();
    }
  }, [active, loadPreferences, restarting]);

  useEffect(() => {
    if (restartRequired) {
      announce(t('settings.resources.restartNotice'), { politeness: 'polite' });
    }
  }, [announce, restartRequired, t]);

  const savePreferences = useCallback(
    async (patch: {
      resourceQuotaMode?: ResourceQuotaMode;
      resourceQuota?: ResourceQuotaValue;
      displayScaling?: DisplayScalingMode;
    }) => {
      const prevMode = quotaMode;
      const prevCpu = cpuCores;
      const prevMem = memoryGb;
      const prevScaling = displayScaling;

      if (patch.resourceQuotaMode) {
        setQuotaMode(patch.resourceQuotaMode);
      }
      if (patch.resourceQuota) {
        setCpuCores(patch.resourceQuota.cpuCores);
        setMemoryGb(patch.resourceQuota.memoryGb);
      }
      if (patch.displayScaling) {
        setDisplayScaling(patch.displayScaling);
      }

      setSaving(true);
      try {
        const res = await hubFetch('/api/system/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language: locale,
            ...patch,
          }),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as SystemPreferencesResponse;
        if (!data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        applyPreferencesPayload(data);
      } catch (err) {
        setQuotaMode(prevMode);
        setCpuCores(prevCpu);
        setMemoryGb(prevMem);
        setDisplayScaling(prevScaling);
        const formatted = formatUserError(err, {
          fallbackMessage: t('settings.resources.saveError'),
          locale,
        });
        notifyWarning(formatted.summary, formatted.hint || undefined);
      } finally {
        setSaving(false);
      }
    },
    [
      applyPreferencesPayload,
      cpuCores,
      displayScaling,
      locale,
      memoryGb,
      notifyWarning,
      quotaMode,
      t,
    ],
  );

  const maxCpu = Math.max(1, limits.maxCpuCores);
  const maxMem = Math.max(2, limits.maxMemoryGb);
  const clampedCpu = Math.max(1, Math.min(maxCpu, cpuCores));
  const clampedMem = Math.max(2, Math.min(maxMem, memoryGb));
  const highMemoryUsage = isHighMemoryUsage(clampedMem, limits.hostMemoryGb);

  const cpuValueLabel = tp('settings.resources.cpuValue', clampedCpu);
  const appliedCpuLabel = tp('settings.resources.cpuValue', appliedQuota.cpuCores);
  const hostCpuLabel = tp('settings.resources.cpuValue', limits.maxCpuCores);

  const memoryValueLabel = t('settings.resources.memoryValue', { count: clampedMem });
  const appliedMemoryLabel = t('settings.resources.memoryValue', { count: appliedQuota.memoryGb });
  const hostMemoryLabel = t('settings.resources.memoryValue', { count: limits.maxMemoryGb });

  return (
    <div className="hi0-macset__stack" data-section="resources-settings">
      {/* 1. Compute Card */}
      <section className="hi0-macset__section" data-section="compute-resources">
        <h3 className="hi0-macset__section-label">{t('settings.resources.computeSection')}</h3>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row" data-setting-row="allocation-mode">
            <span className="hi0-macset__row-title">{t('settings.resources.allocationMode')}</span>
            <SegmentedControl
              label={t('settings.resources.allocationMode')}
              value={quotaMode}
              options={[
                { value: 'auto', label: t('settings.resources.modeAuto') },
                { value: 'manual', label: t('settings.resources.modeManual') },
              ]}
              onValueChange={(next) => {
                const mode = next as ResourceQuotaMode;
                if (saving || mode === quotaMode) return;
                if (mode === 'auto') {
                  void savePreferences({ resourceQuotaMode: 'auto' });
                } else {
                  void savePreferences({
                    resourceQuotaMode: 'manual',
                    resourceQuota: { cpuCores: clampedCpu, memoryGb: clampedMem },
                  });
                }
              }}
            />
          </div>

          <div className="hi0-macset__row hi0-macset__row--col" data-setting-row="cpu-cores">
            <div className="hi0-macset__slider-head">
              <span className="hi0-macset__row-title">{t('settings.resources.cpuLabel')}</span>
              <span className="hi0-macset__mono hi0-macset__slider-readout">{cpuValueLabel}</span>
            </div>
            <Slider.Root
              className="hi0-macset__radix-slider"
              min={1}
              max={maxCpu}
              step={1}
              disabled={saving || maxCpu <= 1}
              value={[clampedCpu]}
              aria-label={t('settings.resources.cpuLabel')}
              onValueChange={(values) => {
                const next = values[0];
                if (typeof next === 'number' && Number.isFinite(next)) {
                  setQuotaMode('manual');
                  setCpuCores(next);
                }
              }}
              onValueCommit={(values) => {
                const next = values[0];
                if (typeof next === 'number' && Number.isFinite(next)) {
                  void savePreferences({
                    resourceQuotaMode: 'manual',
                    resourceQuota: { cpuCores: next, memoryGb: clampedMem },
                  });
                }
              }}
            >
              <Slider.Track className="hi0-macset__radix-slider-track">
                <Slider.Range className="hi0-macset__radix-slider-range" />
              </Slider.Track>
              <Slider.Thumb
                className="hi0-macset__radix-slider-thumb"
                aria-label={t('settings.resources.cpuLabel')}
                aria-valuetext={cpuValueLabel}
              />
            </Slider.Root>
            <span className="hi0-macset__row-sub hi0-macset__mono">
              {t('settings.resources.cpuMeta', {
                applied: appliedCpuLabel,
                limit: hostCpuLabel,
              })}
            </span>
          </div>

          <div className="hi0-macset__row hi0-macset__row--col" data-setting-row="memory-gb">
            <div className="hi0-macset__slider-head">
              <span className="hi0-macset__row-title">{t('settings.resources.memoryLabel')}</span>
              <span className="hi0-macset__row-right">
                {highMemoryUsage ? (
                  <Badge size="sm" tone="warning" data-testid="memory-high-usage-warning">
                    {t('settings.resources.highUsageWarning')}
                  </Badge>
                ) : null}
                <span className="hi0-macset__mono hi0-macset__slider-readout">
                  {memoryValueLabel}
                </span>
              </span>
            </div>
            <Slider.Root
              className="hi0-macset__radix-slider"
              min={2}
              max={maxMem}
              step={1}
              disabled={saving || maxMem <= 2}
              value={[clampedMem]}
              aria-label={t('settings.resources.memoryLabel')}
              onValueChange={(values) => {
                const next = values[0];
                if (typeof next === 'number' && Number.isFinite(next)) {
                  setQuotaMode('manual');
                  setMemoryGb(next);
                }
              }}
              onValueCommit={(values) => {
                const next = values[0];
                if (typeof next === 'number' && Number.isFinite(next)) {
                  void savePreferences({
                    resourceQuotaMode: 'manual',
                    resourceQuota: { cpuCores: clampedCpu, memoryGb: next },
                  });
                }
              }}
            >
              <Slider.Track className="hi0-macset__radix-slider-track">
                <Slider.Range className="hi0-macset__radix-slider-range" />
              </Slider.Track>
              <Slider.Thumb
                className="hi0-macset__radix-slider-thumb"
                aria-label={t('settings.resources.memoryLabel')}
                aria-valuetext={memoryValueLabel}
              />
            </Slider.Root>
            <span className="hi0-macset__row-sub hi0-macset__mono">
              {t('settings.resources.memoryMeta', {
                applied: appliedMemoryLabel,
                limit: hostMemoryLabel,
              })}
            </span>
          </div>
        </div>
      </section>

      {/* 2. Display Card */}
      <section className="hi0-macset__section" data-section="display-scaling">
        <h3 className="hi0-macset__section-label">{t('settings.resources.displaySection')}</h3>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row" data-setting-row="display-scaling">
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.resources.displayScalingLabel')}
              </span>
              <span className="hi0-macset__row-sub">
                {envOverride
                  ? t('settings.resources.envOverrideNote', { value: envOverride })
                  : t('settings.resources.displayScalingDesc')}
              </span>
            </div>
            <div className="hi0-macset__row-right">
              <SegmentedControl
                label={t('settings.resources.displayScalingLabel')}
                value={displayScaling}
                options={[
                  { value: 'auto', label: t('settings.resources.scalingAuto') },
                  { value: 'hidpi', label: t('settings.resources.scalingHidpi') },
                  { value: 'lodpi', label: t('settings.resources.scalingLodpi') },
                ]}
                onValueChange={(next) => {
                  const mode = next as DisplayScalingMode;
                  if (!saving && mode !== displayScaling) {
                    void savePreferences({ displayScaling: mode });
                  }
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 3. Single Inline Restart Banner */}
      {restartRequired && onRestartVm ? (
        <div className="hi0-macset__restart-banner" data-testid="resources-restart-banner">
          <div className="hi0-macset__restart-banner-copy">
            <Info size={16} aria-hidden="true" className="hi0-macset__restart-banner-icon" />
            <span className="hi0-macset__restart-banner-text">
              {t('settings.resources.restartNotice')}
            </span>
          </div>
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
      ) : null}

      {/* 4. Network & Firewall Card */}
      <NetworkSettingsSection
        active={active}
        restarting={restarting}
        onRestartVm={onRestartVm}
        hideRestartBanner
      />
    </div>
  );
}
