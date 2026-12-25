import {
  Activity,
  AlertTriangle,
  BookOpen,
  Bug,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  Info,
  Mic,
  Moon,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  Shield,
  Sun,
  SunMoon,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { m, useReducedMotion } from 'motion/react';
import { isSettingsRouteId, type SettingsRouteId } from '@hi0/protocol';
import {
  Badge,
  Button,
  ChromeButton,
  Dialog,
  DialogContent,
  motionTokens,
  OverlayDialog,
  RadioGroup,
  SegmentedControl,
  Select,
  useLiveAnnouncer,
} from '../ui';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import { OverlayDragStrip } from '../components/OverlayDragStrip';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { RollingNumber } from '../agent-island';
import { useActionFeedback } from '../lib/action-feedback';
import { formatUserError } from '../lib/error-format';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { hubFetch } from '../lib/hub-auth';
import {
  formatUpdateSpeed,
  openUpdateExternalUrl,
  useInAppUpdater,
  type Hi0UpdateInfo,
} from '../lib/use-in-app-updater';
import { useI18n, type LocaleId, type MessageKey } from '../i18n';
import { usePreferredLiveVoice } from '../managed-agent/live-subtitle-style';
import type { OnboardingSetupStep, ThemePreference } from '../onboarding/Hi0Onboarding';
import { AgentModelsSettingsSection } from './AgentModelsSettingsSection';
import { ConnectorsSettingsSection } from './ConnectorsSettingsSection';
import { DiagnosticsSettingsSection } from './DiagnosticsSettingsSection';
import { HI0_DOCS_URL, HI0_ISSUES_URL } from './diagnostics-helpers';
import { ExternalAgentAccessRow } from './ExternalAgentAccessRow';
import { NetworkSettingsSection } from './NetworkSettingsSection';
import { VoiceAndOrbSettingsSection } from './VoiceAndOrbSettingsSection';
import { WallpaperSettingsSection } from './WallpaperSettingsSection';
import { UninstallSection } from './UninstallSection';
import thirdPartyNoticesRaw from '../../../../THIRD_PARTY_NOTICES.md?raw';
import './settings-macos.css';

const HI0_OS_VERSION = '0.4.0';

export type { SettingsRouteId };

export interface RuntimeResourcesInfo {
  cpuCores: number;
  memoryTotalMb: number;
  memoryAvailableMb: number;
  diskTotalGb: number;
  diskFreeGb: number;
}

export interface RuntimeGpuInfo {
  mode: string;
  available: boolean;
  active: boolean;
  backend: string;
  cudaAvailable?: boolean;
  adapter?: string | null;
  chromiumGpu?: boolean;
  fallbackActive?: boolean;
  reason?: string;
}

const ROUTE_TITLE_KEYS: Record<SettingsRouteId, MessageKey> = {
  general: 'settings.route.general',
  'general/about': 'settings.about.rowTitleUnified',
  'general/diagnostics': 'settings.route.generalDiagnostics',
  'general/licenses': 'settings.route.generalLicenses',
  'general/maintenance': 'settings.route.generalMaintenance',
  appearance: 'settings.appearance.rowTitleUnified',
  voice: 'settings.voice.rowTitleShort',
  agent: 'settings.section.models',
  connectors: 'settings.connectors.rowTitle',
  mcp: 'settings.cat.mcp',
  network: 'settings.route.network',
};

export function resolveVisibleRoute(target: SettingsRouteId | string | undefined): SettingsRouteId {
  if (isSettingsRouteId(target)) {
    return target;
  }
  return 'general';
}

function isDetailSettingsRoute(route: SettingsRouteId): boolean {
  return (
    route.includes('/') ||
    route === 'appearance' ||
    route === 'voice' ||
    route === 'connectors' ||
    route === 'network'
  );
}

export interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requestedRoute?: { route: SettingsRouteId; seq: number } | null;
  theme: 'light' | 'dark';
  themePreference?: ThemePreference;
  onThemeChange: (next: 'light' | 'dark') => void;
  onThemePreferenceChange?: (next: ThemePreference) => void;
  customWallpaperUrl: string | null;
  uploadingWallpaper: boolean;
  onUploadWallpaper: (file: File | undefined) => void;
  onRemoveCustomWallpaper: () => void;
  restarting?: boolean;
  onRestartVm?: () => void;
  resetting: boolean;
  onResetVm: () => void;
  workspaceDir?: string;
  egressMode?: 'all' | 'allowlist' | 'none';
  vmResources?: RuntimeResourcesInfo | null;
  vmGpu?: RuntimeGpuInfo | null;
  onAgentChanged?: () => void;
  onOpenMcpConnect?: () => void;
  onOpenOnboarding?: (step: OnboardingSetupStep) => void;
  onReplayVoiceBootstrap?: () => void;
  onOpenSpaceFinder?: () => void;
  onChangeSpaceDir?: () => void;
  initialUpdateInfo?: Hi0UpdateInfo | null;
  onUpdateInfoChange?: (info: Hi0UpdateInfo | null) => void;
  onUninstalled?: (opts: { removedRuntime: boolean; removedAppData: boolean }) => void;
}

export function SettingsModal({
  open,
  onOpenChange,
  requestedRoute = null,
  theme,
  themePreference,
  onThemeChange,
  onThemePreferenceChange,
  customWallpaperUrl,
  uploadingWallpaper,
  onUploadWallpaper,
  onRemoveCustomWallpaper,
  restarting = false,
  onRestartVm,
  resetting,
  onResetVm,
  workspaceDir = '',
  egressMode = 'all',
  onAgentChanged,
  onOpenMcpConnect,
  onOpenSpaceFinder,
  onChangeSpaceDir,
  initialUpdateInfo = null,
  onUpdateInfoChange,
  onUninstalled,
}: SettingsModalProps) {
  const { t, locale, setLocale, locales } = useI18n();
  const { announce } = useLiveAnnouncer();
  const { notifyWarning } = useActionFeedback();
  const preferredVoice = usePreferredLiveVoice();
  const [route, setRoute] = useState<SettingsRouteId>(() =>
    resolveVisibleRoute(requestedRoute?.route),
  );
  const [savingLang, setSavingLang] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [clearBrowserConfirmOpen, setClearBrowserConfirmOpen] = useState(false);
  const [clearingBrowserData, setClearingBrowserData] = useState(false);
  const [browserClearStatus, setBrowserClearStatus] = useState<'idle' | 'done' | 'error'>('idle');
  const [updateInfo, setUpdateInfo] = useState<Hi0UpdateInfo | null>(initialUpdateInfo);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [connectedConnectorsCount, setConnectedConnectorsCount] = useState(0);
  const reducedMotion = useReducedMotion() ?? false;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const clearBrowserTriggerRef = useRef<HTMLButtonElement | null>(null);
  const resetTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!requestedRoute) return;
    setRoute(resolveVisibleRoute(requestedRoute.route));
  }, [requestedRoute]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [route, open]);

  useEffect(() => {
    if (initialUpdateInfo) {
      setUpdateInfo((prev) => prev ?? initialUpdateInfo);
    }
  }, [initialUpdateInfo]);

  const refreshConnectorsCount = useCallback(async () => {
    try {
      const res = await hubFetch('/api/connectors/status');
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        github?: { connected?: boolean };
        slack?: { connected?: boolean };
        telegram?: { connected?: boolean };
      } | null;
      if (!data?.ok) return;
      const count =
        (data.github?.connected ? 1 : 0) +
        (data.slack?.connected ? 1 : 0) +
        (data.telegram?.connected ? 1 : 0);
      setConnectedConnectorsCount(count);
    } catch {
      // Ignore offline/bootstrap transient status fetch errors
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshConnectorsCount();
  }, [open, refreshConnectorsCount]);

  const {
    updater: inAppUpdater,
    canSelfUpdate: hubSelfUpdate,
    startDownload: startInAppUpdate,
    applyAndRestart: applyInAppUpdate,
  } = useInAppUpdater(open);

  const handleCheckUpdate = useCallback(
    async (force = false) => {
      setCheckingUpdate(true);
      try {
        const res = await hubFetch(`/api/system/update-check${force ? '?force=1' : ''}`);
        if (res.ok) {
          const data = (await res.json()) as Hi0UpdateInfo;
          setUpdateInfo(data);
          onUpdateInfoChange?.(data);
        } else if (force) {
          notifyWarning(t('feedback.updateCheckFailed'), t('desktop.error.serviceUnavailable'));
        }
      } catch {
        if (force) {
          notifyWarning(t('feedback.updateCheckFailed'), t('desktop.error.serviceUnavailable'));
        }
      } finally {
        setCheckingUpdate(false);
      }
    },
    [notifyWarning, onUpdateInfoChange, t],
  );

  useEffect(() => {
    if (!open || updateInfo) return;
    void handleCheckUpdate(false);
  }, [open, updateInfo, handleCheckUpdate]);

  useEscapeLayer(
    open && clearBrowserConfirmOpen,
    ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM,
    () => {
      if (!clearingBrowserData) setClearBrowserConfirmOpen(false);
    },
  );
  useEscapeLayer(
    open && resetConfirmOpen,
    ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM,
    () => {
      if (!resetting) setResetConfirmOpen(false);
    },
  );
  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => onOpenChange(false));

  useEffect(() => {
    if (!open) {
      setResetConfirmOpen(false);
      setClearBrowserConfirmOpen(false);
      setBrowserClearStatus('idle');
    }
  }, [open]);

  const currentRoute = route;
  const isDetailRoute = isDetailSettingsRoute(currentRoute);
  const backTargetRoute: SettingsRouteId =
    currentRoute === 'general/diagnostics' || currentRoute === 'general/licenses'
      ? 'general/about'
      : 'general';
  const backTargetLabel =
    backTargetRoute === 'general/about'
      ? t('settings.about.rowTitleUnified')
      : t('settings.unifiedTitle');

  const navigate = useCallback((next: SettingsRouteId) => {
    setRoute(resolveVisibleRoute(next));
  }, []);

  const effectiveThemePref: ThemePreference = themePreference ?? theme;
  const themeLabel =
    effectiveThemePref === 'light'
      ? t('settings.appearance.light')
      : effectiveThemePref === 'dark'
        ? t('settings.appearance.dark')
        : t('settings.appearance.auto');
  const activeLanguageLabel =
    locales.find((opt) => opt.id === locale)?.autonym ?? locale;

  const applyThemePref = (next: ThemePreference) => {
    if (onThemePreferenceChange) {
      onThemePreferenceChange(next);
    } else if (next === 'light' || next === 'dark') {
      onThemeChange(next);
    }
  };

  const handleSelectLanguage = async (nextLocale: LocaleId) => {
    const prevLocale = locale;
    setSavingLang(true);
    try {
      await setLocale(nextLocale, { persist: false });
      const res = await hubFetch('/api/system/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: nextLocale }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false) {
        await setLocale(prevLocale, { persist: false });
        notifyWarning(
          t('feedback.languageSaveFailed'),
          formatUserError(data?.error, {
            fallbackMessage: t('desktop.error.serviceUnavailable'),
            locale: prevLocale,
          }).summary,
        );
      }
    } catch (err) {
      await setLocale(prevLocale, { persist: false });
      notifyWarning(
        t('feedback.languageSaveFailed'),
        formatUserError(err, {
          fallbackMessage: t('desktop.error.serviceUnavailable'),
          locale: prevLocale,
        }).summary,
      );
    } finally {
      setSavingLang(false);
    }
  };

  const handleClearBrowserData = async () => {
    setClearingBrowserData(true);
    setBrowserClearStatus('idle');
    announce(t('settings.general.clearingBrowserData'), { politeness: 'polite' });
    try {
      const res = await hubFetch('/api/browser/clear-data', { method: 'POST' });
      const data = (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean };
      if (!res.ok || !data.ok) {
        setBrowserClearStatus('error');
        announce(t('settings.general.browserDataClearError'), { politeness: 'assertive' });
        return;
      }
      setClearBrowserConfirmOpen(false);
      setBrowserClearStatus('done');
      announce(t('settings.general.browserDataCleared'), { politeness: 'polite' });
      window.setTimeout(() => setBrowserClearStatus('idle'), 2600);
    } catch {
      setBrowserClearStatus('error');
      announce(t('settings.general.browserDataClearError'), { politeness: 'assertive' });
    } finally {
      setClearingBrowserData(false);
    }
  };

  const hasAvailableUpdate = Boolean(
    updateInfo?.updateAvailable && updateInfo.latestVersion,
  );

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {typeof document !== 'undefined' ? (
        createPortal(<OverlayDragStrip zIndex={4452} />, document.body)
      ) : (
        <OverlayDragStrip zIndex={4452} />
      )}
      <DialogContent
        layout="sheet"
        hideHeader
        title={t('settings.dialogAria')}
        aria-label={t('settings.dialogAria')}
        overlayClassName="hi0-macset-backdrop"
        className="hi0-macset-shell"
        onEscapeKeyDown={(ev) => ev.preventDefault()}
        onPointerDownOutside={(ev) => {
          const target = (ev.detail?.originalEvent?.target ?? ev.target) as HTMLElement | null;
          if (
            target?.closest?.('.hi0-overlay-drag-strip') ||
            target?.closest?.('.hi0-stmp__popover')
          ) {
            ev.preventDefault();
          }
        }}
        onInteractOutside={(ev) => {
          const target = (ev.detail?.originalEvent?.target ?? ev.target) as HTMLElement | null;
          if (target?.closest?.('.hi0-stmp__popover')) {
            ev.preventDefault();
          }
        }}
      >
        <div className="hi0-macset">
          {/* Unified Single-Column Material Design 3 Preferences Sheet */}
          <div className="hi0-macset__main">
            <header className="hi0-macset__topbar">
              {isDetailRoute ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="hi0-macset__back-crumb"
                  onClick={() => setRoute(backTargetRoute)}
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                  <span>{backTargetLabel}</span>
                </Button>
              ) : null}
              <h2 className="hi0-macset__title">
                {isDetailRoute ? t(ROUTE_TITLE_KEYS[currentRoute]) : t('settings.unifiedTitle')}
              </h2>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                className="hi0-macset__close"
                aria-label={t('settings.closeAria')}
                onClick={() => onOpenChange(false)}
              >
                <X size={15} aria-hidden="true" />
              </Button>
            </header>

            <div className="hi0-macset__scroll" ref={scrollRef}>
              <SurfaceErrorBoundary
                surfaceName={
                  isDetailRoute ? t(ROUTE_TITLE_KEYS[currentRoute]) : t('settings.unifiedTitle')
                }
                resetKey={currentRoute}
              >
                <div
                  key={isDetailRoute ? currentRoute : 'unified'}
                  className="hi0-macset__stack hi0-macset__stack--enter"
                >
                  {!isDetailRoute ? (
                    <>
                      {/* 1. Models & Services */}
                      <section className="hi0-macset__section">
                        <h3 className="hi0-macset__section-label">
                          {t('settings.section.models')}
                        </h3>
                        <SurfaceErrorBoundary
                          surfaceName={t('settings.section.models')}
                          resetKey={currentRoute}
                        >
                          <AgentModelsSettingsSection
                            active={open && !isDetailRoute}
                            onChanged={onAgentChanged}
                          />
                        </SurfaceErrorBoundary>
                      </section>

                      {/* 2. Preferences & Connections */}
                      <section className="hi0-macset__section">
                        <h3 className="hi0-macset__section-label">
                          {t('settings.section.preferences')}
                        </h3>
                        <SurfaceErrorBoundary
                          surfaceName={t('settings.section.preferences')}
                          resetKey={currentRoute}
                        >
                          <div className="hi0-macset__group">
                            <ChromeButton
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="appearance"
                              onClick={() => navigate('appearance')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Palette size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.appearance.rowTitleUnified')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.appearance.rowDescUnified')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                <span>
                                  {themeLabel} · {activeLanguageLabel}
                                </span>
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>

                            <ChromeButton
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="voice"
                              onClick={() => navigate('voice')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Mic size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.voice.rowTitleShort')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.voice.rowDescShort')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                <span>{preferredVoice}</span>
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>

                            <ChromeButton
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="connectors"
                              onClick={() => navigate('connectors')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Plug size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.connectors.rowTitle')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.connectors.rowDesc')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                {connectedConnectorsCount > 0 ? (
                                  <Badge size="sm" tone="success">
                                    {t('settings.connectors.connectedCountBadge', {
                                      count: connectedConnectorsCount,
                                    })}
                                  </Badge>
                                ) : (
                                  <span>{t('settings.connectors.notConnected')}</span>
                                )}
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>

                            <ExternalAgentAccessRow
                              active={open && !isDetailRoute}
                              onChanged={onAgentChanged}
                            />
                          </div>
                        </SurfaceErrorBoundary>
                      </section>

                      {/* 3. System (4 crisp M3 rows: Workspace, Network & Firewall, Maintenance, About Hi0) */}
                      <section className="hi0-macset__section">
                        <h3 className="hi0-macset__section-label">
                          {t('settings.section.system')}
                        </h3>
                        <SurfaceErrorBoundary
                          surfaceName={t('settings.section.system')}
                          resetKey={currentRoute}
                        >
                          <div className="hi0-macset__group">
                            {workspaceDir ? (
                              <div className="hi0-macset__row">
                                <div className="hi0-macset__row-left">
                                  <span className="hi0-macset__row-icon" aria-hidden="true">
                                    <FolderOpen size={17} strokeWidth={1.9} />
                                  </span>
                                  <div className="hi0-macset__row-text">
                                    <span className="hi0-macset__row-title">
                                      {t('settings.general.workspaceFolder')}
                                    </span>
                                    <span
                                      className="hi0-macset__row-sub hi0-macset__mono hi0-macset__workspace-path"
                                      title={workspaceDir}
                                    >
                                      {workspaceDir}
                                    </span>
                                  </div>
                                </div>
                                <div className="hi0-macset__row-right">
                                  {onOpenSpaceFinder ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={onOpenSpaceFinder}
                                    >
                                      {t('settings.general.openFolder')}
                                    </Button>
                                  ) : null}
                                  {onChangeSpaceDir &&
                                  typeof window !== 'undefined' &&
                                  typeof window.hi0Native?.pickFolder === 'function' ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={onChangeSpaceDir}
                                    >
                                      {t('settings.general.changeFolder')}
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            ) : null}

                            <ChromeButton
                              type="button"
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="network"
                              onClick={() => navigate('network')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Shield size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.cat.network')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.network.desc')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                <span>
                                  {egressMode === 'none'
                                    ? t('settings.network.modeNone')
                                    : egressMode === 'allowlist'
                                      ? t('settings.network.modeAllowlist')
                                      : t('settings.network.modeAll')}
                                </span>
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>

                            <ChromeButton
                              type="button"
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="general/maintenance"
                              onClick={() => navigate('general/maintenance')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Wrench size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.general.maintenanceTitle')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.general.maintenanceDesc')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>

                            <ChromeButton
                              className="hi0-macset__row hi0-macset__row--drill"
                              data-route-link="general/about"
                              onClick={() => navigate('general/about')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Info size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.about.rowTitleUnified')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.about.rowDescUnified')}
                                  </span>
                                </span>
                              </span>
                              <span className="hi0-macset__row-right">
                                {hasAvailableUpdate && updateInfo?.latestVersion ? (
                                  <Badge size="sm" tone="info">
                                    {t('settings.update.availableVersion', {
                                      version: updateInfo.latestVersion,
                                    })}
                                  </Badge>
                                ) : (
                                  <span className="hi0-macset__mono">v{HI0_OS_VERSION}</span>
                                )}
                                <ChevronRight size={15} aria-hidden="true" />
                              </span>
                            </ChromeButton>
                          </div>
                        </SurfaceErrorBoundary>
                      </section>
                    </>
                  ) : null}

                  {/* Network & Firewall */}
                  {currentRoute === 'network' ? (
                    <NetworkSettingsSection
                      active={open && currentRoute === 'network'}
                      restarting={restarting}
                      onRestartVm={onRestartVm}
                    />
                  ) : null}

                  {/* Reset & Maintenance (4 aligned rows, zero developer voice-replay bloat) */}
                  {currentRoute === 'general/maintenance' ? (
                    <section className="hi0-macset__section" data-section="general-maintenance">
                      <div className="hi0-macset__group">
                        <div className="hi0-macset__row">
                          <div className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <Globe size={17} strokeWidth={1.9} />
                            </span>
                            <div className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.general.browserData')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.general.browserDataDesc')}
                              </span>
                            </div>
                          </div>
                          <div className="hi0-macset__row-right">
                            <Button
                              ref={clearBrowserTriggerRef}
                              size="sm"
                              variant={browserClearStatus === 'done' ? 'secondary' : 'danger'}
                              disabled={clearingBrowserData || resetting || restarting}
                              aria-haspopup="dialog"
                              aria-expanded={clearBrowserConfirmOpen}
                              onClick={() => {
                                setBrowserClearStatus('idle');
                                setClearBrowserConfirmOpen((prev) => !prev);
                              }}
                            >
                              {browserClearStatus === 'done' ? (
                                <Check size={13} aria-hidden="true" />
                              ) : null}
                              <span>
                                {clearingBrowserData
                                  ? t('settings.general.clearingBrowserData')
                                  : browserClearStatus === 'done'
                                    ? t('settings.general.browserDataCleared')
                                    : browserClearStatus === 'error'
                                      ? t('settings.general.browserDataClearError')
                                      : t('settings.general.clearBrowserDataButton')}
                              </span>
                            </Button>
                          </div>
                        </div>

                        <OverlayDialog
                          open={clearBrowserConfirmOpen}
                          onOpenChange={(nextOpen) => {
                            if (!clearingBrowserData) setClearBrowserConfirmOpen(nextOpen);
                          }}
                          role="alertdialog"
                          aria-labelledby="hi0-clear-browser-confirm-title"
                          aria-describedby="hi0-clear-browser-confirm-desc"
                          returnFocusRef={clearBrowserTriggerRef}
                          asChild
                        >
                          <m.div
                            key="overlay-clear-browser-confirm"
                            className="hi0-macset__confirm-overlay arc-ui"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
                            onPointerDown={(ev) => {
                              if (ev.target === ev.currentTarget && !clearingBrowserData) {
                                setClearBrowserConfirmOpen(false);
                              }
                            }}
                          >
                            <m.div
                              className="hi0-macset__confirm-dialog hi0-macset__inline-confirm"
                              initial={
                                reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }
                              }
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                              exit={
                                reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }
                              }
                              transition={
                                reducedMotion
                                  ? { duration: 0 }
                                  : {
                                      default: motionTokens.spring.smooth,
                                      opacity: {
                                        duration: motionTokens.duration.fast,
                                        ease: [...motionTokens.ease.enter],
                                      },
                                    }
                              }
                            >
                              <div className="hi0-macset__inline-confirm-head">
                                <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
                                  <AlertTriangle size={15} />
                                </span>
                                <div className="hi0-macset__inline-confirm-copy">
                                  <strong
                                    id="hi0-clear-browser-confirm-title"
                                    className="hi0-macset__inline-confirm-title"
                                  >
                                    {t('settings.general.clearBrowserConfirmTitle')}
                                  </strong>
                                  <p
                                    id="hi0-clear-browser-confirm-desc"
                                    className="hi0-macset__inline-confirm-desc"
                                  >
                                    {t('settings.general.clearBrowserConfirmWarning')}
                                  </p>
                                </div>
                              </div>
                              <div className="hi0-macset__inline-confirm-actions">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={clearingBrowserData}
                                  onClick={() => setClearBrowserConfirmOpen(false)}
                                >
                                  {t('common.cancel')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="danger"
                                  loading={clearingBrowserData}
                                  onClick={() => void handleClearBrowserData()}
                                >
                                  <Trash2 size={13} aria-hidden="true" />
                                  <span>{t('settings.general.clearBrowserConfirmAction')}</span>
                                </Button>
                              </div>
                            </m.div>
                          </m.div>
                        </OverlayDialog>

                        {onRestartVm ? (
                          <div className="hi0-macset__row">
                            <div className="hi0-macset__row-left">
                              <span className="hi0-macset__row-icon" aria-hidden="true">
                                <RefreshCw size={17} strokeWidth={1.9} />
                              </span>
                              <div className="hi0-macset__row-text">
                                <span className="hi0-macset__row-title">
                                  {t('settings.general.restartContainer')}
                                </span>
                                <span className="hi0-macset__row-sub">
                                  {t('settings.general.restartContainerDesc')}
                                </span>
                              </div>
                            </div>
                            <div className="hi0-macset__row-right">
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={restarting}
                                disabled={resetting || restarting}
                                onClick={() => {
                                  setResetConfirmOpen(false);
                                  onRestartVm();
                                }}
                              >
                                <span>
                                  {restarting
                                    ? t('settings.general.restarting')
                                    : t('settings.general.restartButton')}
                                </span>
                              </Button>
                            </div>
                          </div>
                        ) : null}

                        <div className="hi0-macset__row">
                          <div className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <RotateCcw size={17} strokeWidth={1.9} />
                            </span>
                            <div className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.general.resetContainer')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.general.resetContainerDesc')}
                              </span>
                            </div>
                          </div>
                          <div className="hi0-macset__row-right">
                            <Button
                              ref={resetTriggerRef}
                              size="sm"
                              variant="danger"
                              disabled={resetting || restarting}
                              aria-haspopup="dialog"
                              aria-expanded={resetConfirmOpen}
                              onClick={() => setResetConfirmOpen((prev) => !prev)}
                            >
                              <span>
                                {resetting
                                  ? t('settings.general.resetting')
                                  : t('settings.general.resetButton')}
                              </span>
                            </Button>
                          </div>
                        </div>

                        <OverlayDialog
                          open={resetConfirmOpen}
                          onOpenChange={(nextOpen) => {
                            if (!resetting) setResetConfirmOpen(nextOpen);
                          }}
                          role="alertdialog"
                          aria-labelledby="hi0-reset-confirm-title"
                          aria-describedby="hi0-reset-confirm-desc"
                          returnFocusRef={resetTriggerRef}
                          asChild
                        >
                          <m.div
                            key="overlay-reset-confirm"
                            className="hi0-macset__confirm-overlay arc-ui"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
                            onPointerDown={(ev) => {
                              if (ev.target === ev.currentTarget && !resetting) {
                                setResetConfirmOpen(false);
                              }
                            }}
                          >
                            <m.div
                              className="hi0-macset__confirm-dialog hi0-macset__inline-confirm"
                              initial={
                                reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }
                              }
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                              exit={
                                reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }
                              }
                              transition={
                                reducedMotion
                                  ? { duration: 0 }
                                  : {
                                      default: motionTokens.spring.smooth,
                                      opacity: {
                                        duration: motionTokens.duration.fast,
                                        ease: [...motionTokens.ease.enter],
                                      },
                                    }
                              }
                            >
                              <div className="hi0-macset__inline-confirm-head">
                                <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
                                  <AlertTriangle size={15} />
                                </span>
                                <div className="hi0-macset__inline-confirm-copy">
                                  <strong
                                    id="hi0-reset-confirm-title"
                                    className="hi0-macset__inline-confirm-title"
                                  >
                                    {t('settings.general.resetConfirmTitle')}
                                  </strong>
                                  <p
                                    id="hi0-reset-confirm-desc"
                                    className="hi0-macset__inline-confirm-desc"
                                  >
                                    {t('settings.general.resetConfirmWarning')}
                                  </p>
                                </div>
                              </div>
                              <div className="hi0-macset__inline-confirm-actions">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={resetting}
                                  onClick={() => setResetConfirmOpen(false)}
                                >
                                  {t('common.cancel')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="danger"
                                  loading={resetting}
                                  onClick={() => {
                                    setResetConfirmOpen(false);
                                    onResetVm();
                                  }}
                                >
                                  <RotateCcw size={13} aria-hidden="true" />
                                  <span>{t('settings.general.resetConfirmAction')}</span>
                                </Button>
                              </div>
                            </m.div>
                          </m.div>
                        </OverlayDialog>

                        <UninstallSection
                          disabled={resetting || restarting}
                          onUninstalled={onUninstalled}
                        />
                      </div>
                    </section>
                  ) : null}

                  {/* Diagnostics */}
                  {currentRoute === 'general/diagnostics' ? (
                    <DiagnosticsSettingsSection
                      active={open && currentRoute === 'general/diagnostics'}
                      onOpenMcpSettings={onOpenMcpConnect ?? (() => setRoute('general'))}
                    />
                  ) : null}

                  {/* Unified About Hi0 (Software Update + Diagnostics + Licenses + Docs & Issue Feedback) */}
                  {currentRoute === 'general/about' ? (
                    <>
                      <div className="hi0-macset__about-hero">
                        <Hi0ComputerMark style={{ height: 56, width: 56 }} />
                        <div className="hi0-macset__about-name">Hi0 Computer</div>
                        <div className="hi0-macset__about-ver">
                          <span className="hi0-macset__mono">v{HI0_OS_VERSION}</span>
                          <Badge size="sm" tone="info">
                            {t('settings.about.betaTag')}
                          </Badge>
                        </div>
                      </div>

                      <div className="hi0-macset__group">
                        {(() => {
                          const canSelf = Boolean(updateInfo?.canSelfUpdate || hubSelfUpdate);
                          const upPhase = inAppUpdater?.phase ?? 'idle';
                          const upBusy =
                            upPhase === 'downloading' ||
                            upPhase === 'verifying' ||
                            upPhase === 'applying';
                          const upSpeed = inAppUpdater
                            ? formatUpdateSpeed(inAppUpdater.speedBps)
                            : '';
                          const statusText = checkingUpdate
                            ? t('settings.update.checking')
                            : upPhase === 'downloading'
                              ? upSpeed
                                ? t('settings.update.downloadingSpeed', {
                                    percent: inAppUpdater?.percent ?? 0,
                                    speed: upSpeed,
                                  })
                                : t('settings.update.downloading', {
                                    percent: inAppUpdater?.percent ?? 0,
                                  })
                              : upPhase === 'verifying'
                                ? t('settings.update.verifying')
                                : upPhase === 'ready_to_restart'
                                  ? t('settings.update.readyVersion', {
                                      version:
                                        inAppUpdater?.targetVersion ??
                                        updateInfo?.latestVersion ??
                                        '',
                                    })
                                  : upPhase === 'applying'
                                    ? t('settings.update.restarting')
                                    : upPhase === 'error'
                                      ? formatUserError(inAppUpdater?.error, {
                                          fallbackMessage: t('settings.update.failed'),
                                          locale,
                                        }).summary
                                      : updateInfo?.updateAvailable && updateInfo.latestVersion
                                        ? t('settings.update.availableVersion', {
                                            version: updateInfo.latestVersion,
                                          })
                                        : updateInfo?.ok
                                          ? t('settings.update.upToDateVersion', {
                                              version: updateInfo.currentVersion,
                                            })
                                          : `v${updateInfo?.currentVersion ?? HI0_OS_VERSION}`;
                          return (
                            <div className="hi0-macset__row hi0-macset__row--update">
                              <div className="hi0-macset__update-main">
                                <div className="hi0-macset__row-left">
                                  <span className="hi0-macset__row-icon" aria-hidden="true">
                                    <RefreshCw size={17} strokeWidth={1.9} />
                                  </span>
                                  <div className="hi0-macset__row-text">
                                    <span className="hi0-macset__row-title">
                                      {t('settings.update.title')}
                                    </span>
                                    <span className="hi0-macset__row-sub hi0-macset__mono">
                                      {statusText}
                                    </span>
                                  </div>
                                </div>
                                <div className="hi0-macset__row-right">
                                  {canSelf && upPhase === 'ready_to_restart' ? (
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      onClick={() => void applyInAppUpdate()}
                                    >
                                      {t('settings.update.restartAction')}
                                    </Button>
                                  ) : canSelf && upPhase === 'error' && inAppUpdater?.retryable ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() => {
                                        if (inAppUpdater.stagedAppPath) {
                                          void applyInAppUpdate();
                                        } else if (updateInfo) {
                                          void startInAppUpdate(updateInfo);
                                        } else {
                                          void handleCheckUpdate(true);
                                        }
                                      }}
                                    >
                                      {t('errorBoundary.retry')}
                                    </Button>
                                  ) : hasAvailableUpdate && updateInfo ? (
                                    canSelf ? (
                                      <ChromeButton
                                        type="button"
                                        className="hi0-update-progress-btn"
                                        data-busy={upBusy}
                                        disabled={upBusy}
                                        onClick={() => void startInAppUpdate(updateInfo)}
                                      >
                                        {upBusy ? (
                                          <m.span
                                            className="hi0-update-progress-btn__fill"
                                            initial={false}
                                            animate={{
                                              scaleX:
                                                upPhase === 'downloading'
                                                  ? Math.max(
                                                      0.06,
                                                      Math.min(
                                                        1,
                                                        (inAppUpdater?.percent ?? 0) / 100,
                                                      ),
                                                    )
                                                  : 1,
                                            }}
                                            transition={
                                              reducedMotion
                                                ? { duration: 0.08 }
                                                : { type: 'spring', stiffness: 240, damping: 28 }
                                            }
                                            aria-hidden="true"
                                          />
                                        ) : null}
                                        <span
                                          className={
                                            upBusy
                                              ? 'hi0-update-progress-btn__label hi0-shimmer-text'
                                              : 'hi0-update-progress-btn__label'
                                          }
                                        >
                                          {upPhase === 'downloading' ? (
                                            (() => {
                                              const slot = '__HI0_PERCENT__';
                                              const [prefix, suffix = ''] = t(
                                                'settings.update.updatingProgress',
                                                { percent: slot },
                                              ).split(slot);
                                              return (
                                                <>
                                                  {prefix}
                                                  <RollingNumber
                                                    value={`${inAppUpdater?.percent ?? 0}%`}
                                                  />
                                                  {suffix}
                                                </>
                                              );
                                            })()
                                          ) : upBusy ? (
                                            t('settings.update.verifying')
                                          ) : (
                                            t('settings.update.updateNow')
                                          )}
                                        </span>
                                      </ChromeButton>
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        onClick={() =>
                                          void openUpdateExternalUrl(
                                            updateInfo.downloadUrl || updateInfo.releaseUrl,
                                          )
                                        }
                                      >
                                        {t('settings.update.downloadAction')}
                                      </Button>
                                    )
                                  ) : (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={checkingUpdate}
                                      onClick={() => void handleCheckUpdate(true)}
                                    >
                                      {t('settings.update.checkAction')}
                                    </Button>
                                  )}
                                </div>
                              </div>
                              {upPhase === 'error' && inAppUpdater?.errorDetail ? (
                                <TechnicalDetailsDisclosure
                                  compact
                                  details={inAppUpdater.errorDetail}
                                />
                              ) : null}
                              {hasAvailableUpdate && updateInfo?.notes ? (
                                <div className="hi0-macset__update-notes">{updateInfo.notes}</div>
                              ) : null}
                            </div>
                          );
                        })()}

                        <ChromeButton
                          type="button"
                          className="hi0-macset__row hi0-macset__row--drill"
                          data-route-link="general/diagnostics"
                          onClick={() => navigate('general/diagnostics')}
                        >
                          <span className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <Activity size={17} strokeWidth={1.9} />
                            </span>
                            <span className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.general.diagnostics')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.general.diagnosticsDesc')}
                              </span>
                            </span>
                          </span>
                          <span className="hi0-macset__row-right">
                            <ChevronRight size={15} aria-hidden="true" />
                          </span>
                        </ChromeButton>

                        <ChromeButton
                          type="button"
                          className="hi0-macset__row hi0-macset__row--drill"
                          data-route-link="general/licenses"
                          onClick={() => navigate('general/licenses')}
                        >
                          <span className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <FileText size={17} strokeWidth={1.9} />
                            </span>
                            <span className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.about.openSourceLicenses')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.about.openSourceLicensesDesc')}
                              </span>
                            </span>
                          </span>
                          <span className="hi0-macset__row-right">
                            <ChevronRight size={15} aria-hidden="true" />
                          </span>
                        </ChromeButton>

                        <ChromeButton
                          type="button"
                          className="hi0-macset__row hi0-macset__row--drill"
                          onClick={() => void openUpdateExternalUrl(HI0_DOCS_URL)}
                        >
                          <span className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <BookOpen size={17} strokeWidth={1.9} />
                            </span>
                            <span className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.support.documentation')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.support.documentationDesc')}
                              </span>
                            </span>
                          </span>
                          <span className="hi0-macset__row-right">
                            <ExternalLink size={15} aria-hidden="true" />
                          </span>
                        </ChromeButton>

                        <ChromeButton
                          type="button"
                          className="hi0-macset__row hi0-macset__row--drill"
                          onClick={() => void openUpdateExternalUrl(HI0_ISSUES_URL)}
                        >
                          <span className="hi0-macset__row-left">
                            <span className="hi0-macset__row-icon" aria-hidden="true">
                              <Bug size={17} strokeWidth={1.9} />
                            </span>
                            <span className="hi0-macset__row-text">
                              <span className="hi0-macset__row-title">
                                {t('settings.support.reportIssue')}
                              </span>
                              <span className="hi0-macset__row-sub">
                                {t('settings.support.reportIssueDesc')}
                              </span>
                            </span>
                          </span>
                          <span className="hi0-macset__row-right">
                            <ExternalLink size={15} aria-hidden="true" />
                          </span>
                        </ChromeButton>
                      </div>
                    </>
                  ) : null}

                  {/* Open Source Licenses */}
                  {currentRoute === 'general/licenses' ? (
                    <div className="hi0-macset__group hi0-macset__notice-card">
                      <pre className="hi0-macset__notice-pre">{thirdPartyNoticesRaw}</pre>
                    </div>
                  ) : null}

                  {/* ==================== Appearance, Language & Wallpaper ==================== */}
                  {currentRoute === 'appearance' ? (
                    <>
                      <section className="hi0-macset__section">
                        <h3 className="hi0-macset__section-label">
                          {t('settings.general.language')}
                        </h3>
                        <div className="hi0-macset__group">
                          <div className="hi0-macset__row" data-setting-row="language">
                            <div className="hi0-macset__row-left">
                              <span className="hi0-macset__row-icon" aria-hidden="true">
                                <Globe size={17} strokeWidth={1.9} />
                              </span>
                              <div className="hi0-macset__row-text">
                                <span className="hi0-macset__row-title">
                                  {t('settings.general.language')}
                                </span>
                              </div>
                            </div>
                            <div className="hi0-macset__row-right">
                              {locales.length <= 3 ? (
                                <SegmentedControl
                                  label={t('settings.general.language')}
                                  value={locale}
                                  options={locales.map((opt) => ({
                                    value: opt.id,
                                    label: opt.autonym,
                                  }))}
                                  onValueChange={(next) => {
                                    if (!savingLang && next !== locale) {
                                      void handleSelectLanguage(next as LocaleId);
                                    }
                                  }}
                                />
                              ) : (
                                <Select
                                  size="sm"
                                  hideLabel
                                  label={t('settings.general.language')}
                                  value={locale}
                                  disabled={savingLang}
                                  options={locales.map((opt) => ({
                                    value: opt.id,
                                    label: opt.autonym,
                                  }))}
                                  onValueChange={(next) =>
                                    void handleSelectLanguage(next as LocaleId)
                                  }
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      </section>

                      <section className="hi0-macset__section">
                        <h3 className="hi0-macset__section-label">
                          {t('settings.appearance.mode')}
                        </h3>
                        <div className="hi0-macset__group">
                          <RadioGroup.Root
                            className="hi0-macset__theme-grid"
                            aria-label={t('settings.appearance.mode')}
                            value={effectiveThemePref}
                            onValueChange={(next) => applyThemePref(next as ThemePreference)}
                            orientation="horizontal"
                          >
                            {(
                              [
                                {
                                  value: 'light' as const,
                                  label: t('settings.appearance.light'),
                                  icon: <Sun size={14} aria-hidden="true" />,
                                },
                                {
                                  value: 'dark' as const,
                                  label: t('settings.appearance.dark'),
                                  icon: <Moon size={14} aria-hidden="true" />,
                                },
                                {
                                  value: 'system' as const,
                                  label: t('settings.appearance.auto'),
                                  icon: <SunMoon size={14} aria-hidden="true" />,
                                },
                              ] as const
                            ).map((opt) => {
                              const selected = effectiveThemePref === opt.value;
                              return (
                                <RadioGroup.Item
                                  key={opt.value}
                                  value={opt.value}
                                  className="hi0-macset__theme-card"
                                  data-selected={selected}
                                >
                                  <span
                                    className={`hi0-macset__theme-preview hi0-macset__theme-preview--${opt.value}`}
                                    aria-hidden="true"
                                  >
                                    {opt.value === 'system' ? (
                                      <>
                                        <span className="hi0-macset__theme-half hi0-macset__theme-half--light">
                                          <span className="hi0-macset__theme-win hi0-macset__theme-win--light">
                                            <span className="hi0-macset__theme-dots" />
                                            <span className="hi0-macset__theme-lines" />
                                          </span>
                                        </span>
                                        <span className="hi0-macset__theme-half hi0-macset__theme-half--dark">
                                          <span className="hi0-macset__theme-win hi0-macset__theme-win--dark">
                                            <span className="hi0-macset__theme-dots" />
                                            <span className="hi0-macset__theme-lines" />
                                          </span>
                                        </span>
                                        <span className="hi0-macset__theme-seam" />
                                      </>
                                    ) : (
                                      <span className="hi0-macset__theme-win">
                                        <span className="hi0-macset__theme-dots" />
                                        <span className="hi0-macset__theme-lines" />
                                      </span>
                                    )}
                                    <span className="hi0-macset__theme-glyph">{opt.icon}</span>
                                  </span>
                                  <span className="hi0-macset__theme-label">
                                    <span>{opt.label}</span>
                                    {selected ? (
                                      <span className="hi0-macset__theme-check" aria-hidden="true">
                                        <Check size={10} strokeWidth={2.6} />
                                      </span>
                                    ) : null}
                                  </span>
                                </RadioGroup.Item>
                              );
                            })}
                          </RadioGroup.Root>
                        </div>
                      </section>

                      <WallpaperSettingsSection
                        active={open && currentRoute === 'appearance'}
                        customWallpaperUrl={customWallpaperUrl}
                        uploadingWallpaper={uploadingWallpaper}
                        onUploadWallpaper={onUploadWallpaper}
                        onRemoveCustomWallpaper={onRemoveCustomWallpaper}
                      />
                    </>
                  ) : null}

                  {/* ==================== Voice ==================== */}
                  {currentRoute === 'voice' ? (
                    <VoiceAndOrbSettingsSection theme={theme} />
                  ) : null}

                  {/* ==================== Connectors ==================== */}
                  {currentRoute === 'connectors' ? (
                    <ConnectorsSettingsSection
                      active={open && currentRoute === 'connectors'}
                      onChanged={() => {
                        void refreshConnectorsCount();
                        onAgentChanged?.();
                      }}
                    />
                  ) : null}
                </div>
              </SurfaceErrorBoundary>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
