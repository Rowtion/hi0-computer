import {
  Activity,
  AlertTriangle,
  Archive,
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
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings as SettingsIcon,
  Shield,
  Sun,
  SunMoon,
  Trash2,
  Wrench,
} from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { m, useReducedMotion } from 'motion/react';
import { isSettingsRouteId, type SettingsRouteId } from '@hi0/protocol';
import {
  Badge,
  Button,
  ChromeButton,
  motionTokens,
  OverlayDialog,
  RadioGroup,
  SegmentedControl,
  Select,
  useLiveAnnouncer,
} from '../ui';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { canSystemWindowHandleEscape, SystemWindow } from '../components/SystemWindow';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { renderMarkdownDocument } from '../native-apps/editor-render';
import { RollingNumber } from '../agent-island/MotionPrimitives';
import { useActionFeedback } from '../lib/action-feedback';
import { formatUserError } from '../lib/error-format';
import { ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH, useEscapeLayer } from '../lib/escape-stack';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import {
  formatUpdateSpeed,
  openUpdateExternalUrl,
  useInAppUpdater,
  type Hi0UpdateInfo,
} from '../lib/use-in-app-updater';
import { useI18n, useI18nNamespace, type LocaleId, type MessageKey } from '../i18n';
import { usePreferredLiveVoice } from '../managed-agent/live-subtitle-style';
import {
  requestBootstrapStart,
  type RuntimeBackgroundUpdateStatus,
  type RuntimeBootstrapSnapshot,
} from '../onboarding/bootstrap-start';
import type { OnboardingSetupStep, ThemePreference } from '../onboarding/Hi0Onboarding';
import { lazyWithReload } from '../lib/lazy-with-reload';
import { AgentModelsSettingsSection } from './AgentModelsSettingsSection';
import { DataBackupSettingsSection } from './DataBackupSettingsSection';
import { buildPrefilledIssueUrl, HI0_DOCS_URL } from './diagnostics-helpers';
import { ExternalAgentAccessRow } from './ExternalAgentAccessRow';
import { ExternalMcpSettingsSection } from './ExternalMcpSettingsSection';
import {
  NetworkSettingsSection,
  type NetworkProxyDraftActions,
} from './NetworkSettingsSection';
import { VoiceAndOrbSettingsSection } from './VoiceAndOrbSettingsSection';
import { WallpaperSettingsSection } from './WallpaperSettingsSection';
import { UninstallSection } from './UninstallSection';
import type { VmLifecycleState } from '../stores/hub-status-store';
import './settings-macos.css';

let cachedThirdPartyNotices: string | null = null;
async function loadThirdPartyNotices(): Promise<string> {
  if (cachedThirdPartyNotices !== null) return cachedThirdPartyNotices;
  const mod = await import('../../../../THIRD_PARTY_NOTICES.md?raw');
  cachedThirdPartyNotices = typeof mod.default === 'string' ? mod.default : '';
  return cachedThirdPartyNotices;
}

const ConnectorsSettingsSection = lazyWithReload(() =>
  import('./ConnectorsSettingsSection').then((m) => ({ default: m.ConnectorsSettingsSection })),
);
const DiagnosticsSettingsSection = lazyWithReload(() =>
  import('./DiagnosticsSettingsSection').then((m) => ({ default: m.DiagnosticsSettingsSection })),
);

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
  'general/backup': 'settings.route.generalBackup',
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
    route === 'mcp' ||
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
  pausing?: boolean;
  resuming?: boolean;
  vmLifecycleState?: VmLifecycleState;
  onPauseVm?: () => void;
  onResumeVm?: () => void;
  onSnapshotRestored?: () => void;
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
  initialBootstrapSnapshot?: RuntimeBootstrapSnapshot | null;
  onUpdateInfoChange?: (info: Hi0UpdateInfo | null) => void;
  onUninstalled?: (opts: { removedRuntime: boolean; removedAppData: boolean }) => void;
  zIndex?: number;
  focused?: boolean;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  onFocus?: () => void;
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
  pausing = false,
  resuming = false,
  vmLifecycleState = 'running',
  onPauseVm,
  onResumeVm,
  resetting,
  onResetVm,
  workspaceDir = '',
  egressMode = 'all',
  onAgentChanged,
  onOpenSpaceFinder,
  onChangeSpaceDir,
  initialUpdateInfo = null,
  initialBootstrapSnapshot = null,
  onUpdateInfoChange,
  onUninstalled,
  zIndex = 210,
  focused = true,
  companionOpen = false,
  companionSide = 'right',
  onFocus,
}: SettingsModalProps) {
  const { t, locale, setLocale, locales } = useI18n();
  useI18nNamespace('settings');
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
  const [networkProxyDirty, setNetworkProxyDirty] = useState(false);
  const [pendingProxyLeave, setPendingProxyLeave] = useState<
    { type: 'close' } | { type: 'navigate'; route: SettingsRouteId } | null
  >(null);
  const [savingPendingProxy, setSavingPendingProxy] = useState(false);
  const [isLocalMode, setIsLocalMode] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<Hi0UpdateInfo | null>(initialUpdateInfo);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [bootstrapSnapshot, setBootstrapSnapshot] = useState<RuntimeBootstrapSnapshot | null>(
    initialBootstrapSnapshot,
  );
  const [restartingRuntimeUpdate, setRestartingRuntimeUpdate] = useState(false);
  const [thirdPartyNotices, setThirdPartyNotices] = useState<string>(
    () => cachedThirdPartyNotices ?? '',
  );
  const reducedMotion = useReducedMotion() ?? false;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const clearBrowserTriggerRef = useRef<HTMLButtonElement | null>(null);
  const resetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const networkProxyDraftActionsRef = useRef<NetworkProxyDraftActions | null>(null);

  const maintenanceBusy = resetting || restarting || pausing || resuming;

  useEffect(() => {
    if (!open || route !== 'general/maintenance') return;
    let cancelled = false;
    void hubFetch('/api/session/snapshots')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; limits?: { localMode?: boolean } } | null) => {
        if (!cancelled && data?.ok && typeof data.limits?.localMode === 'boolean') {
          setIsLocalMode(data.limits.localMode);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, route]);

  useEffect(() => {
    if (!open || route !== 'general/licenses' || thirdPartyNotices) return;
    let cancelled = false;
    void loadThirdPartyNotices()
      .then((text) => {
        if (!cancelled) setThirdPartyNotices(text);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, route, thirdPartyNotices]);

  const renderedThirdPartyNotices = useMemo(
    () => (thirdPartyNotices ? renderMarkdownDocument(thirdPartyNotices) : null),
    [thirdPartyNotices],
  );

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

  const fetchBootstrapSnapshot = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/bootstrap');
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        bootstrap?: RuntimeBootstrapSnapshot;
      } | null;
      const next =
        payload && typeof payload === 'object' && payload.bootstrap && typeof payload.bootstrap === 'object'
          ? payload.bootstrap
          : null;
      if (next) {
        setBootstrapSnapshot(next);
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void fetchBootstrapSnapshot();
  }, [open, fetchBootstrapSnapshot]);

  const stagedUpdateReady = Boolean(bootstrapSnapshot?.stagedUpdateReady);
  const stagedUpdateVersion = bootstrapSnapshot?.stagedUpdateVersion?.trim() || null;
  const backgroundUpdateStatus: RuntimeBackgroundUpdateStatus | undefined =
    bootstrapSnapshot?.backgroundUpdateStatus;
  const isBootstrapTransitioning =
    bootstrapSnapshot?.phase === 'checking' ||
    bootstrapSnapshot?.phase === 'verifying' ||
    bootstrapSnapshot?.phase === 'importing' ||
    bootstrapSnapshot?.phase === 'starting_vm';

  useEffect(() => {
    if (!open) return;
    const shouldPoll =
      restartingRuntimeUpdate ||
      isBootstrapTransitioning ||
      backgroundUpdateStatus === 'checking' ||
      backgroundUpdateStatus === 'downloading' ||
      backgroundUpdateStatus === 'verifying';
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void fetchBootstrapSnapshot().then((next) => {
        if (!next) return;
        if (restartingRuntimeUpdate && next.phase === 'ready' && !next.stagedUpdateReady) {
          setRestartingRuntimeUpdate(false);
          announce(t('settings.update.runtimeRestartSuccess'), { politeness: 'polite' });
        } else if (restartingRuntimeUpdate && next.phase === 'error') {
          setRestartingRuntimeUpdate(false);
          notifyWarning(
            t('settings.update.runtimeRestartFailed'),
            next.error || t('desktop.error.serviceUnavailable'),
          );
        }
      });
    }, 1200);
    return () => window.clearInterval(timer);
  }, [
    open,
    restartingRuntimeUpdate,
    isBootstrapTransitioning,
    backgroundUpdateStatus,
    fetchBootstrapSnapshot,
    announce,
    notifyWarning,
    t,
  ]);

  const handleRestartStagedRuntime = useCallback(async () => {
    setRestartingRuntimeUpdate(true);
    announce(t('settings.update.runtimeApplying'), { politeness: 'polite' });
    const result = await requestBootstrapStart(
      hubFetch,
      t('settings.update.runtimeRestartFailed'),
    );
    if (!result.ok) {
      setRestartingRuntimeUpdate(false);
      notifyWarning(t('settings.update.runtimeRestartFailed'), result.error);
      return;
    }
    if (result.bootstrap) {
      setBootstrapSnapshot(result.bootstrap);
      if (result.bootstrap.phase === 'ready' && !result.bootstrap.stagedUpdateReady) {
        setRestartingRuntimeUpdate(false);
        announce(t('settings.update.runtimeRestartSuccess'), { politeness: 'polite' });
      }
    }
  }, [announce, notifyWarning, t]);

  const requestCloseSettings = useCallback(() => {
    if (route === 'network' && networkProxyDirty) {
      setPendingProxyLeave({ type: 'close' });
      return;
    }
    onOpenChange(false);
  }, [networkProxyDirty, onOpenChange, route]);

  useEscapeLayer(
    open && Boolean(pendingProxyLeave),
    ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM,
    () => {
      if (!savingPendingProxy) setPendingProxyLeave(null);
    },
  );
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
  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (!canSystemWindowHandleEscape('settings')) return ESCAPE_PASS_THROUGH;
    const activeEl =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (
      activeEl?.closest(
        '.hi0-mpick__popover, [role="listbox"], [data-open="true"].hi0-mpick__trigger, [data-expanded="true"] [role="combobox"], [aria-expanded="true"][aria-haspopup], .hi0-agset-compact__voice-input',
      )
    ) {
      return false;
    }
    requestCloseSettings();
  });

  useEffect(() => {
    if (!open) {
      setResetConfirmOpen(false);
      setClearBrowserConfirmOpen(false);
      setPendingProxyLeave(null);
      setSavingPendingProxy(false);
      setNetworkProxyDirty(false);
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

  const navigate = useCallback(
    (next: SettingsRouteId) => {
      const resolved = resolveVisibleRoute(next);
      if (route === 'network' && resolved !== 'network' && networkProxyDirty) {
        setPendingProxyLeave({ type: 'navigate', route: resolved });
        return;
      }
      setRoute(resolved);
    },
    [networkProxyDirty, route],
  );

  const executePendingProxyLeave = useCallback(
    (pending: { type: 'close' } | { type: 'navigate'; route: SettingsRouteId }) => {
      setPendingProxyLeave(null);
      setNetworkProxyDirty(false);
      if (pending.type === 'close') {
        onOpenChange(false);
      } else {
        setRoute(pending.route);
      }
    },
    [onOpenChange],
  );

  const handleDiscardPendingProxyLeave = useCallback(() => {
    if (!pendingProxyLeave || savingPendingProxy) return;
    networkProxyDraftActionsRef.current?.discard();
    executePendingProxyLeave(pendingProxyLeave);
  }, [executePendingProxyLeave, pendingProxyLeave, savingPendingProxy]);

  const handleSavePendingProxyLeave = useCallback(async () => {
    if (!pendingProxyLeave || savingPendingProxy) return;
    const pending = pendingProxyLeave;
    setSavingPendingProxy(true);
    try {
      const ok = await networkProxyDraftActionsRef.current?.save();
      if (ok) {
        executePendingProxyLeave(pending);
      } else {
        setPendingProxyLeave(null);
      }
    } finally {
      setSavingPendingProxy(false);
    }
  }, [executePendingProxyLeave, pendingProxyLeave, savingPendingProxy]);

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
      const result = await hubMutate<{ ok?: boolean }>('/api/system/preferences', {
        method: 'PUT',
        json: { language: nextLocale },
        fallbackError: t('desktop.error.serviceUnavailable'),
      });
      if (!result.ok) {
        await setLocale(prevLocale, { persist: false });
        notifyWarning(
          t('feedback.languageSaveFailed'),
          formatUserError(result.error, {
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
      const result = await hubMutate<{ ok?: boolean }>('/api/browser/clear-data', {
        method: 'POST',
        fallbackError: t('settings.general.browserDataClearError'),
        validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
      });
      if (!result.ok) {
        setBrowserClearStatus('error');
        announce(t('settings.general.browserDataClearError'), { politeness: 'assertive' });
        return;
      }
      setClearBrowserConfirmOpen(false);
      setBrowserClearStatus('done');
      announce(t('settings.general.browserDataCleared'), { politeness: 'polite' });
      window.setTimeout(() => setBrowserClearStatus('idle'), 2600);
    } finally {
      setClearingBrowserData(false);
    }
  };

  const hasAvailableUpdate = Boolean(
    updateInfo?.updateAvailable && updateInfo.latestVersion,
  );

  if (!open) return null;

  const activeWindowTitle = isDetailRoute
    ? t(ROUTE_TITLE_KEYS[currentRoute])
    : t('settings.unifiedTitle');

  return (
    <SystemWindow
      windowId="settings"
      open={open}
      title={activeWindowTitle}
      icon={<SettingsIcon size={14.5} strokeWidth={1.9} />}
      headerLeading={
        isDetailRoute ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="hi0-macset__back-crumb"
            onClick={() => navigate(backTargetRoute)}
          >
            <ChevronLeft size={14} aria-hidden="true" />
            <span>{backTargetLabel}</span>
          </Button>
        ) : undefined
      }
      className="hi0-macset-window"
      bodyClassName="hi0-macset-window__body"
      defaultWidth={640}
      defaultHeight={600}
      minWidth={480}
      minHeight={420}
      cascadeIndex={1}
      zIndex={zIndex}
      focused={focused}
      companionOpen={companionOpen}
      companionSide={companionSide}
      onFocus={onFocus}
      onClose={requestCloseSettings}
      closeAriaLabel={t('settings.closeAria')}
    >
        <div className="hi0-macset">
          {/* Unified Single-Column Material Design 3 Preferences Window */}
          <div className="hi0-macset__main">
            <div className="hi0-macset__scroll" ref={scrollRef}>
              <SurfaceErrorBoundary
                surfaceName={activeWindowTitle}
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

                            <ExternalAgentAccessRow
                              active={open && !isDetailRoute}
                              onChanged={onAgentChanged}
                              onOpenConnectApps={() => navigate('mcp')}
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

                            {stagedUpdateReady || restartingRuntimeUpdate ? (
                              <div
                                className="hi0-macset__runtime-banner"
                                role="status"
                                data-testid="staged-runtime-update-banner"
                                data-background-update-status={backgroundUpdateStatus ?? 'staged'}
                              >
                                <div className="hi0-macset__runtime-banner-copy">
                                  <span className="hi0-macset__runtime-banner-title">
                                    <span>{t('settings.update.runtimeStagedTitle')}</span>
                                    {stagedUpdateVersion ? (
                                      <Badge size="sm" tone="info">
                                        v{stagedUpdateVersion}
                                      </Badge>
                                    ) : null}
                                  </span>
                                  <span className="hi0-macset__runtime-banner-desc">
                                    {restartingRuntimeUpdate
                                      ? t('settings.update.runtimeApplying')
                                      : stagedUpdateVersion
                                        ? t('settings.update.runtimeStagedVersion', {
                                            version: stagedUpdateVersion,
                                          })
                                        : t('settings.update.runtimeStagedReady')}
                                  </span>
                                </div>
                                <Button
                                  size="sm"
                                  variant="primary"
                                  loading={restartingRuntimeUpdate}
                                  disabled={restartingRuntimeUpdate || restarting || resetting}
                                  onClick={() => void handleRestartStagedRuntime()}
                                >
                                  {restartingRuntimeUpdate
                                    ? t('settings.update.runtimeRestarting')
                                    : t('settings.update.runtimeRestartAction')}
                                </Button>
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
                              data-route-link="general/backup"
                              onClick={() => navigate('general/backup')}
                            >
                              <span className="hi0-macset__row-left">
                                <span className="hi0-macset__row-icon" aria-hidden="true">
                                  <Archive size={17} strokeWidth={1.9} />
                                </span>
                                <span className="hi0-macset__row-text">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.backup.rowTitle')}
                                  </span>
                                  <span className="hi0-macset__row-sub">
                                    {t('settings.backup.rowDesc')}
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

                  {/* Data & Backup */}
                  {currentRoute === 'general/backup' ? (
                    <DataBackupSettingsSection
                      active={open && currentRoute === 'general/backup'}
                      onOpenProviderSettings={() => navigate('agent')}
                      onOpenConnectorSettings={() => navigate('connectors')}
                      onWorkspaceRestored={onAgentChanged}
                    />
                  ) : null}

                  {/* Network & Firewall */}
                  {currentRoute === 'network' ? (
                    <>
                      <NetworkSettingsSection
                        active={open && currentRoute === 'network'}
                        restarting={restarting}
                        onRestartVm={onRestartVm}
                        onProxyDirtyChange={setNetworkProxyDirty}
                        proxyDraftActionsRef={networkProxyDraftActionsRef}
                      />
                      <OverlayDialog
                        open={Boolean(pendingProxyLeave)}
                        onOpenChange={(nextOpen) => {
                          if (!nextOpen && !savingPendingProxy) {
                            setPendingProxyLeave(null);
                          }
                        }}
                        role="alertdialog"
                        aria-labelledby="hi0-proxy-unsaved-title"
                        aria-describedby="hi0-proxy-unsaved-desc"
                        asChild
                      >
                        <m.div
                          key="overlay-proxy-unsaved-confirm"
                          className="hi0-macset__confirm-overlay arc-ui"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
                          onPointerDown={(ev) => {
                            if (ev.target === ev.currentTarget && !savingPendingProxy) {
                              setPendingProxyLeave(null);
                            }
                          }}
                        >
                          <m.div
                            className="hi0-macset__confirm-dialog hi0-macset__inline-confirm"
                            data-testid="proxy-unsaved-confirm-dialog"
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
                                  id="hi0-proxy-unsaved-title"
                                  className="hi0-macset__inline-confirm-title"
                                >
                                  {t('settings.network.proxyUnsavedConfirmTitle')}
                                </strong>
                                <p
                                  id="hi0-proxy-unsaved-desc"
                                  className="hi0-macset__inline-confirm-desc"
                                >
                                  {t('settings.network.proxyUnsavedConfirmDesc')}
                                </p>
                              </div>
                            </div>
                            <div className="hi0-macset__inline-confirm-actions">
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={savingPendingProxy}
                                onClick={() => setPendingProxyLeave(null)}
                              >
                                {t('settings.network.proxyUnsavedConfirmStay')}
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={savingPendingProxy}
                                onClick={handleDiscardPendingProxyLeave}
                              >
                                {t('settings.network.proxyUnsavedConfirmDiscard')}
                              </Button>
                              <Button
                                size="sm"
                                variant="primary"
                                loading={savingPendingProxy}
                                onClick={() => {
                                  void handleSavePendingProxyLeave();
                                }}
                              >
                                {t('settings.network.proxyUnsavedConfirmSave')}
                              </Button>
                            </div>
                          </m.div>
                        </m.div>
                      </OverlayDialog>
                    </>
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
                              disabled={clearingBrowserData || maintenanceBusy}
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
                                disabled={maintenanceBusy}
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

                        {onPauseVm || onResumeVm ? (
                          <div className="hi0-macset__row" data-row="vm-pause-resume">
                            <div className="hi0-macset__row-left">
                              <span className="hi0-macset__row-icon" aria-hidden="true">
                                {vmLifecycleState === 'paused' ? (
                                  <Play size={17} strokeWidth={1.9} />
                                ) : (
                                  <Pause size={17} strokeWidth={1.9} />
                                )}
                              </span>
                              <div className="hi0-macset__row-text">
                                <span className="hi0-macset__row-title-line">
                                  <span className="hi0-macset__row-title">
                                    {t('settings.general.pauseVm')}
                                  </span>
                                  <span
                                    className={`hi0-macset__inline-pill ${
                                      vmLifecycleState === 'running'
                                        ? 'hi0-macset__inline-pill--live'
                                        : ''
                                    }`}
                                    data-vm-lifecycle-state={vmLifecycleState}
                                  >
                                    <span
                                      className={`hi0-macset__status-dot ${
                                        vmLifecycleState === 'paused'
                                          ? 'hi0-macset__status-dot--paused'
                                          : vmLifecycleState === 'stopped'
                                            ? 'hi0-macset__status-dot--stopped'
                                            : ''
                                      }`}
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {vmLifecycleState === 'paused'
                                        ? t('settings.general.vmStatePaused')
                                        : vmLifecycleState === 'running'
                                          ? t('settings.general.vmStateRunning')
                                          : t('settings.general.vmStateStopped')}
                                    </span>
                                  </span>
                                </span>
                                <span className="hi0-macset__row-sub">
                                  {isLocalMode
                                    ? t('settings.general.localModeDisabled')
                                    : t('settings.general.pauseVmDesc')}
                                </span>
                              </div>
                            </div>
                            <div className="hi0-macset__row-right">
                              {vmLifecycleState === 'paused' && onResumeVm ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  loading={resuming}
                                  disabled={maintenanceBusy || isLocalMode}
                                  data-action="resume-vm"
                                  onClick={() => {
                                    setResetConfirmOpen(false);
                                    onResumeVm();
                                  }}
                                >
                                  <Play size={13} aria-hidden="true" />
                                  <span>
                                    {resuming
                                      ? t('settings.general.resuming')
                                      : t('settings.general.resumeButton')}
                                  </span>
                                </Button>
                              ) : onPauseVm ? (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  loading={pausing}
                                  disabled={maintenanceBusy || isLocalMode}
                                  data-action="pause-vm"
                                  onClick={() => {
                                    setResetConfirmOpen(false);
                                    onPauseVm();
                                  }}
                                >
                                  <Pause size={13} aria-hidden="true" />
                                  <span>
                                    {pausing
                                      ? t('settings.general.pausing')
                                      : t('settings.general.pauseButton')}
                                  </span>
                                </Button>
                              ) : null}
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
                              disabled={maintenanceBusy}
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
                          disabled={maintenanceBusy}
                          onOpenBackup={() => navigate('general/backup')}
                          onUninstalled={onUninstalled}
                        />
                      </div>
                    </section>
                  ) : null}

                  {/* Diagnostics */}
                  {currentRoute === 'general/diagnostics' ? (
                    <Suspense fallback={null}>
                      <DiagnosticsSettingsSection
                        active={open && currentRoute === 'general/diagnostics'}
                        onOpenMcpSettings={() => navigate('mcp')}
                      />
                    </Suspense>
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
                          onClick={() => void openUpdateExternalUrl(buildPrefilledIssueUrl(null))}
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
                      <div className="hi0-md-view hi0-macset__notice-pre">
                        {renderedThirdPartyNotices}
                      </div>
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
                                  {t('settings.general.interfaceLanguage')}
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
                                      <span
                                        className={`hi0-macset__theme-win hi0-macset__theme-win--${opt.value}`}
                                      >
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

                  {/* ==================== External AI Apps (MCP) ==================== */}
                  {currentRoute === 'mcp' ? (
                    <ExternalMcpSettingsSection
                      active={open && currentRoute === 'mcp'}
                      onChanged={onAgentChanged}
                    />
                  ) : null}

                  {/* ==================== Connectors (deferred from root nav for Composio migration) ==================== */}
                  {currentRoute === 'connectors' ? (
                    <Suspense fallback={null}>
                      <ConnectorsSettingsSection
                        active={open && currentRoute === 'connectors'}
                        onChanged={() => {
                          onAgentChanged?.();
                        }}
                      />
                    </Suspense>
                  ) : null}
                </div>
              </SurfaceErrorBoundary>
            </div>
          </div>
        </div>
    </SystemWindow>
  );
}
